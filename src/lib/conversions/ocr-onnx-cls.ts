import type { DecodedLine, OnnxCropStrip, OnnxRuntime, OrtSession, RotatedBox } from './ocr-onnx';

/**
 * Clean-room suspect-line 180-degree orientation classifier for the ONNX OCR pipeline.
 *
 * Targets the pinned `ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx` model (Apache-2.0, PaddleOCR weights / RapidOCR ONNX
 * conversion): `[N, 3, 80, 160]` input with ImageNet channel normalization and 2-class output `[prob0, prob180]`.
 *
 * Empirical verification across multilingual line crops (`eng`, `kor`, `chi_sim`, `ara`, `rus`, dark-mode, and real page
 * fixtures) showed that center-cropping wide 48 px strips to at most 192 columns before bilinear resampling to `80x160`
 * with ImageNet normalization avoids squeezing wide lines and prevents false flips on upright text (29/29 upright with
 * 0 false flips at threshold 0.9), whereas `[-1, 1]` normalization or the legacy v2.0 classifier introduced false flips.
 *
 * Zero overhead on clean upright pages: the classifier session is lazily loaded only when Pass-1 recognition leaves at
 * least one suspect line (empty decode, low-confidence multi-character line, or vertical box with uncertain confidence).
 * Accepted 180-degree flips rotate the existing planar `Float32Array` strip in place with no RGB re-crop and require a
 * strict confidence gain guard before replacing the original decoding.
 */

export const ONNX_OCR_CLS_FILE = 'cls.onnx';
export const CLS_INPUT_HEIGHT = 80;
export const CLS_INPUT_WIDTH = 160;
/** Maximum columns taken from the centre of a 48 px recognizer strip before resampling to `80x160` (4x strip height). */
export const CLS_MAX_CENTER_CROP_WIDTH = 192;
/** Multi-character upright lines below this Pass-1 confidence trigger a 180-degree check. */
export const CLS_SUSPECT_CONFIDENCE = 0.78;
/** Fragmented isolated-uppercase-letter ASCII gibberish below this confidence also triggers a 180-degree check. */
export const CLS_FRAGMENTED_SUSPECT_CONFIDENCE = 0.9;
/** Inset from widened strip margins when sampling left/right flank windows on wide suspect strips. */
export const CLS_FLANK_MARGIN_PX = 14;
/** Tall vertical boxes (`height > 1.5 * width`) below this Pass-1 confidence trigger a 180-degree check (+90 CCW vs -90 CW ambiguity). */
export const CLS_VERTICAL_SUSPECT_CONFIDENCE = 0.88;
/** Minimum classifier probability for class `1` (180 degrees) required to attempt a flipped re-recognition. */
export const CLS_FLIP_SCORE_THRESHOLD = 0.9;
/** Minimum confidence gain over the Pass-1 decoding required to accept a non-empty flipped re-recognition. */
export const CLS_MIN_CONFIDENCE_GAIN = 0.05;
/** Minimum confidence required when a 180-degree flip rescues an empty Pass-1 line into non-empty text. */
export const CLS_EMPTY_RESCUE_MIN_CONFIDENCE = 0.5;
/** Upper bound on suspect lines classified per page to keep worst-case latency bounded. */
export const CLS_MAX_LINES_PER_PAGE = 256;
/** Maximum strips sent to `cls.onnx` in a single ONNX batch. */
export const CLS_MAX_BATCH = 8;

const STRIP_HEIGHT = 48;
const VERTICAL_BOX_ASPECT_RATIO = 1.5;
const IMAGENET_MEAN = [0.485, 0.456, 0.406] as const;
const IMAGENET_STD = [0.229, 0.224, 0.225] as const;
/**
 * Linear coefficients converting `cropLine()` values `v` in `[-1, 1]` directly to ImageNet-normalized values:
 * `rgb01 = (v + 1) * 0.5`, so `(rgb01 - mean) / std = v * (0.5 / std) + (0.5 - mean) / std`.
 */
const CLS_NORM_SCALE = [0.5 / IMAGENET_STD[0], 0.5 / IMAGENET_STD[1], 0.5 / IMAGENET_STD[2]] as const;
const CLS_NORM_BIAS = [
  (0.5 - IMAGENET_MEAN[0]) / IMAGENET_STD[0],
  (0.5 - IMAGENET_MEAN[1]) / IMAGENET_STD[1],
  (0.5 - IMAGENET_MEAN[2]) / IMAGENET_STD[2],
] as const;

const CLS_Y0 = new Int32Array(CLS_INPUT_HEIGHT);
const CLS_Y1 = new Int32Array(CLS_INPUT_HEIGHT);
const CLS_FY = new Float32Array(CLS_INPUT_HEIGHT);
for (let dy = 0; dy < CLS_INPUT_HEIGHT; dy++) {
  let sy = ((dy + 0.5) * STRIP_HEIGHT) / CLS_INPUT_HEIGHT - 0.5;
  if (sy < 0) sy = 0;
  else if (sy > STRIP_HEIGHT - 1) sy = STRIP_HEIGHT - 1;
  const y0 = sy | 0;
  CLS_Y0[dy] = y0;
  CLS_Y1[dy] = y0 < STRIP_HEIGHT - 1 ? y0 + 1 : STRIP_HEIGHT - 1;
  CLS_FY[dy] = sy - y0;
}

/** Whether a detected box has tall vertical geometry rotated 90 degrees CCW by `orientCropBox`. */
export function isVerticalLineBox(box: Omit<RotatedBox, 'score'>): boolean {
  return box.height > box.width * VERTICAL_BOX_ASPECT_RATIO;
}

const UPPERCASE_ASCII_TOKEN = /^[A-Z]+$/;
const ISOLATED_NON_WORD_UPPERCASE = /^[B-HJ-Z]$/;

/**
 * Detects low-coherence fragmented uppercase ASCII gibberish (e.g. `"CU C T"` or `"SD N EC NCUGV U"`) produced when a
 * recognizer reads an upside-down uppercase line with moderately inflated confidence above `CLS_SUSPECT_CONFIDENCE`.
 */
export function isFragmentedAsciiGibberish(line: DecodedLine): boolean {
  if (line.confidence >= CLS_FRAGMENTED_SUSPECT_CONFIDENCE) return false;
  const trimmed = line.text.trim();
  if (trimmed.length === 0) return false;
  const tokens = trimmed.split(/\s+/);
  if (tokens.length < 3) return false;
  let isolatedCount = 0;
  let shortCount = 0;
  for (const token of tokens) {
    if (!UPPERCASE_ASCII_TOKEN.test(token) || token.length > 5) return false;
    if (token.length <= 2) shortCount++;
    if (ISOLATED_NON_WORD_UPPERCASE.test(token)) isolatedCount++;
  }
  return isolatedCount >= 2 && shortCount * 5 >= tokens.length * 3;
}

/** Whether a Pass-1 decoded line is suspect enough to warrant a 180-degree orientation check. */
export function isSuspectLineForCls(line: DecodedLine, box: Omit<RotatedBox, 'score'>): boolean {
  if (line.chars.length === 0) return true;
  if (line.chars.length >= 2 && line.confidence < CLS_SUSPECT_CONFIDENCE) return true;
  if (isVerticalLineBox(box) && line.confidence < CLS_VERTICAL_SUSPECT_CONFIDENCE) return true;
  if (isFragmentedAsciiGibberish(line)) return true;
  return false;
}

/** Collects indices of suspect lines in page order, capped at `maxLines`. */
export function collectClsSuspectIndices(
  lines: ReadonlyMap<number, DecodedLine>,
  boxes: readonly RotatedBox[],
  maxLines: number = CLS_MAX_LINES_PER_PAGE
): number[] {
  const suspects: number[] = [];
  for (let i = 0; i < boxes.length && suspects.length < maxLines; i++) {
    const line = lines.get(i);
    if (line && isSuspectLineForCls(line, boxes[i])) suspects.push(i);
  }
  return suspects;
}

/**
 * Resamples one horizontal window `[srcX0, srcX0 + srcW)` of a planar `3 x 48 x stripWidth` strip (values in `[-1, 1]`)
 * into a `[3, 80, 160]` ImageNet-normalized slot inside `target` starting at `targetOffset`.
 */
export function prepareClsWindowInto(
  strip: Float32Array,
  stripWidth: number,
  srcX0: number,
  srcW: number,
  target: Float32Array,
  targetOffset: number
): void {
  const clampedW = Math.max(1, Math.min(stripWidth, srcW));
  const clampedX0 = Math.max(0, Math.min(stripWidth - clampedW, srcX0));
  const srcMaxX = clampedX0 + clampedW - 1;
  const x0Arr = new Int32Array(CLS_INPUT_WIDTH);
  const x1Arr = new Int32Array(CLS_INPUT_WIDTH);
  const fxArr = new Float32Array(CLS_INPUT_WIDTH);
  for (let dx = 0; dx < CLS_INPUT_WIDTH; dx++) {
    let sx = clampedX0 + ((dx + 0.5) * clampedW) / CLS_INPUT_WIDTH - 0.5;
    if (sx < clampedX0) sx = clampedX0;
    else if (sx > srcMaxX) sx = srcMaxX;
    const x0 = sx | 0;
    x0Arr[dx] = x0;
    x1Arr[dx] = x0 < srcMaxX ? x0 + 1 : srcMaxX;
    fxArr[dx] = sx - x0;
  }
  const srcPlane = STRIP_HEIGHT * stripWidth;
  const dstPlane = CLS_INPUT_HEIGHT * CLS_INPUT_WIDTH;
  for (let c = 0; c < 3; c++) {
    const srcCh = c * srcPlane;
    const dstCh = targetOffset + c * dstPlane;
    const scale = CLS_NORM_SCALE[c];
    const bias = CLS_NORM_BIAS[c];
    for (let dy = 0; dy < CLS_INPUT_HEIGHT; dy++) {
      const row0 = srcCh + CLS_Y0[dy] * stripWidth;
      const row1 = srcCh + CLS_Y1[dy] * stripWidth;
      const fy = CLS_FY[dy];
      const ify = 1 - fy;
      const dstRow = dstCh + dy * CLS_INPUT_WIDTH;
      for (let dx = 0; dx < CLS_INPUT_WIDTH; dx++) {
        const x0 = x0Arr[dx];
        const x1 = x1Arr[dx];
        const fx = fxArr[dx];
        const ifx = 1 - fx;
        const val =
          (strip[row0 + x0] * ifx + strip[row0 + x1] * fx) * ify +
          (strip[row1 + x0] * ifx + strip[row1 + x1] * fx) * fy;
        target[dstRow + dx] = val * scale + bias;
      }
    }
  }
}

/**
 * Resamples the center window (at most `CLS_MAX_CENTER_CROP_WIDTH` columns) of a planar `3 x 48 x stripWidth` strip
 * into a `[3, 80, 160]` ImageNet-normalized slot inside `target` starting at `targetOffset`.
 */
export function prepareClsStripInto(strip: Float32Array, stripWidth: number, target: Float32Array, targetOffset: number): void {
  const srcW = Math.min(stripWidth, CLS_MAX_CENTER_CROP_WIDTH);
  const srcX0 = (stripWidth - srcW) >> 1;
  prepareClsWindowInto(strip, stripWidth, srcX0, srcW, target, targetOffset);
}

/**
 * Returns left and right flank window start columns for strips wider than `CLS_MAX_CENTER_CROP_WIDTH`, inset past the
 * line-end margin so symmetric middle glyphs (e.g. `DOWN ST` in `UPSIDE DOWN STAMP 2026`) cannot mask 180-degree flips.
 */
export function clsFlankWindowStarts(stripWidth: number): [number, number] | null {
  if (stripWidth <= CLS_MAX_CENTER_CROP_WIDTH) return null;
  const maxStart = stripWidth - CLS_MAX_CENTER_CROP_WIDTH;
  const leftX0 = Math.min(CLS_FLANK_MARGIN_PX, maxStart);
  const rightX0 = Math.max(0, maxStart - CLS_FLANK_MARGIN_PX);
  return [leftX0, rightX0];
}

/** Convenience wrapper allocating a standalone `[1, 3, 80, 160]` classifier input buffer for one strip. */
export function prepareClsInput(strip: Float32Array, stripWidth: number): Float32Array {
  const out = new Float32Array(3 * CLS_INPUT_HEIGHT * CLS_INPUT_WIDTH);
  prepareClsStripInto(strip, stripWidth, out, 0);
  return out;
}

/**
 * Extracts the probability of class `1` (180 degrees) from one `[2]` classifier row.
 * Uses direct probabilities when the exported model already ends in Softmax (`sum ~= 1`, non-negative), and falls back
 * to numerically stable 2-class softmax if raw logits are returned. Fails closed (`0`) on non-finite values.
 */
export function parseClsProb180(outputData: ArrayLike<number>, rowOffset: number): number {
  const raw0 = outputData[rowOffset];
  const raw1 = outputData[rowOffset + 1];
  if (!Number.isFinite(raw0) || !Number.isFinite(raw1)) return 0;
  if (raw0 >= 0 && raw1 >= 0 && Math.abs(raw0 + raw1 - 1) <= 1e-3) return raw1;
  const maxVal = Math.max(raw0, raw1);
  const e0 = Math.exp(raw0 - maxVal);
  const e1 = Math.exp(raw1 - maxVal);
  const denom = e0 + e1;
  return denom > 0 ? e1 / denom : 0;
}

/**
 * Rotates a planar `3 x height x width` strip 180 degrees in place without reallocating or re-cropping from RGB.
 * In row-major order, pixel `(v, u)` maps to `(height - 1 - v, width - 1 - u)`, which is index `plane - 1 - idx`.
 */
export function rotateStrip180InPlace(strip: Float32Array, width: number, height: number = STRIP_HEIGHT): void {
  const plane = height * width;
  for (let c = 0; c < 3; c++) {
    let lo = c * plane;
    let hi = lo + plane - 1;
    while (lo < hi) {
      const tmp = strip[lo];
      strip[lo] = strip[hi];
      strip[hi] = tmp;
      lo++;
      hi--;
    }
  }
}

/** Reverses a cached per-column ink profile in place so it stays aligned with a 180-degree rotated strip. */
export function reverseColumnInkInPlace(counts: Int32Array | null): void {
  if (!counts) return;
  let lo = 0;
  let hi = counts.length - 1;
  while (lo < hi) {
    const tmp = counts[lo];
    counts[lo] = counts[hi];
    counts[hi] = tmp;
    lo++;
    hi--;
  }
}

/** Anti-regression accept guard deciding whether a 180-degree rotated decoding should replace Pass-1 output. */
export function shouldAcceptRotatedLine(original: DecodedLine, rotated: DecodedLine): boolean {
  if (rotated.chars.length === 0) return false;
  if (original.chars.length === 0) return rotated.confidence >= CLS_EMPTY_RESCUE_MIN_CONFIDENCE;
  return rotated.confidence >= original.confidence + CLS_MIN_CONFIDENCE_GAIN;
}

export interface ClsReorientParams {
  ort: OnnxRuntime;
  loadClassifier: () => Promise<OrtSession | null>;
  boxes: readonly RotatedBox[];
  crops: readonly OnnxCropStrip[];
  lines: Map<number, DecodedLine>;
  recognizeSubset: (indices: readonly number[]) => Promise<Map<number, DecodedLine>>;
  signal?: AbortSignal;
}

interface ClsWindowRequest {
  lineIndex: number;
  srcX0: number;
  srcW: number;
}

async function classifyWindowBatchForFlip(
  ort: OnnxRuntime,
  classifier: OrtSession,
  crops: readonly OnnxCropStrip[],
  requests: readonly ClsWindowRequest[]
): Promise<number[]> {
  const slotSize = 3 * CLS_INPUT_HEIGHT * CLS_INPUT_WIDTH;
  const batchData = new Float32Array(requests.length * slotSize);
  for (let slot = 0; slot < requests.length; slot++) {
    const req = requests[slot];
    const crop = crops[req.lineIndex];
    prepareClsWindowInto(crop.data, crop.width, req.srcX0, req.srcW, batchData, slot * slotSize);
  }
  const inputName = classifier.inputNames[0];
  const output = await classifier.run({
    [inputName]: new ort.Tensor('float32', batchData, [requests.length, 3, CLS_INPUT_HEIGHT, CLS_INPUT_WIDTH]),
  });
  const probs = Object.values(output)[0];
  const cols = probs.dims[probs.dims.length - 1] ?? 2;
  if (cols < 2) return [];
  const toFlip: number[] = [];
  for (let slot = 0; slot < requests.length; slot++) {
    const prob180 = parseClsProb180(probs.data, slot * cols);
    if (prob180 >= CLS_FLIP_SCORE_THRESHOLD) toFlip.push(requests[slot].lineIndex);
  }
  return toFlip;
}

function flipCropPair180(crop: OnnxCropStrip): void {
  rotateStrip180InPlace(crop.data, crop.width);
  reverseColumnInkInPlace(crop.columnInk);
}

async function collectFlaggedIndices(
  ort: OnnxRuntime,
  classifier: OrtSession,
  crops: readonly OnnxCropStrip[],
  requests: readonly ClsWindowRequest[],
  signal?: AbortSignal
): Promise<Set<number>> {
  const flagged = new Set<number>();
  for (let start = 0; start < requests.length; start += CLS_MAX_BATCH) {
    signal?.throwIfAborted();
    const batch = requests.slice(start, start + CLS_MAX_BATCH);
    const hits = await classifyWindowBatchForFlip(ort, classifier, crops, batch);
    for (const idx of hits) flagged.add(idx);
  }
  return flagged;
}

/**
 * Classifies suspect lines with `cls.onnx` in bounded batches, selectively re-recognizes those predicted as 180 degrees,
 * and replaces Pass-1 decodings only when `shouldAcceptRotatedLine` passes. For wide suspect lines where the center
 * window is inconclusive, falls back to left/right flank windows so symmetric middle characters cannot hide a 180-degree
 * line. Rejected flips are rotated back so `crops` stay synchronized with `lines` for downstream stages. Returns the set
 * of line indices accepted as 180-degree flipped.
 */
export async function classifyAndReorientSuspectLines(params: ClsReorientParams): Promise<Set<number>> {
  const { ort, loadClassifier, boxes, crops, lines, recognizeSubset, signal } = params;
  const flipped180 = new Set<number>();
  const suspects = collectClsSuspectIndices(lines, boxes, CLS_MAX_LINES_PER_PAGE);
  if (suspects.length === 0) return flipped180;

  const classifier = await loadClassifier();
  if (!classifier) return flipped180;

  const centerRequests: ClsWindowRequest[] = suspects.map((lineIndex) => {
    const width = crops[lineIndex].width;
    const srcW = Math.min(width, CLS_MAX_CENTER_CROP_WIDTH);
    return { lineIndex, srcX0: (width - srcW) >> 1, srcW };
  });
  const toFlipSet = await collectFlaggedIndices(ort, classifier, crops, centerRequests, signal);

  // Fallback flank pass ONLY for wide suspect strips whose center window was below threshold.
  const flankRequests: ClsWindowRequest[] = [];
  for (const lineIndex of suspects) {
    if (toFlipSet.has(lineIndex)) continue;
    const flanks = clsFlankWindowStarts(crops[lineIndex].width);
    if (!flanks) continue;
    flankRequests.push({ lineIndex, srcX0: flanks[0], srcW: CLS_MAX_CENTER_CROP_WIDTH });
    flankRequests.push({ lineIndex, srcX0: flanks[1], srcW: CLS_MAX_CENTER_CROP_WIDTH });
  }
  if (flankRequests.length > 0) {
    const flankHits = await collectFlaggedIndices(ort, classifier, crops, flankRequests, signal);
    for (const idx of flankHits) toFlipSet.add(idx);
  }

  const toFlip = suspects.filter((idx) => toFlipSet.has(idx));
  if (toFlip.length === 0) return flipped180;

  for (const idx of toFlip) flipCropPair180(crops[idx]);
  const rotatedLines = await recognizeSubset(toFlip);

  for (const idx of toFlip) {
    const original = lines.get(idx);
    const rotated = rotatedLines.get(idx);
    if (original && rotated && shouldAcceptRotatedLine(original, rotated)) {
      lines.set(idx, rotated);
      flipped180.add(idx);
    } else {
      // Restore crop and columnInk orientation when the flipped decoding is rejected.
      flipCropPair180(crops[idx]);
    }
  }
  return flipped180;
}
