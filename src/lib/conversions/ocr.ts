import { remainingJobMs } from './job-time';
import sharp from 'sharp';
import { assertEncodedImageWithinLimit, assertInputPixels, openLimitedSharp } from './image-input-limits';
import {
  ConversionOptions,
  OcrEngineUnavailableError,
  OcrPageDecision,
  PdfPageAnalysis,
} from '../types';
import {
  createLosslessSandwichPdfFromImage,
  sortLineBlocksTopological,
  detectColumnGutters,
  ColumnGutter,
  OcrBBox,
  OcrWord,
  OcrLineBlock,
  OcrResult,
  OcrPageResult,
} from './ocr-pdf-combiner';
import { refineBitonalPlanWithJbig2 } from './jbig2-encode';
import { resolvePdfAConformance } from './pdf-export-options';
import { stopTesseractRunner } from './ocr-tesseract-runner';
import { createLosslessSandwichPdfFromPdf, filterRedoOcrPages } from './ocr-pdf-sandwich';
import { onnxLayoutEnabled, shutdownOnnxLayoutHelpers, tryDetectPageLayoutWithOnnx } from './ocr-layout-onnx-helper';
import { openPdfPageRenderer } from './pdf-page-render';
import { OcrWorkBudget } from './ocr-work-budget';
import { recognizeWithCli, type OcrEngineMarkupFormat } from './ocr-cli';
import { locateLanguagesData } from './ocr-language-data';
import { OCR_AUTO_LANGUAGE, resolveOcrLanguages } from './ocr-languages';
import { runPdfTextJob } from './pdf-text-geometry';
import { orientedSize } from './ocr-geometry';
import { hasPngSignature, planPngPassthrough, type PngPassthroughOptions } from './pdf-image-passthrough';
import { calibrateOcrResult } from './ocr-calibration';
import { mapWithConcurrency, ocrPageConcurrency } from './ocr-page-batch';
import {
  onnxEnglishSecondReadingOn,
  shutdownOnnxOcrHelpers,
} from './ocr-onnx-helper';
import {
  OCR_DOCUMENT_ONNX_SWITCH_PAGES,
  onnxSecondReadingRecognizer,
  shouldSwitchDocumentToOnnx,
} from './ocr-onnx-route';
import {
  isRawGrayPage,
  OCR_PREPROCESS_STEPS,
  preprocessOcrImage,
  type OcrImageInput,
  type OcrPreprocessSteps,
} from './ocr-preprocess';
import { shutdownSharedOcrWorkerPool } from './ocr-worker-pool';
import { recognizePage } from './ocr-page';
import { findTesseractCli } from './ocr-tesseract-exec';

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
export { recognizePage } from './ocr-page';
export {
  alphanumericReadingEvidence,
  imageHasInk,
  inferDominantQuarterTurn,
  isLowQualityVerticalKoreanOnnx,
  isPredominantlySideways,
  looksMisread,
  selectBetterOnnxReading,
  type OcrRecognitionOptions,
  type RecognizedPage,
} from './ocr-scoring';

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
/** Interleaves page indices round-robin across distinct `pdftoppm` batches so concurrent workers saturate CPU cores without colliding on one batch. */
function interleaveByRenderBatch(indices: readonly number[], batchOfIndex: Int32Array | undefined): number[] {
  if (!batchOfIndex || indices.length <= 2) return [...indices];
  const groups = new Map<number, number[]>();
  for (const idx of indices) {
    const batch = batchOfIndex[idx];
    let list = groups.get(batch);
    if (!list) {
      list = [];
      groups.set(batch, list);
    }
    list.push(idx);
  }
  if (groups.size <= 1) return [...indices];
  const lists = [...groups.values()];
  const out: number[] = [];
  for (let pos = 0; out.length < indices.length; pos++) {
    for (const list of lists) {
      if (pos < list.length) out.push(list[pos]);
    }
  }
  return out;
}

export async function recognizeRenderedPdfPages(
  pdf: Buffer,
  pages: ReadonlySet<number> | undefined,
  options: RenderedPdfOcrOptions = {}
): Promise<Map<number, OcrResult>> {
  const concurrency = ocrPageConcurrency();
  const requested = resolveOcrLanguages(options.language);
  const switchCapable =
    onnxSecondReadingRecognizer(requested.traineddata) !== null && onnxEnglishSecondReadingOn();
  const renderer = await openPdfPageRenderer(pdf, pages, options.dpi, {
    concurrency,
    ...(switchCapable ? { splitAtIndex: OCR_DOCUMENT_ONNX_SWITCH_PAGES } : {}),
  });
  try {
    const indices = renderer.plan.pageNumbers.map((_, index) => index);
    const bandsAllowed = indices.length < 2 && options.parallelBands !== false && concurrency > 1;
    const budget = new OcrWorkBudget(indices.length, options.jobDeadlineMs, options.signal);
    let canSwitchDocument = indices.length > OCR_DOCUMENT_ONNX_SWITCH_PAGES && switchCapable;
    let switchToOnnx = false;
    const tesseractScores = new Array<number | null | undefined>(indices.length);
    const readRenderedIndex = (index: number) =>
      budget.guardPage(renderer.plan.pageNumbers[index], async (signal, rescue) => {
        const renderedRaw = renderer.renderRaw ? await renderer.renderRaw(index, signal) : null;
        const renderedFallback = renderedRaw ? null : await renderer.render(index, signal);
        const pageNumber = renderedRaw ? renderedRaw.pageNumber : renderedFallback!.pageNumber;
        const pageMeta = renderedRaw ? renderedRaw.page : renderedFallback!.page;
        const ocrInput: OcrImageInput = renderedRaw ? renderedRaw.raw : renderedFallback!.image;
        // A page that was refused while it was being drawn costs no reading.
        signal.throwIfAborted();
        // As performOcr, with the gate of the page's second readings and the document's ONNX switch when earlier pages scored low.
        const recognizedPage = await recognizePage(ocrInput, options.language, {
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
        let layoutRegions: Awaited<ReturnType<typeof tryDetectPageLayoutWithOnnx>> = null;
        if (onnxLayoutEnabled()) {
          const layoutPng = renderedRaw
            ? await sharp(renderedRaw.raw.pixels, {
                raw: { width: renderedRaw.raw.width, height: renderedRaw.raw.height, channels: 1 },
              })
                .toColourspace('b-w')
                .png({ compressionLevel: 1 })
                .toBuffer()
            : renderedFallback!.image;
          layoutRegions = await tryDetectPageLayoutWithOnnx(layoutPng, { signal });
        }
        signal.throwIfAborted();
        const engineMarkup = options.engineMarkup ? await readEngineMarkup(ocrInput, options.language, options.engineMarkup, signal) : undefined;
        return {
          pageNumber,
          result: {
            ...result,
            pageRender: pageMeta,
            ...(layoutRegions && layoutRegions.length > 0 ? { layoutRegions } : {}),
            ...(engineMarkup ? { engineMarkup } : {}),
          },
        };
      });
    const recognized = canSwitchDocument
      ? [
          ...(await mapWithConcurrency(
            interleaveByRenderBatch(indices.slice(0, OCR_DOCUMENT_ONNX_SWITCH_PAGES), renderer.batchOfIndex),
            concurrency,
            readRenderedIndex
          )),
          ...(await mapWithConcurrency(
            interleaveByRenderBatch(indices.slice(OCR_DOCUMENT_ONNX_SWITCH_PAGES), renderer.batchOfIndex),
            concurrency,
            readRenderedIndex
          )),
        ]
      : await mapWithConcurrency(interleaveByRenderBatch(indices, renderer.batchOfIndex), concurrency, readRenderedIndex);
    recognized.sort((a, b) => a.pageNumber - b.pageNumber);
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
        detectOrientation: illustrated ? options.detectOrientation === true : options.detectOrientation,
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
  imageBuffer: OcrImageInput,
  language: string | undefined,
  format: OcrEngineMarkupFormat,
  signal?: AbortSignal
): Promise<{ format: OcrEngineMarkupFormat; content: string }> {
  const requested = resolveOcrLanguages(language);
  const data = locateLanguagesData(language || OCR_AUTO_LANGUAGE, requested.traineddata);
  if (isRawGrayPage(imageBuffer)) {
    assertInputPixels(imageBuffer.width, imageBuffer.height);
  } else {
    await assertEncodedImageWithinLimit(imageBuffer);
  }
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

