import fs from 'node:fs';
import path from 'node:path';
import { readConfigVar } from '../config';
import { availableCpus } from '../workers/available-cpus';
import { ConversionFailedError, OcrEngineUnavailableError } from '../types';
import type { DlaBlockType, DlaLayoutRegion } from './dla-engine';
import { assertEncodedImageWithinLimit, openLimitedSharp, rethrowInputPixelLimit } from './image-input-limits';

/**
 * Optional learned document layout analysis tier backed by `docling-project/docling-layout-heron-onnx`
 * (RT-DETR v2, Apache-2.0, pinned revision `40bde044036bb181c130ddf6c51792187268748f`) running on CPU
 * through `onnxruntime-node`. See `docs/policy-decisions.md` entry 548 and `docs/licensing.md`.
 *
 * Inference matches Docling's ONNX Runtime object-detection engine
 * (`docling/models/inference_engines/object_detection/onnxruntime_engine.py`, MIT, lines 163-195):
 * preprocess RGB pixels using `preprocessor_config.json`, feed `images` (`uint8[1, 3, H, W]` for
 * `docling-layout-heron-onnx`, or `float32[1, 3, H, W]` when declared by `session.inputMetadata`) and
 * `orig_target_sizes` (`int64[1, 2]` = `[width, height]`), and decode `[labels, boxes, scores]` with
 * score thresholding, bounding-box clamping, class-aware NMS, and a hard per-page detection cap.
 */

export const ONNX_LAYOUT_MODEL_DIR_ENV = 'EASYCONVERT_OCR_LAYOUT_ONNX_DIR';
export const ONNX_LAYOUT_DEFAULT_MODEL_DIR = '/opt/ocr-layout-onnx';
export const ONNX_LAYOUT_MODEL_FILE = 'model.onnx';
export const ONNX_LAYOUT_CONFIG_FILE = 'config.json';
export const ONNX_LAYOUT_PREPROCESSOR_FILE = 'preprocessor_config.json';

export const ONNX_LAYOUT_DEFAULT_INPUT_SIZE = 640;
export const ONNX_LAYOUT_MIN_INPUT_SIZE = 64;
export const ONNX_LAYOUT_MAX_INPUT_SIZE = 2048;
export const ONNX_LAYOUT_DEFAULT_SCORE_THRESHOLD = 0.3;
export const ONNX_LAYOUT_DEFAULT_IOU_THRESHOLD = 0.5;
export const ONNX_LAYOUT_MAX_DETECTIONS = 512;
export const ONNX_LAYOUT_MAX_QUERIES = 10_000;
export const ONNX_LAYOUT_MAX_CONFIG_BYTES = 256 * 1024;
export const ONNX_LAYOUT_MAX_LABELS = 128;

/** Pinned provenance metadata for the default opt-in learned layout model (policy decision 548). */
export const ONNX_LAYOUT_MODEL_PROVENANCE = {
  repoId: 'docling-project/docling-layout-heron-onnx',
  baseModel: 'docling-project/docling-layout-heron',
  architecture: 'RTDetrV2ForObjectDetection',
  license: 'Apache-2.0',
  revision: '40bde044036bb181c130ddf6c51792187268748f',
  files: {
    'model.onnx': {
      bytes: 171_220_471,
      sha256: '59c81a3a2923042d85034ffc487f8f47e4854117e879aef89b2b9f728fb4922a',
    },
    'config.json': {
      bytes: 878,
      sha256: 'c6e67b6cdf64fa245779d0409bb994aa96e8c1790e15ec07a65843628e232180',
    },
    'preprocessor_config.json': {
      bytes: 445,
      sha256: '54d086cf0d7d371f7fac36e5d3a0dae31e211298affc816106cc376506799d58',
    },
  },
  technicalReport: 'https://arxiv.org/abs/2509.11720',
  trainingDatasets: [
    { name: 'canonical-DocLayNet', license: 'CDLA-Permissive-1.0' },
    { name: 'WordScape', license: 'CC BY-SA 4.0' },
    { name: 'DocLayNet-v2', license: 'internal (unpublished)' },
  ],
} as const;

export const HERON_LAYOUT_LABELS = [
  'caption',
  'footnote',
  'formula',
  'list_item',
  'page_footer',
  'page_header',
  'picture',
  'section_header',
  'table',
  'text',
  'title',
  'document_index',
  'code',
  'checkbox_selected',
  'checkbox_unselected',
  'form',
  'key_value_region',
] as const;

export type HeronLayoutLabel = (typeof HERON_LAYOUT_LABELS)[number];
const HERON_LABEL_SET: ReadonlySet<string> = new Set(HERON_LAYOUT_LABELS);

/** Maps one of the 17 DocLayNet/Heron class labels to a semantic `DlaBlockType`. */
export function mapHeronLabelToDlaBlockType(label: HeronLayoutLabel): DlaBlockType {
  switch (label) {
    case 'page_header':
      return 'header';
    case 'page_footer':
    case 'footnote':
      return 'footer';
    case 'title':
    case 'section_header':
      return 'heading';
    case 'list_item':
    case 'document_index':
    case 'checkbox_selected':
    case 'checkbox_unselected':
      return 'list_item';
    case 'table':
    case 'form':
      return 'table';
    case 'picture':
      return 'figure';
    case 'caption':
      return 'caption';
    case 'text':
    case 'formula':
    case 'code':
    case 'key_value_region':
      return 'paragraph';
    default: {
      const exhaustive: never = label;
      return exhaustive;
    }
  }
}

/** Maps a raw label string from `config.json` to a `DlaBlockType`, defaulting unrecognized labels to `'paragraph'`. */
export function mapLearnedLabelToDlaBlockType(rawLabel: string): DlaBlockType {
  const normalized = rawLabel.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (HERON_LABEL_SET.has(normalized)) {
    return mapHeronLabelToDlaBlockType(normalized as HeronLayoutLabel);
  }
  return 'paragraph';
}

export interface OnnxLayoutPreprocessorConfig {
  width: number;
  height: number;
  doRescale: boolean;
  rescaleFactor: number;
  doNormalize: boolean;
  imageMean: readonly [number, number, number];
  imageStd: readonly [number, number, number];
}

export interface OnnxLayoutModelConfig {
  id2label: Readonly<Record<number, string>>;
  preprocessor: OnnxLayoutPreprocessorConfig;
}

export interface OnnxLayoutPageInput {
  /** Original displayed page width in pixels. */
  width: number;
  /** Original displayed page height in pixels. */
  height: number;
  /** Model input width after bilinear resize (640 for Heron). */
  inputWidth: number;
  /** Model input height after bilinear resize (640 for Heron). */
  inputHeight: number;
  /** Interleaved RGB uint8 pixels of size `3 * inputWidth * inputHeight`. */
  rgb: Uint8Array;
}

export type LearnedLayoutRegion = DlaLayoutRegion;

export interface OnnxLayoutResult {
  width: number;
  height: number;
  regions: LearnedLayoutRegion[];
}

export interface OrtLayoutTensor {
  readonly data: ArrayLike<number | bigint>;
  readonly dims: readonly number[];
}

export interface OrtLayoutInputMetadata {
  readonly name?: string;
  readonly type?: string;
}

export interface OrtLayoutSession {
  readonly inputNames: readonly string[];
  readonly inputMetadata?: readonly OrtLayoutInputMetadata[];
  readonly outputNames?: readonly string[];
  run(feeds: Record<string, OrtLayoutTensor>): Promise<Record<string, OrtLayoutTensor>>;
  release?(): Promise<void>;
}

export interface OnnxLayoutRuntime {
  InferenceSession: { create(file: string, options: Record<string, unknown>): Promise<OrtLayoutSession> };
  Tensor: new (
    type: 'uint8' | 'float32' | 'int64',
    data: Uint8Array | Float32Array | BigInt64Array,
    dims: number[]
  ) => OrtLayoutTensor;
}

export interface OnnxLayoutRunOptions {
  modelDir?: string;
  threads?: number;
  scoreThreshold?: number;
  iouThreshold?: number;
  maxDetections?: number;
  runtime?: OnnxLayoutRuntime;
  signal?: AbortSignal;
}

export interface OnnxLayoutPrepareOptions {
  modelDir?: string;
  inputWidth?: number;
  inputHeight?: number;
  quarterTurn?: 0 | 90 | 180 | 270;
}

const ONNX_RUNTIME_PACKAGE: string = 'onnxruntime-node';

function readBoundedJsonFile(filePath: string, label: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) {
    throw new OcrEngineUnavailableError(`The ONNX layout model file '${label}' is missing at '${filePath}'.`);
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size > ONNX_LAYOUT_MAX_CONFIG_BYTES) {
    throw new ConversionFailedError(`The ONNX layout file '${label}' exceeds the ${ONNX_LAYOUT_MAX_CONFIG_BYTES}-byte limit.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    throw new ConversionFailedError(`The ONNX layout file '${label}' is not valid JSON.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConversionFailedError(`The ONNX layout file '${label}' must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function parseTriple(value: unknown, fallback: readonly [number, number, number], requireNonZero: boolean, field: string): readonly [number, number, number] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.length !== 3) {
    throw new ConversionFailedError(`The ONNX layout preprocessor field '${field}' must be a 3-number array.`);
  }
  const nums = value.map((entry) => Number(entry));
  for (const n of nums) {
    if (!Number.isFinite(n) || (requireNonZero && n === 0)) {
      throw new ConversionFailedError(`The ONNX layout preprocessor field '${field}' contains an invalid value.`);
    }
  }
  return [nums[0], nums[1], nums[2]];
}

function parseId2Label(configObj: Record<string, unknown>): Record<number, string> {
  const raw = configObj.id2label;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConversionFailedError(`The ONNX layout '${ONNX_LAYOUT_CONFIG_FILE}' is missing 'id2label'.`);
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0 || entries.length > ONNX_LAYOUT_MAX_LABELS) {
    throw new ConversionFailedError(`The ONNX layout 'id2label' must have 1..${ONNX_LAYOUT_MAX_LABELS} labels.`);
  }
  const map: Record<number, string> = {};
  for (const [key, value] of entries) {
    const id = Number(key);
    if (!Number.isInteger(id) || id < 0 || typeof value !== 'string' || !value.trim() || value.length > 64) {
      throw new ConversionFailedError(`The ONNX layout 'id2label' entry '${key}' is invalid.`);
    }
    map[id] = value.trim().toLowerCase();
  }
  return map;
}

function parsePreprocessorConfig(raw: Record<string, unknown>): OnnxLayoutPreprocessorConfig {
  const sizeObj = raw.size as { width?: unknown; height?: unknown } | undefined;
  const width = sizeObj?.width === undefined ? ONNX_LAYOUT_DEFAULT_INPUT_SIZE : Number(sizeObj.width);
  const height = sizeObj?.height === undefined ? ONNX_LAYOUT_DEFAULT_INPUT_SIZE : Number(sizeObj.height);
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < ONNX_LAYOUT_MIN_INPUT_SIZE ||
    width > ONNX_LAYOUT_MAX_INPUT_SIZE ||
    height < ONNX_LAYOUT_MIN_INPUT_SIZE ||
    height > ONNX_LAYOUT_MAX_INPUT_SIZE
  ) {
    throw new ConversionFailedError(
      `The ONNX layout input size must be integers within [${ONNX_LAYOUT_MIN_INPUT_SIZE}, ${ONNX_LAYOUT_MAX_INPUT_SIZE}].`
    );
  }
  const doRescale = raw.do_rescale === true;
  const rescaleFactor = raw.rescale_factor === undefined ? 1 / 255 : Number(raw.rescale_factor);
  if (!Number.isFinite(rescaleFactor) || rescaleFactor <= 0) {
    throw new ConversionFailedError("The ONNX layout preprocessor field 'rescale_factor' must be positive.");
  }
  const doNormalize = raw.do_normalize === true;
  const imageMean = parseTriple(raw.image_mean, [0.485, 0.456, 0.406], false, 'image_mean');
  const imageStd = parseTriple(raw.image_std, [0.229, 0.224, 0.225], true, 'image_std');
  return { width, height, doRescale, rescaleFactor, doNormalize, imageMean, imageStd };
}

/** Loads and validates `config.json` and `preprocessor_config.json` from a layout model directory. */
export function loadOnnxLayoutConfig(modelDir: string): OnnxLayoutModelConfig {
  const configObj = readBoundedJsonFile(path.join(modelDir, ONNX_LAYOUT_CONFIG_FILE), ONNX_LAYOUT_CONFIG_FILE);
  const preObj = readBoundedJsonFile(path.join(modelDir, ONNX_LAYOUT_PREPROCESSOR_FILE), ONNX_LAYOUT_PREPROCESSOR_FILE);
  return {
    id2label: parseId2Label(configObj),
    preprocessor: parsePreprocessorConfig(preObj),
  };
}

/**
 * Converts interleaved uint8 RGB bytes into planar NCHW `Uint8Array` (`[1, 3, height, width]`)
 * for ONNX models such as `docling-layout-heron-onnx` that accept `uint8` `images` directly.
 */
export function buildLayoutImageUint8Tensor(rgb: Uint8Array, width: number, height: number): Uint8Array {
  const pixelCount = width * height;
  if (rgb.length !== 3 * pixelCount) {
    throw new ConversionFailedError('The layout RGB buffer size does not match the input dimensions.');
  }
  const out = new Uint8Array(3 * pixelCount);
  const gBase = pixelCount;
  const bBase = pixelCount * 2;
  for (let i = 0, p = 0; i < pixelCount; i++, p += 3) {
    out[i] = rgb[p];
    out[gBase + i] = rgb[p + 1];
    out[bBase + i] = rgb[p + 2];
  }
  return out;
}

/**
 * Converts interleaved uint8 RGB bytes into NCHW `Float32Array` (`[1, 3, height, width]`), honoring
 * `doRescale` and `doNormalize` from `preprocessor_config.json`.
 */
export function buildLayoutImageTensor(
  rgb: Uint8Array,
  width: number,
  height: number,
  preprocessor: OnnxLayoutPreprocessorConfig
): Float32Array {
  const pixelCount = width * height;
  if (rgb.length !== 3 * pixelCount) {
    throw new ConversionFailedError('The layout RGB buffer size does not match the input dimensions.');
  }
  const out = new Float32Array(3 * pixelCount);
  const rescale = preprocessor.doRescale ? preprocessor.rescaleFactor : 1;
  for (let c = 0; c < 3; c++) {
    const base = c * pixelCount;
    const mean = preprocessor.doNormalize ? preprocessor.imageMean[c] : 0;
    const invStd = preprocessor.doNormalize ? 1 / preprocessor.imageStd[c] : 1;
    const scale = rescale * invStd;
    const offset = mean * invStd;
    for (let i = 0; i < pixelCount; i++) {
      out[base + i] = rgb[i * 3 + c] * scale - offset;
    }
  }
  return out;
}

/** Decodes an untrusted image buffer on the host and produces resized raw RGB pixels for the sandboxed layout child. */
export async function prepareOnnxLayoutInput(
  imageBuffer: Buffer,
  options: OnnxLayoutPrepareOptions = {}
): Promise<OnnxLayoutPageInput> {
  try {
    const meta = await assertEncodedImageWithinLimit(imageBuffer);
    let targetW = options.inputWidth ?? ONNX_LAYOUT_DEFAULT_INPUT_SIZE;
    let targetH = options.inputHeight ?? ONNX_LAYOUT_DEFAULT_INPUT_SIZE;
    if (options.inputWidth === undefined && options.inputHeight === undefined && options.modelDir) {
      const pre = loadOnnxLayoutConfig(options.modelDir).preprocessor;
      targetW = pre.width;
      targetH = pre.height;
    }
    const exifSwaps = meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8;
    const orientedW = exifSwaps ? meta.height! : meta.width!;
    const orientedH = exifSwaps ? meta.width! : meta.height!;
    const turnSwaps = options.quarterTurn === 90 || options.quarterTurn === 270;
    const pageWidth = turnSwaps ? orientedH : orientedW;
    const pageHeight = turnSwaps ? orientedW : orientedH;

    let pipeline = openLimitedSharp(imageBuffer).autoOrient();
    if (options.quarterTurn) pipeline = pipeline.rotate(options.quarterTurn);
    const resized = await pipeline
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .removeAlpha()
      .resize(targetW, targetH, { fit: 'fill', kernel: 'linear' })
      .raw()
      .toBuffer();
    return {
      width: pageWidth,
      height: pageHeight,
      inputWidth: targetW,
      inputHeight: targetH,
      rgb: new Uint8Array(resized.buffer, resized.byteOffset, resized.length),
    };
  } catch (err) {
    rethrowInputPixelLimit(err);
    if (err instanceof OcrEngineUnavailableError || err instanceof ConversionFailedError) throw err;
    throw new ConversionFailedError('Invalid image: the layout model input could not be decoded.');
  }
}

function boxIoU(a: LearnedLayoutRegion['bbox'], b: LearnedLayoutRegion['bbox']): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return 0;
  const inter = (x2 - x1) * (y2 - y1);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

function applyClassAwareNms(candidates: LearnedLayoutRegion[], iouThreshold: number, maxDetections: number): LearnedLayoutRegion[] {
  candidates.sort((a, b) => b.score - a.score);
  const kept: LearnedLayoutRegion[] = [];
  for (const candidate of candidates) {
    if (kept.length >= maxDetections) break;
    let suppressed = false;
    for (const prev of kept) {
      if (prev.label === candidate.label && boxIoU(prev.bbox, candidate.bbox) >= iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) kept.push(candidate);
  }
  return kept;
}

export interface RawLayoutDetections {
  labels: ArrayLike<number | bigint>;
  boxes: ArrayLike<number>;
  scores: ArrayLike<number>;
}

export interface LayoutPostprocessOptions {
  width: number;
  height: number;
  id2label: Readonly<Record<number, string>>;
  scoreThreshold?: number;
  iouThreshold?: number;
  maxDetections?: number;
}

/** Filters, clamps, maps labels, and runs class-aware NMS on raw `[labels, boxes, scores]` detections. */
export function postprocessLayoutDetections(
  raw: RawLayoutDetections,
  options: LayoutPostprocessOptions
): LearnedLayoutRegion[] {
  if (!Number.isFinite(options.width) || !Number.isFinite(options.height) || options.width <= 0 || options.height <= 0) {
    return [];
  }
  const scoreThreshold = options.scoreThreshold ?? ONNX_LAYOUT_DEFAULT_SCORE_THRESHOLD;
  const iouThreshold = options.iouThreshold ?? ONNX_LAYOUT_DEFAULT_IOU_THRESHOLD;
  const maxDetections = Math.min(ONNX_LAYOUT_MAX_DETECTIONS, Math.max(1, options.maxDetections ?? ONNX_LAYOUT_MAX_DETECTIONS));
  const count = Math.min(
    ONNX_LAYOUT_MAX_QUERIES,
    raw.labels.length,
    raw.scores.length,
    Math.floor(raw.boxes.length / 4)
  );
  const candidates: LearnedLayoutRegion[] = [];

  for (let i = 0; i < count; i++) {
    const score = Number(raw.scores[i]);
    if (!Number.isFinite(score) || score < scoreThreshold || score < 0 || score > 1) continue;
    const labelId = Number(raw.labels[i]);
    if (!Number.isInteger(labelId) || !Object.hasOwn(options.id2label, labelId)) continue;
    const rawX1 = Number(raw.boxes[i * 4]);
    const rawY1 = Number(raw.boxes[i * 4 + 1]);
    const rawX2 = Number(raw.boxes[i * 4 + 2]);
    const rawY2 = Number(raw.boxes[i * 4 + 3]);
    if (!Number.isFinite(rawX1) || !Number.isFinite(rawY1) || !Number.isFinite(rawX2) || !Number.isFinite(rawY2)) continue;
    const x1 = Math.max(0, Math.min(options.width, Math.min(rawX1, rawX2)));
    const y1 = Math.max(0, Math.min(options.height, Math.min(rawY1, rawY2)));
    const x2 = Math.max(0, Math.min(options.width, Math.max(rawX1, rawX2)));
    const y2 = Math.max(0, Math.min(options.height, Math.max(rawY1, rawY2)));
    if (x2 - x1 < 1 || y2 - y1 < 1) continue;
    const label = options.id2label[labelId];
    candidates.push({
      label,
      blockType: mapLearnedLabelToDlaBlockType(label),
      score,
      bbox: { x: x1, y: y1, width: x2 - x1, height: y2 - y1 },
    });
  }

  return applyClassAwareNms(candidates, iouThreshold, maxDetections);
}

function decodeLogitsAndBoxes(
  logits: OrtLayoutTensor,
  predBoxes: OrtLayoutTensor,
  width: number,
  height: number
): RawLayoutDetections {
  const rawQueries = logits.dims.length >= 2 ? logits.dims[logits.dims.length - 2] : 0;
  const rawClasses = logits.dims.length >= 1 ? logits.dims[logits.dims.length - 1] : 0;
  if (rawQueries <= 0 || rawClasses <= 0 || rawClasses > ONNX_LAYOUT_MAX_LABELS) {
    throw new ConversionFailedError('The ONNX layout model returned invalid logits dimensions.');
  }
  const numQueries = Math.min(
    ONNX_LAYOUT_MAX_QUERIES,
    rawQueries,
    Math.floor(logits.data.length / rawClasses),
    Math.floor(predBoxes.data.length / 4)
  );
  const numClasses = rawClasses;
  const labels: number[] = [];
  const scores: number[] = [];
  const boxes: number[] = [];

  for (let q = 0; q < numQueries; q++) {
    let bestClass = -1;
    let bestProb = 0;
    const base = q * numClasses;
    for (let c = 0; c < numClasses; c++) {
      const logit = Number(logits.data[base + c]);
      const prob = 1 / (1 + Math.exp(-logit));
      if (prob > bestProb) {
        bestProb = prob;
        bestClass = c;
      }
    }
    const cx = Number(predBoxes.data[q * 4]) * width;
    const cy = Number(predBoxes.data[q * 4 + 1]) * height;
    const bw = Number(predBoxes.data[q * 4 + 2]) * width;
    const bh = Number(predBoxes.data[q * 4 + 3]) * height;
    labels.push(bestClass);
    scores.push(bestProb);
    boxes.push(cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2);
  }
  return { labels, boxes, scores };
}

interface LoadedLayoutModel {
  session: OrtLayoutSession;
  config: OnnxLayoutModelConfig;
  runtime: OnnxLayoutRuntime;
}

const loadedModels = new Map<string, Promise<LoadedLayoutModel>>();

async function loadOnnxRuntime(): Promise<OnnxLayoutRuntime> {
  try {
    // Boundary cast: dynamic optional import of onnxruntime-node narrowed to the minimal OnnxLayoutRuntime interface.
    return (await import(ONNX_RUNTIME_PACKAGE)) as unknown as OnnxLayoutRuntime;
  } catch {
    throw new OcrEngineUnavailableError("The ONNX layout engine needs the 'onnxruntime-node' package, which is not installed.");
  }
}

async function getLoadedLayoutModel(
  modelDir: string,
  threads: number,
  injectedRuntime?: OnnxLayoutRuntime
): Promise<LoadedLayoutModel> {
  const key = injectedRuntime ? '' : `${path.resolve(modelDir)}:${threads}`;
  if (key && loadedModels.has(key)) return loadedModels.get(key)!;

  const loadPromise = (async () => {
    const modelPath = path.join(modelDir, ONNX_LAYOUT_MODEL_FILE);
    if (!fs.existsSync(modelPath)) {
      throw new OcrEngineUnavailableError(`The ONNX layout model '${ONNX_LAYOUT_MODEL_FILE}' is not in '${modelDir}'.`);
    }
    const config = loadOnnxLayoutConfig(modelDir);
    const runtime = injectedRuntime ?? (await loadOnnxRuntime());
    const session = await runtime.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      intraOpNumThreads: Math.max(1, threads),
      interOpNumThreads: 1,
      graphOptimizationLevel: 'all',
    });
    return { session, config, runtime };
  })();

  if (key) {
    loadedModels.set(key, loadPromise);
    loadPromise.catch(() => loadedModels.delete(key));
  }
  return loadPromise;
}

/** Loads the ONNX layout model and configs into memory ahead of the first page request. */
export async function warmOnnxLayout(
  modelDir: string,
  threads: number = availableCpus(),
  runtime?: OnnxLayoutRuntime
): Promise<void> {
  await getLoadedLayoutModel(modelDir, threads, runtime);
}

/** Releases all cached ONNX layout sessions. */
export async function releaseOnnxLayoutSessions(): Promise<void> {
  const entries = [...loadedModels.values()];
  loadedModels.clear();
  for (const pending of entries) {
    try {
      const loaded = await pending;
      await loaded.session.release?.();
    } catch {
      // ignore failed or already-released sessions
    }
  }
}

function extractRawDetections(
  session: OrtLayoutSession,
  outputs: Record<string, OrtLayoutTensor>,
  width: number,
  height: number
): RawLayoutDetections {
  const names = session.outputNames && session.outputNames.length > 0 ? [...session.outputNames] : Object.keys(outputs);
  if (outputs.labels && outputs.boxes && outputs.scores) {
    return {
      labels: outputs.labels.data,
      boxes: outputs.boxes.data as ArrayLike<number>,
      scores: outputs.scores.data as ArrayLike<number>,
    };
  }
  if (names.length >= 3) {
    return {
      labels: outputs[names[0]].data,
      boxes: outputs[names[1]].data as ArrayLike<number>,
      scores: outputs[names[2]].data as ArrayLike<number>,
    };
  }
  if (outputs.logits && outputs.pred_boxes) {
    return decodeLogitsAndBoxes(outputs.logits, outputs.pred_boxes, width, height);
  }
  if (names.length === 2) {
    return decodeLogitsAndBoxes(outputs[names[0]], outputs[names[1]], width, height);
  }
  throw new ConversionFailedError(`Unexpected ONNX layout model output schema (${names.join(', ')}).`);
}

function resolveImageInputName(inputNames: readonly string[]): string | undefined {
  if (inputNames.includes('images')) return 'images';
  if (inputNames.includes('pixel_values')) return 'pixel_values';
  return inputNames[0];
}

function resolveImageInputType(session: OrtLayoutSession, imageInputName: string): 'uint8' | 'float32' {
  const metaList = session.inputMetadata;
  if (Array.isArray(metaList) && metaList.length > 0) {
    const idx = session.inputNames.indexOf(imageInputName);
    const entry = metaList.find((item) => item?.name === imageInputName) ?? (idx >= 0 ? metaList[idx] : undefined);
    if (entry?.type === 'uint8') return 'uint8';
  }
  return 'float32';
}

/** Runs ONNX layout detection on a host-decoded, resized RGB page input. */
export async function detectLayoutOnnxInput(
  input: OnnxLayoutPageInput,
  options: OnnxLayoutRunOptions = {}
): Promise<OnnxLayoutResult> {
  options.signal?.throwIfAborted();
  const modelDir = options.modelDir ?? readConfigVar(ONNX_LAYOUT_MODEL_DIR_ENV)?.trim() ?? ONNX_LAYOUT_DEFAULT_MODEL_DIR;
  const threads = options.threads ?? availableCpus();
  const { session, config, runtime } = await getLoadedLayoutModel(modelDir, threads, options.runtime);
  options.signal?.throwIfAborted();

  if (input.inputWidth !== config.preprocessor.width || input.inputHeight !== config.preprocessor.height) {
    throw new ConversionFailedError(
      `Layout input dimensions ${input.inputWidth}x${input.inputHeight} do not match preprocessor ${config.preprocessor.width}x${config.preprocessor.height}.`
    );
  }

  const imageInputName = resolveImageInputName(session.inputNames);
  if (!imageInputName) {
    throw new ConversionFailedError('The ONNX layout model declares no input tensors.');
  }

  const imageDtype = resolveImageInputType(session, imageInputName);
  const imageTensor =
    imageDtype === 'uint8'
      ? new runtime.Tensor(
          'uint8',
          buildLayoutImageUint8Tensor(input.rgb, input.inputWidth, input.inputHeight),
          [1, 3, input.inputHeight, input.inputWidth]
        )
      : new runtime.Tensor(
          'float32',
          buildLayoutImageTensor(input.rgb, input.inputWidth, input.inputHeight, config.preprocessor),
          [1, 3, input.inputHeight, input.inputWidth]
        );

  const feeds: Record<string, OrtLayoutTensor> = {
    [imageInputName]: imageTensor,
  };
  if (session.inputNames.includes('orig_target_sizes')) {
    feeds.orig_target_sizes = new runtime.Tensor(
      'int64',
      BigInt64Array.from([BigInt(input.width), BigInt(input.height)]),
      [1, 2]
    );
  }

  const outputs = await session.run(feeds);
  options.signal?.throwIfAborted();

  const raw = extractRawDetections(session, outputs, input.width, input.height);
  const regions = postprocessLayoutDetections(raw, {
    width: input.width,
    height: input.height,
    id2label: config.id2label,
    scoreThreshold: options.scoreThreshold,
    iouThreshold: options.iouThreshold,
    maxDetections: options.maxDetections,
  });

  return { width: input.width, height: input.height, regions };
}
