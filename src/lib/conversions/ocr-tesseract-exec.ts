import fs from 'node:fs';
import { availableCpus } from '../workers/available-cpus';
import { rethrowInputPixelLimit } from './image-input-limits';
import {
  ConversionFailedError,
  OcrEngineUnavailableError,
  OcrPreprocessError,
} from '../types';
import {
  parseTesseractBlocks,
  sortLineBlocksTopological,
  type OcrEngineFallback,
  type OcrLayoutGroup,
  type OcrLineBlock,
  type OcrResult,
} from './ocr-pdf-combiner';
import { combineWordMerge, type OcrWordMerge } from './ocr-word-merge';
import {
  isTesseractRunnerAvailable,
  recognizeWithTesseractRunner,
  tesseractRunnerPoolSize,
  TesseractRunnerDeclinedError,
} from './ocr-tesseract-runner';
import {
  buildRuledTableTextLines,
  hasUncoveredRuledTableInk,
  projectBorderlessTableText,
  tagRuledTableCells,
} from './ocr-ruled-table';
import {
  fallbackReadsMore,
  OCR_PSM_AUTO,
  ocrBandsAllowedFor,
  ocrFallbackPageSegMode,
  ocrSegmentationFor,
} from './ocr-config';
import { recognizeWithCli } from './ocr-cli';
import { rethrowSandboxUnavailable } from '../security/process-sandbox';
import { describeEngineError, recoverableWasmFailure } from './ocr-engine-failure';
import { mapOcrResultToSource, orientedSize, trimOverreachingWords } from './ocr-geometry';
import { characterWeightedConfidence } from './ocr-calibration';
import { resolveKoreanPageSegMode, resolveOcrEnginePath } from './ocr-neural';
import { ocrPageConcurrency } from './ocr-page-batch';
import {
  preprocessOcrImage,
  type OcrPreprocessCache,
  type OcrPreprocessResult,
  type OcrPreprocessSteps,
} from './ocr-preprocess';
import {
  mergeBandReadings,
  OCR_BAND_MAX_BANDS,
  planBands,
  sliceNetpbmRows,
  type BandReading,
  type OcrBand,
} from './ocr-bands';
import {
  getSharedOcrWorkerPool,
  OCR_POOL_MAX_WORKERS_PER_KEY,
  type OcrWorkerPool,
  type OcrWorkerSpec,
} from './ocr-worker-pool';
import {
  countWords,
  type RecognitionAttempt,
  type RecognizedPage,
} from './ocr-scoring';

const TESSERACT_CLI_CANDIDATES = ['/usr/bin/tesseract', '/usr/local/bin/tesseract', '/opt/homebrew/bin/tesseract'];

export function findTesseractCli(): string | undefined {
  return TESSERACT_CLI_CANDIDATES.find((candidate) => fs.existsSync(candidate));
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

function resolveBandEligibleImageMode(
  attempt: RecognitionAttempt,
  prepared: OcrPreprocessResult,
  pageSegMode: string
): { imageMode: string; bandsEligible: boolean } {
  const inputHeight = orientedSize(prepared.geometry)[1];
  const baseImageMode = ocrSegmentationFor(attempt.tesseractLang, inputHeight, prepared.textRows).pageSegMode;
  const imageMode = resolveKoreanPageSegMode(attempt.tesseractLang, baseImageMode, attempt.enginePath, prepared.applied);
  const bandsEligible =
    attempt.parallelBands !== false &&
    ocrBandsAllowedFor(attempt.tesseractLang) &&
    imageMode === OCR_PSM_AUTO &&
    pageSegMode === OCR_PSM_AUTO;
  return { imageMode, bandsEligible };
}

/** Prepares the page (turned by `quarterTurn`) with `steps` and reads it with the WebAssembly engine, then the native tool. */
export async function readPreparedPage(
  attempt: RecognitionAttempt,
  steps: OcrPreprocessSteps,
  preprocessCache?: OcrPreprocessCache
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
    prepared = await preprocessOcrImage(imageBuffer, steps, quarterTurn, attempt.precheckedHeader, preprocessCache);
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
      const { imageMode, bandsEligible } = resolveBandEligibleImageMode(attempt, prepared, pageSegMode);
      // A page of plain text lines is read in bands by as many idle workers as there are, instead of by one.
      const bands = bandsEligible ? planPageBands(pool, spec, prepared) : null;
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
  const { imageMode, bandsEligible } = resolveBandEligibleImageMode(attempt, prepared, pageSegMode);
  const bands = bandsEligible ? planNativeRunnerBands(prepared) : null;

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
