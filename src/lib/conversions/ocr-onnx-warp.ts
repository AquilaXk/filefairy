/**
 * Clean-room 4-point projective homography and 5-slice arc unbending for ONNX text line cropping,
 * modeled on Apache-2.0 PaddleOCR (`tools/infer/utility.py`, `get_rotate_crop_image`) and
 * Apache-2.0 docTR (`doctr/utils/geometry.py`, `extract_rcrops`) (policy decision 649).
 *
 * Flat scans stay on the existing zero-overhead affine crop path (`quad === undefined && curve === undefined`).
 */

export type QuadPoints = [
  [number, number],
  [number, number],
  [number, number],
  [number, number],
];

export interface CurveSlice {
  x: number;
  yTop: number;
  yBot: number;
}

export interface TightBoxGeometry {
  cx: number;
  cy: number;
  width: number;
  height: number;
  angle: number;
}

export interface WarpedGeometry {
  quad?: QuadPoints;
  curve?: CurveSlice[];
}

export const QUAD_MIN_TRAPEZOID_RATIO = 1.15;
export const QUAD_MAX_TRAPEZOID_RATIO = 4.0;
export const QUAD_MIN_EDGE_ANGLE_DELTA_DEG = 3.0;
export const QUAD_MAX_EDGE_ANGLE_DELTA_DEG = 35.0;
export const CURVE_MIN_ASPECT_RATIO = 2.5;
export const CURVE_MIN_SAG_RATIO = 0.22;
export const CURVE_SLICE_COUNT = 5;

const MIN_EXTREMA_SPAN_PX = 8;
const MIN_CURVE_SPAN_PX = 10;
const MIN_CURVE_SAG_PX = 2.5;
const MIN_END_HEIGHT_PX = 2;
const QUAD_FIT_TRIM_SHARE = 0.1;
const QUAD_MAX_RMS_HEIGHT_SHARE = 0.25;
const SINGULAR_PIVOT_EPS = 1e-12;
const CROP_NORM_SCALE = 2 / 255;

function medianOf(values: number[]): number {
  values.sort((a, b) => a - b);
  return values[values.length >> 1];
}

function fitLinearEdge(xs: readonly number[], ys: readonly number[]): { slope: number; intercept: number; rms: number } | null {
  const n = xs.length;
  if (n < 3) return null;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    sxx += dx * dx;
    sxy += dx * (ys[i] - meanY);
  }
  if (sxx < 1e-6) return null;
  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  let errSq = 0;
  for (let i = 0; i < n; i++) {
    const err = ys[i] - (slope * xs[i] + intercept);
    errSq += err * err;
  }
  return { slope, intercept, rms: Math.sqrt(errSq / n) };
}

interface ColumnExtremaInput {
  colMinY: Int32Array;
  colMaxY: Int32Array;
  minX: number;
  maxX: number;
  sentinel: number;
}

function fitFiveSliceCurve(
  extrema: ColumnExtremaInput,
  tight: TightBoxGeometry,
  unclipDist: number
): CurveSlice[] | null {
  const { colMinY, colMaxY, minX, maxX, sentinel } = extrema;
  const span = maxX - minX + 1;
  if (span < MIN_CURVE_SPAN_PX || tight.width < tight.height * CURVE_MIN_ASPECT_RATIO) return null;

  const rawX: number[] = [];
  const rawTop: number[] = [];
  const rawBot: number[] = [];
  const sliceHeights: number[] = [];

  for (let s = 0; s < CURVE_SLICE_COUNT; s++) {
    const x0 = minX + Math.floor((s * span) / CURVE_SLICE_COUNT);
    const x1 = minX + Math.floor(((s + 1) * span) / CURVE_SLICE_COUNT) - 1;
    const tops: number[] = [];
    const bots: number[] = [];
    let sumX = 0;
    let count = 0;
    for (let x = x0; x <= x1; x++) {
      const yMin = colMinY[x];
      const yMax = colMaxY[x];
      if (yMin === sentinel || yMax < 0 || yMax < yMin) continue;
      tops.push(yMin + 0.5);
      bots.push(yMax + 0.5);
      sumX += x + 0.5;
      count++;
    }
    if (count === 0) return null;
    const medTop = medianOf(tops);
    const medBot = medianOf(bots);
    const h = medBot - medTop + 1;
    if (h < 1) return null;
    rawX.push(sumX / count);
    rawTop.push(medTop);
    rawBot.push(medBot);
    sliceHeights.push(h);
  }

  const medSliceH = medianOf([...sliceHeights]);
  if (medSliceH < MIN_END_HEIGHT_PX) return null;
  for (const h of sliceHeights) {
    if (h > medSliceH * 2.5) return null;
  }

  const dxChord = rawX[CURVE_SLICE_COUNT - 1] - rawX[0];
  if (dxChord < MIN_CURVE_SPAN_PX * 0.5) return null;
  const midStart = 0.5 * (rawTop[0] + rawBot[0]);
  const midEnd = 0.5 * (rawTop[CURVE_SLICE_COUNT - 1] + rawBot[CURVE_SLICE_COUNT - 1]);
  const signedDevs: number[] = [];
  let maxSag = 0;
  for (let s = 1; s < CURVE_SLICE_COUNT - 1; s++) {
    const t = (rawX[s] - rawX[0]) / dxChord;
    const chordY = midStart + t * (midEnd - midStart);
    const midY = 0.5 * (rawTop[s] + rawBot[s]);
    const signed = midY - chordY;
    signedDevs.push(signed);
    if (Math.abs(signed) > maxSag) maxSag = Math.abs(signed);
  }
  // Require a unimodal arch peaking near the middle slice so natural baseline wobble on straight handwriting stays affine.
  const sameSide = signedDevs[0] * signedDevs[1] > 0 && signedDevs[1] * signedDevs[2] > 0;
  const centerPeak = Math.abs(signedDevs[1]) >= maxSag * 0.65;
  if (!sameSide || !centerPeak || maxSag <= CURVE_MIN_SAG_RATIO * tight.height || maxSag < MIN_CURVE_SAG_PX) return null;

  // Extrapolate end slices outward to cover the unclipped horizontal span [minX + 0.5 - d, maxX + 0.5 + d].
  const targetLeftX = minX + 0.5 - unclipDist;
  const targetRightX = maxX + 0.5 + unclipDist;
  const leftDx = Math.max(1, rawX[1] - rawX[0]);
  const leftShift = targetLeftX - rawX[0];
  const rightDx = Math.max(1, rawX[CURVE_SLICE_COUNT - 1] - rawX[CURVE_SLICE_COUNT - 2]);
  const rightShift = targetRightX - rawX[CURVE_SLICE_COUNT - 1];

  const slices: CurveSlice[] = [];
  for (let s = 0; s < CURVE_SLICE_COUNT; s++) {
    if (s === 0) {
      const slopeTop = (rawTop[1] - rawTop[0]) / leftDx;
      const slopeBot = (rawBot[1] - rawBot[0]) / leftDx;
      slices.push({
        x: targetLeftX,
        yTop: rawTop[0] + slopeTop * leftShift - unclipDist,
        yBot: rawBot[0] + slopeBot * leftShift + unclipDist,
      });
    } else if (s === CURVE_SLICE_COUNT - 1) {
      const slopeTop = (rawTop[s] - rawTop[s - 1]) / rightDx;
      const slopeBot = (rawBot[s] - rawBot[s - 1]) / rightDx;
      slices.push({
        x: targetRightX,
        yTop: rawTop[s] + slopeTop * rightShift - unclipDist,
        yBot: rawBot[s] + slopeBot * rightShift + unclipDist,
      });
    } else {
      slices.push({
        x: rawX[s],
        yTop: rawTop[s] - unclipDist,
        yBot: rawBot[s] + unclipDist,
      });
    }
  }
  return slices;
}

function fitPerspectiveQuad(
  extrema: ColumnExtremaInput,
  tight: TightBoxGeometry,
  unclipDist: number
): QuadPoints | null {
  const { colMinY, colMaxY, minX, maxX, sentinel } = extrema;
  const span = maxX - minX + 1;
  if (span < MIN_EXTREMA_SPAN_PX) return null;
  const trim = Math.floor(span * QUAD_FIT_TRIM_SHARE);
  const startX = minX + trim;
  const endX = maxX - trim;
  const xs: number[] = [];
  const tops: number[] = [];
  const bots: number[] = [];
  for (let x = startX; x <= endX; x++) {
    const yMin = colMinY[x];
    const yMax = colMaxY[x];
    if (yMin === sentinel || yMax < 0 || yMax < yMin) continue;
    xs.push(x + 0.5);
    tops.push(yMin + 0.5);
    bots.push(yMax + 0.5);
  }
  const topLine = fitLinearEdge(xs, tops);
  const botLine = fitLinearEdge(xs, bots);
  if (!topLine || !botLine) return null;

  const maxRms = Math.max(2.0, tight.height * QUAD_MAX_RMS_HEIGHT_SHARE);
  if (topLine.rms > maxRms || botLine.rms > maxRms) return null;

  const xL = minX + 0.5;
  const xR = maxX + 0.5;
  const hL = botLine.slope * xL + botLine.intercept - (topLine.slope * xL + topLine.intercept);
  const hR = botLine.slope * xR + botLine.intercept - (topLine.slope * xR + topLine.intercept);
  if (hL < MIN_END_HEIGHT_PX || hR < MIN_END_HEIGHT_PX) return null;

  const trapezoidRatio = Math.max(hL, hR) / Math.min(hL, hR);
  const angleDeltaDeg = Math.abs(Math.atan(topLine.slope) - Math.atan(botLine.slope)) * (180 / Math.PI);
  // Require both trapezoid taper and non-parallel edges (with both edges sloped, or strong >= 1.28x taper)
  // so flat-baseline text lines whose ascenders cluster at one end stay on the zero-overhead affine path.
  const bothEdgesSloped = Math.abs(topLine.slope) >= 0.015 && Math.abs(botLine.slope) >= 0.015;
  const triggered =
    trapezoidRatio >= QUAD_MIN_TRAPEZOID_RATIO &&
    angleDeltaDeg >= QUAD_MIN_EDGE_ANGLE_DELTA_DEG &&
    (bothEdgesSloped || trapezoidRatio >= 1.28);
  if (!triggered || trapezoidRatio > QUAD_MAX_TRAPEZOID_RATIO || angleDeltaDeg > QUAD_MAX_EDGE_ANGLE_DELTA_DEG) {
    return null;
  }

  const uxL = xL - unclipDist;
  const uxR = xR + unclipDist;
  const topNormalScale = Math.hypot(1, topLine.slope);
  const botNormalScale = Math.hypot(1, botLine.slope);
  const tlY = topLine.slope * uxL + topLine.intercept - unclipDist * topNormalScale;
  const trY = topLine.slope * uxR + topLine.intercept - unclipDist * topNormalScale;
  const blY = botLine.slope * uxL + botLine.intercept + unclipDist * botNormalScale;
  const brY = botLine.slope * uxR + botLine.intercept + unclipDist * botNormalScale;
  if (blY - tlY < MIN_END_HEIGHT_PX || brY - trY < MIN_END_HEIGHT_PX) return null;

  return [
    [uxL, tlY],
    [uxR, trY],
    [uxR, brY],
    [uxL, blY],
  ];
}

/**
 * Inspects a connected component's per-column `(colMinY, colMaxY)` extrema and returns an optional
 * 5-slice curve profile (for arched lines) or 4-point unclipped perspective quad (for trapezoidal lines).
 * Flat horizontal boxes return `{}` so callers stay on the zero-overhead affine crop fast path.
 */
export function detectWarpedGeometryFromExtrema(
  colMinY: Int32Array,
  colMaxY: Int32Array,
  bounds: { minX: number; maxX: number; sentinel: number },
  tight: TightBoxGeometry,
  unclipRatio: number
): WarpedGeometry {
  if (Math.abs(tight.angle) > Math.PI / 4 || tight.width < tight.height * 1.2) return {};
  const extrema: ColumnExtremaInput = { colMinY, colMaxY, ...bounds };
  const unclipDist = (tight.width * tight.height * unclipRatio) / (2 * (tight.width + tight.height));
  const curve = fitFiveSliceCurve(extrema, tight, unclipDist);
  if (curve) return { curve };
  const quad = fitPerspectiveQuad(extrema, tight, unclipDist);
  if (quad) return { quad };
  return {};
}

export function scaleQuad(quad: QuadPoints, sx: number, sy: number): QuadPoints {
  return [
    [quad[0][0] * sx, quad[0][1] * sy],
    [quad[1][0] * sx, quad[1][1] * sy],
    [quad[2][0] * sx, quad[2][1] * sy],
    [quad[3][0] * sx, quad[3][1] * sy],
  ];
}

export function scaleCurve(curve: readonly CurveSlice[], sx: number, sy: number): CurveSlice[] {
  return curve.map((slice) => ({ x: slice.x * sx, yTop: slice.yTop * sy, yBot: slice.yBot * sy }));
}

export function widenQuadEnds(quad: QuadPoints, marginShare: number): QuadPoints {
  const [tl, tr, br, bl] = quad;
  const hL = Math.hypot(bl[0] - tl[0], bl[1] - tl[1]);
  const hR = Math.hypot(br[0] - tr[0], br[1] - tr[1]);
  const topLen = Math.hypot(tr[0] - tl[0], tr[1] - tl[1]);
  const botLen = Math.hypot(br[0] - bl[0], br[1] - bl[1]);
  if (topLen < 1 || botLen < 1) return quad;
  const dL = marginShare * hL;
  const dR = marginShare * hR;
  const tux = (tr[0] - tl[0]) / topLen;
  const tuy = (tr[1] - tl[1]) / topLen;
  const bux = (br[0] - bl[0]) / botLen;
  const buy = (br[1] - bl[1]) / botLen;
  return [
    [tl[0] - tux * dL, tl[1] - tuy * dL],
    [tr[0] + tux * dR, tr[1] + tuy * dR],
    [br[0] + bux * dR, br[1] + buy * dR],
    [bl[0] - bux * dL, bl[1] - buy * dL],
  ];
}

export function widenCurveEnds(curve: readonly CurveSlice[], marginShare: number): CurveSlice[] {
  if (curve.length < 2) return curve.map((s) => ({ ...s }));
  const next = curve.map((s) => ({ ...s }));
  const first = next[0];
  const second = next[1];
  const dx0 = second.x - first.x;
  if (dx0 > 1e-3) {
    const padL = marginShare * Math.max(1, first.yBot - first.yTop);
    const slopeTop = (second.yTop - first.yTop) / dx0;
    const slopeBot = (second.yBot - first.yBot) / dx0;
    first.x -= padL;
    first.yTop -= slopeTop * padL;
    first.yBot -= slopeBot * padL;
  }
  const last = next[next.length - 1];
  const prev = next[next.length - 2];
  const dx1 = last.x - prev.x;
  if (dx1 > 1e-3) {
    const padR = marginShare * Math.max(1, last.yBot - last.yTop);
    const slopeTop = (last.yTop - prev.yTop) / dx1;
    const slopeBot = (last.yBot - prev.yBot) / dx1;
    last.x += padR;
    last.yTop += slopeTop * padR;
    last.yBot += slopeBot * padR;
  }
  return next;
}

/**
 * Solves the 3x3 projective homography mapping normalized destination `(u, v) in [0, 1]^2`
 * to source `(sx, sy)` defined by `quad = [TL, TR, BR, BL]` via 8x8 Gaussian elimination with partial pivoting.
 * Returns `[h0, h1, h2, h3, h4, h5, h6, h7]` (with `h8 = 1`), or `null` when singular.
 */
export function solveProjectiveHomography(quad: QuadPoints): Float64Array | null {
  const srcPts: readonly [number, number][] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  // 8 rows x 9 cols augmented matrix [A | b].
  const m = new Float64Array(8 * 9);
  for (let k = 0; k < 4; k++) {
    const [u, v] = srcPts[k];
    const [x, y] = quad[k];
    const r0 = k * 2 * 9;
    m[r0] = u;
    m[r0 + 1] = v;
    m[r0 + 2] = 1;
    m[r0 + 6] = -u * x;
    m[r0 + 7] = -v * x;
    m[r0 + 8] = x;

    const r1 = (k * 2 + 1) * 9;
    m[r1 + 3] = u;
    m[r1 + 4] = v;
    m[r1 + 5] = 1;
    m[r1 + 6] = -u * y;
    m[r1 + 7] = -v * y;
    m[r1 + 8] = y;
  }

  for (let col = 0; col < 8; col++) {
    let pivotRow = col;
    let pivotVal = Math.abs(m[col * 9 + col]);
    for (let row = col + 1; row < 8; row++) {
      const absVal = Math.abs(m[row * 9 + col]);
      if (absVal > pivotVal) {
        pivotVal = absVal;
        pivotRow = row;
      }
    }
    if (pivotVal < SINGULAR_PIVOT_EPS) return null;
    if (pivotRow !== col) {
      const a = col * 9;
      const b = pivotRow * 9;
      for (let j = col; j < 9; j++) {
        const tmp = m[a + j];
        m[a + j] = m[b + j];
        m[b + j] = tmp;
      }
    }
    const piv = m[col * 9 + col];
    const rowBase = col * 9;
    for (let row = col + 1; row < 8; row++) {
      const target = row * 9;
      const factor = m[target + col] / piv;
      if (factor === 0) continue;
      for (let j = col; j < 9; j++) {
        m[target + j] -= factor * m[rowBase + j];
      }
    }
  }

  const h = new Float64Array(8);
  for (let row = 7; row >= 0; row--) {
    const base = row * 9;
    let sum = m[base + 8];
    for (let j = row + 1; j < 8; j++) {
      sum -= m[base + j] * h[j];
    }
    const diag = m[base + row];
    if (Math.abs(diag) < SINGULAR_PIVOT_EPS) return null;
    h[row] = sum / diag;
  }
  return h;
}

export interface BilinearSource {
  rgb: Uint8Array;
  imageWidth: number;
  maxX: number;
  maxY: number;
}

export interface BilinearTarget {
  data: Float32Array;
  plane: number;
}

export function writeBilinearPixel(
  src: BilinearSource,
  sxRaw: number,
  syRaw: number,
  target: BilinearTarget,
  dst: number
): void {
  const { rgb, imageWidth, maxX, maxY } = src;
  const { data, plane } = target;
  let sx = sxRaw;
  if (sx < 0) sx = 0;
  else if (sx > maxX) sx = maxX;
  let sy = syRaw;
  if (sy < 0) sy = 0;
  else if (sy > maxY) sy = maxY;

  const x0 = sx | 0;
  const y0 = sy | 0;
  const x1 = x0 < maxX ? x0 + 1 : maxX;
  const y1 = y0 < maxY ? y0 + 1 : maxY;
  const fx = sx - x0;
  const fy = sy - y0;
  const ifx = 1 - fx;
  const ify = 1 - fy;
  const w00 = ifx * ify * CROP_NORM_SCALE;
  const w10 = fx * ify * CROP_NORM_SCALE;
  const w01 = ifx * fy * CROP_NORM_SCALE;
  const w11 = fx * fy * CROP_NORM_SCALE;
  const row0 = y0 * imageWidth;
  const row1 = y1 * imageWidth;
  const p00 = (row0 + x0) * 3;
  const p10 = (row0 + x1) * 3;
  const p01 = (row1 + x0) * 3;
  const p11 = (row1 + x1) * 3;
  data[dst] = rgb[p00] * w00 + rgb[p10] * w10 + rgb[p01] * w01 + rgb[p11] * w11 - 1;
  data[plane + dst] = rgb[p00 + 1] * w00 + rgb[p10 + 1] * w10 + rgb[p01 + 1] * w01 + rgb[p11 + 1] * w11 - 1;
  data[plane * 2 + dst] = rgb[p00 + 2] * w00 + rgb[p10 + 2] * w10 + rgb[p01 + 2] * w01 + rgb[p11 + 2] * w11 - 1;
}

export interface WarpCropBounds {
  recHeight: number;
  minWidth: number;
  maxWidth: number;
}

function allocateWarpStrip(
  rgb: Uint8Array,
  imageWidth: number,
  imageHeight: number,
  aspectRatio: number,
  bounds: WarpCropBounds
): { width: number; data: Float32Array; src: BilinearSource; target: BilinearTarget } {
  const width = Math.min(bounds.maxWidth, Math.max(bounds.minWidth, Math.ceil(bounds.recHeight * aspectRatio)));
  const plane = bounds.recHeight * width;
  const data = new Float32Array(3 * plane);
  return {
    width,
    data,
    src: { rgb, imageWidth, maxX: imageWidth - 1, maxY: imageHeight - 1 },
    target: { data, plane },
  };
}

/** Warps a 4-point perspective quad into a rectified planar `[-1, 1]` crop strip via 3x3 projective homography. */
export function cropLineQuad(
  rgb: Uint8Array,
  imageWidth: number,
  imageHeight: number,
  quad: QuadPoints,
  bounds: WarpCropBounds
): { data: Float32Array; width: number } | null {
  const h = solveProjectiveHomography(quad);
  if (!h) return null;
  const [tl, tr, br, bl] = quad;
  const estW = Math.max(Math.hypot(tr[0] - tl[0], tr[1] - tl[1]), Math.hypot(br[0] - bl[0], br[1] - bl[1]));
  const estH = Math.max(Math.hypot(bl[0] - tl[0], bl[1] - tl[1]), Math.hypot(br[0] - tr[0], br[1] - tr[1]));
  if (!(estW > 0) || !(estH > 0)) return null;

  const { width, data, src, target } = allocateWarpStrip(rgb, imageWidth, imageHeight, estW / estH, bounds);
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h;

  for (let v = 0; v < bounds.recHeight; v++) {
    const nv = (v + 0.5) / bounds.recHeight;
    const rowDst = v * width;
    const bx = h1 * nv + h2;
    const by = h4 * nv + h5;
    const bd = h7 * nv + 1;
    for (let u = 0; u < width; u++) {
      const nu = (u + 0.5) / width;
      const denom = h6 * nu + bd;
      if (Math.abs(denom) < SINGULAR_PIVOT_EPS) continue;
      const sx = (h0 * nu + bx) / denom - 0.5;
      const sy = (h3 * nu + by) / denom - 0.5;
      writeBilinearPixel(src, sx, sy, target, rowDst + u);
    }
  }
  return { data, width };
}

/** Unbends a curved text line along its 5-slice vertical centerline profile into a rectified planar `[-1, 1]` crop strip. */
export function cropLineCurve(
  rgb: Uint8Array,
  imageWidth: number,
  imageHeight: number,
  curve: readonly CurveSlice[],
  bounds: WarpCropBounds
): { data: Float32Array; width: number } | null {
  if (curve.length < 2) return null;
  let arcLen = 0;
  let sumH = 0;
  for (let i = 0; i < curve.length; i++) {
    const h = curve[i].yBot - curve[i].yTop;
    if (!(h > 0)) return null;
    sumH += h;
    if (i > 0) {
      const midPrev = 0.5 * (curve[i - 1].yTop + curve[i - 1].yBot);
      const midCurr = 0.5 * (curve[i].yTop + curve[i].yBot);
      arcLen += Math.hypot(curve[i].x - curve[i - 1].x, midCurr - midPrev);
    }
  }
  const meanH = sumH / curve.length;
  if (!(arcLen > 0) || !(meanH > 0)) return null;

  const { width, data, src, target } = allocateWarpStrip(rgb, imageWidth, imageHeight, arcLen / meanH, bounds);
  const segments = curve.length - 1;

  for (let u = 0; u < width; u++) {
    const pos = ((u + 0.5) / width) * segments;
    const seg = Math.min(segments - 1, Math.floor(pos));
    const frac = pos - seg;
    const a = curve[seg];
    const b = curve[seg + 1];
    const sx = a.x + frac * (b.x - a.x) - 0.5;
    const yTop = a.yTop + frac * (b.yTop - a.yTop);
    const yBot = a.yBot + frac * (b.yBot - a.yBot);
    const colH = yBot - yTop;
    for (let v = 0; v < bounds.recHeight; v++) {
      const sy = yTop + ((v + 0.5) / bounds.recHeight) * colH - 0.5;
      writeBilinearPixel(src, sx, sy, target, v * width + u);
    }
  }
  return { data, width };
}
