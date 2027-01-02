import fs from 'node:fs';
import path from 'node:path';
import { readConfigVar } from '../config';
import { availableCpus } from '../workers/available-cpus';
import { OcrEngineUnavailableError } from '../types';
import { OCR_SMALL_CROP_MAX_HEIGHT_PX } from './ocr-config';
import type { OcrGeometry } from './ocr-geometry';
import { grayExceedsSpread } from './ocr-preprocess';
import {
  classifyAndReorientSuspectLines,
  ONNX_OCR_CLS_FILE,
} from './ocr-onnx-cls';
import {
  HTR_MAX_INTRA_OP_THREADS,
  loadHtrCodecFile,
  ONNX_OCR_HTR_DICT_FILE,
  ONNX_OCR_HTR_FILE,
  rescueCursiveLinesWithHtr,
  type LoadedHtrRecognizer,
} from './ocr-onnx-htr';
import { rescueArabicEmbeddedDigits } from './ocr-onnx-arabic-digits';
import {
  clearDetectorScratch,
  DB_BINARY_THRESHOLD,
  DB_BOX_RETRY_SCORE_THRESHOLD,
  DB_BOX_SCORE_THRESHOLD,
  DB_UNCLIP_RATIO,
  detectProseRowGutters,
  extractTextBoxes,
  groupRows,
  medianHorizontalBoxHeight,
  mergeHorizontalRowFragments,
  minAreaBox,
  ONNX_LINE_END_MARGIN_SHARE,
  ONNX_VERTICAL_BOX_ASPECT_RATIO,
  scaleBox,
  setInColumns,
  shouldRotateVerticalBox,
  unclipBox,
  widenLineEnds,
  type FragmentMergeImage,
  type OnnxRecognizer,
  type RotatedBox,
} from './ocr-onnx-boxes';
import {
  blankBeyondRules,
  blankBeyondRulesAndMeasure,
  buildLineBlock,
  cropLine,
  darkPixelsPerColumn,
  decodeCtc,
  groupRecognizerBatches,
  joinRowLineBlocks,
  normalizeVisualRtlLineBlock,
  normalizeVisualRtlWord,
  onnxRecognizerIsRtl,
  RECOGNIZER_HEIGHT,
  RECOGNIZER_MAX_BATCH,
  RECOGNIZER_MAX_PADDING_COLS,
  recoverSpaces,
  wordSpans,
  type BuildLineBlockOrientation,
  type DecodedLine,
} from './ocr-onnx-decode';
import {
  cropLineArc,
  cropLineCurve,
  cropLineQuad,
  detectWarpedGeometryFromExtrema,
  fitPolarArcFromMask,
  solveProjectiveHomography,
  type CurveSlice,
  type PolarArc,
  type QuadPoints,
} from './ocr-onnx-warp';
import {
  sortLineBlocksTopological,
  type OcrLineBlock,
  type OcrResult,
} from './ocr-pdf-combiner';

/**
 * Optional text recognizer built from a text detector (DB, differentiable binarization) and a CTC line recognizer, both
 * ONNX models of the PP-OCR family, run with onnxruntime on the CPU. It is off by default: nothing selects it unless a
 * caller asks for `engine: 'onnx'`, and it needs two things the product image does not ship: the `onnxruntime-node`
 * package and a model directory (see `ONNX_OCR_MODEL_DIR_ENV`). Without either the call is refused with
 * OcrEngineUnavailableError and no other engine is tried, so a measurement never reports another engine's reading.
 *
 * The stages follow the reference implementation of the model family (PaddleOCR `tools/infer/predict_det.py`,
 * `predict_rec.py` and `ppocr/postprocess/db_postprocess.py`, Apache-2.0): ImageNet-normalized detector input with
 * sides rounded to 32, a 0.3 threshold on the probability map, rectangles of the connected regions enlarged by
 * area * 1.5 / perimeter, a mean-probability box score of 0.6, 48 pixel high recognizer input scaled to [-1, 1], and the
 * greedy CTC decode. Everything runs in this process on pure arrays; the geometry is written here because no
 * image-processing library with contours is installed.
 */

export const ONNX_OCR_MODEL_DIR_ENV = 'EASYCONVERT_OCR_ONNX_DIR';
export const ONNX_OCR_DETECTOR_FILE = 'det.onnx';
export const ONNX_OCR_RECOGNIZER_FILE = 'rec.onnx';
export const ONNX_OCR_DICTIONARY_FILE = 'dict.txt';

export const ONNX_RECOGNIZER_FILES: Readonly<Record<OnnxRecognizer, { model: string; dictionary: string }>> = {
  kor: { model: ONNX_OCR_RECOGNIZER_FILE, dictionary: ONNX_OCR_DICTIONARY_FILE },
  eng: { model: 'rec-eng.onnx', dictionary: 'dict-eng.txt' },
  cjk: { model: 'rec-cjk.onnx', dictionary: 'dict-cjk.txt' },
  latin: { model: 'rec-latin.onnx', dictionary: 'dict-latin.txt' },
  arabic: { model: 'rec-arabic.onnx', dictionary: 'dict-arabic.txt' },
  eslav: { model: 'rec-eslav.onnx', dictionary: 'dict-eslav.txt' },
};

/** Detector input is scaled so that its short side is at least this (small scans are enlarged) ... */
export const ONNX_DETECTOR_MIN_SIDE = 736;
/** ... and its long side at most this (large scans are reduced); the larger the input, the slower the detector. */
export const ONNX_DETECTOR_MAX_SIDE = 2000;
const DETECTOR_STRIDE = 32;
const DETECTOR_MEAN = [0.485, 0.456, 0.406] as const;
const DETECTOR_STD = [0.229, 0.224, 0.225] as const;
const ONNX_BLANK_SPREAD_THRESHOLD = 24;
const ONNX_WIDE_LINE_CROP_MAX_HEIGHT_PX = 256;
const ONNX_WIDE_LINE_CROP_MIN_ASPECT = 3;
/** Wide single-line crop geometry eligible for whole-strip rescue when `det.onnx` fragments or under-covers the line (policy decision 650). */
export const ONNX_WHOLE_STRIP_RESCUE_MAX_HEIGHT_PX = 512;
export const ONNX_WHOLE_STRIP_RESCUE_MIN_ASPECT = 3;
const WHOLE_STRIP_RESCUE_SUSPECT_CONF = 0.85;
const WHOLE_STRIP_RESCUE_MIN_COVERAGE = 0.65;
const WHOLE_STRIP_RESCUE_EVIDENCE_GAIN = 1.05;
const WHOLE_STRIP_RESCUE_CONF_GAIN = 0.15;
const WHOLE_STRIP_RESCUE_CHAR_KEEP_SHARE = 0.75;
const WHOLE_STRIP_ALPHA_CHAR = /[\p{L}\p{N}]/u;

export { ONNX_OCR_CLS_FILE, ONNX_OCR_HTR_DICT_FILE, ONNX_OCR_HTR_FILE };
export {
  DB_BINARY_THRESHOLD,
  DB_BOX_RETRY_SCORE_THRESHOLD,
  DB_BOX_SCORE_THRESHOLD,
  DB_UNCLIP_RATIO,
  detectProseRowGutters,
  extractTextBoxes,
  groupRows,
  mergeHorizontalRowFragments,
  minAreaBox,
  ONNX_LINE_END_MARGIN_SHARE,
  ONNX_VERTICAL_BOX_ASPECT_RATIO,
  setInColumns,
  shouldRotateVerticalBox,
  unclipBox,
  widenLineEnds,
  type FragmentMergeImage,
  type OnnxRecognizer,
  type RotatedBox,
};
export {
  blankBeyondRules,
  buildLineBlock,
  cropLine,
  darkPixelsPerColumn,
  decodeCtc,
  groupRecognizerBatches,
  normalizeVisualRtlLineBlock,
  normalizeVisualRtlWord,
  onnxRecognizerIsRtl,
  RECOGNIZER_HEIGHT,
  RECOGNIZER_MAX_BATCH,
  RECOGNIZER_MAX_PADDING_COLS,
  recoverSpaces,
  wordSpans,
  type BuildLineBlockOrientation,
  type DecodedLine,
};
export {
  cropLineArc,
  cropLineCurve,
  cropLineQuad,
  detectWarpedGeometryFromExtrema,
  fitPolarArcFromMask,
  solveProjectiveHomography,
  type CurveSlice,
  type PolarArc,
  type QuadPoints,
};

/** The part of onnxruntime this module uses; the package is loaded by name so that its absence is a typed error. */
export interface OrtTensor {
  readonly data: ArrayLike<number>;
  readonly dims: readonly number[];
}
export interface OrtSession {
  readonly inputNames: readonly string[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release?(): Promise<void>;
}
export interface OnnxRuntime {
  InferenceSession: { create(file: string, options: Record<string, unknown>): Promise<OrtSession> };
  Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => OrtTensor;
}

/** One cropped recognizer strip (`3 x 48 x width` planar floats in `[-1, 1]`) and its optional cached column ink counts. */
export interface OnnxCropStrip {
  data: Float32Array;
  width: number;
  columnInk: Int32Array | null;
}

const ONNX_RUNTIME_PACKAGE: string = 'onnxruntime-node';

export interface OnnxOcrOptions {
  /** Directory holding `det.onnx`, `rec.onnx` and `dict.txt`; defaults to the directory named by `EASYCONVERT_OCR_ONNX_DIR`. */
  modelDir?: string;
  /** The language the result is labelled with (`kor`, or `kor+eng` for a page that names both); the Korean recognizer reads Hangul and Latin either way. */
  language?: string;
  /** Which line recognizer reads the page; default Korean. */
  recognizer?: OnnxRecognizer;
  /** Threads of one inference; defaults to the CPUs available to the process. */
  threads?: number;
  detectorMinSide?: number;
  detectorMaxSide?: number;
  /**
   * Whether to put a space where the strip has a gap between words that the recognizer did not mark (default true). The
   * model reads characters well but often drops the spaces of Korean text, which the strip's own column profile shows.
   */
  recoverSpaces?: boolean;
  /** An already loaded onnxruntime, for tests and measurements; otherwise the package is imported by name. */
  runtime?: OnnxRuntime;
  signal?: AbortSignal;
}


/** Aspect ratio (`maxSide / minSide`) above which `planDetectorSize` preserves a legible short-side floor for tall receipts and banners. */
export const ONNX_EXTREME_ASPECT_RATIO = 2.5;
/** Short-side trigger threshold (in detector pixels): only boost extreme-aspect inputs whose default scaling collapses below this width. */
const ONNX_EXTREME_ASPECT_TRIGGER_SHORT_SIDE = 320;
/** Short-side floor (in detector pixels) preserved for extreme-aspect pages when pixel budget permits. */
export const ONNX_EXTREME_ASPECT_SHORT_SIDE_FLOOR = 512;
const ONNX_DETECTOR_MAX_PIXELS = 2048 * 2048;

/**
 * Size of the detector input for a page: the page scaled into `[minSide, maxSide]`, each side rounded to a multiple of 32.
 * For extreme-aspect inputs such as tall receipts (`maxSide / minSide > 2.5`) whose default scaling would collapse the
 * short side below `320 px`, preserves a legible short-side floor while keeping total detector pixels strictly bounded
 * within `min(maxSide^2, 2048^2)`.
 */
export function planDetectorSize(
  width: number,
  height: number,
  minSide: number = ONNX_DETECTOR_MIN_SIDE,
  maxSide: number = ONNX_DETECTOR_MAX_SIDE
): { width: number; height: number } {
  const shortSrc = Math.max(1, Math.min(width, height));
  const longSrc = Math.max(width, height);
  let ratio = 1;
  if (shortSrc < minSide) ratio = minSide / shortSrc;
  if (longSrc * ratio > maxSide) ratio = maxSide / longSrc;

  const round = (side: number, r: number): number =>
    Math.max(DETECTOR_STRIDE, Math.round((side * r) / DETECTOR_STRIDE) * DETECTOR_STRIDE);

  if (longSrc / shortSrc > ONNX_EXTREME_ASPECT_RATIO) {
    const shortTrigger = Math.min(shortSrc, minSide, maxSide, ONNX_EXTREME_ASPECT_TRIGGER_SHORT_SIDE);
    const shortFloor = Math.min(shortSrc, minSide, maxSide, ONNX_EXTREME_ASPECT_SHORT_SIDE_FLOOR);
    if (shortSrc * ratio < shortTrigger) {
      const pixelBudget = Math.min(maxSide * maxSide, ONNX_DETECTOR_MAX_PIXELS);
      const maxLongSide = Math.max(
        maxSide,
        Math.floor((maxSide * ONNX_EXTREME_ASPECT_RATIO) / DETECTOR_STRIDE) * DETECTOR_STRIDE
      );
      const extremeRatio = Math.min(
        shortFloor / shortSrc,
        Math.sqrt(pixelBudget / (width * height)),
        maxLongSide / longSrc
      );
      if (extremeRatio > ratio) {
        let outW = round(width, extremeRatio);
        let outH = round(height, extremeRatio);
        while (outW * outH > pixelBudget && (outW > DETECTOR_STRIDE || outH > DETECTOR_STRIDE)) {
          if (outH >= outW && outH > DETECTOR_STRIDE) outH -= DETECTOR_STRIDE;
          else if (outW > DETECTOR_STRIDE) outW -= DETECTOR_STRIDE;
          else break;
        }
        return { width: outW, height: outH };
      }
    }
  }
  return { width: round(width, ratio), height: round(height, ratio) };
}

function buildNormLut(mean: number, std: number): Float32Array {
  const lut = new Float32Array(256);
  const scale = 1 / (255 * std);
  const offset = mean / std;
  for (let v = 0; v < 256; v++) lut[v] = v * scale - offset;
  return lut;
}

const DETECTOR_LUT_R = buildNormLut(DETECTOR_MEAN[0], DETECTOR_STD[0]);
const DETECTOR_LUT_G = buildNormLut(DETECTOR_MEAN[1], DETECTOR_STD[1]);
const DETECTOR_LUT_B = buildNormLut(DETECTOR_MEAN[2], DETECTOR_STD[2]);

function normalizedPlanes(rgb: Uint8Array, count: number, channels: 1 | 3 = 3): Float32Array {
  const out = new Float32Array(3 * count);
  const baseG = count;
  const baseB = count * 2;
  if (channels === 1) {
    for (let i = 0; i < count; i++) {
      const v = rgb[i];
      out[i] = DETECTOR_LUT_R[v];
      out[baseG + i] = DETECTOR_LUT_G[v];
      out[baseB + i] = DETECTOR_LUT_B[v];
    }
    return out;
  }
  for (let i = 0, p = 0; i < count; i++, p += 3) {
    out[i] = DETECTOR_LUT_R[rgb[p]];
    out[baseG + i] = DETECTOR_LUT_G[rgb[p + 1]];
    out[baseB + i] = DETECTOR_LUT_B[rgb[p + 2]];
  }
  return out;
}

// --- engine -----------------------------------------------------------------------------------------------------

interface LoadedRecognizer {
  session: OrtSession;
  characters: string[];
  spaceClass: number;
}

interface LoadedModels {
  ort: OnnxRuntime;
  detector: OrtSession;
  /** Optional 180-degree line orientation classifier (`cls.onnx`), loaded lazily only when a page has suspect lines. */
  classifier: Promise<OrtSession | null> | null;
  /** Optional Kraken PP-OCRv6 small HTR cursive recognizer (`rec-htr.onnx`), loaded lazily only on low-confidence English paper lines. */
  htrRecognizer: Promise<LoadedHtrRecognizer | null> | null;
  /** Recognizers are loaded when a page first asks for one: a helper that reads Korean never pays for the English model. */
  recognizers: Map<OnnxRecognizer, Promise<LoadedRecognizer>>;
  recognizerOptions: Record<string, unknown>;
  modelDir: string;
  key: string;
}

let loaded: Promise<LoadedModels> | null = null;

function modelFile(modelDir: string, name: string): string {
  const file = path.join(modelDir, name);
  if (!fs.existsSync(file)) throw new OcrEngineUnavailableError(`The ONNX OCR model file '${name}' is missing from '${modelDir}'.`);
  return file;
}

async function loadRecognizer(models: LoadedModels, kind: OnnxRecognizer): Promise<LoadedRecognizer> {
  const files = ONNX_RECOGNIZER_FILES[kind];
  const model = modelFile(models.modelDir, files.model);
  const dictionaryFile = modelFile(models.modelDir, files.dictionary);
  const session = await models.ort.InferenceSession.create(model, models.recognizerOptions);
  const dictionary = fs.readFileSync(dictionaryFile, 'utf8').split('\n');
  if (dictionary[dictionary.length - 1] === '') dictionary.pop();
  // The recognizer's last class is the space the reference appends to the dictionary.
  const characters = [...dictionary, ' '];
  return { session, characters, spaceClass: characters.lastIndexOf(' ') + 1 };
}

/** Maximum number of script recognizer sessions kept resident simultaneously in one helper process (bounds cumulative CPU memory arena RSS). */
export const ONNX_MAX_LOADED_RECOGNIZERS = 4;

function touchRecognizerEntry(models: LoadedModels, kind: OnnxRecognizer, entry: Promise<LoadedRecognizer>): void {
  models.recognizers.delete(kind);
  models.recognizers.set(kind, entry);
}

function evictLeastRecentlyUsedRecognizer(models: LoadedModels, keep: OnnxRecognizer): void {
  if (models.recognizers.size <= ONNX_MAX_LOADED_RECOGNIZERS) return;
  for (const [candidate, entry] of models.recognizers) {
    if (candidate === keep) continue;
    models.recognizers.delete(candidate);
    void entry.then(
      (loadedRec) => loadedRec.session.release?.(),
      () => undefined
    );
    if (models.recognizers.size <= ONNX_MAX_LOADED_RECOGNIZERS) break;
  }
}

/** The recognizer of `kind`, loaded on first use; a failed load is not kept, so a file that appears later is found. */
async function recognizerOf(models: LoadedModels, kind: OnnxRecognizer): Promise<LoadedRecognizer> {
  let entry = models.recognizers.get(kind);
  if (entry) {
    touchRecognizerEntry(models, kind, entry);
  } else {
    entry = loadRecognizer(models, kind);
    models.recognizers.set(kind, entry);
    entry.catch(() => {
      if (models.recognizers.get(kind) === entry) models.recognizers.delete(kind);
    });
    evictLeastRecentlyUsedRecognizer(models, kind);
  }
  try {
    return await entry;
  } catch (err) {
    if (err instanceof OcrEngineUnavailableError) throw err;
    throw new OcrEngineUnavailableError(`The ONNX OCR models could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Optional 180-degree classifier (`cls.onnx`), loaded lazily on first suspect line; returns null when absent. */
function classifierOf(models: LoadedModels): Promise<OrtSession | null> {
  if (models.classifier) return models.classifier;
  const file = path.join(models.modelDir, ONNX_OCR_CLS_FILE);
  if (!fs.existsSync(file)) return Promise.resolve(null);
  const entry = models.ort.InferenceSession.create(file, models.recognizerOptions).catch(() => null);
  models.classifier = entry;
  void entry.then((session) => {
    if (session === null && models.classifier === entry) models.classifier = null;
  });
  return entry;
}

/** Optional English recognizer loader for Arabic embedded Western digit rescue; returns null if `rec-eng.onnx` is absent. */
async function optionalEngRecognizerOf(models: LoadedModels): Promise<LoadedRecognizer | null> {
  const files = ONNX_RECOGNIZER_FILES.eng;
  if (!fs.existsSync(path.join(models.modelDir, files.model)) || !fs.existsSync(path.join(models.modelDir, files.dictionary))) {
    return null;
  }
  try {
    return await recognizerOf(models, 'eng');
  } catch {
    return null;
  }
}

/** Optional Kraken PP-OCRv6 small HTR recognizer (`rec-htr.onnx` + `dict-htr.json`), loaded lazily on first qualifying cursive line; returns null when absent. */
function htrRecognizerOf(models: LoadedModels): Promise<LoadedHtrRecognizer | null> {
  if (models.htrRecognizer) return models.htrRecognizer;
  const modelPath = path.join(models.modelDir, ONNX_OCR_HTR_FILE);
  const dictPath = path.join(models.modelDir, ONNX_OCR_HTR_DICT_FILE);
  if (!fs.existsSync(modelPath) || !fs.existsSync(dictPath)) return Promise.resolve(null);
  const codec = loadHtrCodecFile(dictPath);
  if (!codec) return Promise.resolve(null);
  const configuredThreads = Number(models.recognizerOptions.intraOpNumThreads);
  const htrThreads = Number.isFinite(configuredThreads) && configuredThreads >= 1
    ? Math.min(HTR_MAX_INTRA_OP_THREADS, configuredThreads)
    : 1;
  const htrSessionOptions = { ...models.recognizerOptions, intraOpNumThreads: htrThreads, interOpNumThreads: 1 };
  const entry = models.ort.InferenceSession.create(modelPath, htrSessionOptions)
    .then((session): LoadedHtrRecognizer => ({ session, codec }))
    .catch(() => null);
  models.htrRecognizer = entry;
  void entry.then((loadedHtr) => {
    if (loadedHtr === null && models.htrRecognizer === entry) models.htrRecognizer = null;
  });
  return entry;
}

async function loadDetector(modelDir: string, threads: number, runtime?: OnnxRuntime): Promise<LoadedModels> {
  const key = `${modelDir}|${threads}`;
  if (loaded) {
    const current = await loaded;
    if (current.key === key) return current;
    await releaseOnnxOcr();
  }
  const detectorFile = modelFile(modelDir, ONNX_OCR_DETECTOR_FILE);
  let ort: OnnxRuntime;
  try {
    ort = runtime ?? ((await import(/* webpackIgnore: true */ ONNX_RUNTIME_PACKAGE)) as OnnxRuntime);
  } catch {
    throw new OcrEngineUnavailableError(`The ONNX OCR engine needs the '${ONNX_RUNTIME_PACKAGE}' package, which is not installed.`);
  }
  // Both detector (capped at 1280 px max side) and 48 px recognizers reuse their CPU memory arenas cleanly while keeping
  // `enableMemPattern: false` for dynamic spatial widths; with `RECOGNIZER_MAX_BATCH = 4` and 4 cached recognizers, 20-shape
  // worst-case helper RSS plateaus around ~1.0 GB (well below the 1536 MB helper cap).
  const baseOptions = { executionProviders: ['cpu'], intraOpNumThreads: threads, interOpNumThreads: 1, graphOptimizationLevel: 'all' };
  const detectorOptions = { ...baseOptions, enableCpuMemArena: true, enableMemPattern: false };
  const recognizerOptions = { ...baseOptions, enableCpuMemArena: true, enableMemPattern: false };
  const promise = (async (): Promise<LoadedModels> => {
    const detector = await ort.InferenceSession.create(detectorFile, detectorOptions);
    return { ort, detector, classifier: null, htrRecognizer: null, recognizers: new Map(), recognizerOptions, modelDir, key };
  })();
  loaded = promise;
  try {
    return await promise;
  } catch (err) {
    loaded = null;
    if (err instanceof OcrEngineUnavailableError) throw err;
    throw new OcrEngineUnavailableError(`The ONNX OCR models could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function loadModels(modelDir: string, threads: number, runtime?: OnnxRuntime, recognizer: OnnxRecognizer = 'kor'): Promise<LoadedModels & { recognizer: LoadedRecognizer }> {
  const models = await loadDetector(modelDir, threads, runtime);
  return { ...models, recognizer: await recognizerOf(models, recognizer) };
}

/** Releases the sessions; the next call loads them again. */
export async function releaseOnnxOcr(): Promise<void> {
  clearDetectorScratch();
  const current = loaded;
  loaded = null;
  if (!current) return;
  try {
    const { detector, classifier, htrRecognizer, recognizers } = await current;
    const [clsSettled, htrSettled, ...sessions] = await Promise.allSettled([
      classifier ?? Promise.resolve(null),
      htrRecognizer ?? Promise.resolve(null),
      ...recognizers.values(),
    ]);
    const clsRelease = clsSettled.status === 'fulfilled' && clsSettled.value ? [clsSettled.value.release?.()] : [];
    const htrRelease = htrSettled.status === 'fulfilled' && htrSettled.value ? [htrSettled.value.session.release?.()] : [];
    await Promise.all([
      detector.release?.(),
      ...clsRelease,
      ...htrRelease,
      ...sessions.flatMap((r) => (r.status === 'fulfilled' ? [r.value.session.release?.()] : [])),
    ]);
  } catch {
    // a load that failed holds nothing to release
  }
}

/**
 * Loads the detector session now (and an optional recognizer when named) with the thread count pages will run with.
 * Leaving `recognizer` unset keeps script recognizers lazy-loaded on first request.
 */
export async function warmOnnxOcr(modelDir: string, threads: number, runtime?: OnnxRuntime, recognizer?: OnnxRecognizer): Promise<void> {
  const models = await loadDetector(modelDir, threads, runtime);
  if (recognizer !== undefined) await recognizerOf(models, recognizer);
}

/** Whether the engine could run here: the package resolves and the model directory is complete. */
export async function onnxOcrAvailable(modelDir?: string): Promise<boolean> {
  const dir = arguments.length === 0 ? readConfigVar(ONNX_OCR_MODEL_DIR_ENV) : modelDir;
  if (!dir) return false;
  try {
    await loadModels(dir, 1);
    return true;
  } catch {
    return false;
  }
}

/** A page as the recognizer reads it: the pixels at full size, for the line crops, and a copy scaled to the detector's size. */
export interface OnnxPageInput {
  width: number;
  height: number;
  /** Pixel channel count (`1` for grayscale, `3` for RGB); defaults to `3` when omitted. */
  channels?: 1 | 3;
  /** Packed pixels, `width * height * channels` bytes. */
  rgb: Uint8Array;
  detector: { width: number; height: number; rgb: Uint8Array };
  /** Relationship between these pixels and the upright source image (for mapping boxes back after quarterTurn or >16 MP downscale). */
  geometry?: OcrGeometry;
}

interface RecognizeCropsParams {
  ort: OnnxRuntime;
  recognizer: LoadedRecognizer;
  crops: readonly OnnxCropStrip[];
  indices: readonly number[];
  recoverLineSpaces: boolean;
  signal?: AbortSignal;
}

function packCropBatch(crops: readonly OnnxCropStrip[], batchIndices: readonly number[], batchWidth: number): Float32Array {
  if (batchIndices.length === 1) return crops[batchIndices[0]].data;
  const plane = RECOGNIZER_HEIGHT * batchWidth;
  const data = new Float32Array(batchIndices.length * 3 * plane);
  batchIndices.forEach((index, slot) => {
    const crop = crops[index];
    const cw = crop.width;
    const cPlane = RECOGNIZER_HEIGHT * cw;
    const slotBase = slot * 3 * plane;
    for (let c = 0; c < 3; c++) {
      const srcCh = c * cPlane;
      const dstCh = slotBase + c * plane;
      for (let v = 0; v < RECOGNIZER_HEIGHT; v++) {
        data.set(crop.data.subarray(srcCh + v * cw, srcCh + (v + 1) * cw), dstCh + v * batchWidth);
      }
    }
  });
  return data;
}

async function recognizeCropIndices(params: RecognizeCropsParams): Promise<Map<number, DecodedLine>> {
  const { ort, recognizer, crops, indices, recoverLineSpaces, signal } = params;
  const lines = new Map<number, DecodedLine>();
  if (indices.length === 0) return lines;
  const subCrops = indices.map((i) => crops[i]);
  const batches = groupRecognizerBatches(subCrops);
  for (const localBatch of batches) {
    signal?.throwIfAborted();
    const batch = localBatch.map((pos) => indices[pos]);
    const batchWidth = crops[batch[batch.length - 1]].width;
    const data = packCropBatch(crops, batch, batchWidth);
    const output = await recognizer.session.run({
      [recognizer.session.inputNames[0]]: new ort.Tensor('float32', data, [batch.length, 3, RECOGNIZER_HEIGHT, batchWidth]),
    });
    const logits = Object.values(output)[0];
    const [, steps, classes] = logits.dims;
    batch.forEach((index, slot) => {
      // Only the steps of the line's own width are read; the zero padding after it would decode to blanks anyway.
      const crop = crops[index];
      const own = Math.max(1, Math.min(steps, Math.ceil((crop.width / batchWidth) * steps)));
      const decoded = decodeCtc(logits.data, slot * steps * classes, own, classes, recognizer.characters, recognizer.spaceClass);
      lines.set(index, recoverLineSpaces ? recoverSpaces(decoded, crop.data, crop.width, crop.columnInk) : decoded);
    });
  }
  return lines;
}

function decodedLineAlphaScore(line: DecodedLine): { evidence: number; chars: number; confSum: number } {
  let evidence = 0;
  let chars = 0;
  let confSum = 0;
  for (const ch of line.chars) {
    if (!WHOLE_STRIP_ALPHA_CHAR.test(ch.char)) continue;
    evidence += ch.probability;
    confSum += ch.probability;
    chars++;
  }
  return { evidence, chars, confSum };
}

function boxesHorizontalCoverage(boxes: readonly RotatedBox[], pageWidth: number): number {
  if (boxes.length === 0 || pageWidth <= 0) return 0;
  let minX = Infinity;
  let maxX = -Infinity;
  for (const b of boxes) {
    const l = Math.max(0, b.cx - b.width * 0.5);
    const r = Math.min(pageWidth, b.cx + b.width * 0.5);
    if (l < minX) minX = l;
    if (r > maxX) maxX = r;
  }
  return maxX > minX ? (maxX - minX) / pageWidth : 0;
}

async function tryWholeStripSingleLineRescue(params: {
  ort: OnnxRuntime;
  recognizer: LoadedRecognizer;
  rgb: Uint8Array;
  width: number;
  height: number;
  channels: 1 | 3;
  boxes: RotatedBox[];
  lines: Map<number, DecodedLine>;
  recoverLineSpaces: boolean;
  signal?: AbortSignal;
}): Promise<{ box: RotatedBox; crop: OnnxCropStrip; line: DecodedLine } | null> {
  const { ort, recognizer, rgb, width, height, channels, boxes, lines, recoverLineSpaces, signal } = params;
  if (height > ONNX_WHOLE_STRIP_RESCUE_MAX_HEIGHT_PX || width < height * ONNX_WHOLE_STRIP_RESCUE_MIN_ASPECT) {
    return null;
  }
  if (boxes.length === 1 && boxes[0].width >= width * 0.95 && boxes[0].height >= height * 0.95) {
    return null;
  }
  let pass1Evidence = 0;
  let pass1Chars = 0;
  let pass1ConfSum = 0;
  for (const line of lines.values()) {
    const s = decodedLineAlphaScore(line);
    pass1Evidence += s.evidence;
    pass1Chars += s.chars;
    pass1ConfSum += s.confSum;
  }
  const pass1MeanConf = pass1Chars > 0 ? pass1ConfSum / pass1Chars : 0;
  const coverage = boxesHorizontalCoverage(boxes, width);
  if (pass1MeanConf >= WHOLE_STRIP_RESCUE_SUSPECT_CONF && coverage >= WHOLE_STRIP_RESCUE_MIN_COVERAGE) {
    return null;
  }
  const wholeBox: RotatedBox = { cx: width / 2, cy: height / 2, width, height, angle: 0, score: 1 };
  const rawCrop = cropLine(rgb, width, height, wholeBox, false, channels);
  const columnInk = blankBeyondRulesAndMeasure(rawCrop.data, rawCrop.width);
  const wholeCrop: OnnxCropStrip = { data: rawCrop.data, width: rawCrop.width, columnInk };
  const wholeLines = await recognizeCropIndices({
    ort,
    recognizer,
    crops: [wholeCrop],
    indices: [0],
    recoverLineSpaces,
    signal,
  });
  const wholeLine = wholeLines.get(0);
  if (!wholeLine) return null;
  const wholeScore = decodedLineAlphaScore(wholeLine);
  const betterEvidence = wholeScore.evidence > pass1Evidence * WHOLE_STRIP_RESCUE_EVIDENCE_GAIN;
  const betterConfidence =
    wholeLine.confidence >= pass1MeanConf + WHOLE_STRIP_RESCUE_CONF_GAIN &&
    wholeScore.chars >= pass1Chars * WHOLE_STRIP_RESCUE_CHAR_KEEP_SHARE &&
    wholeScore.chars > 0;
  return betterEvidence || betterConfidence ? { box: wholeBox, crop: wholeCrop, line: wholeLine } : null;
}

function isSmallSingleLineCrop(width: number, height: number): boolean {
  return (
    (height <= OCR_SMALL_CROP_MAX_HEIGHT_PX && width >= height) ||
    (height <= 128 && width >= 2 * height) ||
    (height <= ONNX_WIDE_LINE_CROP_MAX_HEIGHT_PX && width >= ONNX_WIDE_LINE_CROP_MIN_ASPECT * height)
  );
}

async function runPostPassLineRescues(params: {
  models: LoadedModels;
  recognizerKind: OnnxRecognizer;
  wholeStripRescued: boolean;
  rgb: Uint8Array;
  width: number;
  height: number;
  channels: 1 | 3;
  language: string;
  reads: readonly RotatedBox[];
  allowVerticals: readonly boolean[];
  crops: readonly OnnxCropStrip[];
  lines: Map<number, DecodedLine>;
  signal?: AbortSignal;
}): Promise<void> {
  const { models, recognizerKind, wholeStripRescued, rgb, width, height, channels, language, reads, allowVerticals, crops, lines, signal } = params;
  // Item #5B: clean-room Arabic embedded Western digit rescue via `rec-eng.onnx` (only runs when unconsumed ink islands exist).
  if (recognizerKind === 'arabic') {
    await rescueArabicEmbeddedDigits({
      ort: models.ort,
      crops,
      lines,
      measureColumnInk: darkPixelsPerColumn,
      groupBatches: groupRecognizerBatches,
      decodeCtc,
      loadEngRecognizer: () => optionalEngRecognizerOf(models),
      signal,
    });
    return;
  }
  // Policy 651 & 654: lazy-loaded Kraken PP-OCRv6 small HTR rescue for low-confidence (< 0.80) English and European Latin cursive lines on neutral paper.
  if ((recognizerKind === 'eng' || recognizerKind === 'latin') && !wholeStripRescued) {
    await rescueCursiveLinesWithHtr({
      ort: models.ort,
      loadHtrRecognizer: () => htrRecognizerOf(models),
      rgb,
      width,
      height,
      channels,
      language,
      recognizerKind,
      boxes: reads,
      allowVerticals,
      lines,
      signal,
    });
  }
}

/** Recognizes a page that `prepareOnnxInput` (ocr-onnx-input.ts) made; this is what the helper process runs. */
export async function recognizeOnnxInput(input: OnnxPageInput, options: OnnxOcrOptions = {}): Promise<OcrResult> {
  const modelDir = options.modelDir ?? readConfigVar(ONNX_OCR_MODEL_DIR_ENV);
  if (!modelDir) throw new OcrEngineUnavailableError('The ONNX OCR engine needs a model directory.');
  const { signal } = options;
  const { rgb, width, height } = input;
  const channels: 1 | 3 = input.channels ?? 3;
  const recognizerKind: OnnxRecognizer = options.recognizer ?? 'kor';
  // Fail closed upfront when the requested recognizer's files are missing, before running detection.
  const recFiles = ONNX_RECOGNIZER_FILES[recognizerKind];
  modelFile(modelDir, recFiles.model);
  modelFile(modelDir, recFiles.dictionary);
  const models = await loadDetector(modelDir, options.threads ?? availableCpus(), options.runtime);
  const isRtlRecognizer = onnxRecognizerIsRtl(recognizerKind);
  const { ort } = models;

  // Detector: the page scaled to the detector's size, then one probability map of the same size.
  const plan = input.detector;
  const tensor = new ort.Tensor('float32', normalizedPlanes(input.detector.rgb, plan.width * plan.height, channels), [1, 3, plan.height, plan.width]);
  signal?.throwIfAborted();
  const detection = await models.detector.run({ [models.detector.inputNames[0]]: tensor });
  const map = Object.values(detection)[0].data;
  const scaleX = width / plan.width;
  const scaleY = height / plan.height;
  let boxes = extractTextBoxes(map, plan.width, plan.height).map((box) => scaleBox(box, scaleX, scaleY));
  // A label or a cropped line (the same images that Tesseract reads as one block) is enlarged by the detector's minimum size until it is a
  // blur that finds no text: when nothing is found in such an image, the whole image is the line, which is how the recogniser is used on a crop.
  // Small line crops must take the whole-strip fallback before the 0.45 probability-map retry so blurred short strips do not shatter into per-glyph fragments.
  if (boxes.length === 0 && isSmallSingleLineCrop(width, height)) {
    boxes = [{ cx: width / 2, cy: height / 2, width, height, angle: 0, score: 1 }];
  }
  // When a full-size marked page yields zero boxes at 0.6 (e.g., faint cursive or low-contrast strokes), retry in-memory
  // on the already-computed probability map at 0.45 with zero extra ONNX inference (policy decision 649).
  if (boxes.length === 0 && rgbExceedsSpread(input.detector.rgb, ONNX_BLANK_SPREAD_THRESHOLD, channels)) {
    boxes = extractTextBoxes(map, plan.width, plan.height, { scoreThreshold: DB_BOX_RETRY_SCORE_THRESHOLD }).map((box) =>
      scaleBox(box, scaleX, scaleY)
    );
  }
  // Zero text boxes on a full-size page: skip loading and running the recognizer session completely.
  if (boxes.length === 0) {
    return {
      text: '',
      confidence: null,
      confidenceCalibrated: false,
      wordCount: 0,
      lines: [],
      lineBlocks: [],
      imageWidth: width,
      imageHeight: height,
      language: options.language ?? 'kor',
    };
  }

  const loadedRecognizer = await recognizerOf(models, recognizerKind);
  const recoverLineSpaces = options.recoverSpaces !== false;

  // Clean-room pre-crop horizontal fragment merge + script-aware vertical rotation guard.
  boxes = mergeHorizontalRowFragments(boxes, recognizerKind, width, { rgb, width, height, channels });
  const medianHorizH = medianHorizontalBoxHeight(boxes);
  let allowVerticals = boxes.map((box) => shouldRotateVerticalBox(box, recognizerKind, medianHorizH));

  // Recognizer Pass 1: lines grouped by width with bounded padding waste.
  let reads = boxes.map((box, index) => widenLineEnds(box, allowVerticals[index]));
  let crops: OnnxCropStrip[] = reads.map((box, index) => {
    const crop = cropLine(rgb, width, height, box, allowVerticals[index], channels);
    const columnInk = blankBeyondRulesAndMeasure(crop.data, crop.width);
    return { data: crop.data, width: crop.width, columnInk };
  });
  const allIndices = crops.map((_, i) => i);
  let lines = await recognizeCropIndices({ ort, recognizer: loadedRecognizer, crops, indices: allIndices, recoverLineSpaces, signal });

  // Whole-strip single-line rescue for wide handwriting/label crops where `det.onnx` shattered or under-covered the line (policy decision 650).
  const wholeStripRescue = await tryWholeStripSingleLineRescue({
    ort,
    recognizer: loadedRecognizer,
    rgb,
    width,
    height,
    channels,
    boxes,
    lines,
    recoverLineSpaces,
    signal,
  });
  if (wholeStripRescue) {
    boxes = [wholeStripRescue.box];
    allowVerticals = [false];
    reads = [wholeStripRescue.box];
    crops = [wholeStripRescue.crop];
    lines = new Map([[0, wholeStripRescue.line]]);
  }

  // Item #5A: zero-overhead suspect-line 180-degree orientation check (only runs when suspect lines exist and `cls.onnx` is present).
  const flipped180 = await classifyAndReorientSuspectLines({
    ort,
    loadClassifier: () => classifierOf(models),
    boxes: reads,
    crops,
    lines,
    recognizeSubset: (indices) => recognizeCropIndices({ ort, recognizer: loadedRecognizer, crops, indices, recoverLineSpaces, signal }),
    signal,
  });

  await runPostPassLineRescues({
    models,
    recognizerKind,
    wholeStripRescued: wholeStripRescue !== null,
    rgb,
    width,
    height,
    channels,
    language: options.language ?? 'eng',
    reads,
    allowVerticals,
    crops,
    lines,
    signal,
  });

  const items = boxes.map((box, index) => ({ box, index }));
  const lineBlocks: OcrLineBlock[] = [];
  // Tall vertical boxes are individual vertical columns (tategaki) and must never merge horizontally into one row.
  const verticalRows = items.filter((item) => allowVerticals[item.index]).map((item) => [item]);
  const horizontalItems = items.filter((item) => !allowVerticals[item.index]);
  const horizontalBoxes = horizontalItems.map((item) => item.box);
  // A page set in columns keeps every box a line of its own; fragmented multi-column scans never merge across detected prose gutters.
  const isColumns = setInColumns(horizontalBoxes, width);
  const rowGutters = isColumns ? [] : detectProseRowGutters(horizontalBoxes, width);
  const horizontalRows = isColumns ? horizontalItems.map((item) => [item]) : groupRows(horizontalItems, rowGutters);
  const rows = [...verticalRows, ...horizontalRows];
  for (const row of rows) {
    const built: { block: OcrLineBlock; flipped: boolean }[] = [];
    for (const item of row) {
      const flipped = flipped180.has(item.index);
      const block = buildLineBlock(
        reads[item.index],
        lines.get(item.index) as DecodedLine,
        width,
        height,
        item.box,
        { flipped180: flipped, allowVertical: allowVerticals[item.index] }
      );
      const normalized = block && isRtlRecognizer ? normalizeVisualRtlLineBlock(block) : block;
      if (normalized) built.push({ block: normalized, flipped });
    }
    if (built.length === 0) continue;
    const allFlipped180 = built.every((entry) => entry.flipped);
    lineBlocks.push(joinRowLineBlocks(built.map((entry) => entry.block), isRtlRecognizer, allFlipped180));
  }
  const ordered = sortLineBlocksTopological(lineBlocks, width, height);
  const words = ordered.flatMap((b) => b.words);
  const characters = words.reduce((sum, w) => sum + w.text.length, 0);
  const confidence = characters === 0 ? null : words.reduce((sum, w) => sum + (w.confidence ?? 0) * w.text.length, 0) / characters;
  return {
    text: ordered.map((b) => b.text).join('\n'),
    confidence,
    confidenceCalibrated: false,
    wordCount: words.length,
    lines: ordered.map((b) => b.text),
    lineBlocks: ordered,
    imageWidth: width,
    imageHeight: height,
    language: options.language ?? 'kor',
  };
}

function rgbExceedsSpread(rgb: Uint8Array, threshold: number, channels: 1 | 3 = 3): boolean {
  if (channels === 1) return grayExceedsSpread(rgb, threshold);
  if (rgb.length < 3) return false;
  let minR = rgb[0];
  let maxR = rgb[0];
  let minG = rgb[1];
  let maxG = rgb[1];
  let minB = rgb[2];
  let maxB = rgb[2];
  for (let i = 3; i < rgb.length; i += 3) {
    const r = rgb[i];
    const g = rgb[i + 1];
    const b = rgb[i + 2];
    if (r < minR) minR = r;
    else if (r > maxR) maxR = r;
    if (g < minG) minG = g;
    else if (g > maxG) maxG = g;
    if (b < minB) minB = b;
    else if (b > maxB) maxB = b;
    if (maxR - minR > threshold || maxG - minG > threshold || maxB - minB > threshold) return true;
  }
  return false;
}
