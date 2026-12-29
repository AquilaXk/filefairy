import fs from 'node:fs';
import path from 'node:path';
import { readConfigVar } from '../config';
import { availableCpus } from '../workers/available-cpus';
import { OcrEngineUnavailableError } from '../types';
import { OCR_SMALL_CROP_MAX_HEIGHT_PX } from './ocr-config';
import type { OcrGeometry } from './ocr-geometry';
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
  ARC_MAX_FILL_RATIO,
  ARC_MIN_COMP_SCORE,
  ARC_MIN_PIXELS,
  cropLineArc,
  cropLineCurve,
  cropLineQuad,
  detectWarpedGeometryFromExtrema,
  fitPolarArcFromMask,
  scaleArc,
  scaleCurve,
  scaleQuad,
  solveProjectiveHomography,
  widenArcEnds,
  widenCurveEnds,
  widenQuadEnds,
  writeBilinearPixel,
  type CurveSlice,
  type PolarArc,
  type QuadPoints,
} from './ocr-onnx-warp';
import {
  detectColumnGutters,
  sortLineBlocksTopological,
  type ColumnGutter,
  type OcrLineBlock,
  type OcrResult,
  type OcrWord,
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

/**
 * The line recognizers of the model directory. The detector is shared; Korean keeps the file names the first version used, and the
 * optional PP-OCRv5 mobile recognizers sit beside it under their canonical RapidOCR/PaddleOCR script names.
 */
export type OnnxRecognizer = 'kor' | 'eng' | 'cjk' | 'latin' | 'arabic' | 'eslav';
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
export const DB_BINARY_THRESHOLD = 0.3;
export const DB_BOX_SCORE_THRESHOLD = 0.6;
/** Lower in-memory retry threshold on the already-computed probability map when a marked page yields zero boxes at 0.6 (policy decision 649). */
export const DB_BOX_RETRY_SCORE_THRESHOLD = 0.45;
export const DB_UNCLIP_RATIO = 1.5;
const DB_MIN_BOX_SIDE = 3;
const DB_MAX_BOXES = 2000;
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
export const RECOGNIZER_HEIGHT = 48;
const RECOGNIZER_MIN_WIDTH = 8;
const RECOGNIZER_MAX_WIDTH = 6400;
/** Upper bound on crops grouped into one recognizer batch, bounded further by `RECOGNIZER_MAX_PADDING_COLS` so short lines are not padded to a long line's width. Four keeps arm64 L2 activation working sets compact and bounds recognizer arena RSS so four script sessions stay resident. */
export const RECOGNIZER_MAX_BATCH = 4;
export const RECOGNIZER_MAX_PADDING_COLS = 320;
const RECOGNIZER_TIME_PER_PIXEL = 8;
/** A column counts as ink when this many of its pixels are darker than the strip's own midpoint; a lone speckle is not ink. */
const GAP_INK_COLUMN_PIXELS = 2;
/** Ink is darker than this share of the way from the strip's paper level to its darkest level; light strokes still count. */
const GAP_INK_LEVEL = 0.35;
/** A gap between words is also at least this many times the median blank run of the strip (typefaces with wide syllable spacing). */
const GAP_MEDIAN_FACTOR = 2.4;
/** The recognizer's own space probability between two characters that settles a space by itself ... */
const SPACE_PROBABILITY = 0.1;
/** ... and the lower one that settles it when the strip also shows a gap there. */
const SPACE_PROBABILITY_WITH_GAP = 0.003;
/** A run of ink-free columns at least this share of the strip height wide is a gap between words. */
const GAP_MIN_HEIGHT_SHARE = 0.25;

export { ONNX_OCR_CLS_FILE, ONNX_OCR_HTR_DICT_FILE, ONNX_OCR_HTR_FILE };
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

/** A rectangle at any angle: centre, length along its own x axis, length along its y axis, and that axis' angle (radians). */
export interface RotatedBox {
  cx: number;
  cy: number;
  width: number;
  height: number;
  angle: number;
  score: number;
  /** Optional 4-point unclipped perspective quad (TL, TR, BR, BL) for trapezoidal perspective crops. */
  quad?: QuadPoints;
  /** Optional 5-slice vertical centerline profile for arched/curved text line unbending. */
  curve?: CurveSlice[];
  /** Optional polar-band circular arc for extreme (>26 deg) curved text unrolling (policy decision 650). */
  arc?: PolarArc;
}

export interface DecodedLine {
  text: string;
  /** Mean probability of the emitted characters, 0..1. */
  confidence: number;
  /** One entry per character: the time step it was emitted at, and its probability. */
  chars: { char: string; step: number; probability: number; spaceBefore?: number }[];
  steps: number;
}

// --- detector input ---------------------------------------------------------------------------------------------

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

function normalizedPlanes(rgb: Uint8Array, count: number): Float32Array {
  const out = new Float32Array(3 * count);
  const baseG = count;
  const baseB = count * 2;
  for (let i = 0, p = 0; i < count; i++, p += 3) {
    out[i] = DETECTOR_LUT_R[rgb[p]];
    out[baseG + i] = DETECTOR_LUT_G[rgb[p + 1]];
    out[baseB + i] = DETECTOR_LUT_B[rgb[p + 2]];
  }
  return out;
}

// --- DB post-processing -----------------------------------------------------------------------------------------

function convexHull(points: [number, number][]): [number, number][] {
  const sorted = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length < 3) return sorted;
  const cross = (o: [number, number], a: [number, number], b: [number, number]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const build = (input: [number, number][]): [number, number][] => {
    const hull: [number, number][] = [];
    for (const p of input) {
      while (hull.length >= 2 && cross(hull[hull.length - 2], hull[hull.length - 1], p) <= 0) hull.pop();
      hull.push(p);
    }
    hull.pop();
    return hull;
  };
  return [...build(sorted), ...build(sorted.slice().reverse())];
}

/**
 * The smallest rectangle around the points (one side lies along a hull edge), with its x axis turned into (-45, 45]
 * degrees so that a line of text has its length along x.
 */
export function minAreaBox(points: [number, number][]): Omit<RotatedBox, 'score'> | null {
  const hull = convexHull(points);
  if (hull.length < 3) return null;
  let best: { area: number; angle: number; minX: number; maxX: number; minY: number; maxY: number } | null = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, y] of hull) {
      const u = x * cos + y * sin;
      const v = -x * sin + y * cos;
      if (u < minX) minX = u;
      if (u > maxX) maxX = u;
      if (v < minY) minY = v;
      if (v > maxY) maxY = v;
    }
    const area = (maxX - minX) * (maxY - minY);
    if (!best || area < best.area) best = { area, angle, minX, maxX, minY, maxY };
  }
  if (!best) return null;
  let { angle } = best;
  let width = best.maxX - best.minX;
  let height = best.maxY - best.minY;
  const u = (best.minX + best.maxX) / 2;
  const v = (best.minY + best.maxY) / 2;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const cx = u * cos - v * sin;
  const cy = u * sin + v * cos;
  while (angle > Math.PI / 4) {
    angle -= Math.PI / 2;
    [width, height] = [height, width];
  }
  while (angle <= -Math.PI / 4) {
    angle += Math.PI / 2;
    [width, height] = [height, width];
  }
  return { cx, cy, width, height, angle };
}

/** Grows a rectangle on every side by area * ratio / perimeter, which is how the reference enlarges a shrunk text region. */
export function unclipBox<T extends Omit<RotatedBox, 'score'>>(box: T, ratio: number = DB_UNCLIP_RATIO): T {
  const distance = (box.width * box.height * ratio) / (2 * (box.width + box.height));
  return { ...box, width: box.width + 2 * distance, height: box.height + 2 * distance };
}

/**
 * Margin added to each end of a line's box before the recognizer reads it, as a share of the box height. The detector's box is the text
 * region enlarged by the reference's unclip rule, and at the product's detector size it often ends at or inside the last mark of a line: a full
 * stop is a few pixels of ink at the very end, and a strip cut through it, or with no background after it, makes the recognizer emit nothing
 * for it (a page of five Korean sentences, one to a line, lost all five final periods; see policy decision 246). The recognizer is trained on
 * strips with background on both sides, so the strip gets some. The layout (rows, columns) still uses the detector's own box.
 */
export const ONNX_LINE_END_MARGIN_SHARE = 0.3;

/** Aspect ratio above which a detected box is treated as vertical and rotated 90 degrees counterclockwise before recognition (PaddleOCR rule). */
export const ONNX_VERTICAL_BOX_ASPECT_RATIO = 1.5;
const VERTICAL_HORIZONTAL_HEIGHT_GUARD_FACTOR = 1.4;
const FRAGMENT_MERGE_MAX_ANGLE_RAD = 0.15;
const FRAGMENT_MERGE_MIN_Y_OVERLAP = 0.5;
const FRAGMENT_MERGE_MAX_CY_DELTA = 0.4;
const FRAGMENT_MERGE_MAX_HEIGHT_RATIO = 1.6;
const FRAGMENT_MERGE_MAX_GROWN_HEIGHT = 1.5;

function medianHorizontalBoxHeight(boxes: readonly RotatedBox[]): number | null {
  const heights: number[] = [];
  for (const b of boxes) {
    if (b.width >= b.height && Math.abs(b.angle) <= FRAGMENT_MERGE_MAX_ANGLE_RAD) {
      heights.push(b.height);
    }
  }
  if (heights.length < 2) return null;
  heights.sort((a, b) => a - b);
  return heights[heights.length >> 1];
}

/**
 * Decides whether a tall detected box (`height > 1.5 * width`) should be rotated 90 degrees counterclockwise
 * before cropping. Disables 90-degree rotation for scripts with no vertical writing mode (`arabic`) and for
 * short horizontal-height fragments (`height <= 1.4 * medianHorizontalHeight`) on horizontal scripts, while
 * keeping vertical rotation active for CJK/Korean tategaki and genuinely sideways rotated pages.
 */
export function shouldRotateVerticalBox(
  box: Omit<RotatedBox, 'score'>,
  recognizerKind: OnnxRecognizer,
  medianHorizontalHeight: number | null
): boolean {
  if (box.arc !== undefined) return false;
  if (box.height <= box.width * ONNX_VERTICAL_BOX_ASPECT_RATIO) return false;
  if (recognizerKind === 'arabic') return false;
  if (recognizerKind === 'cjk' || recognizerKind === 'kor') return true;
  if (medianHorizontalHeight !== null && box.height <= medianHorizontalHeight * VERTICAL_HORIZONTAL_HEIGHT_GUARD_FACTOR) {
    return false;
  }
  return true;
}

/** Raw RGB image slice passed to `mergeHorizontalRowFragments` for Arabic ink-verified inter-box gap bridging. */
export interface FragmentMergeImage {
  rgb: Uint8Array;
  width: number;
  height: number;
}

const ARABIC_GAP_BRIDGE_MIN_CONTRAST = 30;
const ARABIC_GAP_BRIDGE_MAX_FACTOR = 6.0;
const ARABIC_GAP_BRIDGE_MIN_INK_COL_SHARE = 0.25;
const ARABIC_GAP_BRIDGE_MIN_PEAK_HEIGHT_SHARE = 0.25;
const ARABIC_TIGHT_MAX_FRAGMENT_WIDTH_FACTOR = 6.5;

function sampleGapLuminance(
  image: FragmentMergeImage,
  bounds: { x0: number; y0: number; x1: number; y1: number }
): { low: number; high: number; paperMedian: number } {
  const { rgb, width } = image;
  const { x0, y0, x1, y1 } = bounds;
  const total = (x1 - x0) * (y1 - y0);
  const stride = Math.max(1, Math.floor(total / 256));
  const sample: number[] = [];
  let low = 255;
  let high = 0;
  let idx = 0;
  for (let y = y0; y < y1; y++) {
    const rowBase = y * width;
    for (let x = x0; x < x1; x++) {
      const p = (rowBase + x) * 3;
      const lum = (rgb[p] + (rgb[p + 1] << 1) + rgb[p + 2]) >>> 2;
      if (lum < low) low = lum;
      if (lum > high) high = lum;
      if (idx % stride === 0) sample.push(lum);
      idx++;
    }
  }
  sample.sort((a, b) => a - b);
  return { low, high, paperMedian: sample.length > 0 ? sample[sample.length >> 1] : high };
}

/**
 * True when the raw RGB gap between two same-row Arabic boxes contains dense dark (or light-on-dark) ink
 * consistent with unboxed embedded numerals (such as `2026-12-27`), and false on empty whitespace gutters or thin rules.
 */
function gapContainsDenseInk(
  image: FragmentMergeImage,
  bounds: { x0: number; y0: number; x1: number; y1: number }
): boolean {
  const x0 = Math.max(0, Math.floor(bounds.x0));
  const x1 = Math.min(image.width, Math.ceil(bounds.x1));
  const y0 = Math.max(0, Math.floor(bounds.y0));
  const y1 = Math.min(image.height, Math.ceil(bounds.y1));
  const gapW = x1 - x0;
  const gapH = y1 - y0;
  if (gapW < 4 || gapH < 6) return false;
  const { low, high, paperMedian } = sampleGapLuminance(image, { x0, y0, x1, y1 });
  const spread = high - low;
  if (spread < ARABIC_GAP_BRIDGE_MIN_CONTRAST) return false;
  const isDarkBg = paperMedian < (low + high) * 0.5;
  const threshold = isDarkBg ? low + GAP_INK_LEVEL * spread : high - GAP_INK_LEVEL * spread;
  const { rgb, width } = image;
  let inkCols = 0;
  let maxColInk = 0;
  for (let x = x0; x < x1; x++) {
    let colInk = 0;
    for (let y = y0; y < y1; y++) {
      const p = (y * width + x) * 3;
      const lum = (rgb[p] + (rgb[p + 1] << 1) + rgb[p + 2]) >>> 2;
      if (isDarkBg ? lum > threshold : lum < threshold) colInk++;
    }
    if (colInk >= GAP_INK_COLUMN_PIXELS) inkCols++;
    if (colInk > maxColInk) maxColInk = colInk;
  }
  return (
    inkCols >= gapW * ARABIC_GAP_BRIDGE_MIN_INK_COL_SHARE &&
    maxColInk >= gapH * ARABIC_GAP_BRIDGE_MIN_PEAK_HEIGHT_SHARE
  );
}

function canMergeRowFragments(
  a: RotatedBox,
  b: RotatedBox,
  isArabic: boolean,
  image?: FragmentMergeImage
): boolean {
  const minH = Math.min(a.height, b.height);
  const maxH = Math.max(a.height, b.height);
  if (minH <= 0 || maxH > minH * FRAGMENT_MERGE_MAX_HEIGHT_RATIO) return false;
  const aTop = a.cy - a.height * 0.5;
  const aBot = a.cy + a.height * 0.5;
  const bTop = b.cy - b.height * 0.5;
  const bBot = b.cy + b.height * 0.5;
  const yOverlap = Math.min(aBot, bBot) - Math.max(aTop, bTop);
  if (yOverlap < minH * FRAGMENT_MERGE_MIN_Y_OVERLAP) return false;
  if (Math.abs(a.cy - b.cy) > minH * FRAGMENT_MERGE_MAX_CY_DELTA) return false;
  const grownH = Math.max(aBot, bBot) - Math.min(aTop, bTop);
  if (grownH > maxH * FRAGMENT_MERGE_MAX_GROWN_HEIGHT) return false;

  const aRight = a.cx + a.width * 0.5;
  const bLeft = b.cx - b.width * 0.5;
  const gap = bLeft - aRight;
  const maxGap = (isArabic ? 0.55 : 0.25) * minH;
  const minGap = -0.5 * Math.min(a.width, b.width);
  if (gap >= minGap && gap <= maxGap) {
    const maxFragmentWidth = (isArabic ? ARABIC_TIGHT_MAX_FRAGMENT_WIDTH_FACTOR : 2.5) * maxH;
    return Math.min(a.width, b.width) <= maxFragmentWidth;
  }
  if (isArabic && image !== undefined && gap > maxGap && gap <= ARABIC_GAP_BRIDGE_MAX_FACTOR * minH) {
    return gapContainsDenseInk(image, {
      x0: aRight,
      y0: Math.min(aTop, bTop),
      x1: bLeft,
      y1: Math.max(aBot, bBot),
    });
  }
  return false;
}

function mergeTwoRotatedBoxes(a: RotatedBox, b: RotatedBox): RotatedBox {
  const x0 = Math.min(a.cx - a.width * 0.5, b.cx - b.width * 0.5);
  const x1 = Math.max(a.cx + a.width * 0.5, b.cx + b.width * 0.5);
  const y0 = Math.min(a.cy - a.height * 0.5, b.cy - b.height * 0.5);
  const y1 = Math.max(a.cy + a.height * 0.5, b.cy + b.height * 0.5);
  const aArea = Math.max(1, a.width * a.height);
  const bArea = Math.max(1, b.width * b.height);
  return {
    cx: (x0 + x1) * 0.5,
    cy: (y0 + y1) * 0.5,
    width: x1 - x0,
    height: y1 - y0,
    angle: (a.angle * aArea + b.angle * bArea) / (aArea + bArea),
    score: Math.max(a.score, b.score),
  };
}

/**
 * Clean-room pre-crop horizontal fragment merge inspired by the Apache-2.0 EasyOCR `group_text_box`
 * pattern: rejoins narrow same-row sub-word fragments (such as tight-leading Arabic cursive clusters)
 * before cropping so the recognizer receives full word context without merging across column gutters.
 */
export function mergeHorizontalRowFragments(
  boxes: readonly RotatedBox[],
  recognizerKind: OnnxRecognizer,
  pageWidth: number,
  image?: FragmentMergeImage
): RotatedBox[] {
  if (boxes.length < 2) return boxes.slice();
  if (setInColumns(boxes.slice(), pageWidth)) return boxes.slice();
  const isArabic = recognizerKind === 'arabic';
  const allowVerticalScript = recognizerKind === 'cjk' || recognizerKind === 'kor';
  const keptAside: RotatedBox[] = [];
  const candidates: RotatedBox[] = [];
  for (const box of boxes) {
    const isTallVertical = allowVerticalScript && box.height > box.width * ONNX_VERTICAL_BOX_ASPECT_RATIO;
    if (box.arc !== undefined || isTallVertical || Math.abs(box.angle) > FRAGMENT_MERGE_MAX_ANGLE_RAD) {
      keptAside.push(box);
    } else {
      candidates.push(box);
    }
  }
  if (candidates.length < 2) return boxes.slice();
  // Group into horizontal rows by y-center overlap, then sort left-to-right and merge tight fragments.
  candidates.sort((a, b) => a.cy - b.cy || a.cx - b.cx);
  const rows: RotatedBox[][] = [];
  for (const box of candidates) {
    const row = rows.find((r) => {
      const rep = r[0];
      const minH = Math.min(rep.height, box.height);
      const yOverlap =
        Math.min(rep.cy + rep.height * 0.5, box.cy + box.height * 0.5) -
        Math.max(rep.cy - rep.height * 0.5, box.cy - box.height * 0.5);
      return yOverlap >= minH * FRAGMENT_MERGE_MIN_Y_OVERLAP && Math.abs(rep.cy - box.cy) <= minH * FRAGMENT_MERGE_MAX_CY_DELTA;
    });
    if (row) row.push(box);
    else rows.push([box]);
  }
  const merged: RotatedBox[] = [...keptAside];
  for (const row of rows) {
    row.sort((a, b) => a.cx - a.width * 0.5 - (b.cx - b.width * 0.5));
    let current = row[0];
    for (let i = 1; i < row.length; i++) {
      if (canMergeRowFragments(current, row[i], isArabic, image)) {
        current = mergeTwoRotatedBoxes(current, row[i]);
      } else {
        merged.push(current);
        current = row[i];
      }
    }
    merged.push(current);
  }
  return merged;
}

/** Turns a tall vertical box (height > 1.5 * width) 90 degrees counterclockwise so its text runs horizontally for the recognizer. */
function orientCropBox<T extends Omit<RotatedBox, 'score'>>(box: T, allowVertical: boolean = true): T {
  if (allowVertical && box.height > box.width * ONNX_VERTICAL_BOX_ASPECT_RATIO) {
    return { ...box, width: box.height, height: box.width, angle: box.angle + Math.PI / 2 };
  }
  return box;
}

/** The box with ONNX_LINE_END_MARGIN_SHARE of its cross-axis added at both ends of its length (the centre, angle and score stay). */
export function widenLineEnds(box: RotatedBox, allowVertical: boolean = true): RotatedBox {
  if (box.arc) {
    return { ...box, arc: widenArcEnds(box.arc, ONNX_LINE_END_MARGIN_SHARE) };
  }
  if (allowVertical && box.height > box.width * ONNX_VERTICAL_BOX_ASPECT_RATIO) {
    return { ...box, height: box.height + 2 * ONNX_LINE_END_MARGIN_SHARE * box.width };
  }
  return {
    ...box,
    width: box.width + 2 * ONNX_LINE_END_MARGIN_SHARE * box.height,
    ...(box.quad ? { quad: widenQuadEnds(box.quad, ONNX_LINE_END_MARGIN_SHARE) } : {}),
    ...(box.curve ? { curve: widenCurveEnds(box.curve, ONNX_LINE_END_MARGIN_SHARE) } : {}),
  };
}

function boxCorners(box: Omit<RotatedBox, 'score'>): [number, number][] {
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const hw = box.width / 2;
  const hh = box.height / 2;
  return [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ].map(([x, y]) => [box.cx + x * cos - y * sin, box.cy + x * sin + y * cos] as [number, number]);
}

const MAX_SCRATCH_DETECTOR_PIXELS = 2048 * 2048;

interface DetectorScratch {
  size: number;
  width: number;
  visited: Uint8Array;
  stackX: Int32Array;
  stackY: Int32Array;
  colMinY: Int32Array;
  colMaxY: Int32Array;
}

let detectorScratch: DetectorScratch | null = null;

function acquireDetectorScratch(width: number, height: number): DetectorScratch {
  const size = width * height;
  if (detectorScratch && detectorScratch.size >= size && detectorScratch.width >= width) {
    detectorScratch.visited.fill(0, 0, size);
    return detectorScratch;
  }
  const fresh: DetectorScratch = {
    size,
    width,
    visited: new Uint8Array(size),
    stackX: new Int32Array(size),
    stackY: new Int32Array(size),
    colMinY: new Int32Array(width),
    colMaxY: new Int32Array(width),
  };
  if (size <= MAX_SCRATCH_DETECTOR_PIXELS) detectorScratch = fresh;
  return fresh;
}

/**
 * Builds the exact convex hull of a pixel component directly from per-column `(minY, maxY)` extrema in O(compWidth)
 * without sorting or per-pixel tuple allocation, then returns its minimum-area rotated bounding box.
 */
function minAreaBoxFromColumnExtrema(
  colMinY: Int32Array,
  colMaxY: Int32Array,
  minX: number,
  maxX: number,
  sentinel: number
): Omit<RotatedBox, 'score'> | null {
  const cross = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number =>
    (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const hullX: number[] = [];
  const hullY: number[] = [];
  // Lower hull: left to right using each column's smallest y (plus maxY on rightmost column when distinct).
  for (let x = minX; x <= maxX; x++) {
    const y = colMinY[x];
    if (y === sentinel) continue;
    while (hullX.length >= 2 && cross(hullX[hullX.length - 2], hullY[hullX.length - 2], hullX[hullX.length - 1], hullY[hullX.length - 1], x, y) <= 0) {
      hullX.pop();
      hullY.pop();
    }
    hullX.push(x);
    hullY.push(y);
  }
  const lowerLen = hullX.length;
  // Upper hull: right to left using each column's largest y.
  for (let x = maxX; x >= minX; x--) {
    const y = colMaxY[x];
    if (y < 0) continue;
    if (x === maxX && hullX.length > 0 && hullX[hullX.length - 1] === x && hullY[hullX.length - 1] === y) continue;
    while (hullX.length > lowerLen && cross(hullX[hullX.length - 2], hullY[hullX.length - 2], hullX[hullX.length - 1], hullY[hullX.length - 1], x, y) <= 0) {
      hullX.pop();
      hullY.pop();
    }
    hullX.push(x);
    hullY.push(y);
  }
  if (hullX.length > 1 && hullX[hullX.length - 1] === hullX[0] && hullY[hullX.length - 1] === hullY[0]) {
    hullX.pop();
    hullY.pop();
  }
  const n = hullX.length;
  if (n < 3) return null;
  let bestArea = Infinity;
  let bestAngle = 0;
  let bestMinX = 0;
  let bestMaxX = 0;
  let bestMinY = 0;
  let bestMaxY = 0;
  for (let i = 0; i < n; i++) {
    const j = i + 1 === n ? 0 : i + 1;
    const angle = Math.atan2(hullY[j] - hullY[i], hullX[j] - hullX[i]);
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    let rMinX = Infinity;
    let rMaxX = -Infinity;
    let rMinY = Infinity;
    let rMaxY = -Infinity;
    for (let k = 0; k < n; k++) {
      const px = hullX[k];
      const py = hullY[k];
      const u = px * cos + py * sin;
      const v = -px * sin + py * cos;
      if (u < rMinX) rMinX = u;
      if (u > rMaxX) rMaxX = u;
      if (v < rMinY) rMinY = v;
      if (v > rMaxY) rMaxY = v;
    }
    const area = (rMaxX - rMinX) * (rMaxY - rMinY);
    if (area < bestArea) {
      bestArea = area;
      bestAngle = angle;
      bestMinX = rMinX;
      bestMaxX = rMaxX;
      bestMinY = rMinY;
      bestMaxY = rMaxY;
    }
  }
  let angle = bestAngle;
  let boxW = bestMaxX - bestMinX;
  let boxH = bestMaxY - bestMinY;
  const u = (bestMinX + bestMaxX) * 0.5;
  const v = (bestMinY + bestMaxY) * 0.5;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  // Shift by (+0.5, +0.5) to match pixel-centre coordinates (x + 0.5, y + 0.5).
  const cx = u * cos - v * sin + 0.5;
  const cy = u * sin + v * cos + 0.5;
  while (angle > Math.PI / 4) {
    angle -= Math.PI / 2;
    [boxW, boxH] = [boxH, boxW];
  }
  while (angle <= -Math.PI / 4) {
    angle += Math.PI / 2;
    [boxW, boxH] = [boxH, boxW];
  }
  return { cx, cy, width: boxW, height: boxH, angle };
}

function clearComponentMark(
  visited: Uint8Array,
  width: number,
  bounds: { minX: number; maxX: number; minY: number; maxY: number }
): void {
  for (let y = bounds.minY; y <= bounds.maxY; y++) {
    const row = y * width;
    for (let x = bounds.minX; x <= bounds.maxX; x++) {
      if (visited[row + x] === 2) visited[row + x] = 1;
    }
  }
}

function finalizeComponentBox(
  scratch: DetectorScratch,
  bounds: { count: number; sumProb: number; minX: number; maxX: number; minY: number; maxY: number; sentinel: number },
  map: ArrayLike<number>,
  dims: { width: number; height: number },
  thresholds: { scoreThreshold: number; unclipRatio?: number }
): RotatedBox | null {
  const { visited, colMinY, colMaxY } = scratch;
  const { count, sumProb, minX, maxX, minY, maxY, sentinel } = bounds;
  const tight =
    count >= DB_MIN_BOX_SIDE * DB_MIN_BOX_SIDE
      ? minAreaBoxFromColumnExtrema(colMinY, colMaxY, minX, maxX, sentinel)
      : null;
  const validTight = tight !== null && Math.min(tight.width, tight.height) >= DB_MIN_BOX_SIDE;
  const unclipRatio = thresholds.unclipRatio ?? DB_UNCLIP_RATIO;
  const boxScore = validTight && tight ? meanInside(map, dims.width, dims.height, tight) : 0;
  let arc: PolarArc | null = null;
  if (validTight && tight && boxScore < thresholds.scoreThreshold) {
    const compMean = count > 0 ? sumProb / count : 0;
    const fillRatio = count / Math.max(1, tight.width * tight.height);
    if (
      count >= ARC_MIN_PIXELS &&
      fillRatio < ARC_MAX_FILL_RATIO &&
      compMean >= Math.max(thresholds.scoreThreshold, ARC_MIN_COMP_SCORE)
    ) {
      arc = fitPolarArcFromMask(visited, dims.width, { minX, maxX, minY, maxY }, count, unclipRatio, 2);
    }
  }
  clearComponentMark(visited, dims.width, { minX, maxX, minY, maxY });
  const warped =
    validTight && tight && boxScore >= thresholds.scoreThreshold
      ? detectWarpedGeometryFromExtrema(colMinY, colMaxY, { minX, maxX, sentinel }, tight, unclipRatio)
      : {};
  colMinY.fill(sentinel, minX, maxX + 1);
  colMaxY.fill(-1, minX, maxX + 1);
  if (!validTight || !tight) return null;
  if (arc !== null) {
    return { ...unclipBox(tight, thresholds.unclipRatio), score: sumProb / count, arc };
  }
  if (boxScore < thresholds.scoreThreshold) return null;
  return { ...unclipBox(tight, thresholds.unclipRatio), score: boxScore, ...warped };
}

/**
 * Text boxes of a detector probability map (`width` x `height`, row-major): connected regions above the threshold, kept
 * when their rectangle has sides of at least 3 pixels and a mean probability of at least the score threshold, then
 * enlarged. Boxes are in map pixels, in reading order of their rows.
 */
export function extractTextBoxes(
  map: ArrayLike<number>,
  width: number,
  height: number,
  options: { threshold?: number; scoreThreshold?: number; unclipRatio?: number } = {}
): RotatedBox[] {
  const threshold = options.threshold ?? DB_BINARY_THRESHOLD;
  const scoreThreshold = options.scoreThreshold ?? DB_BOX_SCORE_THRESHOLD;
  const scratch = acquireDetectorScratch(width, height);
  const { visited, stackX, stackY, colMinY, colMaxY } = scratch;
  const sentinel = height + 1;
  colMinY.fill(sentinel, 0, width);
  colMaxY.fill(-1, 0, width);
  const boxes: RotatedBox[] = [];
  const lastX = width - 1;
  const lastY = height - 1;
  const dims = { width, height };
  const thresholds = { scoreThreshold, unclipRatio: options.unclipRatio };
  for (let startY = 0; startY < height; startY++) {
    const rowStart = startY * width;
    for (let startX = 0; startX < width; startX++) {
      const start = rowStart + startX;
      if (visited[start] !== 0 || map[start] <= threshold) continue;
      let top = 1;
      let count = 0;
      let sumProb = 0;
      let minX = startX;
      let maxX = startX;
      let minY = startY;
      let maxY = startY;
      stackX[0] = startX;
      stackY[0] = startY;
      visited[start] = 2;
      while (top > 0) {
        top--;
        const x = stackX[top];
        const y = stackY[top];
        const at = y * width + x;
        count++;
        sumProb += map[at];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (y < colMinY[x]) colMinY[x] = y;
        if (y > colMaxY[x]) colMaxY[x] = y;
        if (x > 0) {
          const to = at - 1;
          if (visited[to] === 0 && map[to] > threshold) {
            visited[to] = 2;
            stackX[top] = x - 1;
            stackY[top] = y;
            top++;
          }
        }
        if (x < lastX) {
          const to = at + 1;
          if (visited[to] === 0 && map[to] > threshold) {
            visited[to] = 2;
            stackX[top] = x + 1;
            stackY[top] = y;
            top++;
          }
        }
        if (y > 0) {
          const to = at - width;
          if (visited[to] === 0 && map[to] > threshold) {
            visited[to] = 2;
            stackX[top] = x;
            stackY[top] = y - 1;
            top++;
          }
        }
        if (y < lastY) {
          const to = at + width;
          if (visited[to] === 0 && map[to] > threshold) {
            visited[to] = 2;
            stackX[top] = x;
            stackY[top] = y + 1;
            top++;
          }
        }
      }
      const detected = finalizeComponentBox(scratch, { count, sumProb, minX, maxX, minY, maxY, sentinel }, map, dims, thresholds);
      if (detected) {
        boxes.push(detected);
        if (boxes.length >= DB_MAX_BOXES) return boxes;
      }
    }
  }
  return boxes;
}

function meanInside(map: ArrayLike<number>, width: number, height: number, box: Omit<RotatedBox, 'score'>): number {
  const halfW = box.width * 0.5;
  const halfH = box.height * 0.5;
  if (Math.abs(box.angle) < 1e-6) {
    const x0 = Math.max(0, Math.ceil(box.cx - halfW - 0.5));
    const x1 = Math.min(width - 1, Math.floor(box.cx + halfW - 0.5));
    const y0 = Math.max(0, Math.ceil(box.cy - halfH - 0.5));
    const y1 = Math.min(height - 1, Math.floor(box.cy + halfH - 0.5));
    if (x0 > x1 || y0 > y1) return 0;
    let sum = 0;
    const cols = x1 - x0 + 1;
    for (let y = y0; y <= y1; y++) {
      const row = y * width;
      for (let x = x0; x <= x1; x++) sum += map[row + x];
    }
    return sum / (cols * (y1 - y0 + 1));
  }
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const extX = Math.abs(halfW * cos) + Math.abs(halfH * sin);
  const extY = Math.abs(halfW * sin) + Math.abs(halfH * cos);
  const x0 = Math.max(0, Math.floor(box.cx - extX));
  const x1 = Math.min(width - 1, Math.ceil(box.cx + extX));
  const y0 = Math.max(0, Math.floor(box.cy - extY));
  const y1 = Math.min(height - 1, Math.ceil(box.cy + extY));
  let sum = 0;
  let count = 0;
  for (let y = y0; y <= y1; y++) {
    const dy = y + 0.5 - box.cy;
    const dySin = dy * sin;
    const dyCos = dy * cos;
    const row = y * width;
    for (let x = x0; x <= x1; x++) {
      const dx = x + 0.5 - box.cx;
      const u = dx * cos + dySin;
      const v = -dx * sin + dyCos;
      if (Math.abs(u) <= halfW && Math.abs(v) <= halfH) {
        sum += map[row + x];
        count++;
      }
    }
  }
  return count === 0 ? 0 : sum / count;
}

// --- recognizer input and CTC decode ----------------------------------------------------------------------------

/**
 * The text line under a rotated box, straightened and scaled to RECOGNIZER_HEIGHT, as planar floats in [-1, 1]
 * (bilinear sampling). `width` is the sampled width; a box whose length would be beyond the model's range is squeezed.
 */
export function cropLine(
  rgb: Uint8Array,
  imageWidth: number,
  imageHeight: number,
  box: Omit<RotatedBox, 'score'>,
  allowVertical: boolean = true
): { data: Float32Array; width: number } {
  const warpBounds = { recHeight: RECOGNIZER_HEIGHT, minWidth: RECOGNIZER_MIN_WIDTH, maxWidth: RECOGNIZER_MAX_WIDTH };
  if (box.arc) {
    const unrolled = cropLineArc(rgb, imageWidth, imageHeight, box.arc, warpBounds);
    if (unrolled) return unrolled;
  }
  const isVertical = allowVertical && box.height > box.width * ONNX_VERTICAL_BOX_ASPECT_RATIO;
  if (!isVertical) {
    if (box.curve) {
      const unbent = cropLineCurve(rgb, imageWidth, imageHeight, box.curve, warpBounds);
      if (unbent) return unbent;
    } else if (box.quad) {
      const warped = cropLineQuad(rgb, imageWidth, imageHeight, box.quad, warpBounds);
      if (warped) return warped;
    }
  }
  const oriented = orientCropBox(box, allowVertical);
  const width = Math.min(RECOGNIZER_MAX_WIDTH, Math.max(RECOGNIZER_MIN_WIDTH, Math.ceil((RECOGNIZER_HEIGHT * oriented.width) / oriented.height)));
  const plane = RECOGNIZER_HEIGHT * width;
  const data = new Float32Array(3 * plane);
  const cos = Math.cos(oriented.angle);
  const sin = Math.sin(oriented.angle);
  const src = { rgb, imageWidth, maxX: imageWidth - 1, maxY: imageHeight - 1 };
  const target = { data, plane };
  const stepX = oriented.width / width;
  const stepUx = stepX * cos;
  const stepUy = stepX * sin;
  const lx0 = (0.5 / width - 0.5) * oriented.width;
  const baseX = oriented.cx + lx0 * cos - 0.5;
  const baseY = oriented.cy + lx0 * sin - 0.5;
  for (let v = 0; v < RECOGNIZER_HEIGHT; v++) {
    const ly = ((v + 0.5) / RECOGNIZER_HEIGHT - 0.5) * oriented.height;
    let rawSx = baseX - ly * sin;
    let rawSy = baseY + ly * cos;
    const rowDst = v * width;
    for (let u = 0; u < width; u++) {
      writeBilinearPixel(src, rawSx, rawSy, target, rowDst + u);
      rawSx += stepUx;
      rawSy += stepUy;
    }
  }
  return { data, width };
}

/** Greedy CTC decoding of one line's `steps` x `classes` softmax probabilities; class 0 is the blank, `characters[i - 1]` is class i. */
export function decodeCtc(
  probabilities: ArrayLike<number>,
  offset: number,
  steps: number,
  classes: number,
  characters: readonly string[],
  precomputedSpaceClass?: number
): DecodedLine {
  const chars: DecodedLine['chars'] = [];
  const spaceClass = precomputedSpaceClass ?? characters.lastIndexOf(' ') + 1;
  let previous = 0;
  let space = 0;
  let probSum = 0;
  for (let t = 0; t < steps; t++) {
    const row = offset + t * classes;
    const blankProb = probabilities[row];
    let best = 0;
    let bestValue = blankProb;
    // Softmax rows are non-negative and sum to 1: any class strictly above 0.5 is guaranteed to be the unique argmax.
    if (blankProb <= 0.5) {
      const rowEnd = row + classes;
      for (let idx = row + 1; idx < rowEnd; idx++) {
        const value = probabilities[idx];
        if (value > bestValue) {
          bestValue = value;
          best = idx - row;
          if (bestValue > 0.5) break;
        }
      }
    }
    if (best !== 0 && best !== previous) {
      chars.push({ char: characters[best - 1] ?? '', step: t, probability: bestValue, spaceBefore: space });
      probSum += bestValue;
      space = 0;
    } else if (spaceClass > 0 && best !== spaceClass) {
      const spaceProb = probabilities[row + spaceClass];
      if (spaceProb > space) space = spaceProb;
    }
    previous = best;
  }
  const confidence = chars.length === 0 ? 0 : probSum / chars.length;
  return { text: chars.map((c) => c.char).join(''), confidence, chars, steps };
}

/** Number of ink pixels in each column of a planar strip, adapting automatically to dark-on-light and light-on-dark polarity. */
export function darkPixelsPerColumn(strip: Float32Array, width: number): Int32Array {
  const plane = RECOGNIZER_HEIGHT * width;
  const plane2 = plane * 2;
  const grey = new Float32Array(plane);
  const sampleLen = Math.ceil(plane / 7);
  const sample = new Float32Array(sampleLen);
  let low = Infinity;
  let high = -Infinity;
  let sIdx = 0;
  for (let i = 0; i < plane; i++) {
    const value = (strip[i] + strip[plane + i] + strip[plane2 + i]) * (1 / 3);
    grey[i] = value;
    if (value < low) low = value;
    if (value > high) high = value;
    if (i % 7 === 0) sample[sIdx++] = value;
  }
  sample.subarray(0, sIdx).sort();
  const paperMedian = sIdx > 0 ? sample[sIdx >> 1] : high;
  const isDarkBackground = paperMedian < (low + high) * 0.5;
  const threshold = isDarkBackground ? low + GAP_INK_LEVEL * (high - low) : high - GAP_INK_LEVEL * (high - low);
  const counts = new Int32Array(width);
  if (isDarkBackground) {
    for (let y = 0; y < RECOGNIZER_HEIGHT; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        if (grey[row + x] > threshold) counts[x]++;
      }
    }
  } else {
    for (let y = 0; y < RECOGNIZER_HEIGHT; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        if (grey[row + x] < threshold) counts[x]++;
      }
    }
  }
  return counts;
}

/** A column of the strip is a rule (the border of a table cell, the edge of a box) when this share of its pixels is ink. */
const RULE_COLUMN_SHARE = 0.8;

/**
 * Blanks the strip in place beyond any margin rules and returns the column ink counts when the strip was not modified,
 * allowing `recoverSpaces` to reuse the exact column profile without a second pass over the strip.
 */
function blankBeyondRulesAndMeasure(strip: Float32Array, width: number): Int32Array | null {
  const margin = Math.round(ONNX_LINE_END_MARGIN_SHARE * RECOGNIZER_HEIGHT);
  if (margin < 1 || width <= 2 * margin) return null;
  const counts = darkPixelsPerColumn(strip, width);
  const ruleThreshold = RULE_COLUMN_SHARE * RECOGNIZER_HEIGHT;
  let leftRule = -1;
  for (let x = margin - 1; x >= 0 && leftRule < 0; x--) if (counts[x] >= ruleThreshold) leftRule = x;
  let rightRule = -1;
  for (let x = width - margin; x < width && rightRule < 0; x++) if (counts[x] >= ruleThreshold) rightRule = x;
  if (leftRule < 0 && rightRule < 0) return counts;
  const plane = RECOGNIZER_HEIGHT * width;
  const sampleLen = Math.ceil(plane / 7);
  const sample = new Float32Array(sampleLen);
  for (let channel = 0; channel < 3; channel++) {
    const chBase = channel * plane;
    let sIdx = 0;
    for (let i = 0; i < plane; i += 7) sample[sIdx++] = strip[chBase + i];
    sample.subarray(0, sIdx).sort();
    const paper = sample[sIdx >> 1];
    for (let y = 0; y < RECOGNIZER_HEIGHT; y++) {
      const row = chBase + y * width;
      if (leftRule >= 0) strip.fill(paper, row, row + leftRule + 1);
      if (rightRule >= 0) strip.fill(paper, row + rightRule, row + width);
    }
  }
  return null;
}

/**
 * Blanks the strip, in place, from the first rule in each of its two end margins (the ONNX_LINE_END_MARGIN_SHARE of the strip height that
 * `widenLineEnds` added) to the strip's end, to the strip's paper level. The margin exists to show the recognizer the background after a full stop;
 * where the neighbouring cell's border stands in it the recognizer read the border as a character (`|`), and a bordered table lost 13% on one page.
 * A full stop, a comma or a bracket is not a rule: a rule is ink over four fifths of the strip's height.
 */
export function blankBeyondRules(strip: Float32Array, width: number): void {
  blankBeyondRulesAndMeasure(strip, width);
}

/**
 * Inserts a space between two characters when the recognizer put a tenth of its probability on a space between them, or
 * a thirtieth of that and the strip also has an ink-free gap there (at least a quarter of the strip height and 2.4 times
 * the strip's median blank run, since a typeface that spaces its syllables widely has wide gaps inside words too).
 * `strip` is the planar strip `cropLine` made; a column is ink when two of its pixels are, so a lone speckle does not
 * close a gap. The two levels were chosen on the measurement set (see the policy entry), not on the test pages.
 */
export function recoverSpaces(line: DecodedLine, strip: Float32Array, width: number, precomputedCounts?: Int32Array | null): DecodedLine {
  if (line.chars.length < 2) return line;
  const counts = precomputedCounts ?? darkPixelsPerColumn(strip, width);
  const runs: { start: number; end: number }[] = [];
  for (let x = 0, start = -1; x <= width; x++) {
    const blank = x < width && counts[x] < GAP_INK_COLUMN_PIXELS;
    if (blank && start < 0) start = x;
    if (!blank && start >= 0) {
      if (start > 0 && x < width) runs.push({ start, end: x });
      start = -1;
    }
  }
  if (runs.length === 0) return line;
  const widths = runs.map((r) => r.end - r.start).sort((a, b) => a - b);
  const minGap = Math.max(GAP_MIN_HEIGHT_SHARE * RECOGNIZER_HEIGHT, GAP_MEDIAN_FACTOR * widths[widths.length >> 1]);
  const gaps = runs.filter((r) => r.end - r.start >= minGap).map((r) => (r.start + r.end) / 2);
  const centre = (step: number): number => ((step + 0.5) / line.steps) * width;
  const chars: DecodedLine['chars'] = [];
  let g = 0;
  for (let i = 0; i < line.chars.length; i++) {
    chars.push(line.chars[i]);
    const next = line.chars[i + 1];
    if (!next) break;
    while (g < gaps.length && gaps[g] <= centre(line.chars[i].step)) g++;
    const inside = g < gaps.length && gaps[g] < centre(next.step);
    const heard = next.spaceBefore ?? 0;
    if ((heard >= SPACE_PROBABILITY || (inside && heard >= SPACE_PROBABILITY_WITH_GAP)) && line.chars[i].char !== ' ' && next.char !== ' ') {
      chars.push({ char: ' ', step: Math.round((line.chars[i].step + next.step) / 2), probability: Math.min(line.chars[i].probability, next.probability) });
    }
  }
  return { ...line, text: chars.map((c) => c.char).join(''), chars };
}

/** How far a word's box may reach toward the next word, as a share of the distance between the two characters on either side of the space. */
const WORD_REACH_SHARE = 0.35;

/**
 * Words of a decoded line as ranges along the line's length (0..1). A character is emitted at one time step near its
 * centre, so a word spans from half a character pitch before its first character to half a pitch after its last one,
 * except toward a neighbouring word: there it reaches only 35% of the way to that word's nearest character, so the space
 * between two words stays a gap in the boxes (a full half pitch after a full stop, which is narrow, would close it, and a
 * text extractor then joins the two words in the searchable PDF).
 */
export function wordSpans(line: DecodedLine): { text: string; start: number; end: number; confidence: number }[] {
  const pitches: number[] = [];
  for (let i = 1; i < line.chars.length; i++) {
    if (line.chars[i].char !== ' ' && line.chars[i - 1].char !== ' ') pitches.push(line.chars[i].step - line.chars[i - 1].step);
  }
  pitches.sort((a, b) => a - b);
  const pitch = pitches.length > 0 ? pitches[pitches.length >> 1] : Math.max(1, Math.min(line.steps, RECOGNIZER_HEIGHT / RECOGNIZER_TIME_PER_PIXEL));
  const groups: DecodedLine['chars'][] = [];
  let current: DecodedLine['chars'] = [];
  for (const c of line.chars) {
    if (/^\s*$/.test(c.char)) {
      if (current.length > 0) groups.push(current);
      current = [];
    } else current.push(c);
  }
  if (current.length > 0) groups.push(current);
  return groups.map((group, index) => {
    const first = group[0];
    const last = group[group.length - 1];
    const before = index > 0 ? first.step - groups[index - 1][groups[index - 1].length - 1].step : Infinity;
    const after = index < groups.length - 1 ? groups[index + 1][0].step - last.step : Infinity;
    return {
      text: group.map((c) => c.char).join(''),
      start: Math.max(0, first.step + 0.5 - Math.min(pitch / 2, WORD_REACH_SHARE * before)) / line.steps,
      end: Math.min(line.steps, last.step + 0.5 + Math.min(pitch / 2, WORD_REACH_SHARE * after)) / line.steps,
      confidence: group.reduce((sum, c) => sum + c.probability, 0) / group.length,
    };
  });
}

// --- result -----------------------------------------------------------------------------------------------------

function pointAlong(box: Omit<RotatedBox, 'score'>, along: number, across: number): [number, number] {
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const lx = (along - 0.5) * box.width;
  const ly = across * box.height;
  return [box.cx + lx * cos - ly * sin, box.cy + lx * sin + ly * cos];
}

function enclosing(points: [number, number][]): { x: number; y: number; width: number; height: number } {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

const RTL_SCRIPT_CHAR = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const STRONG_LTR_WORD_CHAR = /[A-Za-z\u00C0-\u024F\u0400-\u04FF\uAC00-\uD7AF\u3040-\u30FF\u4E00-\u9FFF]/;
const DIGIT_CHAR = /[0-9\u0660-\u0669\u06F0-\u06F9]/;
const LTR_RUN_CHAR = /[0-9A-Za-z\u0660-\u0669\u06F0-\u06F9]/;
const LTR_INNER_PUNCT = /[.,:/\-@?=&_#~+]/;
const CURRENCY_PREFIX_CHAR = /^[$€£¥₹₩]$/;
const BIDI_MIRROR_PAIRS: Readonly<Record<string, string>> = {
  '(': ')',
  ')': '(',
  '[': ']',
  ']': '[',
  '{': '}',
  '}': '{',
  '<': '>',
  '>': '<',
  '«': '»',
  '»': '«',
  '‹': '›',
  '›': '‹',
};

/** Whether `recognizer` emits RTL script tokens in visual left-to-right order (PaddleOCR `pred_reverse`). */
export function onnxRecognizerIsRtl(recognizer: OnnxRecognizer): boolean {
  return recognizer === 'arabic';
}

function advanceLtrRun(chars: readonly string[], start: number): number {
  let end = start + 1;
  while (end < chars.length) {
    if (LTR_RUN_CHAR.test(chars[end])) {
      end++;
      continue;
    }
    if (LTR_INNER_PUNCT.test(chars[end])) {
      let probe = end;
      while (probe < chars.length && LTR_INNER_PUNCT.test(chars[probe])) probe++;
      if (probe < chars.length && LTR_RUN_CHAR.test(chars[probe])) {
        end = probe + 1;
        continue;
      }
    }
    break;
  }
  if (end < chars.length && chars[end] === '%' && /[0-9]/.test(chars[end - 1])) {
    end++;
  }
  return end;
}

/**
 * Reverses a visual left-to-right token emitted by an RTL CTC recognizer into logical RTL order,
 * keeping contiguous Latin/digit/email/URL/currency runs in forward LTR order and mirroring paired
 * brackets per UAX #9. Follows PaddleOCR `CTCLabelDecode.pred_reverse` (Apache-2.0).
 */
export function normalizeVisualRtlWord(token: string): string {
  const chars = [...token];
  const units: string[] = [];
  for (let i = 0; i < chars.length; ) {
    const startsCurrencyNumber =
      CURRENCY_PREFIX_CHAR.test(chars[i]) && i + 1 < chars.length && DIGIT_CHAR.test(chars[i + 1]);
    if (LTR_RUN_CHAR.test(chars[i]) || startsCurrencyNumber) {
      const end = advanceLtrRun(chars, startsCurrencyNumber ? i + 1 : i);
      units.push(chars.slice(i, end).join(''));
      i = end;
    } else {
      units.push(BIDI_MIRROR_PAIRS[chars[i]] ?? chars[i]);
      i++;
    }
  }
  return units.reverse().join('');
}

function preserveEmbeddedLtrRuns(words: OcrWord[]): OcrWord[] {
  const result: OcrWord[] = [];
  for (let i = 0; i < words.length; ) {
    const text = words[i].text;
    const isLtrOrDigit = !RTL_SCRIPT_CHAR.test(text) && (STRONG_LTR_WORD_CHAR.test(text) || DIGIT_CHAR.test(text));
    if (!isLtrOrDigit) {
      result.push(words[i]);
      i++;
      continue;
    }
    const start = i;
    let hasStrongLtr = false;
    while (i < words.length) {
      const t = words[i].text;
      if (RTL_SCRIPT_CHAR.test(t) || (!STRONG_LTR_WORD_CHAR.test(t) && !DIGIT_CHAR.test(t))) break;
      if (STRONG_LTR_WORD_CHAR.test(t)) hasStrongLtr = true;
      i++;
    }
    const slice = words.slice(start, i);
    result.push(...(hasStrongLtr && slice.length > 1 ? slice.reverse() : slice));
  }
  return result;
}

/**
 * Converts a line block emitted in visual left-to-right order by an RTL recognizer into logical RTL order:
 * each word keeps its visual `bbox`, its characters are reversed with LTR/digit runs preserved, `words` is
 * reversed so `words[0]` is the rightmost (first logical) word while embedded LTR+digit runs stay forward,
 * and `text` is joined in logical order. Purely LTR lines (containing no RTL code points) are returned unchanged.
 */
export function normalizeVisualRtlLineBlock(block: OcrLineBlock): OcrLineBlock {
  if (!RTL_SCRIPT_CHAR.test(block.text)) return block;
  const reversed: OcrWord[] = block.words
    .map((word) => ({ ...word, text: normalizeVisualRtlWord(word.text) }))
    .reverse();
  const words = preserveEmbeddedLtrRuns(reversed);
  return {
    ...block,
    text: words.map((w) => w.text).join(' '),
    words,
  };
}

function joinRowLineBlocks(parts: readonly OcrLineBlock[], isRtlRecognizer: boolean, allFlipped180: boolean = false): OcrLineBlock {
  if (parts.length === 1) return parts[0];
  const isRtlRow = isRtlRecognizer && parts.some((p) => RTL_SCRIPT_CHAR.test(p.text));
  const logicalParts = isRtlRow !== allFlipped180 ? parts.slice().reverse() : parts;
  const startBase = (allFlipped180 ? parts[parts.length - 1] : parts[0]).baseline as NonNullable<OcrLineBlock['baseline']>;
  const endBase = (allFlipped180 ? parts[0] : parts[parts.length - 1]).baseline as NonNullable<OcrLineBlock['baseline']>;
  return {
    ...parts[0],
    text: logicalParts.map((p) => p.text).join(' '),
    words: logicalParts.flatMap((p) => p.words),
    bbox: unionBox(parts.map((p) => p.bbox)),
    baseline: {
      x0: startBase.x0,
      y0: startBase.y0,
      x1: endBase.x1,
      y1: endBase.y1,
    },
  };
}

function normalizeAngleRadians(angle: number): number {
  let normalized = angle;
  while (normalized > Math.PI) normalized -= 2 * Math.PI;
  while (normalized <= -Math.PI) normalized += 2 * Math.PI;
  return normalized;
}

/**
 * Builds the line block of one recognized box: words with their own boxes, the baseline along the box's lower edge. `box` is the strip the
 * line was read from, which `widenLineEnds` made longer than the detector's box; the line's own box, baseline and row height are those of
 * `layoutBox` (the detector's), so that the reading order does not depend on the margin. When `flipped180` is true, the strip was rotated
 * 180 degrees before recognition so word spans, baseline, and angle rotate by `Math.PI` to stay pixel-accurate on the page.
 */
export interface BuildLineBlockOrientation {
  flipped180?: boolean;
  allowVertical?: boolean;
}

export function buildLineBlock(
  box: RotatedBox,
  line: DecodedLine,
  imageWidth: number,
  imageHeight: number,
  layoutBox: RotatedBox = box,
  orientation: boolean | BuildLineBlockOrientation = false
): OcrLineBlock | null {
  const flipped180 = typeof orientation === 'boolean' ? orientation : (orientation.flipped180 ?? false);
  const allowVertical = typeof orientation === 'boolean' ? true : (orientation.allowVertical ?? true);
  const spans = wordSpans(line).filter((w) => w.text.length > 0);
  if (spans.length === 0) return null;
  const baseOrientedBox = orientCropBox(box, allowVertical);
  const baseOrientedLayout = orientCropBox(layoutBox, allowVertical);
  const orientedBox = flipped180
    ? { ...baseOrientedBox, angle: normalizeAngleRadians(baseOrientedBox.angle + Math.PI) }
    : baseOrientedBox;
  const orientedLayout = flipped180
    ? { ...baseOrientedLayout, angle: normalizeAngleRadians(baseOrientedLayout.angle + Math.PI) }
    : baseOrientedLayout;
  const clampBox = (b: { x: number; y: number; width: number; height: number }) => {
    const x = Math.max(0, Math.min(imageWidth, b.x));
    const y = Math.max(0, Math.min(imageHeight, b.y));
    return { x, y, width: Math.max(1, Math.min(imageWidth, b.x + b.width) - x), height: Math.max(1, Math.min(imageHeight, b.y + b.height) - y) };
  };
  const words: OcrWord[] = spans.map((span) => ({
    text: span.text,
    confidence: span.confidence,
    bbox: clampBox(
      enclosing([
        pointAlong(orientedBox, span.start, -0.5),
        pointAlong(orientedBox, span.end, -0.5),
        pointAlong(orientedBox, span.end, 0.5),
        pointAlong(orientedBox, span.start, 0.5),
      ])
    ),
  }));
  const [x0, y0] = pointAlong(orientedLayout, 0, 0.5);
  const [x1, y1] = pointAlong(orientedLayout, 1, 0.5);
  const lineBox = clampBox(enclosing(boxCorners(layoutBox)));
  const block: OcrLineBlock = {
    text: words.map((w) => w.text).join(' '),
    bbox: lineBox,
    words,
    baseline: { x0, y0, x1, y1 },
    rowHeight: orientedLayout.height,
  };
  const degrees = (orientedLayout.angle * 180) / Math.PI;
  if (Math.abs(degrees) > 0.05) block.angleDegrees = degrees;
  return block;
}

function crossesColumnGutter(
  prev: RotatedBox,
  curr: RotatedBox,
  gutters: readonly ColumnGutter[]
): boolean {
  const prevRight = prev.cx + prev.width * 0.5;
  const currLeft = curr.cx - curr.width * 0.5;
  const prevMid = prev.cx;
  const currMid = curr.cx;
  for (const g of gutters) {
    if (prevMid < g.mid && currMid > g.mid && prevRight <= g.end + 4 && currLeft >= g.start - 4) {
      return true;
    }
  }
  return false;
}

/** Joins boxes that lie on one row (a line the detector cut at a wide gap) so the row is read as one line, never crossing detected prose gutters. */
export function groupRows<T extends { box: RotatedBox }>(items: T[], gutters: readonly ColumnGutter[] = []): T[][] {
  if (items.length === 0) return [];
  const angles = items.map((i) => i.box.angle).sort((a, b) => a - b);
  const tilt = angles[angles.length >> 1];
  const cos = Math.cos(tilt);
  const sin = Math.sin(tilt);
  const along = (i: T): number => i.box.cx * cos + i.box.cy * sin;
  const across = (i: T): number => -i.box.cx * sin + i.box.cy * cos;
  const sorted = items.slice().sort((a, b) => across(a) - across(b));
  const rows: T[][] = [];
  for (const item of sorted) {
    const row = rows.find((r) => Math.abs(across(r[0]) - across(item)) < 0.5 * Math.min(r[0].box.height, item.box.height));
    if (row) row.push(item);
    else rows.push([item]);
  }
  const orderedRows = rows.map((r) => r.sort((a, b) => along(a) - along(b)));
  if (gutters.length === 0) return orderedRows;
  const splitRows: T[][] = [];
  for (const row of orderedRows) {
    let segment: T[] = [row[0]];
    for (let i = 1; i < row.length; i++) {
      if (crossesColumnGutter(row[i - 1].box, row[i].box, gutters)) {
        splitRows.push(segment);
        segment = [row[i]];
      } else {
        segment.push(row[i]);
      }
    }
    splitRows.push(segment);
  }
  return splitRows;
}

/**
 * The detector's box is the text region enlarged by the reference's unclip rule: a box is about one text height high (a 13 point line at
 * 300 dpi, 54 pixels, gives a box of 57; measured on the golden page), and the same enlargement puts a margin of 0.3 of that height on
 * each end of a line, so the text of a line is its box less 0.6 of the box height.
 */
const BOX_HEIGHTS_PER_TEXT_HEIGHT = 1.05;
const BOX_MARGIN_SHARE = 0.3;
/** A line this many text heights long (about as many syllables) is a line of running text; the cells of a table and labels are shorter. */
const PROSE_LINE_EMS = 14;
/** Fewest lines of running text on each side of a gutter for the page to count as set in columns. */
const COLUMN_MIN_LINES = 4;
/** A gutter is at least this many text heights wide, and this share of the text span. */
const GUTTER_MIN_EMS = 1.0;
const GUTTER_MIN_PAGE_SHARE = 0.015;
/** A line as wide as this share of the text is a title or a rule across the columns, not a line of one of them. */
const SPANNING_SHARE = 0.72;
/** Minimum share of total box area carried by long prose lines for a page to count as set in columns. */
const COLUMN_LONG_AREA_SHARE = 0.6;
/** Maximum fraction of lines allowed to bridge a noisy gutter valley in the 1D projection fallback. */
const NOISY_GUTTER_VALLEY_DENSITY_SHARE = 0.15;
/** Maximum gutters (3 columns) considered for prose gutter-guarding in `groupRows`; 4+ columns are tables. */
const MAX_PROSE_ROW_GUARD_GUTTERS = 2;
/** Minimum width (as text heights and as a share of the active text span) of every column flanking a prose gutter in `groupRows`. */
const PROSE_COLUMN_MIN_WIDTH_EMS = 14;
const PROSE_COLUMN_MIN_SPAN_SHARE = 0.25;

function areaWeightedMedianHeight(boxes: readonly RotatedBox[]): number {
  const entries = boxes
    .map((b) => ({ height: b.height, area: Math.max(0, b.width * b.height) }))
    .filter((e) => e.height > 0 && e.area > 0)
    .sort((a, b) => a.height - b.height);
  if (entries.length === 0) return 0;
  let totalArea = 0;
  for (const e of entries) totalArea += e.area;
  const half = totalArea * 0.5;
  let seen = 0;
  for (const e of entries) {
    seen += e.area;
    if (seen >= half) return e.height;
  }
  return entries[entries.length - 1].height;
}

function hasProjectionGutter(lines: ReadonlyArray<{ start: number; end: number }>, minGap: number): boolean {
  if (lines.length < 2 * COLUMN_MIN_LINES) return false;
  let minStart = Infinity;
  let maxEnd = -Infinity;
  for (const l of lines) {
    if (l.start < minStart) minStart = l.start;
    if (l.end > maxEnd) maxEnd = l.end;
  }
  const span = maxEnd - minStart;
  if (span <= minGap * 2) return false;
  const bins = Math.min(2048, Math.max(16, Math.ceil(span)));
  const scale = bins / span;
  const occ = new Int32Array(bins);
  for (const l of lines) {
    const b0 = Math.max(0, Math.floor((l.start - minStart) * scale));
    const b1 = Math.min(bins - 1, Math.ceil((l.end - minStart) * scale));
    for (let b = b0; b <= b1; b++) occ[b]++;
  }
  let maxOcc = 0;
  for (let b = 0; b < bins; b++) if (occ[b] > maxOcc) maxOcc = occ[b];
  const valleyLimit = Math.floor(maxOcc * NOISY_GUTTER_VALLEY_DENSITY_SHARE);
  const minBins = Math.max(1, Math.ceil(minGap * scale));
  let gapStart = -1;
  for (let b = 0; b <= bins; b++) {
    const isValley = b < bins && occ[b] <= valleyLimit;
    if (isValley && gapStart < 0) {
      gapStart = b;
    } else if (!isValley && gapStart >= 0) {
      if (b - gapStart >= minBins) {
        const absStart = minStart + gapStart / scale;
        const absEnd = minStart + b / scale;
        let leftCount = 0;
        let rightCount = 0;
        for (const l of lines) {
          if (l.end <= absStart + 4) leftCount++;
          else if (l.start >= absEnd - 4) rightCount++;
        }
        if (leftCount >= COLUMN_MIN_LINES && rightCount >= COLUMN_MIN_LINES) return true;
      }
      gapStart = -1;
    }
  }
  return false;
}

/**
 * Whether the page is running text set in columns: its long lines (fourteen text heights or more, so not the cells of a table)
 * carry at least 60% of the page's text-box area (ignoring tiny noise specks) and leave a gutter between them, with at least
 * four lines on each side. Lines wider than 72% of the text (titles) do not count against the gutter.
 */
export function setInColumns(boxes: RotatedBox[], pageWidth: number): boolean {
  if (boxes.length < 2 * COLUMN_MIN_LINES) return false;
  const valid = boxes.filter((b) => b.width > 0 && b.height > 0);
  if (valid.length < 2 * COLUMN_MIN_LINES) return false;
  const tilt = valid.map((b) => b.angle).sort((a, b) => a - b)[valid.length >> 1];
  const cos = Math.cos(tilt);
  const sin = Math.sin(tilt);
  const medianH = areaWeightedMedianHeight(valid);
  if (medianH <= 0) return false;
  const em = medianH / BOX_HEIGHTS_PER_TEXT_HEIGHT;
  const text = (b: RotatedBox): number => b.width - 2 * BOX_MARGIN_SHARE * b.height;
  let totalArea = 0;
  let longArea = 0;
  const long: RotatedBox[] = [];
  for (const b of valid) {
    const area = b.width * b.height;
    totalArea += area;
    if (text(b) >= PROSE_LINE_EMS * em) {
      long.push(b);
      longArea += area;
    }
  }
  if (long.length < 2 * COLUMN_MIN_LINES || longArea < COLUMN_LONG_AREA_SHARE * totalArea) return false;
  const spans = long.map((b) => {
    const centre = b.cx * cos + b.cy * sin;
    return { start: centre - text(b) / 2, end: centre + text(b) / 2 };
  });
  const textWidth = Math.max(...spans.map((r) => r.end)) - Math.min(...spans.map((r) => r.start));
  const lines = spans.filter((r) => r.end - r.start < SPANNING_SHARE * textWidth).sort((a, b) => a.start - b.start);
  const minGap = Math.max(GUTTER_MIN_EMS * em, GUTTER_MIN_PAGE_SHARE * pageWidth);
  let reach = -Infinity;
  let left = 0;
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && lines[i].start - reach >= minGap) {
      if (left >= COLUMN_MIN_LINES && lines.length - i >= COLUMN_MIN_LINES) return true;
      left = 0;
    }
    reach = Math.max(reach, lines[i].end);
    left++;
  }
  return hasProjectionGutter(lines, minGap);
}

/**
 * Detects prose column gutters for `groupRows` when a noisy multi-column scan fragmented lines below `setInColumns`'s
 * long-line threshold. Stays silent on multi-column data tables (more than 2 gutters or narrow columns).
 */
export function detectProseRowGutters(boxes: readonly RotatedBox[], pageWidth: number): ColumnGutter[] {
  if (boxes.length < 2 * COLUMN_MIN_LINES || pageWidth <= 0) return [];
  const medianH = areaWeightedMedianHeight(boxes);
  if (medianH <= 0) return [];
  const em = medianH / BOX_HEIGHTS_PER_TEXT_HEIGHT;
  const stubs: OcrLineBlock[] = boxes
    .filter((b) => b.width >= 3 && b.height >= 3)
    .map((b) => ({
      text: 'x',
      bbox: { x: b.cx - b.width * 0.5, y: b.cy - b.height * 0.5, width: b.width, height: b.height },
      words: [],
    }));
  if (stubs.length < 2 * COLUMN_MIN_LINES) return [];
  const minX = Math.min(...stubs.map((s) => s.bbox.x));
  const maxX = Math.max(...stubs.map((s) => s.bbox.x + s.bbox.width));
  const textSpan = Math.max(1, maxX - minX);
  const minColGap = Math.max(GUTTER_MIN_EMS * em, GUTTER_MIN_PAGE_SHARE * textSpan);
  const gutters = detectColumnGutters(stubs, minColGap);
  if (gutters.length === 0 || gutters.length > MAX_PROSE_ROW_GUARD_GUTTERS) return [];
  const minColWidth = Math.max(PROSE_COLUMN_MIN_WIDTH_EMS * em, PROSE_COLUMN_MIN_SPAN_SHARE * textSpan);
  const sortedGutters = [...gutters].sort((a, b) => a.start - b.start);
  const colSpans = Array.from({ length: sortedGutters.length + 1 }, () => ({
    minX: Infinity,
    maxX: -Infinity,
    count: 0,
    boxes: [] as RotatedBox[],
  }));
  for (const b of boxes) {
    if (b.width >= textSpan * SPANNING_SHARE) continue;
    let col = 0;
    while (col < sortedGutters.length && b.cx >= sortedGutters[col].mid) col++;
    const left = b.cx - b.width * 0.5;
    const right = b.cx + b.width * 0.5;
    if (col > 0 && left < sortedGutters[col - 1].start) continue;
    if (col < sortedGutters.length && right > sortedGutters[col].end) continue;
    colSpans[col].minX = Math.min(colSpans[col].minX, left);
    colSpans[col].maxX = Math.max(colSpans[col].maxX, right);
    colSpans[col].count++;
    colSpans[col].boxes.push(b);
  }
  const allProseColumns = colSpans.every(
    (c) => c.count >= COLUMN_MIN_LINES && c.maxX - c.minX >= minColWidth && hasMultiBoxFragmentedRow(c.boxes)
  );
  return allProseColumns ? sortedGutters : [];
}

function hasMultiBoxFragmentedRow(colBoxes: readonly RotatedBox[]): boolean {
  const sorted = [...colBoxes].sort((a, b) => a.cy - b.cy);
  let multiBoxRows = 0;
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (Math.abs(curr.cy - prev.cy) <= Math.min(prev.height, curr.height) * 0.5) {
      multiBoxRows++;
      if (multiBoxRows >= 2) return true;
    }
  }
  return false;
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
  detectorScratch = null;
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
 * Groups crop indices sorted by width into mini-batches of at most `maxBatch` crops, starting a new batch whenever
 * adding the next wider crop would add more than `maxPaddingCols` columns of zero padding to the crops already in the batch.
 */
export function groupRecognizerBatches(
  crops: readonly { width: number }[],
  maxBatch: number = RECOGNIZER_MAX_BATCH,
  maxPaddingCols: number = RECOGNIZER_MAX_PADDING_COLS
): number[][] {
  if (crops.length === 0) return [];
  const order = crops.map((_, i) => i).sort((a, b) => crops[a].width - crops[b].width);
  const batches: number[][] = [];
  let current: number[] = [];
  for (const idx of order) {
    if (current.length === 0) {
      current.push(idx);
      continue;
    }
    const currentMax = crops[current[current.length - 1]].width;
    const nextWidth = crops[idx].width;
    if (current.length >= maxBatch || current.length * (nextWidth - currentMax) > maxPaddingCols) {
      batches.push(current);
      current = [idx];
    } else {
      current.push(idx);
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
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
  /** Packed RGB, `width * height * 3` bytes. */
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
  boxes: RotatedBox[];
  lines: Map<number, DecodedLine>;
  recoverLineSpaces: boolean;
  signal?: AbortSignal;
}): Promise<{ box: RotatedBox; crop: OnnxCropStrip; line: DecodedLine } | null> {
  const { ort, recognizer, rgb, width, height, boxes, lines, recoverLineSpaces, signal } = params;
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
  const rawCrop = cropLine(rgb, width, height, wholeBox, false);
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
  language: string;
  reads: readonly RotatedBox[];
  allowVerticals: readonly boolean[];
  crops: readonly OnnxCropStrip[];
  lines: Map<number, DecodedLine>;
  signal?: AbortSignal;
}): Promise<void> {
  const { models, recognizerKind, wholeStripRescued, rgb, width, height, language, reads, allowVerticals, crops, lines, signal } = params;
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
  // Policy 651: lazy-loaded Kraken PP-OCRv6 small HTR rescue for low-confidence (< 0.80) English cursive lines on neutral paper.
  if (recognizerKind === 'eng' && !wholeStripRescued) {
    await rescueCursiveLinesWithHtr({
      ort: models.ort,
      loadHtrRecognizer: () => htrRecognizerOf(models),
      rgb,
      width,
      height,
      language,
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
  const tensor = new ort.Tensor('float32', normalizedPlanes(input.detector.rgb, plan.width * plan.height), [1, 3, plan.height, plan.width]);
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
  if (boxes.length === 0 && rgbExceedsSpread(input.detector.rgb, ONNX_BLANK_SPREAD_THRESHOLD)) {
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
  boxes = mergeHorizontalRowFragments(boxes, recognizerKind, width, { rgb, width, height });
  const medianHorizH = medianHorizontalBoxHeight(boxes);
  let allowVerticals = boxes.map((box) => shouldRotateVerticalBox(box, recognizerKind, medianHorizH));

  // Recognizer Pass 1: lines grouped by width with bounded padding waste.
  let reads = boxes.map((box, index) => widenLineEnds(box, allowVerticals[index]));
  let crops: OnnxCropStrip[] = reads.map((box, index) => {
    const crop = cropLine(rgb, width, height, box, allowVerticals[index]);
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

function rgbExceedsSpread(rgb: Uint8Array, threshold: number): boolean {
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

function scaleBox(box: RotatedBox, sx: number, sy: number): RotatedBox {
  // The map is stretched by (sx, sy), which differ by a rounding only; the rectangle's axes keep the page's own aspect.
  const s = (sx + sy) / 2;
  return {
    ...box,
    cx: box.cx * sx,
    cy: box.cy * sy,
    width: box.width * s,
    height: box.height * s,
    ...(box.quad ? { quad: scaleQuad(box.quad, sx, sy) } : {}),
    ...(box.curve ? { curve: scaleCurve(box.curve, sx, sy) } : {}),
    ...(box.arc ? { arc: scaleArc(box.arc, sx, sy) } : {}),
  };
}

function unionBox(boxes: { x: number; y: number; width: number; height: number }[]): { x: number; y: number; width: number; height: number } {
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
}
