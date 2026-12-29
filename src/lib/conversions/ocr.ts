import { remainingJobMs } from './job-time';
import fs from 'node:fs';
import path from 'node:path';
import sharp, { type Metadata } from 'sharp';
import { availableCpus } from '../workers/available-cpus';
import { assertEncodedImageWithinLimit, openLimitedSharp, rethrowInputPixelLimit } from './image-input-limits';
import {
  ConversionOptions,
  ConversionFailedError,
  OcrEngineUnavailableError,
  OcrPreprocessError,
  HocrExportOptions,
  AltoExportOptions,
  OcrPageDecision,
  PdfPageAnalysis,
} from '../types';
import {
  createLosslessSandwichPdfFromImage,
  parseTesseractBlocks,
  sortLineBlocksTopological,
  detectColumnGutters,
  ColumnGutter,
  OcrBBox,
  OcrWord,
  OcrLineBlock,
  OcrLayoutGroup,
  OcrResult,
  OcrPageResult,
  OcrEngineFallback,
} from './ocr-pdf-combiner';
import { combineWordMerge, type OcrWordMerge } from './ocr-word-merge';
import { refineBitonalPlanWithJbig2 } from './jbig2-encode';
import { resolvePdfAConformance } from './pdf-export-options';
import {
  isTesseractRunnerAvailable,
  recognizeWithTesseractRunner,
  stopTesseractRunner,
  tesseractRunnerPoolSize,
  TesseractRunnerDeclinedError,
} from './ocr-tesseract-runner';
import { createLosslessSandwichPdfFromPdf, filterRedoOcrPages } from './ocr-pdf-sandwich';
import { shutdownOnnxLayoutHelpers, tryDetectPageLayoutWithOnnx } from './ocr-layout-onnx-helper';
import {
  buildRuledTableTextLines,
  hasUncoveredRuledTableInk,
  projectBorderlessTableText,
  tagRuledTableCells,
} from './ocr-ruled-table';
import { openPdfPageRenderer } from './pdf-page-render';
import { OcrWorkBudget, type OcrRescueGate } from './ocr-work-budget';
import {
  fallbackReadsMore,
  OCR_ALTERNATIVE_MIN_EVIDENCE_GAIN,
  OCR_ONNX_RESCUE_QUALITY,
  OCR_PSM_AUTO,
  ocrBandsAllowedFor,
  OCR_SMALL_CROP_MAX_HEIGHT_PX,
  OCR_ALTERNATIVE_TRIGGER_QUALITY,
  ocrFallbackPageSegMode,
  ocrSegmentationFor,
} from './ocr-config';
import { recognizeWithCli, type OcrEngineMarkupFormat } from './ocr-cli';
import { rethrowSandboxUnavailable } from '../security/process-sandbox';
import { describeEngineError, recoverableWasmFailure } from './ocr-engine-failure';
import { locateLanguageData, locateLanguagesData } from './ocr-language-data';
import { OCR_AUTO_LANGUAGE, resolveOcrLanguages } from './ocr-languages';
import { runPdfTextJob } from './pdf-text-geometry';
import { mapOcrResultToSource, orientedSize, trimOverreachingWords, type OcrQuarterTurn } from './ocr-geometry';
import {
  decideOrientation,
  languageForScript,
  OSD_LANGUAGE,
  OSD_MIN_QUALITY_GAIN,
  OSD_SUSPECT_QUALITY,
  readOrientation,
  type OcrOrientation,
} from './ocr-osd';
import { resolveImageDpi } from './ocr-dpi';
import { hasPngSignature, planPngPassthrough, type PngPassthroughOptions } from './pdf-image-passthrough';
import {
  calibrateOcrResult,
  characterWeightedConfidence,
  confidenceWeightedCharacters,
  type OcrEnginePath,
} from './ocr-calibration';
import {
  assessKoreanLayoutCoherence,
  includesKoreanLanguage,
  KOREAN_ALTERNATIVE_TRIGGER_QUALITY,
  postCorrectKoreanOcrResult,
  resolveKoreanPageSegMode,
  resolveOcrEnginePath,
  scoreKoreanNeuralCandidate,
  shouldEvaluateKoreanNeuralAlternative,
} from './ocr-neural';
import { mapWithConcurrency, ocrPageConcurrency } from './ocr-page-batch';
import {
  OnnxOcrFailedError,
  OnnxOcrUnavailableError,
  onnxEnglishSecondReadingOn,
  onnxOcrUnavailableReason,
  recognizePageWithOnnxHelper,
  shutdownOnnxOcrHelpers,
} from './ocr-onnx-helper';
import {
  ONNX_WHOLE_STRIP_RESCUE_MAX_HEIGHT_PX,
  ONNX_WHOLE_STRIP_RESCUE_MIN_ASPECT,
  type OnnxRecognizer,
} from './ocr-onnx';
import {
  chainEngineFallbacks,
  koreanOnnxLanguages,
  OCR_DOCUMENT_ONNX_SWITCH_PAGES,
  ONNX_PRODUCT_DETECTOR_MAX_SIDE,
  onnxPrimaryRecognizer,
  onnxRecognizerRecoverSpaces,
  onnxSecondReadingRecognizer,
  onnxSingleLineSecondReadingRecognizer,
  sayOnnxFallbackOnce,
  shouldSwitchDocumentToOnnx,
} from './ocr-onnx-route';
import {
  OCR_BLANK_IMAGE_MAX_SPREAD,
  OCR_PREPROCESS_STEPS,
  OCR_UNEVEN_BACKGROUND_RATIO,
  preprocessOcrImage,
  type OcrPreprocessResult,
  type OcrPreprocessSteps,
} from './ocr-preprocess';
import { mergeBandReadings, OCR_BAND_MAX_BANDS, planBands, sliceNetpbmRows, type BandReading, type OcrBand } from './ocr-bands';
import {
  getSharedOcrWorkerPool,
  OCR_POOL_MAX_WORKERS_PER_KEY,
  shutdownSharedOcrWorkerPool,
  type OcrWorkerPool,
  type OcrWorkerSpec,
} from './ocr-worker-pool';

export type { ColumnGutter, OcrBBox, OcrWord, OcrLineBlock, OcrResult, OcrPageResult };
export {
  sortLineBlocksTopological,
  detectColumnGutters,
  createLosslessSandwichPdfFromPdf,
};
export {
  exportHocr,
  exportAlto,
  parseHocr,
  parseAlto,
  unescapeXml,
} from './ocr-export';

function countWords(text: string | null | undefined): number {
  return (text || '').split(/\s+/).filter(Boolean).length;
}

/** Terminates pooled OCR workers, the native tesseract runner, and the ONNX helpers; call on process shutdown. */
export function shutdownOcrWorkerPool(): Promise<void> {
  stopTesseractRunner();
  shutdownOnnxOcrHelpers();
  shutdownOnnxLayoutHelpers();
  return shutdownSharedOcrWorkerPool();
}

/**
 * Optical Character Recognition (OCR) Engine
 * Powered by authentic WebAssembly inference (Tesseract.js) and native Tesseract CLI.
 * Strictly fail-closed without geometric fallback or fabricated glyph classification.
 * Word and page confidences are calibrated probabilities where a table exists (see ocr-calibration.ts).
 *
 * `steps` selects the page preparation steps and is internal: callers never pass it from user
 * options, and the default is OCR_PREPROCESS_STEPS. Tests and measurements use it to score a
 * step against the same page without it.
 */
export async function performOcr(
  imageBuffer: Buffer,
  language: string = 'auto',
  steps: OcrPreprocessSteps = OCR_PREPROCESS_STEPS,
  detectOrientation?: boolean,
  parallelBands?: boolean,
  signal?: AbortSignal
): Promise<OcrResult> {
  const recognized = await recognizePage(imageBuffer, language, { steps, detectOrientation, parallelBands, signal });
  const calibrated = calibrateOcrResult(recognized.result, recognized.enginePath);
  const layoutRegions = await tryDetectPageLayoutWithOnnx(imageBuffer, { signal });
  return layoutRegions && layoutRegions.length > 0 ? { ...calibrated, layoutRegions } : calibrated;
}

/**
 * Recognizes the pages of a PDF side by side, up to `concurrency` at once (by default the number of
 * pooled workers, capped at OCR_MAX_INFLIGHT_PAGES), and returns the results in the order of `pages`.
 * The first failure stops further pages from starting and is rethrown.
 */
export function recognizePdfPages(
  pages: ReadonlyArray<{ buffer: Buffer }>,
  language: string | undefined,
  concurrency: number = ocrPageConcurrency(),
  detectOrientation?: boolean
): Promise<OcrResult[]> {
  return mapWithConcurrency(pages, concurrency, (page) =>
    performOcr(page.buffer, language, OCR_PREPROCESS_STEPS, detectOrientation, pages.length < 2 && concurrency > 1)
  );
}

/**
 * Targets that carry the paragraph and block structure of a page. Reading a page in bands can change that
 * structure, so these targets read each page whole.
 */
export const STRUCTURED_OCR_TARGETS: ReadonlySet<string> = new Set(['hocr', 'alto', 'json']);

export interface RenderedPdfOcrOptions {
  /** Resolution the pages are rendered at; OCR_DEFAULT_DPI when unset, at most OCR_MAX_DPI. */
  dpi?: number;
  language?: string;
  detectOrientation?: boolean;
  /** Also read each page's engine markup (see readEngineMarkup); it is kept on the page's result as `engineMarkup`. */
  engineMarkup?: OcrEngineMarkupFormat;
  /** Passed to the page reading (see OcrRecognitionOptions.parallelBands); `false` reads each page whole. */
  parallelBands?: boolean;
  /** The job's own deadline in milliseconds, when it has one: the OCR stops before it (see ocr-work-budget.ts). */
  jobDeadlineMs?: number;
  /** The job's signal: when it fires (deadline, cancel) the pages in flight stop and their processes are killed. */
  signal?: AbortSignal;
}

/**
 * Recognizes the pages of a PDF as they are displayed: each requested page is rendered (Poppler, at the requested
 * resolution, with /Rotate, the CropBox, masks and clipping applied), recognized and released, so only the pages
 * in flight are held. The result of a page is in the pixels of its render, and records how they relate to the PDF
 * page (`pageRender`) so a text layer can be placed on it. Without Poppler the request fails with an
 * OcrEngineUnavailableError (503); pages are never read from the image objects they contain instead.
 * @throws OcrWorkLimitError (413) when rendering and reading the pages takes longer than the document's work budget,
 * which grows with the number of pages, or one page takes longer than its own limit (ocr-work-budget.ts); no page is
 * returned then, since a partial document would read as a complete one.
 */
export async function recognizeRenderedPdfPages(
  pdf: Buffer,
  pages: ReadonlySet<number> | undefined,
  options: RenderedPdfOcrOptions = {}
): Promise<Map<number, OcrResult>> {
  const renderer = await openPdfPageRenderer(pdf, pages, options.dpi);
  try {
    const indices = renderer.plan.pageNumbers.map((_, index) => index);
    const concurrency = ocrPageConcurrency();
    const bandsAllowed = indices.length < 2 && options.parallelBands !== false && concurrency > 1;
    const budget = new OcrWorkBudget(indices.length, options.jobDeadlineMs, options.signal);
    const requested = resolveOcrLanguages(options.language);
    let canSwitchDocument =
      indices.length > OCR_DOCUMENT_ONNX_SWITCH_PAGES &&
      onnxSecondReadingRecognizer(requested.traineddata) !== null &&
      onnxEnglishSecondReadingOn();
    let switchToOnnx = false;
    const tesseractScores = new Array<number | null | undefined>(indices.length);
    const readRenderedIndex = (index: number) =>
      budget.guardPage(renderer.plan.pageNumbers[index], async (signal, rescue) => {
        const rendered = await renderer.render(index, signal);
        // A page that was refused while it was being drawn costs no reading.
        signal.throwIfAborted();
        // As performOcr, with the gate of the page's second readings and the document's ONNX switch when earlier pages scored low.
        const recognizedPage = await recognizePage(rendered.image, options.language, {
          steps: OCR_PREPROCESS_STEPS,
          detectOrientation: options.detectOrientation,
          parallelBands: bandsAllowed,
          signal,
          rescue,
          preferOnnx: switchToOnnx && canSwitchDocument,
        });
        if (recognizedPage.onnxDeclined) canSwitchDocument = false;
        if (recognizedPage.tesseractQuality !== undefined) {
          tesseractScores[index] = recognizedPage.tesseractQuality;
          if (!switchToOnnx && canSwitchDocument && shouldSwitchDocumentToOnnx(tesseractScores)) {
            switchToOnnx = true;
          }
        }
        const result = calibrateOcrResult(recognizedPage.result, recognizedPage.enginePath);
        signal.throwIfAborted();
        const layoutRegions = await tryDetectPageLayoutWithOnnx(rendered.image, { signal });
        signal.throwIfAborted();
        const engineMarkup = options.engineMarkup ? await readEngineMarkup(rendered.image, options.language, options.engineMarkup, signal) : undefined;
        return {
          pageNumber: rendered.pageNumber,
          result: {
            ...result,
            pageRender: rendered.page,
            ...(layoutRegions && layoutRegions.length > 0 ? { layoutRegions } : {}),
            ...(engineMarkup ? { engineMarkup } : {}),
          },
        };
      });
    const recognized = canSwitchDocument
      ? [
          ...(await mapWithConcurrency(indices.slice(0, OCR_DOCUMENT_ONNX_SWITCH_PAGES), concurrency, readRenderedIndex)),
          ...(await mapWithConcurrency(indices.slice(OCR_DOCUMENT_ONNX_SWITCH_PAGES), concurrency, readRenderedIndex)),
        ]
      : await mapWithConcurrency(indices, concurrency, readRenderedIndex);
    return new Map(recognized.map((entry) => [entry.pageNumber, entry.result]));
  } finally {
    await renderer.close();
  }
}

/** One already-encoded page image read lazily by the encoded-page OCR path. */
export interface EncodedOcrPage {
  pageNumber: number;
  /** Loads the encoded image bytes for this page; called once per page when its OCR slot starts. */
  read: () => Promise<Buffer>;
}

export interface EncodedPagesOcrOptions {
  language?: string;
  detectOrientation?: boolean;
  /** Passed to the page reading (see OcrRecognitionOptions.parallelBands); `false` reads each page whole. */
  parallelBands?: boolean;
  /** The job's own deadline in milliseconds, when it has one. */
  jobDeadlineMs?: number;
  /** The job's signal: when it fires (deadline, cancel) the pages in flight stop and their processes are killed. */
  signal?: AbortSignal;
  /**
   * Fast single-pass grayscale mode for full-color illustrated multi-page archives (comic books):
   * avoids wasted Sauvola artwork binarization, the 4-page ONNX switch barrier, per-page ONNX rescue stalls,
   * and implicit lazy OSD unless `detectOrientation: true` is requested (policy decision 650).
   */
  illustratedPages?: boolean;
}

const ILLUSTRATED_PAGE_STEPS: OcrPreprocessSteps = {
  rescale: false,
  deskew: false,
  binarize: false,
  grayscaleOnly: true,
};

/**
 * Recognizes a sequence of encoded page images with the same work budget, page concurrency, orientation retry and
 * document-level ONNX switch as `recognizeRenderedPdfPages`, without rendering a PDF around them. Each page is loaded
 * and decoded only when its slot starts, so the pages in flight rather than the whole archive are held in memory.
 * @throws OcrWorkLimitError (413) when the pages take longer than the document's work budget, or one page takes
 * longer than its own limit.
 */
export async function recognizeEncodedImagePages(
  pages: ReadonlyArray<EncodedOcrPage>,
  options: EncodedPagesOcrOptions = {}
): Promise<Map<number, OcrResult>> {
  if (pages.length === 0) return new Map();
  const concurrency = ocrPageConcurrency();
  const illustrated = options.illustratedPages === true;
  const bandsAllowed = !illustrated && pages.length < 2 && options.parallelBands !== false && concurrency > 1;
  const budget = new OcrWorkBudget(pages.length, options.jobDeadlineMs, options.signal);
  const requested = resolveOcrLanguages(options.language);
  let canSwitchDocument =
    !illustrated &&
    pages.length > OCR_DOCUMENT_ONNX_SWITCH_PAGES &&
    onnxSecondReadingRecognizer(requested.traineddata) !== null &&
    onnxEnglishSecondReadingOn();
  let switchToOnnx = false;
  const tesseractScores = new Array<number | null | undefined>(pages.length);
  const readPage = (page: EncodedOcrPage, index: number) =>
    budget.guardPage(page.pageNumber, async (signal, rescue) => {
      const image = await page.read();
      signal.throwIfAborted();
      const recognizedPage = await recognizePage(image, options.language, {
        steps: illustrated ? ILLUSTRATED_PAGE_STEPS : OCR_PREPROCESS_STEPS,
        detectOrientation: illustrated ? (options.detectOrientation === true ? true : false) : options.detectOrientation,
        parallelBands: bandsAllowed,
        signal,
        rescue,
        preferOnnx: switchToOnnx && canSwitchDocument,
        skipOnnxRescue: illustrated,
      });
      if (recognizedPage.onnxDeclined) canSwitchDocument = false;
      if (recognizedPage.tesseractQuality !== undefined) {
        tesseractScores[index] = recognizedPage.tesseractQuality;
        if (!switchToOnnx && canSwitchDocument && shouldSwitchDocumentToOnnx(tesseractScores)) {
          switchToOnnx = true;
        }
      }
      const result = calibrateOcrResult(recognizedPage.result, recognizedPage.enginePath);
      signal.throwIfAborted();
      return { pageNumber: page.pageNumber, result };
    });
  const recognized = canSwitchDocument
    ? [
        ...(await mapWithConcurrency(pages.slice(0, OCR_DOCUMENT_ONNX_SWITCH_PAGES), concurrency, readPage)),
        ...(await mapWithConcurrency(pages.slice(OCR_DOCUMENT_ONNX_SWITCH_PAGES), concurrency, readPage)),
      ]
    : await mapWithConcurrency(pages, concurrency, readPage);
  return new Map(recognized.map((entry) => [entry.pageNumber, entry.result]));
}

/**
 * The native engine's own hOCR or ALTO of a page, for checking the product exports against it. The page is read
 * as submitted (EXIF orientation applied, nothing else prepared), so its boxes are in the pixels of `imageBuffer`.
 * It needs the tesseract command line and the language data; without them the request is an
 * OcrEngineUnavailableError (503), never a markup written by this project and passed off as the engine's.
 */
export async function readEngineMarkup(
  imageBuffer: Buffer,
  language: string | undefined,
  format: OcrEngineMarkupFormat,
  signal?: AbortSignal
): Promise<{ format: OcrEngineMarkupFormat; content: string }> {
  const requested = resolveOcrLanguages(language);
  const data = locateLanguagesData(language || OCR_AUTO_LANGUAGE, requested.traineddata);
  await assertEncodedImageWithinLimit(imageBuffer);
  const cli = findTesseractCli();
  if (!cli) {
    throw new OcrEngineUnavailableError('The engine markup (ocrEngineMarkup) needs the tesseract command line, which is not installed.');
  }
  const asSubmitted = await preprocessOcrImage(imageBuffer, { rescale: false, deskew: false, binarize: false });
  const read = await recognizeWithCli({
    cliPath: cli,
    tessdataDir: data.dir,
    tesseractLang: requested.joined,
    image: asSubmitted.image,
    imageHeight: orientedSize(asSubmitted.geometry)[1],
    textRows: asSubmitted.textRows,
    engineMarkup: format,
    signal,
  });
  if (!read.engineMarkup) throw new OcrEngineUnavailableError('The tesseract command line wrote no markup.');
  return read.engineMarkup;
}

/** A page as the engine read it, with word scores still raw, and the engine path that produced it. */
export interface RecognizedPage {
  result: OcrResult;
  enginePath: OcrEnginePath;
  /**
   * Raw character-weighted confidence (0..1) of Tesseract's reading of this page before any ONNX second reading, `null` when the page
   * held no words, detected text lines or uncovered ruled table (for example a blank scan back), or `undefined` when Tesseract did not
   * read the page.
   */
  tesseractQuality?: number | null;
  /**
   * Tesseract's chosen reading when the ONNX second reading replaced it in `result`, so callers that compare both engines of one
   * page do not run Tesseract again; left out when `result` is Tesseract's own reading.
   */
  tesseractResult?: OcrResult;
  /** True when `preferOnnx` was requested for this page and the ONNX helper was unavailable or failed, so Tesseract read it instead. */
  onnxDeclined?: boolean;
  /** True when the rotation-invariant ONNX text detector confirmed zero text boxes on a full-size page, allowing lazy OSD to exit early. */
  noTextDetected?: boolean;
  /** How the page was prepared for the reading that was kept. */
  preparation?: {
    binarized: boolean;
    unevenBackground: number;
    /** Engine runs the reading took: 1 for a page read whole, more for a page read in bands. */
    bands: number;
    /** Whether the decoded 8-bit grayscale source page was bitonal, when already inspected during preprocessing. */
    sourceBitonal?: boolean;
  };
}

export interface OcrRecognitionOptions {
  /** Page preparation steps; the default is OCR_PREPROCESS_STEPS. */
  steps?: OcrPreprocessSteps;
  /**
   * Which engine reads the page. Left out, a Korean page (`kor`, or `kor+eng`) is read by the ONNX engine in a sandboxed helper
   * (ocr-onnx-helper.ts) and every other page by Tesseract (an English page that Tesseract reads poorly gets a second reading by the
   * ONNX engine unless EASYCONVERT_OCR_ONNX_ENGLISH is off); when the ONNX engine cannot be used the page is read by Tesseract and
   * the result says so (`engineFallback`). `onnx` demands the ONNX engine and fails with OcrEngineUnavailableError without it;
   * `wasm`, `cli` and `neural` are the Tesseract paths (`cli` skips the WebAssembly engine and reads with the native tool; `neural`
   * is the Korean post-corrected Tesseract path) and never use the ONNX engine.
   */
  enginePath?: OcrEnginePath;
  /**
   * Whether to find the page's orientation and script first. Left out it runs when the `osd` data is
   * installed and is skipped, with the skip recorded, when it is not; `true` demands it and fails
   * with OcrEngineUnavailableError (503) when the data or engine is missing; `false` switches it off.
   */
  detectOrientation?: boolean;
  /**
   * Whether a page of plain text lines may be cut into bands that separate engine workers read side by side (see
   * ocr-bands.ts). On unless `false`; tests and measurements switch it off to read the same page whole.
   */
  parallelBands?: boolean;
  /**
   * Stops the page: checked before every stage that costs a reading, and given to the worker pool so that a reading
   * still waiting for a worker is dropped and a running one is interrupted. The signal's reason is thrown.
   */
  signal?: AbortSignal;
  /**
   * The page's gate for a second reading by the ONNX engine (see OcrRescueGate): the reading runs only when the document can afford
   * it and does not count against the page's own time limit. Left out, as for a single image, the reading is not limited.
   */
  rescue?: OcrRescueGate;
  /** Encoded image metadata already verified against input pixel limits by the caller. */
  precheckedHeader?: Metadata;
  /**
   * Read this page with the ONNX recognizer first when `enginePath` is unset, quietly falling back to Tesseract if the helper is
   * unavailable or fails (`recognizeRenderedPdfPages` sets this after earlier pages of an English scan scored below 0.6 in Tesseract).
   */
  preferOnnx?: boolean;
  /** Skip ONNX second-reading rescue (used by fast single-pass illustrated comic OCR; primary ONNX languages remain active). */
  skipOnnxRescue?: boolean;
}

const TESSERACT_CLI_CANDIDATES = ['/usr/bin/tesseract', '/usr/local/bin/tesseract', '/opt/homebrew/bin/tesseract'];

function findTesseractCli(): string | undefined {
  return TESSERACT_CLI_CANDIDATES.find((candidate) => fs.existsSync(candidate));
}

/**
 * Reads the page's orientation and script. A failure is recorded as `unavailable` and the page is
 * recognized as it is, unless detection was demanded, when the failure is raised.
 */
async function detectPageOrientation(
  imageBuffer: Buffer,
  demanded: boolean,
  signal?: AbortSignal
): Promise<{ orientation: OcrOrientation; quarterTurn: OcrQuarterTurn }> {
  const unavailable = { orientation: { status: 'unavailable', rotationApplied: 0 } as OcrOrientation, quarterTurn: 0 as OcrQuarterTurn };
  const data = locateLanguageData(OSD_LANGUAGE);
  if (!data) {
    if (demanded) {
      throw new OcrEngineUnavailableError(
        `Orientation detection needs the '${OSD_LANGUAGE}' OCR data (${OSD_LANGUAGE}.traineddata), which is not available locally.`
      );
    }
    return unavailable;
  }
  try {
    const reading = await readOrientation(imageBuffer, { tessdataDir: data.dir, gzip: data.gzip, cliPath: findTesseractCli() }, signal);
    return decideOrientation(reading);
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (demanded) throw err;
    return unavailable;
  }
}

interface AttemptOnnxPlan {
  primary: OnnxRecognizer | null;
  switchedEnglish: boolean;
  second: OnnxRecognizer | null;
  /** True when `second` is a single-line-only rescue (e.g. `jpn` handwriting crop) that must not fire on multi-line printed banners. */
  secondSingleLineOnly: boolean;
}

function isWideSingleLineHeader(header: Metadata, quarterTurn: OcrQuarterTurn): boolean {
  const rawW = header.width ?? 0;
  const rawH = header.height ?? 0;
  if (rawW <= 0 || rawH <= 0) return false;
  const exifSwapped = header.orientation !== undefined && header.orientation >= 5;
  const turnSwapped = quarterTurn === 90 || quarterTurn === 270;
  const swapped = exifSwapped !== turnSwapped;
  const w = swapped ? rawH : rawW;
  const h = swapped ? rawW : rawH;
  return h <= ONNX_WHOLE_STRIP_RESCUE_MAX_HEIGHT_PX && w >= h * ONNX_WHOLE_STRIP_RESCUE_MIN_ASPECT;
}

function resolveAttemptOnnxPlan(
  tesseractLang: string,
  enginePath: OcrEnginePath | undefined,
  preferOnnx: boolean | undefined,
  failedRecognizers: ReadonlySet<OnnxRecognizer>,
  options?: { isWideSingleLine?: boolean; skipOnnxRescue?: boolean }
): AttemptOnnxPlan {
  const langs = tesseractLang.split('+').filter(Boolean);
  const primaryCandidate = onnxPrimaryRecognizer(langs);
  const baseSecond = onnxSecondReadingRecognizer(langs);
  const singleLineSecond =
    baseSecond === null && options?.isWideSingleLine === true
      ? onnxSingleLineSecondReadingRecognizer(langs)
      : null;
  const secondCandidate = baseSecond ?? singleLineSecond;
  const secondAvailable =
    secondCandidate !== null &&
    !failedRecognizers.has(secondCandidate) &&
    (secondCandidate === 'eng' || onnxOcrUnavailableReason(undefined, secondCandidate) === null);
  const switchedEnglish =
    enginePath === undefined &&
    preferOnnx === true &&
    baseSecond !== null &&
    secondAvailable &&
    onnxEnglishSecondReadingOn();
  const second =
    enginePath === undefined &&
    options?.skipOnnxRescue !== true &&
    secondAvailable &&
    onnxEnglishSecondReadingOn()
      ? secondCandidate
      : null;

  let primary: OnnxRecognizer | null = null;
  if (enginePath === 'onnx') {
    primary = primaryCandidate ?? secondCandidate ?? 'kor';
  } else if (switchedEnglish) {
    primary = secondCandidate;
  } else if (enginePath === undefined && primaryCandidate !== null) {
    // Korean always enters the ONNX path (recording fallback if unavailable); optional script models run when installed.
    if (primaryCandidate === 'kor' || onnxOcrUnavailableReason(undefined, primaryCandidate) === null) {
      primary = primaryCandidate;
    }
  }
  if (primary !== null && failedRecognizers.has(primary)) {
    primary = null;
  }
  return { primary, switchedEnglish, second, secondSingleLineOnly: second !== null && singleLineSecond !== null };
}

function resolveScriptSwitch(
  requested: { auto: boolean },
  requestedLanguage: string,
  orientation: OcrOrientation
): { switchTo: string | null; scriptData: LanguageData | undefined } {
  const scriptLanguage = requested.auto ? languageForScript(orientation) : null;
  if (scriptLanguage === null || scriptLanguage === requestedLanguage) {
    return { switchTo: null, scriptData: undefined };
  }
  const scriptData = locateLanguageData(scriptLanguage);
  if (scriptData) return { switchTo: scriptLanguage, scriptData };
  const onnxRec = onnxPrimaryRecognizer([scriptLanguage]);
  if (onnxRec !== null && onnxOcrUnavailableReason(undefined, onnxRec) === null) {
    return { switchTo: scriptLanguage, scriptData: undefined };
  }
  return { switchTo: null, scriptData: undefined };
}

const SIDEWAYS_LINE_MIN_ANGLE_DEGREES = 45;
const UPSIDE_DOWN_LINE_MIN_ANGLE_DEGREES = 135;
const SIDEWAYS_PAGE_MIN_LINE_SHARE = 0.5;
const SIDEWAYS_PAGE_MIN_LINES = 2;
const KOREAN_VERTICAL_BOX_ASPECT_RATIO = 1.3;
const KOREAN_VERTICAL_FALLBACK_MAX_QUALITY = 0.7;

/**
 * True when an ONNX Korean reading produced mostly tall vertical boxes (`height > 1.3 * width`) with poor
 * confidence (`< 0.70`), indicating an upright vertical-Korean (tategaki) page rather than normal horizontal text.
 */
export function isLowQualityVerticalKoreanOnnx(page: RecognizedPage, tesseractLang: string): boolean {
  if (page.enginePath !== 'onnx') return false;
  const langs = tesseractLang.split('+').filter(Boolean);
  if (!koreanOnnxLanguages(langs)) return false;
  if (readingQuality(page.result) >= KOREAN_VERTICAL_FALLBACK_MAX_QUALITY) return false;
  const blocks = page.result.lineBlocks ?? [];
  if (blocks.length < SIDEWAYS_PAGE_MIN_LINES) return false;
  let verticalCount = 0;
  for (const block of blocks) {
    if (block.bbox.height > block.bbox.width * KOREAN_VERTICAL_BOX_ASPECT_RATIO) verticalCount++;
  }
  return verticalCount / blocks.length >= SIDEWAYS_PAGE_MIN_LINE_SHARE;
}

async function tryKoreanVerticalFallback(params: {
  first: RecognizedPage;
  requestedLanguage: string;
  osdQuarterTurn: OcrQuarterTurn;
  currentBest: RecognizedPage;
  signal: AbortSignal | undefined;
  attempt: (quarterTurn: OcrQuarterTurn, tesseractLang: string, languageData: () => LanguageData) => Promise<RecognizedPage>;
}): Promise<RecognizedPage | null> {
  const { first, requestedLanguage, osdQuarterTurn, currentBest, signal, attempt } = params;
  if (osdQuarterTurn !== 0 || !isLowQualityVerticalKoreanOnnx(first, requestedLanguage)) return null;
  if (readingQuality(currentBest.result) >= KOREAN_VERTICAL_FALLBACK_MAX_QUALITY) return null;
  const korVertData = locateLanguageData('kor_vert');
  if (!korVertData) return null;
  signal?.throwIfAborted();
  try {
    const vertical = await attempt(0, 'kor_vert', () => korVertData);
    return readingQuality(vertical.result) > readingQuality(currentBest.result) ? vertical : null;
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (signal?.aborted) throw err;
    return null;
  }
}

/**
 * True when a non-vertical language reading consists mostly of sideways-rotated line blocks
 * (for example, ONNX vertical crop rotation reading a 90-degree scanned page column-by-column in reverse order).
 */
export function isPredominantlySideways(result: OcrResult, tesseractLang: string): boolean {
  if (tesseractLang.split('+').some((lang) => lang.endsWith('_vert'))) return false;
  const blocks = result.lineBlocks ?? [];
  if (blocks.length < SIDEWAYS_PAGE_MIN_LINES) return false;
  let sidewaysCount = 0;
  for (const block of blocks) {
    if (typeof block.angleDegrees === 'number' && Math.abs(block.angleDegrees) >= SIDEWAYS_LINE_MIN_ANGLE_DEGREES) {
      sidewaysCount++;
    }
  }
  return sidewaysCount / blocks.length >= SIDEWAYS_PAGE_MIN_LINE_SHARE;
}

function lineAngleToQuarterTurn(angleDegrees: number | undefined): OcrQuarterTurn {
  if (typeof angleDegrees !== 'number' || !Number.isFinite(angleDegrees)) return 0;
  if (Math.abs(angleDegrees) < SIDEWAYS_LINE_MIN_ANGLE_DEGREES) return 0;
  if (angleDegrees >= UPSIDE_DOWN_LINE_MIN_ANGLE_DEGREES || angleDegrees <= -UPSIDE_DOWN_LINE_MIN_ANGLE_DEGREES) {
    return 180;
  }
  return angleDegrees > 0 ? 270 : 90;
}

/**
 * Infers the dominant clockwise quarter turn (90, 180, or 270) needed to bring a predominantly
 * rotated OCR result upright from its line block angles, or `null` when lines are upright,
 * belong to a vertical script (`*_vert`), or do not agree on a dominant rotated quadrant.
 */
export function inferDominantQuarterTurn(
  result: OcrResult,
  tesseractLang: string
): Exclude<OcrQuarterTurn, 0> | null {
  if (tesseractLang.split('+').some((lang) => lang.endsWith('_vert'))) return null;
  const blocks = result.lineBlocks ?? [];
  if (blocks.length < SIDEWAYS_PAGE_MIN_LINES) return null;
  let votes90 = 0;
  let votes180 = 0;
  let votes270 = 0;
  for (const block of blocks) {
    const turn = lineAngleToQuarterTurn(block.angleDegrees);
    if (turn === 90) votes90++;
    else if (turn === 180) votes180++;
    else if (turn === 270) votes270++;
  }
  const threshold = blocks.length * SIDEWAYS_PAGE_MIN_LINE_SHARE;
  if (votes180 >= threshold && votes180 > votes90 && votes180 > votes270) return 180;
  if (votes90 >= threshold && votes90 > votes180 && votes90 > votes270) return 90;
  if (votes270 >= threshold && votes270 > votes180 && votes270 > votes90) return 270;
  return null;
}

/**
 * Recognizes one page and returns the engine's raw scores. `performOcr` calibrates them, and the
 * calibration tables are fitted on this output, so it is exported.
 */
export async function recognizePage(
  imageBuffer: Buffer,
  language: string = 'auto',
  options: OcrRecognitionOptions = {}
): Promise<RecognizedPage> {
  const { steps = OCR_PREPROCESS_STEPS, enginePath, detectOrientation, parallelBands, signal, rescue, precheckedHeader, preferOnnx, skipOnnxRescue } = options;
  const requested = resolveOcrLanguages(language);
  const requestedLanguage = requested.joined;
  // The Tesseract data is looked for when Tesseract reads the page: a page the ONNX engine reads needs none of it.
  let located: LanguageData | undefined;
  const requestedData = (): LanguageData => (located ??= locateLanguagesData(language || OCR_AUTO_LANGUAGE, requested.traineddata));

  const checkedHeader = precheckedHeader ?? (await assertEncodedImageWithinLimit(imageBuffer));
  if (detectOrientation === true) assertOrientationDetectable();
  // What the page declares about its size, for the searchable PDF; undeclared is recorded as assumed.
  const imageDpi = resolveImageDpi(imageBuffer);
  let onnxFallback: OcrEngineFallback | undefined;
  let onnxDeclined = false;
  const failedRecognizers = new Set<OnnxRecognizer>();
  const fallbackOf = (tesseract: OcrEngineFallback | undefined): { engineFallback?: OcrEngineFallback } => {
    const chained = chainEngineFallbacks(onnxFallback, tesseract);
    return chained ? { engineFallback: chained } : {};
  };
  const finish = (page: RecognizedPage, orientation: OcrOrientation): RecognizedPage => {
    // The ONNX reading is kept as the recognizer wrote it: the post-correction is for the Tesseract Korean output.
    const corrected = includesKoreanLanguage(page.result.language) && page.enginePath !== 'onnx'
      ? postCorrectKoreanOcrResult(page.result)
      : page.result;
    return {
      ...page,
      result: { ...corrected, orientation, imageDpi, ...fallbackOf(page.result.engineFallback) },
      ...(onnxDeclined ? { onnxDeclined: true } : {}),
    };
  };

  const attempt = async (quarterTurn: OcrQuarterTurn, tesseractLang: string, languageData: () => LanguageData): Promise<RecognizedPage> => {
    const plan = resolveAttemptOnnxPlan(tesseractLang, enginePath, preferOnnx, failedRecognizers, {
      isWideSingleLine: isWideSingleLineHeader(checkedHeader, quarterTurn),
      skipOnnxRescue,
    });
    if (plan.primary !== null) {
      try {
        const read = await recognizeOnnxAttempt(imageBuffer, tesseractLang, plan.primary, quarterTurn, signal, checkedHeader);
        // A label or a cropped line in which the engine found no text (a bitmap font, a few pixels of text) is read by Tesseract, which has
        // a mode for it; a blank page of any other size is left empty.
        const emptyCrop = (read.result.lineBlocks ?? []).length === 0 && (read.result.imageHeight ?? Infinity) <= OCR_SMALL_CROP_MAX_HEIGHT_PX;
        if (!emptyCrop || enginePath === 'onnx') return read;
      } catch (err) {
        rethrowSandboxUnavailable(err);
        if (enginePath === 'onnx' || signal?.aborted || !(err instanceof OnnxOcrUnavailableError || err instanceof OnnxOcrFailedError)) throw err;
        // The page is still read by Tesseract; a document switch records no fallback and skips a redundant second reading on the same page.
        failedRecognizers.add(plan.primary);
        if (plan.switchedEnglish) {
          onnxDeclined = true;
        } else {
          onnxFallback = { from: 'onnx', to: 'wasm', reason: `onnx-${err.reason}` };
        }
        sayOnnxFallbackOnce(err);
      }
    }
    const secondRecognizer = plan.second;
    const onnxSecondReading =
      secondRecognizer !== null && !onnxDeclined
        ? async (knownHasInk?: boolean): Promise<RecognizedPage | null> => {
            // A page without ink (a blank page) holds no text for the detector either: starting the engine would only cost its load.
            // Reuse `knownHasInk` when preprocessing already inspected the decoded pixels, avoiding a redundant full-page PNG decode.
            const read = async (): Promise<RecognizedPage | null> => {
              const marked = knownHasInk !== undefined ? knownHasInk : await imageHasInk(imageBuffer);
              return marked
                ? recognizeOnnxAttempt(imageBuffer, tesseractLang, secondRecognizer, quarterTurn, signal, checkedHeader)
                : null;
            };
            return rescue ? rescue.run(read) : read();
          }
        : undefined;
    return recognizeAttempt({
      imageBuffer,
      steps,
      quarterTurn,
      tesseractLang,
      languageData: languageData(),
      enginePath: enginePath === 'onnx' ? undefined : enginePath,
      language,
      parallelBands,
      onnxSecondReading,
      onnxSecondSingleLineOnly: plan.secondSingleLineOnly,
      signal,
      precheckedHeader: checkedHeader,
    });
  };

  // Explicit orientation detection runs upfront so 90/270-degree scans are rotated before recognition even if Tesseract reads sideways text.
  if (detectOrientation === true) {
    return recognizeWithExplicitOrientation({
      imageBuffer,
      requested,
      requestedLanguage,
      requestedData,
      signal,
      attempt,
      finish,
    });
  }

  const first = await attempt(0, requestedLanguage, requestedData);
  if (detectOrientation === false) return finish(first, { status: 'disabled', rotationApplied: 0 });
  // When the rotation-invariant ONNX detector confirmed zero text boxes on a full-size page, skip lazy OSD to avoid wasted passes on non-text images.
  if (first.noTextDetected === true || (first.enginePath === 'onnx' && isConfirmedEmptyOnnxReading(first))) {
    return finish(first, { status: 'too-little-text', rotationApplied: 0 });
  }
  const sideways = isPredominantlySideways(first.result, requestedLanguage);
  if (!sideways && !looksMisread(first.result)) return finish(first, { status: 'not-needed', rotationApplied: 0 });

  // The page reads badly or mostly sideways, so it may be sideways, upside down or in another script: look at it. The
  // engine's turn is kept only when reading again scores better (or restores upright page order on a sideways scan), so a
  // doubtful reading costs time and never a page that was read correctly.
  return tryOrientationRetry({
    imageBuffer,
    requested,
    requestedLanguage,
    requestedData,
    detectOrientation,
    sideways,
    signal,
    first,
    attempt,
    finish,
  });
}

async function recognizeWithExplicitOrientation(params: {
  imageBuffer: Buffer;
  requested: { auto: boolean };
  requestedLanguage: string;
  requestedData: () => LanguageData;
  signal: AbortSignal | undefined;
  attempt: (quarterTurn: OcrQuarterTurn, tesseractLang: string, languageData: () => LanguageData) => Promise<RecognizedPage>;
  finish: (page: RecognizedPage, orientation: OcrOrientation) => RecognizedPage;
}): Promise<RecognizedPage> {
  const { imageBuffer, requested, requestedLanguage, requestedData, signal, attempt, finish } = params;
  signal?.throwIfAborted();
  const detection = await detectPageOrientation(imageBuffer, true, signal);
  signal?.throwIfAborted();
  const { switchTo, scriptData } = resolveScriptSwitch(requested, requestedLanguage, detection.orientation);
  const targetLang = switchTo ?? requestedLanguage;
  const targetData = switchTo === null ? requestedData : () => scriptData ?? locateLanguagesData(switchTo, [switchTo]);
  const read = await attempt(detection.quarterTurn, targetLang, targetData);
  const baseOrientation: OcrOrientation =
    switchTo === null ? detection.orientation : { ...detection.orientation, languageFromScript: switchTo };
  let bestRead = read;
  let bestOrientation = baseOrientation;
  if (detection.quarterTurn === 0 && isPredominantlySideways(read.result, targetLang)) {
    const inferredTurn = inferDominantQuarterTurn(read.result, targetLang);
    if (inferredTurn !== null) {
      signal?.throwIfAborted();
      const retried = await attempt(inferredTurn, targetLang, targetData);
      if (readingQuality(retried.result) >= readingQuality(read.result) - OSD_MIN_QUALITY_GAIN) {
        bestRead = retried;
        bestOrientation = {
          ...baseOrientation,
          status: 'applied',
          rotationApplied: inferredTurn,
          suggestedRotation: baseOrientation.suggestedRotation ?? inferredTurn,
        };
      }
    }
  }
  const verticalFallback = await tryKoreanVerticalFallback({
    first: read,
    requestedLanguage: targetLang,
    osdQuarterTurn: detection.quarterTurn,
    currentBest: bestRead,
    signal,
    attempt,
  });
  if (verticalFallback) return finish(verticalFallback, baseOrientation);
  return finish(bestRead, bestOrientation);
}

async function tryOrientationRetry(params: {
  imageBuffer: Buffer;
  requested: { auto: boolean };
  requestedLanguage: string;
  requestedData: () => LanguageData;
  detectOrientation: boolean | undefined;
  sideways: boolean;
  signal: AbortSignal | undefined;
  first: RecognizedPage;
  attempt: (quarterTurn: OcrQuarterTurn, tesseractLang: string, languageData: () => LanguageData) => Promise<RecognizedPage>;
  finish: (page: RecognizedPage, orientation: OcrOrientation) => RecognizedPage;
}): Promise<RecognizedPage> {
  const { imageBuffer, requested, requestedLanguage, requestedData, detectOrientation, sideways, signal, first, attempt, finish } = params;
  signal?.throwIfAborted();
  const detection = await detectPageOrientation(imageBuffer, detectOrientation === true, signal);
  signal?.throwIfAborted();
  const { switchTo, scriptData } = resolveScriptSwitch(requested, requestedLanguage, detection.orientation);
  let effectiveTurn: OcrQuarterTurn = detection.quarterTurn;
  if (effectiveTurn === 0 && sideways && detection.orientation.status !== 'unavailable') {
    effectiveTurn = inferDominantQuarterTurn(first.result, requestedLanguage) ?? 0;
  }
  if (effectiveTurn === 0 && switchTo === null) {
    const verticalFallback = await tryKoreanVerticalFallback({
      first,
      requestedLanguage,
      osdQuarterTurn: detection.quarterTurn,
      currentBest: first,
      signal,
      attempt,
    });
    return finish(verticalFallback ?? first, detection.orientation);
  }
  let second: RecognizedPage;
  try {
    second = await attempt(
      effectiveTurn,
      switchTo ?? requestedLanguage,
      switchTo === null ? requestedData : () => scriptData ?? locateLanguagesData(switchTo, [switchTo])
    );
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (detectOrientation === true || signal?.aborted) throw err;
    return finish(first, { ...detection.orientation, status: 'unavailable', rotationApplied: 0 });
  }
  const uprightQuality = readingQuality(second.result);
  const firstQuality = readingQuality(first.result);
  const sidewaysTurnRestored =
    sideways &&
    effectiveTurn !== 0 &&
    uprightQuality >= firstQuality - OSD_MIN_QUALITY_GAIN;
  const keepSecond = uprightQuality >= firstQuality + OSD_MIN_QUALITY_GAIN || sidewaysTurnRestored;
  const currentBest = keepSecond ? second : first;
  const verticalFallback = await tryKoreanVerticalFallback({
    first,
    requestedLanguage,
    osdQuarterTurn: detection.quarterTurn,
    currentBest,
    signal,
    attempt,
  });
  if (verticalFallback) return finish(verticalFallback, detection.orientation);
  if (keepSecond) {
    const appliedOrientation: OcrOrientation =
      effectiveTurn !== 0 && detection.quarterTurn === 0
        ? {
            ...detection.orientation,
            status: 'applied',
            rotationApplied: effectiveTurn,
            suggestedRotation: detection.orientation.suggestedRotation ?? effectiveTurn,
          }
        : detection.orientation;
    return finish(second, switchTo === null ? appliedOrientation : { ...appliedOrientation, languageFromScript: switchTo });
  }
  return finish(first, { ...detection.orientation, status: 'not-better', rotationApplied: 0 });
}

interface LanguageData {
  dir: string;
  gzip: boolean;
}

/** Reads the page with the ONNX engine in its helper process, as submitted (EXIF turn applied, then `quarterTurn`). */
async function recognizeOnnxAttempt(
  imageBuffer: Buffer,
  language: string,
  recognizer: OnnxRecognizer,
  quarterTurn: OcrQuarterTurn,
  signal?: AbortSignal,
  precheckedHeader?: Metadata
): Promise<RecognizedPage> {
  const result = await recognizePageWithOnnxHelper(imageBuffer, {
    language,
    recognizer,
    quarterTurn,
    recoverSpaces: onnxRecognizerRecoverSpaces(recognizer),
    detectorMaxSide: ONNX_PRODUCT_DETECTOR_MAX_SIDE,
    precheckedHeader,
    signal,
  });
  return { result, enginePath: 'onnx' };
}

/** True when the rotation-invariant ONNX detector found zero text boxes on a full-size page (not a small crop). */
function isConfirmedEmptyOnnxReading(page: RecognizedPage | null): boolean {
  return (
    page !== null &&
    (page.result.lineBlocks ?? []).length === 0 &&
    (page.result.imageHeight ?? Infinity) > OCR_SMALL_CROP_MAX_HEIGHT_PX
  );
}

/** How well a page was read, 0..1: the mean raw word score weighted by characters; 0 when no word was read. */
function readingQuality(result: OcrResult): number {
  return characterWeightedConfidence(result.lineBlocks ?? []) ?? 0;
}

/**
 * Whether a page image holds any mark: some channel spans more than OCR_BLANK_IMAGE_MAX_SPREAD between its darkest and lightest pixel.
 * A blank scan or an empty rendered page is one flat colour with a little noise.
 */
export async function imageHasInk(image: Buffer): Promise<boolean> {
  const { channels } = await sharp(image).stats();
  return channels.some((channel) => channel.max - channel.min > OCR_BLANK_IMAGE_MAX_SPREAD);
}

/** Whether a first reading is poor enough that the page may be turned or in another script. */
export function looksMisread(result: OcrResult): boolean {
  if (readingQuality(result) < OSD_SUSPECT_QUALITY) return true;
  return includesKoreanLanguage(result.language) && assessKoreanLayoutCoherence(result).fragmented;
}

/** Detection demanded for every page needs its data now, not after the first page was read. */
function assertOrientationDetectable(): void {
  if (!locateLanguageData(OSD_LANGUAGE)) {
    throw new OcrEngineUnavailableError(
      `Orientation detection needs the '${OSD_LANGUAGE}' OCR data (${OSD_LANGUAGE}.traineddata), which is not available locally.`
    );
  }
}

interface RecognitionAttempt {
  imageBuffer: Buffer;
  steps: OcrPreprocessSteps;
  /** Clockwise turn given to the page before it is prepared. */
  quarterTurn: OcrQuarterTurn;
  tesseractLang: string;
  languageData: LanguageData;
  enginePath?: OcrEnginePath;
  /** The language as the request named it, for messages. */
  language: string;
  parallelBands?: boolean;
  /** Reads the page with the ONNX engine, for the second reading of a page that Tesseract read poorly; absent when the request has none. */
  onnxSecondReading?: (knownHasInk?: boolean) => Promise<RecognizedPage | null>;
  /** When true, `onnxSecondReading` only fires on sparse single-line crops (not multi-line printed low-DPI banners such as `ja_b__dpi72`). */
  onnxSecondSingleLineOnly?: boolean;
  signal?: AbortSignal;
  precheckedHeader?: Metadata;
}

/**
 * Reads the page prepared with rescaling and levelling only, and looks for a better preparation only when that
 * reading calls for it: the page is unevenly lit (one threshold cannot separate its ink from its paper
 * everywhere, and the recognizer reads confident words from the lit part and nothing from the rest) or the
 * reading is poor. The alternatives are the page as submitted (enlarging blurred, noisy text can cost more than
 * it gains) and the page binarized (a hard threshold can destroy small or blurred strokes). An alternative is
 * kept only when it recognizes at least as much confident text as the reading so far, so a good page is never
 * read twice and a page that an alternative would only damage keeps its first reading.
 */
function tesseractPageQuality(entry: {
  page: RecognizedPage;
  prepared: OcrPreprocessResult;
  uncoveredRuledTable: boolean;
}): number | null {
  const hasContent =
    entry.page.result.wordCount > 0 || entry.prepared.lineHeightPx !== null || entry.uncoveredRuledTable;
  return hasContent ? readingQuality(entry.page.result) : null;
}

const SINGLE_LINE_RESCUE_MAX_TESS_CHARS = 12;
const SINGLE_LINE_RESCUE_MIN_LINE_HEIGHT_SHARE = 0.25;

function allowsSingleLineOnlyRescue(entry: { page: RecognizedPage; prepared: OcrPreprocessResult }): boolean {
  const compactChars = entry.page.result.text.replace(/\s+/g, '').length;
  if (compactChars > SINGLE_LINE_RESCUE_MAX_TESS_CHARS) return false;
  const lineH = entry.prepared.lineHeightPx;
  const sourceH = entry.prepared.geometry.sourceHeight;
  if (lineH !== null && sourceH > 0 && lineH < sourceH * SINGLE_LINE_RESCUE_MIN_LINE_HEIGHT_SHARE) {
    return false;
  }
  return true;
}

async function recognizeAttempt(attempt: RecognitionAttempt): Promise<RecognizedPage> {
  const { steps, signal } = attempt;
  const koreanNeural =
    includesKoreanLanguage(attempt.tesseractLang) &&
    (attempt.enginePath === 'neural' || attempt.enginePath === undefined);
  const plain = await readPreparedPage(attempt, { ...steps, binarize: false });
  const koreanAlternativeNeeded =
    koreanNeural &&
    shouldEvaluateKoreanNeuralAlternative(
      plain.page.result,
      plain.page.enginePath,
      plain.prepared.geometry.outputWidth
    );
  const qualityTrigger = koreanNeural ? KOREAN_ALTERNATIVE_TRIGGER_QUALITY : OCR_ALTERNATIVE_TRIGGER_QUALITY;
  const needed =
    koreanAlternativeNeeded ||
    plain.prepared.unevenBackground >= OCR_UNEVEN_BACKGROUND_RATIO ||
    readingQuality(plain.page.result) < qualityTrigger;
  if (!needed) {
    const tesseractQuality = tesseractPageQuality(plain);
    if (attempt.onnxSecondReading && plain.uncoveredRuledTable) {
      const onnxPage = await readSecondTimeWithOnnx(() => attempt.onnxSecondReading!(plain.prepared.hasInk), plain.page, signal);
      if (onnxPage) return { ...onnxPage, tesseractQuality, tesseractResult: plain.page.result };
    }
    return { ...plain.page, tesseractQuality };
  }
  // When plain Tesseract (PSM 3 + PSM 6) found zero words on a full-size page and ONNX is available, probe the
  // rotation-invariant detector before running expensive binarized alternatives so pure photo/graphic pages exit fast.
  let cachedOnnx: RecognizedPage | null = null;
  let onnxProbed = false;
  if (plain.page.result.wordCount === 0 && attempt.onnxSecondReading) {
    cachedOnnx = await probeOnnxSecondReading(() => attempt.onnxSecondReading!(plain.prepared.hasInk), signal);
    onnxProbed = true;
    if (isConfirmedEmptyOnnxReading(cachedOnnx)) {
      return { ...plain.page, tesseractQuality: tesseractPageQuality(plain), noTextDetected: true };
    }
  }
  const alternatives: OcrPreprocessSteps[] = [];
  if (plain.prepared.applied.rescale) alternatives.push({ ...steps, rescale: false, binarize: false });
  if (steps.binarize && plain.prepared.binarizable && plain.prepared.sourceBitonal !== true) alternatives.push(steps);
  let best = plain;
  const scorePage = (entry: { page: RecognizedPage; prepared: OcrPreprocessResult }): number =>
    koreanNeural
      ? scoreKoreanNeuralCandidate(
          entry.page.result,
          entry.page.enginePath,
          entry.prepared.geometry.outputWidth
        )
      : readingEvidence(entry.page.result);
  let bestEvidence = scorePage(plain);
  for (const alternative of alternatives) {
    signal?.throwIfAborted();
    const candidate = await readPreparedPage(attempt, alternative);
    const evidence = scorePage(candidate);
    const better = koreanNeural
      ? evidence >= bestEvidence * OCR_ALTERNATIVE_MIN_EVIDENCE_GAIN
      : isBetterAlternativeCandidate(
          evidence,
          bestEvidence,
          candidate.page.result.confidence,
          best.page.result.confidence
        );
    if (better) {
      best = candidate;
      bestEvidence = evidence;
    }
  }
  const tesseractQuality = tesseractPageQuality(best);
  // What Tesseract's two preparations could not repair (a page of noise, handwriting, or a table it cannot segment) is read by the ONNX engine.
  const allowRescue =
    attempt.onnxSecondReading !== undefined &&
    (attempt.onnxSecondSingleLineOnly !== true || allowsSingleLineOnlyRescue(best));
  if (
    allowRescue &&
    (readingQuality(best.page.result) < OCR_ONNX_RESCUE_QUALITY || best.uncoveredRuledTable)
  ) {
    const onnxPage = onnxProbed
      ? selectBetterOnnxReading(cachedOnnx, best.page)
      : await readSecondTimeWithOnnx(() => attempt.onnxSecondReading!(best.prepared.hasInk), best.page, signal);
    if (onnxPage) return { ...onnxPage, tesseractQuality, tesseractResult: best.page.result };
  }
  return { ...best.page, tesseractQuality };
}

const SCRIPT_LETTER_OR_DIGIT_CHAR = /[\p{L}\p{N}]/u;
const NOISE_PUNCTUATION_CHAR = /[|~^_`\\]/;
const STANDARD_PUNCTUATION_WEIGHT = 0.5;
const ONNX_RESCUE_QUALITY_SUPERIORITY_MARGIN = 0.15;
const ONNX_RESCUE_MIN_ALPHA_EVIDENCE = 1;

/**
 * Character-evidence score weighted by script letters and digits (discounting isolated OCR noise
 * punctuation `|~^_`\\` to 0 and ordinary punctuation to 0.5) so Tesseract cursive gibberish cannot
 * outscore clean PP-OCRv5 alphanumeric readings (policy decision 649).
 */
export function alphanumericReadingEvidence(result: OcrResult): number {
  const blocks = result.lineBlocks ?? [];
  const fallbackConf = result.confidence ?? 0;
  let evidence = 0;
  for (const block of blocks) {
    for (const word of block.words) {
      const conf = word.confidence ?? fallbackConf;
      if (!(conf > 0)) continue;
      let weight = 0;
      for (const ch of word.text) {
        if (SCRIPT_LETTER_OR_DIGIT_CHAR.test(ch)) weight += 1;
        else if (!NOISE_PUNCTUATION_CHAR.test(ch) && ch.trim() !== '') weight += STANDARD_PUNCTUATION_WEIGHT;
      }
      evidence += conf * weight;
    }
  }
  return evidence;
}

function isSidewaysOnnxResult(result: OcrResult): boolean {
  const blocks = result.lineBlocks ?? [];
  if (blocks.length === 0) return false;
  let sideways = 0;
  for (const block of blocks) {
    if (typeof block.angleDegrees === 'number' && Math.abs(block.angleDegrees) >= SIDEWAYS_LINE_MIN_ANGLE_DEGREES) {
      sideways++;
    }
  }
  return sideways / blocks.length >= SIDEWAYS_PAGE_MIN_LINE_SHARE;
}

/**
 * Chooses between an ONNX rescue reading and Tesseract's reading using alphanumeric-weighted evidence
 * plus a confidence-superiority tie-break when Tesseract fell below `OCR_ONNX_RESCUE_QUALITY` and ONNX
 * delivers a substantially higher-confidence upright reading (`>= tessQuality + 0.15 && >= 0.75`).
 */
export function selectBetterOnnxReading(onnx: RecognizedPage | null, tesseract: RecognizedPage): RecognizedPage | null {
  if (onnx === null) return null;
  const onnxEvidence = alphanumericReadingEvidence(onnx.result);
  const tessEvidence = alphanumericReadingEvidence(tesseract.result);
  if (onnxEvidence >= tessEvidence * OCR_ALTERNATIVE_MIN_EVIDENCE_GAIN && (onnxEvidence > 0 || tessEvidence === 0)) {
    return onnxEvidence > 0 || readingEvidence(onnx.result) >= readingEvidence(tesseract.result) * OCR_ALTERNATIVE_MIN_EVIDENCE_GAIN
      ? onnx
      : null;
  }
  const tessQuality = readingQuality(tesseract.result);
  const onnxQuality = readingQuality(onnx.result);
  if (
    !isSidewaysOnnxResult(onnx.result) &&
    tessQuality < OCR_ONNX_RESCUE_QUALITY &&
    onnxQuality >= OCR_ONNX_RESCUE_QUALITY &&
    onnxQuality >= tessQuality + ONNX_RESCUE_QUALITY_SUPERIORITY_MARGIN &&
    onnxEvidence >= ONNX_RESCUE_MIN_ALPHA_EVIDENCE
  ) {
    return onnx;
  }
  return null;
}

async function probeOnnxSecondReading(read: () => Promise<RecognizedPage | null>, signal?: AbortSignal): Promise<RecognizedPage | null> {
  signal?.throwIfAborted();
  try {
    return await read();
  } catch (err) {
    rethrowSandboxUnavailable(err);
    // The second reading is an extra: whatever the engine could not do (it is not installed, the helper was lost, its queue is full), the
    // Tesseract reading stands. A job that was aborted and an error that is not the engine's still end the page.
    if (signal?.aborted || !(err instanceof OcrEngineUnavailableError)) throw err;
    if (err instanceof OnnxOcrUnavailableError || err instanceof OnnxOcrFailedError) sayOnnxFallbackOnce(err);
    return null;
  }
}

/**
 * The ONNX reading of a page that Tesseract read poorly, or null when it is not better or the engine cannot be used. The ONNX engine reads
 * noisy pages, tables and low-resolution scans that Tesseract reads badly, and its reading is kept only when it recognizes at least as much
 * confident text as Tesseract's.
 */
async function readSecondTimeWithOnnx(read: () => Promise<RecognizedPage | null>, tesseract: RecognizedPage, signal?: AbortSignal): Promise<RecognizedPage | null> {
  return selectBetterOnnxReading(await probeOnnxSecondReading(read, signal), tesseract);
}

/** Near-tied character evidence ratio below which a candidate cannot win on word-confidence tie-break. */
const OCR_ALTERNATIVE_TIE_EVIDENCE_RATIO = 0.98;
/** Minimum relative mean word-confidence gain required to break a near-tied character-evidence score. */
const OCR_ALTERNATIVE_TIE_MIN_CONF_GAIN = 1.15;

function isBetterAlternativeCandidate(
  candidateEvidence: number,
  bestEvidence: number,
  candidateConfidence: number | null,
  bestConfidence: number | null
): boolean {
  if (candidateEvidence >= bestEvidence * OCR_ALTERNATIVE_MIN_EVIDENCE_GAIN) return true;
  if (
    bestEvidence > 0 &&
    candidateEvidence >= bestEvidence * OCR_ALTERNATIVE_TIE_EVIDENCE_RATIO &&
    candidateConfidence !== null &&
    bestConfidence !== null &&
    bestConfidence > 0 &&
    candidateConfidence >= bestConfidence * OCR_ALTERNATIVE_TIE_MIN_CONF_GAIN
  ) {
    return true;
  }
  return false;
}

/** How much of a page was read, and how well: confident characters recognized (see confidenceWeightedCharacters). */
function readingEvidence(result: OcrResult): number {
  return result.unmergedEvidence ?? confidenceWeightedCharacters(result.lineBlocks ?? []);
}

/**
 * Tags bordered-table `lineBlocks` with grid cell coordinates from `ocrInput` (`hRules`/`vRules`) and sorts them
 * row-by-row via `sortLineBlocksTopological` -> `sortTableBlocksReadingOrder` (policy decision 647).
 */
function applyRuledTableReadingOrder(ocrInput: Uint8Array, result: OcrResult): OcrResult {
  const blocks = result.lineBlocks ?? [];
  if (blocks.length < 2) return result;
  const { lineBlocks: tagged, taggedCount } = tagRuledTableCells(ocrInput, blocks);
  if (taggedCount < 2) return result;
  const sorted = sortLineBlocksTopological(tagged, result.imageWidth, result.imageHeight);
  const projected = buildRuledTableTextLines(sorted);
  if (projected.lines.length === 0) return { ...result, lineBlocks: sorted };
  return {
    ...result,
    text: projected.text,
    lines: projected.lines,
    lineBlocks: sorted,
  };
}

function buildWasmPageOcrResult(
  rawText: string,
  blocks: readonly unknown[] | null | undefined,
  prepared: OcrPreprocessResult,
  tesseractLang: string
): { result: OcrResult; lineBlocks: OcrLineBlock[] } {
  const fullText = rawText.trim();
  const imgWidth = prepared.geometry.outputWidth;
  const imgHeight = prepared.geometry.outputHeight;
  const { lines: recognizedLines, lineBlocks, wordMerge } = parseTesseractBlocks(
    blocks,
    imgWidth,
    imgHeight,
    tesseractLang
  );
  const projectedTable = projectBorderlessTableText(lineBlocks, imgWidth);
  const resolvedText = projectedTable ? projectedTable.text : fullText;
  const words = resolvedText.split(/\s+/).filter(Boolean);
  let resolvedLines: string[];
  if (projectedTable) {
    resolvedLines = projectedTable.lines;
  } else if (recognizedLines.length > 0) {
    resolvedLines = recognizedLines;
  } else {
    resolvedLines = resolvedText ? resolvedText.split('\n') : [];
  }
  const ruledOrdered = applyRuledTableReadingOrder(prepared.image, {
    text: resolvedText,
    confidence: characterWeightedConfidence(lineBlocks),
    wordCount: words.length,
    lines: resolvedLines,
    lineBlocks,
    imageWidth: imgWidth,
    imageHeight: imgHeight,
    language: tesseractLang,
    wordMerge,
  });
  const result = trimOverreachingWords(mapOcrResultToSource(ruledOrdered, prepared.geometry));
  return { result, lineBlocks: ruledOrdered.lineBlocks ?? lineBlocks };
}

/** Prepares the page (turned by `quarterTurn`) with `steps` and reads it with the WebAssembly engine, then the native tool. */
async function readPreparedPage(
  attempt: RecognitionAttempt,
  steps: OcrPreprocessSteps
): Promise<{ page: RecognizedPage; prepared: OcrPreprocessResult; uncoveredRuledTable: boolean }> {
  const { imageBuffer, quarterTurn, tesseractLang, enginePath, language, signal } = attempt;
  signal?.throwIfAborted();
  const localLangPath = attempt.languageData.dir;
  const isGzip = attempt.languageData.gzip;

  // Decode with sharp and hand the pixels over as an uncompressed Netpbm image: the OCR reader
  // opens fewer formats (no AVIF, HEIF, SVG or many TIFF variants) than the decoder, and a PNG
  // would be compressed here only to be decompressed again. EXIF orientation is applied first, so
  // text is recognized as displayed, and the page is prepared for recognition (see
  // ocr-preprocess.ts), which both engines below then read.
  let prepared: OcrPreprocessResult;
  try {
    prepared = await preprocessOcrImage(imageBuffer, steps, quarterTurn, attempt.precheckedHeader);
  } catch (err) {
    rethrowInputPixelLimit(err);
    if (err instanceof OcrPreprocessError || err instanceof OcrEngineUnavailableError) throw err;
    throw new ConversionFailedError('Invalid image: the OCR input could not be decoded.');
  }
  signal?.throwIfAborted();
  const ocrInput = prepared.image;
  // Segmentation follows the page as submitted: an enlarged label is still a label. Its text rows
  // are counted on the prepared image, which scaling and binarization leave in the same number.
  const inputHeight = orientedSize(prepared.geometry)[1];
  const inputTextRows = prepared.textRows;

  // 1. Try Sandboxed Persistent Native Tesseract Runner (libtesseract C API pool)
  if (enginePath !== 'wasm' && isTesseractRunnerAvailable()) {
    const runnerRead = await tryRecognizeWithTesseractRunner(attempt, prepared);
    if (runnerRead) return runnerRead;
  }

  // 2. Try High-Performance WebAssembly Inference Engine (Tesseract.js)
  let fallback: OcrEngineFallback | undefined;
  let bandsRead = 1;
  if (enginePath !== 'cli') {
    try {
      const { pageSegMode, engineMode } = ocrSegmentationFor(tesseractLang);
      const spec: OcrWorkerSpec = {
        langs: tesseractLang,
        langPath: localLangPath,
        gzip: isGzip,
        engineMode,
        parameters: { tessedit_pageseg_mode: pageSegMode },
      };
      const pool = getSharedOcrWorkerPool();
      const baseImageMode = ocrSegmentationFor(tesseractLang, inputHeight, inputTextRows).pageSegMode;
      const imageMode = resolveKoreanPageSegMode(tesseractLang, baseImageMode, enginePath, prepared.applied);
      // A page of plain text lines is read in bands by as many idle workers as there are, instead of by one.
      const bands =
        attempt.parallelBands === false ||
        !ocrBandsAllowedFor(tesseractLang) ||
        imageMode !== OCR_PSM_AUTO ||
        pageSegMode !== OCR_PSM_AUTO
          ? null
          : planPageBands(pool, spec, prepared);
      const banded = bands ? await recognizeInBands(pool, spec, ocrInput, bands, signal) : null;
      if (banded) bandsRead = bands?.length ?? 1;
      const ret = banded ?? await pool.run(
        spec,
        async (recognize, recognizeWith) => {
          if (imageMode !== pageSegMode) {
            return recognizeWith({ tessedit_pageseg_mode: imageMode }, ocrInput, {}, { blocks: true });
          }
          const first = await recognize(ocrInput, {}, { blocks: true });
          const fallbackMode = ocrFallbackPageSegMode(tesseractLang);
          if (!fallbackMode || countWords(first.data.text) > 0) return first;
          // Automatic segmentation finds no text block in very small images; read them as one block.
          const retry = await recognizeWith(
            { tessedit_pageseg_mode: fallbackMode },
            ocrInput,
            {},
            { blocks: true }
          );
          return fallbackReadsMore(0, countWords(retry.data.text)) ? retry : first;
        },
        signal,
        { skipRepeatedParameters: true }
      );

      if (ret && ret.data) {
        const { result, lineBlocks } = buildWasmPageOcrResult(
          ret.data.text || '',
          ret.data.blocks,
          prepared,
          tesseractLang
        );
        const uncoveredRuledTable =
          attempt.onnxSecondReading !== undefined && hasUncoveredRuledTableInk(ocrInput, lineBlocks);
        return {
          page: withPreparation(
            { result, enginePath: resolveOcrEnginePath(enginePath, 'wasm') },
            prepared,
            localLangPath,
            bandsRead
          ),
          prepared,
          uncoveredRuledTable,
        };
      }
    } catch (err: unknown) {
      if (signal?.aborted || err instanceof OcrEngineUnavailableError) {
        throw err;
      }
      // Only a failure of the WebAssembly runtime itself is answered by the native tool, and the answer is recorded.
      const reason = recoverableWasmFailure(err);
      if (reason === null) {
        throw new OcrEngineUnavailableError(`The OCR WebAssembly engine failed: ${describeEngineError(err)}.`);
      }
      fallback = { from: 'wasm', to: 'cli', reason };
    }
  }

  // 3. Try System Native Tesseract CLI if available
  return recognizePreparedWithCli(attempt, prepared, fallback);
}

async function recognizePreparedWithCli(
  attempt: RecognitionAttempt,
  prepared: OcrPreprocessResult,
  fallback: OcrEngineFallback | undefined
): Promise<{ page: RecognizedPage; prepared: OcrPreprocessResult; uncoveredRuledTable: boolean }> {
  const { tesseractLang, enginePath, language, signal } = attempt;
  const localLangPath = attempt.languageData.dir;
  const ocrInput = prepared.image;
  const inputHeight = orientedSize(prepared.geometry)[1];
  const inputTextRows = prepared.textRows;
  const tesseractCli = findTesseractCli();
  signal?.throwIfAborted();
  if (tesseractCli) {
    const cliResult = await recognizeWithCli({
      cliPath: tesseractCli,
      tessdataDir: localLangPath,
      tesseractLang,
      image: ocrInput,
      imageHeight: inputHeight,
      textRows: inputTextRows,
      signal,
    });
    const cliOrdered = applyRuledTableReadingOrder(ocrInput, cliResult);
    const uncoveredRuledTable =
      attempt.onnxSecondReading !== undefined && hasUncoveredRuledTableInk(ocrInput, cliOrdered.lineBlocks ?? []);
    const result = trimOverreachingWords(mapOcrResultToSource(cliOrdered, prepared.geometry));
    const page = withPreparation(
      { result, enginePath: resolveOcrEnginePath(enginePath, 'cli') },
      prepared,
      localLangPath,
      1
    );
    return {
      page: fallback ? { ...page, result: { ...page.result, engineFallback: fallback } } : page,
      prepared,
      uncoveredRuledTable,
    };
  }

  throw new OcrEngineUnavailableError(
    `OCR engine (Tesseract) is unavailable or failed to execute for language '${language}'.`
  );
}

function planNativeRunnerBands(prepared: OcrPreprocessResult): OcrBand[] | null {
  if (!prepared.ink) return null;
  const { profile, lineHeightPx } = prepared.ink;
  const wanted = Math.min(OCR_BAND_MAX_BANDS, availableCpus(), tesseractRunnerPoolSize(), ocrPageConcurrency());
  return wanted >= 2 ? planBands(profile, lineHeightPx, wanted) : null;
}

function shiftLayoutGroupVertical(
  group: OcrLayoutGroup | undefined,
  dy: number,
  shifted: Set<OcrLayoutGroup>
): OcrLayoutGroup | undefined {
  if (!group) return undefined;
  if (group.bbox && !shifted.has(group)) {
    group.bbox = { ...group.bbox, y: group.bbox.y + dy };
    shifted.add(group);
  }
  return group;
}

function shiftLineBlockVertical(
  block: OcrLineBlock,
  dy: number,
  shiftedGroups: Set<OcrLayoutGroup>
): OcrLineBlock {
  return {
    ...block,
    bbox: { ...block.bbox, y: block.bbox.y + dy },
    words: block.words.map((word) => ({
      ...word,
      bbox: { ...word.bbox, y: word.bbox.y + dy },
    })),
    ...(block.baseline
      ? { baseline: { ...block.baseline, y0: block.baseline.y0 + dy, y1: block.baseline.y1 + dy } }
      : {}),
    ...(block.block ? { block: shiftLayoutGroupVertical(block.block, dy, shiftedGroups) } : {}),
    ...(block.paragraph ? { paragraph: shiftLayoutGroupVertical(block.paragraph, dy, shiftedGroups) } : {}),
  };
}

function mergeRunnerBandResults(
  bands: readonly OcrBand[],
  results: readonly OcrResult[],
  pageMeta: { width: number; height: number; language: string }
): OcrResult | null {
  let text = '';
  const lines: string[] = [];
  const lineBlocks: OcrLineBlock[] = [];
  const wordMerges: OcrWordMerge[] = [];

  for (let index = 0; index < bands.length; index++) {
    const band = bands[index];
    const bandResult = results[index];
    const bandText = bandResult.text.trim();
    if (index > 0 && bandText && text) {
      text += bands[index - 1].paragraphBreakAfter ? '\n\n' : '\n';
    }
    text += bandText;
    lines.push(...bandResult.lines);
    if (bandResult.wordMerge) wordMerges.push(bandResult.wordMerge);
    const shiftedGroups = new Set<OcrLayoutGroup>();
    for (const block of bandResult.lineBlocks ?? []) {
      lineBlocks.push(shiftLineBlockVertical(block, band.top, shiftedGroups));
    }
  }

  const wordCount = countWords(text);
  if (wordCount === 0) return null;
  const wordMerge = combineWordMerge(wordMerges);
  const allHaveUnmerged = results.every((r) => r.unmergedEvidence !== undefined);
  const unmergedEvidence = allHaveUnmerged
    ? results.reduce((sum, r) => sum + (r.unmergedEvidence ?? 0), 0)
    : undefined;
  return {
    text,
    confidence: characterWeightedConfidence(lineBlocks),
    ...(unmergedEvidence !== undefined ? { unmergedEvidence } : {}),
    wordCount,
    lines: lines.length > 0 ? lines : text.split('\n'),
    lineBlocks,
    imageWidth: pageMeta.width,
    imageHeight: pageMeta.height,
    language: pageMeta.language,
    ...(wordMerge ? { wordMerge } : {}),
  };
}

async function tryRecognizeWithTesseractRunner(
  attempt: RecognitionAttempt,
  prepared: OcrPreprocessResult
): Promise<{ page: RecognizedPage; prepared: OcrPreprocessResult; uncoveredRuledTable: boolean } | null> {
  const { tesseractLang, enginePath, signal } = attempt;
  const localLangPath = attempt.languageData.dir;
  const ocrInput = prepared.image;
  const inputHeight = orientedSize(prepared.geometry)[1];
  const inputTextRows = prepared.textRows;
  const { pageSegMode, engineMode } = ocrSegmentationFor(tesseractLang);
  const baseImageMode = ocrSegmentationFor(tesseractLang, inputHeight, inputTextRows).pageSegMode;
  const imageMode = resolveKoreanPageSegMode(tesseractLang, baseImageMode, enginePath, prepared.applied);
  const bands =
    attempt.parallelBands === false ||
    !ocrBandsAllowedFor(tesseractLang) ||
    imageMode !== OCR_PSM_AUTO ||
    pageSegMode !== OCR_PSM_AUTO
      ? null
      : planNativeRunnerBands(prepared);

  try {
    let rawResult: OcrResult | null = null;
    let bandsRead = 1;
    if (bands) {
      const bandResults = await Promise.all(
        bands.map((band) =>
          recognizeWithTesseractRunner({
            tessdataDir: localLangPath,
            tesseractLang,
            image: sliceNetpbmRows(ocrInput, band.top, band.bottom),
            pageSegMode: imageMode,
            engineMode,
            skipFallbackRetry: true,
            signal,
          })
        )
      );
      rawResult = mergeRunnerBandResults(bands, bandResults, {
        width: prepared.geometry.outputWidth,
        height: prepared.geometry.outputHeight,
        language: tesseractLang,
      });
      if (rawResult) bandsRead = bands.length;
    }

    if (!rawResult) {
      rawResult = await recognizeWithTesseractRunner({
        tessdataDir: localLangPath,
        tesseractLang,
        image: ocrInput,
        imageHeight: inputHeight,
        textRows: inputTextRows,
        pageSegMode: imageMode !== pageSegMode ? imageMode : undefined,
        engineMode,
        signal,
      });
    }

    const runnerOrdered = applyRuledTableReadingOrder(ocrInput, rawResult);
    const uncoveredRuledTable =
      attempt.onnxSecondReading !== undefined && hasUncoveredRuledTableInk(ocrInput, runnerOrdered.lineBlocks ?? []);
    const result = trimOverreachingWords(mapOcrResultToSource(runnerOrdered, prepared.geometry));
    return {
      page: withPreparation(
        { result, enginePath: resolveOcrEnginePath(enginePath, 'cli') },
        prepared,
        localLangPath,
        bandsRead
      ),
      prepared,
      uncoveredRuledTable,
    };
  } catch (err: unknown) {
    rethrowSandboxUnavailable(err);
    if (signal?.aborted || err instanceof OcrEngineUnavailableError) {
      throw err;
    }
    if (err instanceof TesseractRunnerDeclinedError) {
      return null;
    }
    throw err;
  }
}

function withPreparation(
  page: RecognizedPage,
  prepared: OcrPreprocessResult,
  languageDataDirectory: string,
  bands: number
): RecognizedPage {
  return {
    ...page,
    result: { ...page.result, languageDataDirectory },
    preparation: {
      binarized: prepared.applied.binarize,
      unevenBackground: prepared.unevenBackground,
      bands,
      ...(prepared.sourceBitonal !== undefined ? { sourceBitonal: prepared.sourceBitonal } : {}),
    },
  };
}

/**
 * The bands a prepared page is cut into for the workers that are idle now, or null to read it whole. A page that
 * would be cut but finds fewer than two idle workers is read whole and starts only the exact missing workers that
 * the page's band plan needs. When two or more workers are idle but fewer than the full band count, the page runs
 * on the available idle workers immediately while the remaining workers warm in the background for the next page.
 */
function planPageBands(pool: OcrWorkerPool, spec: OcrWorkerSpec, prepared: OcrPreprocessResult): OcrBand[] | null {
  if (!prepared.ink) return null;
  const { profile, lineHeightPx } = prepared.ink;
  const wanted = Math.min(OCR_BAND_MAX_BANDS, availableCpus(), OCR_POOL_MAX_WORKERS_PER_KEY, ocrPageConcurrency());
  const planned = wanted >= 2 ? planBands(profile, lineHeightPx, wanted) : null;
  if (planned === null) return null;
  const needed = planned.length;
  const idle = pool.idleWorkers(spec);
  if (idle < 2) {
    // When no worker is idle, the whole-page fallback starts one worker itself; warm only the remaining band workers.
    pool.warm(spec, idle === 0 ? needed - 1 : needed);
    return null;
  }
  if (idle < needed) {
    pool.warm(spec, needed);
    return planBands(profile, lineHeightPx, idle);
  }
  return planned;
}

/**
 * Reads the bands of a page side by side, one worker each, and returns the reading of the page. Null when the bands
 * hold no word: the page is then read whole, with the single-block retry that a page without text gets.
 */
async function recognizeInBands(
  pool: OcrWorkerPool,
  spec: OcrWorkerSpec,
  page: Buffer,
  bands: readonly OcrBand[],
  signal?: AbortSignal
): Promise<{ data: BandReading } | null> {
  const readings = await Promise.all(
    bands.map((band) =>
      pool.run(
        spec,
        async (recognize) => {
          const read = await recognize(sliceNetpbmRows(page, band.top, band.bottom), {}, { blocks: true });
          return { text: read.data.text ?? '', blocks: read.data.blocks };
        },
        signal,
        { skipRepeatedParameters: true }
      )
    )
  );
  const merged = mergeBandReadings(bands, readings);
  return countWords(merged.text) > 0 ? { data: merged } : null;
}

/**
 * Synthesizes a true Searchable PDF by embedding invisible text matching
 * word and line coordinates (3 Tr, Tz, Tm), enabling native text selection,
 * copying, and Ctrl+F searching with 100% metadata preservation.
 */
export async function generateSearchablePdf(
  scannedImageBuffer: Buffer,
  ocrResult: OcrResult,
  options: ConversionOptions = {},
  title = 'Searchable Document',
  precheckedUpright = false,
  pngPassthroughOptions?: PngPassthroughOptions
): Promise<Buffer> {
  const page = precheckedUpright ? scannedImageBuffer : await uprightImage(scannedImageBuffer);
  // A PNG page goes into the PDF as its own compressed rows (and a bitonal one as CCITT G4) instead of being decoded
  // and compressed again; a page the plan cannot cover is decoded as before.
  const passthroughOptions = page === scannedImageBuffer ? pngPassthroughOptions : undefined;
  const rawPlan = hasPngSignature(page) ? planPngPassthrough(page, passthroughOptions) : null;
  const imagePlan = await refineBitonalPlanWithJbig2(rawPlan, {
    allowJbig2: resolvePdfAConformance(options) !== 'pdfa-1b',
    signal: options.signal,
  });
  return createLosslessSandwichPdfFromImage(page, ocrResult, options, title, imagePlan);
}

/** EXIF orientation value for pixels that are already stored upright. */
const EXIF_ORIENTATION_UPRIGHT = 1;

/** JPEG quality used when re-encoding an EXIF-rotated JPEG upright for PDF embedding. */
const UPRIGHT_JPEG_QUALITY = 92;

/**
 * PDF image embedding ignores EXIF orientation, while OCR coordinates refer to the displayed
 * image. A rotated photo is re-encoded upright so the page and its text layer line up, keeping
 * JPEG inputs as JPEG instead of inflating them to PNG.
 */
async function uprightImage(imageBuffer: Buffer): Promise<Buffer> {
  await assertEncodedImageWithinLimit(imageBuffer);
  const { orientation, format } = await sharp(imageBuffer).metadata();
  if (!orientation || orientation === EXIF_ORIENTATION_UPRIGHT) {
    return imageBuffer;
  }
  const rotated = openLimitedSharp(imageBuffer).rotate();
  if (format === 'jpeg') {
    return rotated.jpeg({ quality: UPRIGHT_JPEG_QUALITY }).toBuffer();
  }
  return rotated.png().toBuffer();
}

/**
 * Inspects each page of a PDF document for existing digital text layer density, on the PDF text worker
 * thread and under its wall-clock deadline.
 */
export async function inspectPdfPagesTextDensity(
  pdfBuffer: Buffer,
  densityThreshold: number = 15
): Promise<PdfPageAnalysis[]> {
  return (await runPdfTextJob(pdfBuffer, { densityThreshold, geometry: 'none' })).analyses;
}

/**
 * Smart Multi-Page OCR Engine with selective page skipping:
 * - In 'skip_text' mode (default): skips OCR on pages that already contain extractable
 *   digital text; OCRs only scanned/raster pages.
 * - In 'force' / 'redo' mode: rasterizes and OCRs all pages unconditionally.
 * - Assembles a lossless searchable PDF preserving original digital vector pages
 *   while injecting sandwich invisible text layers only for the OCR'd scanned pages.
 */

/**
 * Evaluates whether each page in a PDF should be OCR'd or skipped based on
 * existing text density and selected OCR mode.
 */
export function evaluatePageOcrDecisions(
  pageAnalyses: PdfPageAnalysis[],
  ocrMode: string = 'skip_text'
): { pageDecisions: OcrPageDecision[]; pagesNeedingOcr: number[] } {
  const isForced = ocrMode === 'force' || ocrMode === 'redo';
  const pageDecisions: OcrPageDecision[] = [];
  const pagesNeedingOcr: number[] = [];

  for (const pa of pageAnalyses) {
    const shouldSkip = !isForced && pa.hasTextLayer;
    let reason: 'has_text' | 'forced' | 'no_text' = 'no_text';
    if (isForced) reason = 'forced';
    else if (pa.hasTextLayer) reason = 'has_text';

    pageDecisions.push({
      pageNumber: pa.pageNumber,
      skipped: shouldSkip,
      reason,
      textDensity: pa.charCount,
      wordCount: pa.wordCount,
    });

    if (!shouldSkip) {
      pagesNeedingOcr.push(pa.pageNumber);
    }
  }

  return { pageDecisions, pagesNeedingOcr };
}

/**
 * Assembles a unified OcrResult combining OCR-recognized pages with
 * native vector text pages.
 */
export function assembleCombinedOcrResult(
  pageOcrResults: Map<number, OcrResult>,
  pageAnalyses: PdfPageAnalysis[],
  fallbackText: string = '',
  fallbackConfidence: number | null = null
): OcrResult {
  if (pageAnalyses.length === 0) {
    const lines = fallbackText ? fallbackText.split('\n').filter(Boolean) : [];
    // Nothing was analysed, so the page size and the confidence are unknown, not assumed.
    return {
      text: fallbackText,
      confidence: fallbackConfidence,
      wordCount: fallbackText ? fallbackText.split(/\s+/).filter(Boolean).length : 0,
      lines,
      lineBlocks: [],
    };
  }

  const combinedPages: OcrPageResult[] = [];
  const allTexts: string[] = [];
  const allLines: string[] = [];
  let totalConfidence = 0;
  let confCount = 0;
  let totalWordCount = 0;

  for (const pa of pageAnalyses) {
    const ocr = pageOcrResults.get(pa.pageNumber);
    if (ocr) {
      combinedPages.push({
        pageNumber: pa.pageNumber,
        width: ocr.imageWidth || pa.width,
        height: ocr.imageHeight || pa.height,
        text: ocr.text,
        confidence: ocr.confidence,
        source: ocr.source ?? 'ocr',
        lineBlocks: ocr.lineBlocks || [],
        lines: ocr.lines,
        language: ocr.language,
      });
      allTexts.push(ocr.text);
      allLines.push(...ocr.lines);
      if (ocr.confidence !== null) {
        totalConfidence += ocr.confidence;
        confCount++;
      }
      totalWordCount += ocr.wordCount;
    } else {
      const lines = pa.text ? pa.text.split('\n').filter(Boolean) : [];
      // A page that kept its digital text was not recognized, so it has no recognition confidence.
      combinedPages.push({
        pageNumber: pa.pageNumber,
        width: pa.width,
        height: pa.height,
        text: pa.text,
        confidence: null,
        source: 'text-layer',
        lineBlocks: [],
        lines,
      });
      allTexts.push(pa.text);
      allLines.push(...lines);
      totalWordCount += pa.wordCount;
    }
  }

  return {
    text: allTexts.join('\n\n').trim(),
    confidence: confCount > 0 ? totalConfidence / confCount : null,
    wordCount: totalWordCount,
    lines: allLines,
    lineBlocks: combinedPages.flatMap((p) => p.lineBlocks),
    imageWidth: pageAnalyses[0]?.width,
    imageHeight: pageAnalyses[0]?.height,
    pages: combinedPages,
    language: combinedPages.find((p) => p.language)?.language,
  };
}

/**
 * Smart Multi-Page OCR Engine with selective page skipping:
 * - In 'skip_text' mode (default): skips OCR on pages that already contain extractable
 *   digital text; OCRs only scanned/raster pages.
 * - In 'force' / 'redo' mode: rasterizes and OCRs all pages unconditionally.
 * - Assembles a lossless searchable PDF preserving original digital vector pages
 *   while injecting sandwich invisible text layers only for the OCR'd scanned pages.
 */
export async function performSmartMultiPagePdfOcr(
  pdfBuffer: Buffer,
  options: ConversionOptions = {}
): Promise<{
  buffer: Buffer;
  pageDecisions: OcrPageDecision[];
  ocrResults: Map<number, OcrResult>;
  combinedOcrResult: OcrResult;
}> {
  const ocrMode = options.ocrMode || 'skip_text';
  const densityThreshold = options.ocrDensityThreshold || 15;
  const pageAnalyses = await inspectPdfPagesTextDensity(pdfBuffer, densityThreshold);
  const evaluated = evaluatePageOcrDecisions(pageAnalyses, ocrMode);
  let pagesNeedingOcr = evaluated.pagesNeedingOcr;
  let pageDecisions = evaluated.pageDecisions;
  if (ocrMode === 'redo' && pagesNeedingOcr.length > 0) {
    pagesNeedingOcr = await filterRedoOcrPages(pdfBuffer, pagesNeedingOcr);
    const keptSet = new Set(pagesNeedingOcr);
    pageDecisions = pageDecisions.map((decision) =>
      !decision.skipped && !keptSet.has(decision.pageNumber)
        ? { ...decision, skipped: true, reason: 'has_text' as const }
        : decision
    );
  }

  const pageOcrResults =
    pagesNeedingOcr.length > 0
      ? await recognizeRenderedPdfPages(pdfBuffer, new Set(pagesNeedingOcr), {
          dpi: options.dpi,
          language: options.ocrLanguage,
          detectOrientation: options.ocrDetectOrientation,
          jobDeadlineMs: remainingJobMs(options),
          signal: options.signal,
        })
      : new Map<number, OcrResult>();

  const finalPdfBuffer =
    pageOcrResults.size > 0
      ? await createLosslessSandwichPdfFromPdf(pdfBuffer, pageOcrResults, {
          ocrMode,
          ocrDeskew: options.ocrDeskew,
          ocrDetectOrientation: options.ocrDetectOrientation,
        })
      : pdfBuffer;

  const combinedOcrResult = assembleCombinedOcrResult(pageOcrResults, pageAnalyses);

  return {
    buffer: finalPdfBuffer,
    pageDecisions,
    ocrResults: pageOcrResults,
    combinedOcrResult,
  };
}

