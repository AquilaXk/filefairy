import {
  ARC_MAX_FILL_RATIO,
  ARC_MIN_COMP_SCORE,
  ARC_MIN_PIXELS,
  detectWarpedGeometryFromExtrema,
  fitPolarArcFromMask,
  scaleArc,
  scaleCurve,
  scaleQuad,
  widenArcEnds,
  widenCurveEnds,
  widenQuadEnds,
  type CurveSlice,
  type PolarArc,
  type QuadPoints,
} from './ocr-onnx-warp';
import {
  detectColumnGutters,
  type ColumnGutter,
  type OcrLineBlock,
} from './ocr-pdf-combiner';

/**
 * The line recognizers of the model directory. The detector is shared; Korean keeps the file names the first version used, and the
 * optional PP-OCRv5 mobile recognizers sit beside it under their canonical RapidOCR/PaddleOCR script names.
 */
export type OnnxRecognizer = 'kor' | 'eng' | 'cjk' | 'latin' | 'arabic' | 'eslav';

export const DB_BINARY_THRESHOLD = 0.3;
export const DB_BOX_SCORE_THRESHOLD = 0.6;
/** Lower in-memory retry threshold on the already-computed probability map when a marked page yields zero boxes at 0.6 (policy decision 649). */
export const DB_BOX_RETRY_SCORE_THRESHOLD = 0.45;
export const DB_UNCLIP_RATIO = 1.5;
const DB_MIN_BOX_SIDE = 3;
const DB_MAX_BOXES = 2000;

/** A column counts as ink when this many of its pixels are darker than the strip's own midpoint; a lone speckle is not ink. */
export const GAP_INK_COLUMN_PIXELS = 2;
/** Ink is darker than this share of the way from the strip's paper level to its darkest level; light strokes still count. */
export const GAP_INK_LEVEL = 0.35;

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

/** Releases cached detector flood-fill scratch buffers (called from releaseOnnxOcr). */
export function clearDetectorScratch(): void {
  detectorScratch = null;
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

export function medianHorizontalBoxHeight(boxes: readonly RotatedBox[]): number | null {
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

/** Raw RGB or grayscale image slice passed to `mergeHorizontalRowFragments` for Arabic ink-verified inter-box gap bridging. */
export interface FragmentMergeImage {
  rgb: Uint8Array;
  width: number;
  height: number;
  channels?: 1 | 3;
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
  const channels = image.channels ?? 3;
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
      let lum: number;
      if (channels === 1) {
        lum = rgb[rowBase + x];
      } else {
        const p = (rowBase + x) * 3;
        lum = (rgb[p] + (rgb[p + 1] << 1) + rgb[p + 2]) >>> 2;
      }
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
 * True when the raw RGB or grayscale gap between two same-row Arabic boxes contains dense dark (or light-on-dark) ink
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
  const channels = image.channels ?? 3;
  let inkCols = 0;
  let maxColInk = 0;
  for (let x = x0; x < x1; x++) {
    let colInk = 0;
    for (let y = y0; y < y1; y++) {
      let lum: number;
      if (channels === 1) {
        lum = rgb[y * width + x];
      } else {
        const p = (y * width + x) * 3;
        lum = (rgb[p] + (rgb[p + 1] << 1) + rgb[p + 2]) >>> 2;
      }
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
export function orientCropBox<T extends Omit<RotatedBox, 'score'>>(box: T, allowVertical: boolean = true): T {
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

export function boxCorners(box: Omit<RotatedBox, 'score'>): [number, number][] {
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

export function pointAlong(box: Omit<RotatedBox, 'score'>, along: number, across: number): [number, number] {
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const lx = (along - 0.5) * box.width;
  const ly = across * box.height;
  return [box.cx + lx * cos - ly * sin, box.cy + lx * sin + ly * cos];
}

export function enclosing(points: [number, number][]): { x: number; y: number; width: number; height: number } {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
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


export function scaleBox(box: RotatedBox, sx: number, sy: number): RotatedBox {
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

export function unionBox(boxes: { x: number; y: number; width: number; height: number }[]): { x: number; y: number; width: number; height: number } {
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
}
