import { parseColour, type Rgb } from './pdf-content-colours';
import { PDF_CONTENT_MAX_GRADIENT_STOPS, type PdfGradient, type PdfGradientStop, type PdfLinearGradient } from './pdf-text-types';

export type Matrix = [number, number, number, number, number, number];

export interface Point {
  x: number;
  y: number;
}

export interface RectBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface ClipBox extends RectBox {
  /** True when the clip equals an axis-aligned rectangle (or intersection of rectangles). */
  exactRect: boolean;
}

export interface ShadingRef {
  objId: string;
  matrix: Matrix | null;
}

export type ResolvedAxialShading =
  | { kind: 'gradient'; gradient: PdfLinearGradient }
  | { kind: 'solid'; color: Rgb; alpha: number };

export type ResolvedShading =
  | { kind: 'gradient'; gradient: PdfGradient }
  | { kind: 'solid'; color: Rgb; alpha: number };

const MATRIX_LEN = 6;
const BBOX_LEN = 4;
const CLIP_EPSILON = 0.1;
const CLIP_OVERLAP_TOL = 0.5;
const AXIS_TOLERANCE = 0.5;
const BOUNDARY_TRANSPARENT_POS = 0.001;
const BOUNDARY_SOLID_POS = 0.002;
const MAX_RAW_STOPS = 4_096;
/** Minimum side in points for a 2D radial gradient shape (thinner bars are 1D rules suppressed per entry 438). */
const MIN_RADIAL_BOX_SIDE = 3;

interface RawStop {
  t: number;
  color: Rgb;
  alpha: number;
  transparent: boolean;
}

function isArrayLikeNumbers(value: unknown, expectedLength: number): value is ArrayLike<number> {
  if (value === null || typeof value !== 'object') return false;
  const arr = value as ArrayLike<unknown>;
  if (arr.length !== expectedLength) return false;
  for (let i = 0; i < expectedLength; i++) {
    const v = arr[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  }
  return true;
}

export function matrixFromList(value: unknown): Matrix | null {
  if (!isArrayLikeNumbers(value, MATRIX_LEN)) return null;
  return [value[0], value[1], value[2], value[3], value[4], value[5]];
}

export function boxFromList(value: unknown): [number, number, number, number] | null {
  if (!isArrayLikeNumbers(value, BBOX_LEN)) return null;
  return [value[0], value[1], value[2], value[3]];
}

export function isEmptyClip(clip: ClipBox | null): boolean {
  return clip !== null && (clip.x1 - clip.x0 <= CLIP_EPSILON || clip.y1 - clip.y0 <= CLIP_EPSILON);
}

export function intersectClip(a: ClipBox | null, b: ClipBox): ClipBox {
  if (a === null) return b;
  const x0 = Math.max(a.x0, b.x0);
  const y0 = Math.max(a.y0, b.y0);
  const x1 = Math.max(x0, Math.min(a.x1, b.x1));
  const y1 = Math.max(y0, Math.min(a.y1, b.y1));
  return { x0, y0, x1, y1, exactRect: a.exactRect && b.exactRect };
}

export function transformBBoxToClip(bbox: readonly [number, number, number, number], toPage: (p: Point) => Point): ClipBox | null {
  const [bx0, by0, bx1, by1] = bbox;
  const corners = [toPage({ x: bx0, y: by0 }), toPage({ x: bx1, y: by0 }), toPage({ x: bx1, y: by1 }), toPage({ x: bx0, y: by1 })];
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const pt of corners) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
    if (pt.x < x0) x0 = pt.x;
    if (pt.y < y0) y0 = pt.y;
    if (pt.x > x1) x1 = pt.x;
    if (pt.y > y1) y1 = pt.y;
  }
  return { x0, y0, x1, y1, exactRect: isAxisAlignedQuad(corners) };
}

function isAxisAlignedQuad(pts: readonly Point[]): boolean {
  if (pts.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    const c = pts[(i + 2) % 4];
    const abHoriz = Math.abs(b.y - a.y) <= AXIS_TOLERANCE && Math.abs(b.x - a.x) > CLIP_EPSILON;
    const abVert = Math.abs(b.x - a.x) <= AXIS_TOLERANCE && Math.abs(b.y - a.y) > CLIP_EPSILON;
    const bcHoriz = Math.abs(c.y - b.y) <= AXIS_TOLERANCE && Math.abs(c.x - b.x) > CLIP_EPSILON;
    const bcVert = Math.abs(c.x - b.x) <= AXIS_TOLERANCE && Math.abs(c.y - b.y) > CLIP_EPSILON;
    if (abHoriz && bcVert) continue;
    if (abVert && bcHoriz) continue;
    return false;
  }
  return true;
}

function uniqueCornerLoop(pts: readonly Point[]): Point[] {
  const out: Point[] = [];
  for (const pt of pts) {
    const prev = out[out.length - 1];
    if (!prev || Math.abs(prev.x - pt.x) > 1e-3 || Math.abs(prev.y - pt.y) > 1e-3) out.push(pt);
  }
  if (out.length > 1) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.abs(first.x - last.x) <= 1e-3 && Math.abs(first.y - last.y) <= 1e-3) out.pop();
  }
  return out;
}

export interface SubpathHullInput {
  points: readonly Point[];
  closed: boolean;
  curved?: boolean;
  segments?: readonly number[];
}

function segmentCoordinateCount(code: number): number {
  if (code === 0 || code === 1) return 2;
  if (code === 2) return 6;
  if (code === 3) return 4;
  if (code === 4) return 0;
  return -1;
}

function walkSubpathPoints(sp: SubpathHullInput, visit: (pt: Point, isStraightPoint: boolean) => boolean): boolean {
  if (sp.curved && sp.segments && sp.segments.length > 0) {
    let at = 0;
    while (at < sp.segments.length) {
      const count = segmentCoordinateCount(sp.segments[at++]);
      if (count < 0 || at + count > sp.segments.length) return false;
      for (let i = 0; i < count; i += 2) {
        if (!visit({ x: sp.segments[at + i], y: sp.segments[at + i + 1] }, false)) return false;
      }
      at += count;
    }
    return true;
  }
  for (const raw of sp.points) {
    if (!visit(raw, true)) return false;
  }
  return true;
}

export function subpathHullBox(sp: SubpathHullInput, toPage: (p: Point) => Point): RectBox | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const ok = walkSubpathPoints(sp, (raw) => {
    const pt = toPage(raw);
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return false;
    if (pt.x < x0) x0 = pt.x;
    if (pt.y < y0) y0 = pt.y;
    if (pt.x > x1) x1 = pt.x;
    if (pt.y > y1) y1 = pt.y;
    return true;
  });
  if (!ok || !Number.isFinite(x0)) return null;
  return { x0, y0, x1, y1 };
}

export function clipBoxOfSubpaths(subpaths: readonly SubpathHullInput[], toPage: (p: Point) => Point): ClipBox | null {
  if (subpaths.length === 0) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const firstTransformed: Point[] = [];
  for (let s = 0; s < subpaths.length; s++) {
    const ok = walkSubpathPoints(subpaths[s], (raw, isStraightPoint) => {
      const pt = toPage(raw);
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return false;
      if (s === 0 && isStraightPoint) firstTransformed.push(pt);
      if (pt.x < x0) x0 = pt.x;
      if (pt.y < y0) y0 = pt.y;
      if (pt.x > x1) x1 = pt.x;
      if (pt.y > y1) y1 = pt.y;
      return true;
    });
    if (!ok) return null;
  }
  if (!Number.isFinite(x0)) return null;
  const singleRect =
    subpaths.length === 1 && !subpaths[0].curved && (subpaths[0].closed || firstTransformed.length >= 4) && isAxisAlignedQuad(uniqueCornerLoop(firstTransformed));
  return { x0, y0, x1, y1, exactRect: singleRect };
}

export function boxDisjointFromClip(box: RectBox, clip: ClipBox | null): boolean {
  if (clip === null) return false;
  if (isEmptyClip(clip)) return true;
  if (box.x1 - box.x0 <= CLIP_EPSILON) {
    return box.x0 < clip.x0 - CLIP_OVERLAP_TOL || box.x0 > clip.x1 + CLIP_OVERLAP_TOL || box.y1 <= clip.y0 + 1e-3 || box.y0 >= clip.y1 - 1e-3;
  }
  if (box.y1 - box.y0 <= CLIP_EPSILON) {
    return box.y0 < clip.y0 - CLIP_OVERLAP_TOL || box.y0 > clip.y1 + CLIP_OVERLAP_TOL || box.x1 <= clip.x0 + 1e-3 || box.x0 >= clip.x1 - 1e-3;
  }
  return box.x1 <= clip.x0 + 1e-3 || box.x0 >= clip.x1 - 1e-3 || box.y1 <= clip.y0 + 1e-3 || box.y0 >= clip.y1 - 1e-3;
}

export function clampBoxToClip(box: RectBox, clip: ClipBox | null): RectBox | null {
  if (clip === null) return box;
  const x0 = Math.max(box.x0, clip.x0);
  const y0 = Math.max(box.y0, clip.y0);
  const x1 = Math.min(box.x1, clip.x1);
  const y1 = Math.min(box.y1, clip.y1);
  if (x1 - x0 <= CLIP_EPSILON || y1 - y0 <= CLIP_EPSILON) return null;
  return { x0, y0, x1, y1 };
}

export function clipRule(x0: number, y0: number, x1: number, y1: number, clip: ClipBox | null, minLength: number): [number, number, number, number] | null {
  if (clip === null) return [x0, y0, x1, y1];
  if (isEmptyClip(clip)) return null;
  const horizontal = Math.abs(y1 - y0) <= AXIS_TOLERANCE;
  if (horizontal) {
    if (y1 < clip.y0 - AXIS_TOLERANCE || y0 > clip.y1 + AXIS_TOLERANCE) return null;
    const cx0 = Math.max(x0, clip.x0);
    const cx1 = Math.min(x1, clip.x1);
    return cx1 - cx0 >= minLength ? [cx0, y0, cx1, y1] : null;
  }
  if (x1 < clip.x0 - AXIS_TOLERANCE || x0 > clip.x1 + AXIS_TOLERANCE) return null;
  const cy0 = Math.max(y0, clip.y0);
  const cy1 = Math.min(y1, clip.y1);
  return cy1 - cy0 >= minLength ? [x0, cy0, x1, cy1] : null;
}

export function shadingViewportBox(
  ir: unknown,
  clip: ClipBox | null,
  pageWidth: number,
  pageHeight: number,
  toPage: (p: Point) => Point
): RectBox | null {
  let box: ClipBox = { x0: 0, y0: 0, x1: pageWidth, y1: pageHeight, exactRect: true };
  if (clip !== null) box = intersectClip(box, clip);
  if (Array.isArray(ir)) {
    const bbox = boxFromList(ir[2]);
    if (bbox !== null) {
      const transformed = transformBBoxToClip(bbox, toPage);
      if (transformed === null) return null;
      box = intersectClip(box, transformed);
    }
  }
  if (box.x1 - box.x0 <= CLIP_OVERLAP_TOL || box.y1 - box.y0 <= CLIP_OVERLAP_TOL) return null;
  return { x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1 };
}

function parseRawStops(rawStops: unknown, fillAlpha: number): RawStop[] {
  if (!Array.isArray(rawStops) || rawStops.length === 0) return [];
  const count = Math.min(rawStops.length, MAX_RAW_STOPS);
  const parsed: RawStop[] = [];
  for (let i = 0; i < count; i++) {
    const entry = rawStops[i];
    if (!Array.isArray(entry) || typeof entry[0] !== 'number' || !Number.isFinite(entry[0])) continue;
    const t = Math.min(1, Math.max(0, entry[0]));
    if (entry[1] === 'transparent') {
      parsed.push({ t, color: 0, alpha: 0, transparent: true });
    } else {
      const rgb = parseColour(entry[1]);
      if (rgb !== null) parsed.push({ t, color: rgb, alpha: fillAlpha, transparent: false });
    }
  }
  parsed.sort((a, b) => a.t - b.t);
  return trimBoundaryTransparent(parsed);
}

function trimBoundaryTransparent(stops: RawStop[]): RawStop[] {
  if (stops.length >= 2 && stops[0].transparent && stops[0].t <= BOUNDARY_TRANSPARENT_POS && !stops[1].transparent && stops[1].t <= BOUNDARY_SOLID_POS) {
    stops.shift();
    stops[0] = { ...stops[0], t: 0 };
  }
  if (stops.length >= 2) {
    const last = stops[stops.length - 1];
    const prev = stops[stops.length - 2];
    if (last.transparent && last.t >= 1 - BOUNDARY_TRANSPARENT_POS && !prev.transparent && prev.t >= 1 - BOUNDARY_SOLID_POS) {
      stops.pop();
      stops[stops.length - 1] = { ...stops[stops.length - 1], t: 1 };
    }
  }
  // Resolve RGB of any true fade-to-transparent stop from its nearest opaque neighbour so DrawingML never fades through black.
  for (let i = 0; i < stops.length; i++) {
    if (!stops[i].transparent) continue;
    const fallback = nearestSolidColour(stops, i);
    if (fallback === null) return [];
    stops[i] = { ...stops[i], color: fallback };
  }
  return stops;
}

function nearestSolidColour(stops: readonly RawStop[], index: number): Rgb | null {
  for (let delta = 1; delta < stops.length; delta++) {
    const right = index + delta;
    if (right < stops.length && !stops[right].transparent) return stops[right].color;
    const left = index - delta;
    if (left >= 0 && !stops[left].transparent) return stops[left].color;
  }
  return null;
}

function lerpChannel(a: number, b: number, k: number, shift: number): number {
  const ca = (a >> shift) & 0xff;
  const cb = (b >> shift) & 0xff;
  return Math.round(ca + (cb - ca) * k) & 0xff;
}

function sampleStopsAt(stops: readonly RawStop[], t: number): PdfGradientStop {
  if (t <= stops[0].t) return { pos: 0, color: stops[0].color, ...(stops[0].alpha < 1 ? { alpha: stops[0].alpha } : {}) };
  const last = stops[stops.length - 1];
  if (t >= last.t) return { pos: 1, color: last.color, ...(last.alpha < 1 ? { alpha: last.alpha } : {}) };
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t <= b.t) {
      const span = b.t - a.t;
      const k = span > 1e-6 ? (t - a.t) / span : 0;
      const r = lerpChannel(a.color, b.color, k, 16);
      const g = lerpChannel(a.color, b.color, k, 8);
      const bl = lerpChannel(a.color, b.color, k, 0);
      const alpha = a.alpha + (b.alpha - a.alpha) * k;
      return { pos: 0, color: (r << 16) | (g << 8) | bl, ...(alpha < 1 - 1e-4 ? { alpha: Number(alpha.toFixed(4)) } : {}) };
    }
  }
  return { pos: 1, color: last.color, ...(last.alpha < 1 ? { alpha: last.alpha } : {}) };
}

function remapStopsToBox(stops: readonly RawStop[], sMin: number, sMax: number): PdfGradientStop[] {
  const span = sMax - sMin;
  const mapped: PdfGradientStop[] = [];
  const cropStart = sMin > 1e-4;
  const cropEnd = sMax < 1 - 1e-4;
  if (cropStart) mapped.push({ ...sampleStopsAt(stops, sMin), pos: 0 });
  for (const s of stops) {
    if (cropStart && s.t <= sMin + 1e-5) continue;
    if (cropEnd && s.t >= sMax - 1e-5) continue;
    const pos = Math.min(1, Math.max(0, (s.t - sMin) / span));
    const entry: PdfGradientStop = { pos: Number(pos.toFixed(5)), color: s.color, ...(s.alpha < 1 - 1e-4 ? { alpha: Number(s.alpha.toFixed(4)) } : {}) };
    const prev = mapped[mapped.length - 1];
    if (prev && Math.abs(prev.pos - entry.pos) <= 1e-5 && prev.color === entry.color && prev.alpha === entry.alpha) continue;
    mapped.push(entry);
  }
  if (cropEnd) {
    const endSample = { ...sampleStopsAt(stops, sMax), pos: 1 };
    const prev = mapped[mapped.length - 1];
    if (!prev || Math.abs(prev.pos - 1) > 1e-5 || prev.color !== endSample.color || prev.alpha !== endSample.alpha) mapped.push(endSample);
  }
  if (mapped.length > 0 && mapped[0].pos > 1e-4) mapped.unshift({ ...mapped[0], pos: 0 });
  if (mapped.length > 0 && mapped[mapped.length - 1].pos < 1 - 1e-4) mapped.push({ ...mapped[mapped.length - 1], pos: 1 });
  if (mapped.length <= PDF_CONTENT_MAX_GRADIENT_STOPS) return mapped;
  const reduced: PdfGradientStop[] = [];
  const maxIdx = PDF_CONTENT_MAX_GRADIENT_STOPS - 1;
  for (let i = 0; i <= maxIdx; i++) {
    reduced.push(mapped[Math.round((i / maxIdx) * (mapped.length - 1))]);
  }
  return reduced;
}

function solidFromSample(sample: PdfGradientStop): { kind: 'solid'; color: Rgb; alpha: number } | null {
  const alpha = sample.alpha ?? 1;
  return alpha <= 0 ? null : { kind: 'solid', color: sample.color, alpha };
}

function gradientNormal(
  dx: number,
  dy: number,
  vp0: Point,
  vp1: Point,
  toViewport: (p: Point) => Point
): { wx: number; wy: number } | null {
  const d2 = dx * dx + dy * dy;
  if (!Number.isFinite(d2) || d2 < 1e-6) return null;
  const o = toViewport({ x: 0, y: 0 });
  const ex = toViewport({ x: 1, y: 0 });
  const ey = toViewport({ x: 0, y: 1 });
  const a = ex.x - o.x;
  const b = ex.y - o.y;
  const c = ey.x - o.x;
  const d = ey.y - o.y;
  const det = a * d - b * c;
  if (Number.isFinite(det) && Math.abs(det) >= 1e-9) {
    const wx = (d * dx - b * dy) / (det * d2);
    const wy = (-c * dx + a * dy) / (det * d2);
    if (Number.isFinite(wx) && Number.isFinite(wy) && Math.hypot(wx, wy) >= 1e-9) return { wx, wy };
  }
  const vx = vp1.x - vp0.x;
  const vy = vp1.y - vp0.y;
  const len2 = vx * vx + vy * vy;
  if (!Number.isFinite(len2) || len2 < 1e-6) return null;
  return { wx: vx / len2, wy: vy / len2 };
}

export function axialShadingGradient(
  ir: unknown,
  box: RectBox,
  toViewport: (p: Point) => Point,
  fillAlpha: number
): ResolvedAxialShading | null {
  if (!Array.isArray(ir) || ir[0] !== 'RadialAxial' || ir[1] !== 'axial') return null;
  if (fillAlpha <= 0) return null;
  const stops = parseRawStops(ir[3], Math.min(1, Math.max(0, fillAlpha)));
  if (stops.length === 0) return null;
  if (!isArrayLikeNumbers(ir[4], 2) || !isArrayLikeNumbers(ir[5], 2)) return null;
  const vp0 = toViewport({ x: ir[4][0], y: ir[4][1] });
  const vp1 = toViewport({ x: ir[5][0], y: ir[5][1] });
  if (!Number.isFinite(vp0.x) || !Number.isFinite(vp0.y) || !Number.isFinite(vp1.x) || !Number.isFinite(vp1.y)) return null;
  const normal = gradientNormal(ir[5][0] - ir[4][0], ir[5][1] - ir[4][1], vp0, vp1, toViewport);
  if (normal === null) {
    const last = stops[stops.length - 1];
    return last.alpha <= 0 ? null : { kind: 'solid', color: last.color, alpha: last.alpha };
  }
  const { wx, wy } = normal;
  const sMin = ((wx >= 0 ? box.x0 : box.x1) - vp0.x) * wx + ((wy >= 0 ? box.y0 : box.y1) - vp0.y) * wy;
  const sMax = ((wx >= 0 ? box.x1 : box.x0) - vp0.x) * wx + ((wy >= 0 ? box.y1 : box.y0) - vp0.y) * wy;
  if (!Number.isFinite(sMin) || !Number.isFinite(sMax)) return null;
  if (sMax <= 0) return solidFromSample(sampleStopsAt(stops, 0));
  if (sMin >= 1) return solidFromSample(sampleStopsAt(stops, 1));
  if (sMax - sMin < 1e-6) return solidFromSample(sampleStopsAt(stops, Math.min(1, Math.max(0, sMin))));
  const boxStops = remapStopsToBox(stops, sMin, sMax);
  if (boxStops.length === 0) return null;
  const first = boxStops[0];
  if (boxStops.every((s) => s.color === first.color && s.alpha === first.alpha)) return solidFromSample(first);
  const angleDeg = Number((((Math.atan2(wy, wx) * 180) / Math.PI + 360) % 360).toFixed(3));
  return { kind: 'gradient', gradient: { kind: 'linear', angleDeg, stops: boxStops } };
}

function viewportRadiusScale(toViewport: (p: Point) => Point): number | null {
  const o = toViewport({ x: 0, y: 0 });
  const ex = toViewport({ x: 1, y: 0 });
  const ey = toViewport({ x: 0, y: 1 });
  const sx = Math.hypot(ex.x - o.x, ex.y - o.y);
  const sy = Math.hypot(ey.x - o.x, ey.y - o.y);
  const scale = (sx + sy) * 0.5;
  return Number.isFinite(scale) && scale > 1e-9 ? scale : null;
}

function maxCornerDistance(focus: Point, box: RectBox): number {
  const dx = Math.max(Math.abs(focus.x - box.x0), Math.abs(box.x1 - focus.x));
  const dy = Math.max(Math.abs(focus.y - box.y0), Math.abs(box.y1 - focus.y));
  return Math.hypot(dx, dy);
}

function axisBoxDistance(coord: number, min: number, max: number): number {
  if (coord < min) return min - coord;
  if (coord > max) return coord - max;
  return 0;
}

function minPointBoxDistance(p: Point, box: RectBox): number {
  return Math.hypot(axisBoxDistance(p.x, box.x0, box.x1), axisBoxDistance(p.y, box.y0, box.y1));
}

function capGradientStops(mapped: PdfGradientStop[]): PdfGradientStop[] {
  if (mapped.length <= PDF_CONTENT_MAX_GRADIENT_STOPS) return mapped;
  const reduced: PdfGradientStop[] = [];
  const maxIdx = PDF_CONTENT_MAX_GRADIENT_STOPS - 1;
  for (let i = 0; i <= maxIdx; i++) {
    reduced.push(mapped[Math.round((i / maxIdx) * (mapped.length - 1))]);
  }
  return reduced;
}

function appendUniqueStop(mapped: PdfGradientStop[], entry: PdfGradientStop): void {
  const prev = mapped[mapped.length - 1];
  if (prev && Math.abs(prev.pos - entry.pos) <= 1e-5 && prev.color === entry.color && prev.alpha === entry.alpha) return;
  mapped.push(entry);
}

function rawStopsHaveBoundaryTransparent(rawStops: unknown): { start: boolean; end: boolean } {
  if (!Array.isArray(rawStops) || rawStops.length < 2) return { start: false, end: false };
  const first = rawStops[0];
  const last = rawStops[rawStops.length - 1];
  const start = Array.isArray(first) && typeof first[0] === 'number' && first[0] <= BOUNDARY_TRANSPARENT_POS && first[1] === 'transparent';
  const end = Array.isArray(last) && typeof last[0] === 'number' && last[0] >= 1 - BOUNDARY_TRANSPARENT_POS && last[1] === 'transparent';
  return { start, end };
}

function mapRadialStops(stops: readonly RawStop[], rIn: number, rOut: number, maxRadius: number, fadeOutside: boolean): PdfGradientStop[] {
  const span = rOut - rIn;
  const mapped: PdfGradientStop[] = [];
  if (rIn > 1e-4 * maxRadius) {
    const first = stops[0];
    appendUniqueStop(mapped, { pos: 0, color: first.color, ...(first.alpha < 1 - 1e-4 ? { alpha: Number(first.alpha.toFixed(4)) } : {}) });
  }
  for (const s of stops) {
    const dist = rIn + s.t * span;
    if (dist > maxRadius + 1e-5) break;
    const pos = Math.min(1, Math.max(0, dist / maxRadius));
    appendUniqueStop(mapped, {
      pos: Number(pos.toFixed(5)),
      color: s.color,
      ...(s.alpha < 1 - 1e-4 ? { alpha: Number(s.alpha.toFixed(4)) } : {}),
    });
  }
  if (rOut > maxRadius + 1e-5 && span > 1e-6) {
    const tEdge = Math.min(1, Math.max(0, (maxRadius - rIn) / span));
    appendUniqueStop(mapped, { ...sampleStopsAt(stops, tEdge), pos: 1 });
  } else if (mapped.length > 0 && mapped[mapped.length - 1].pos < 1 - 1e-4) {
    const tail = mapped[mapped.length - 1];
    if (fadeOutside) {
      const cutPos = Math.min(1, Number((tail.pos + 0.001).toFixed(5)));
      appendUniqueStop(mapped, { pos: cutPos, color: tail.color, alpha: 0 });
      appendUniqueStop(mapped, { pos: 1, color: tail.color, alpha: 0 });
    } else {
      appendUniqueStop(mapped, { ...tail, pos: 1 });
    }
  }
  if (mapped.length > 0 && mapped[0].pos > 1e-4) mapped.unshift({ ...mapped[0], pos: 0 });
  return capGradientStops(mapped);
}

interface ParsedRadialInputs {
  vpIn: Point;
  vpOut: Point;
  rIn: number;
  rOut: number;
  stops: RawStop[];
  fadeOutside: boolean;
}

function parseRadialInputs(ir: unknown, toViewport: (p: Point) => Point, fillAlpha: number): ParsedRadialInputs | null {
  if (!Array.isArray(ir) || ir[0] !== 'RadialAxial' || ir[1] !== 'radial') return null;
  if (!isArrayLikeNumbers(ir[4], 2) || !isArrayLikeNumbers(ir[5], 2)) return null;
  if (typeof ir[6] !== 'number' || !Number.isFinite(ir[6]) || ir[6] < 0) return null;
  if (typeof ir[7] !== 'number' || !Number.isFinite(ir[7]) || ir[7] < 0) return null;
  const rawStops = parseRawStops(ir[3], Math.min(1, Math.max(0, fillAlpha)));
  const scale = rawStops.length > 0 ? viewportRadiusScale(toViewport) : null;
  if (scale === null) return null;
  let vpIn = toViewport({ x: ir[4][0], y: ir[4][1] });
  let vpOut = toViewport({ x: ir[5][0], y: ir[5][1] });
  let rIn = ir[6] * scale;
  let rOut = ir[7] * scale;
  if (![vpIn.x, vpIn.y, vpOut.x, vpOut.y, rIn, rOut].every(Number.isFinite)) return null;
  const boundary = rawStopsHaveBoundaryTransparent(ir[3]);
  let stops = rawStops;
  let fadeOutside = boundary.end;
  if (rIn > rOut) {
    [vpIn, vpOut] = [vpOut, vpIn];
    [rIn, rOut] = [rOut, rIn];
    stops = rawStops.map((s) => ({ ...s, t: 1 - s.t })).reverse();
    fadeOutside = boundary.start;
  }
  return { vpIn, vpOut, rIn, rOut, stops, fadeOutside };
}

/**
 * Resolves a PDF Type 3 radial shading (`pdfjs` `RadialAxial` `"radial"` IR, `pdf.worker.mjs:12045–12054`)
 * into a DrawingML `<a:path path="circle">` gradient (`pos = 0` at `fillToRect` focus, `pos = 1` at farthest corner)
 * or a solid fallback when the shape falls wholly inside or outside the shading circles.
 */
export function radialShadingGradient(
  ir: unknown,
  box: RectBox,
  toViewport: (p: Point) => Point,
  fillAlpha: number
): ResolvedShading | null {
  const bw = box.x1 - box.x0;
  const bh = box.y1 - box.y0;
  if (fillAlpha <= 0 || !Number.isFinite(bw) || !Number.isFinite(bh) || bw <= MIN_RADIAL_BOX_SIDE || bh <= MIN_RADIAL_BOX_SIDE) {
    return null;
  }
  const parsed = parseRadialInputs(ir, toViewport, fillAlpha);
  if (parsed === null) return null;
  const { vpIn, vpOut, rIn, rOut, stops, fadeOutside } = parsed;
  if (rOut <= 1e-6 || minPointBoxDistance(vpOut, box) >= rOut) {
    return fadeOutside ? null : solidFromSample(sampleStopsAt(stops, 1));
  }
  const fx = Math.min(1, Math.max(0, (vpIn.x - box.x0) / bw));
  const fy = Math.min(1, Math.max(0, (vpIn.y - box.y0) / bh));
  const maxRadius = maxCornerDistance({ x: box.x0 + fx * bw, y: box.y0 + fy * bh }, box);
  if (!Number.isFinite(maxRadius) || maxRadius <= 1e-6) return null;
  if (rIn >= maxRadius) return solidFromSample(sampleStopsAt(stops, 0));
  const mapped = mapRadialStops(stops, rIn, rOut, maxRadius, fadeOutside && rOut < maxRadius - 0.5);
  if (mapped.length === 0) return null;
  const first = mapped[0];
  if (mapped.every((s) => s.color === first.color && s.alpha === first.alpha)) return solidFromSample(first);
  return {
    kind: 'gradient',
    gradient: { kind: 'radial', fx: Number(fx.toFixed(4)), fy: Number(fy.toFixed(4)), stops: mapped },
  };
}

/** Resolves either an axial (Type 2) or radial (Type 3) PDF shading IR against `box`. */
export function resolveShadingGradient(
  ir: unknown,
  box: RectBox,
  toViewport: (p: Point) => Point,
  fillAlpha: number
): ResolvedShading | null {
  if (!Array.isArray(ir) || ir[0] !== 'RadialAxial') return null;
  if (ir[1] === 'axial') return axialShadingGradient(ir, box, toViewport, fillAlpha);
  if (ir[1] === 'radial') return radialShadingGradient(ir, box, toViewport, fillAlpha);
  return null;
}
