import { SK_CUBIC, SK_LINE, SK_MOVE, type SkMatrix, type SkSubpath } from './sketch-model';

const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI / 2;
/** The control distance of a cubic that follows a quarter of an ellipse: 4/3 tan(pi/8). */
const QUARTER_ARC_K = (4 / 3) * Math.tan(Math.PI / 8);
const EPSILON = 1e-9;
const MAX_ARC_STEP = HALF_PI + EPSILON;

export function emptySubpath(): SkSubpath {
  return { ops: [], pts: [], closed: false };
}

export function moveTo(path: SkSubpath, x: number, y: number): void {
  path.ops.push(SK_MOVE);
  path.pts.push(x, y);
}

export function lineTo(path: SkSubpath, x: number, y: number): void {
  path.ops.push(SK_LINE);
  path.pts.push(x, y);
}

/** Appends a cubic segment; `coords` is the two control points and then the end point (six numbers). */
export function cubicTo(path: SkSubpath, coords: readonly number[]): void {
  path.ops.push(SK_CUBIC);
  path.pts.push(...coords);
}

export function applyMatrix(m: SkMatrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

interface EllipseFrame {
  cx: number;
  cy: number;
  /** The axis vectors: the point at angle t is c + cos(t) a + sin(t) b. */
  ax: number;
  ay: number;
  bx: number;
  by: number;
}

function ellipsePoint(frame: EllipseFrame, t: number): [number, number] {
  const cos = Math.cos(t);
  const sin = Math.sin(t);
  return [frame.cx + cos * frame.ax + sin * frame.bx, frame.cy + cos * frame.ay + sin * frame.by];
}

function ellipseTangent(frame: EllipseFrame, t: number): [number, number] {
  const cos = Math.cos(t);
  const sin = Math.sin(t);
  return [-sin * frame.ax + cos * frame.bx, -sin * frame.ay + cos * frame.by];
}

/** Appends the cubics of the arc of `frame` from angle `from` to `to` (to above from), each over at most a quarter turn. */
function appendArc(path: SkSubpath, frame: EllipseFrame, from: number, to: number): void {
  const pieces = Math.max(1, Math.ceil((to - from) / MAX_ARC_STEP));
  const step = (to - from) / pieces;
  const k = (4 / 3) * Math.tan(step / 4);
  for (let i = 0; i < pieces; i++) {
    const t0 = from + i * step;
    const t1 = t0 + step;
    const [x0, y0] = ellipsePoint(frame, t0);
    const [x1, y1] = ellipsePoint(frame, t1);
    const [dx0, dy0] = ellipseTangent(frame, t0);
    const [dx1, dy1] = ellipseTangent(frame, t1);
    cubicTo(path, [x0 + k * dx0, y0 + k * dy0, x1 - k * dx1, y1 - k * dy1, x1, y1]);
  }
}

export type EllipseKind = 0 | 1 | 2;

const TAU_NORMALISE = (angle: number): number => ((angle % TWO_PI) + TWO_PI) % TWO_PI;

/**
 * The outline of the ellipse the matrix makes of the unit circle. A full ellipse is closed; an arc runs counter-clockwise from `start`
 * to `end` (radians, in the unit circle before the matrix) and is open (kind 0), closed by its chord (kind 1) or by the centre (kind 2).
 */
export function ellipsePath(m: SkMatrix, range: { start: number; end: number; kind: EllipseKind } | null): SkSubpath {
  const frame: EllipseFrame = { cx: m[4], cy: m[5], ax: m[0], ay: m[1], bx: m[2], by: m[3] };
  const path = emptySubpath();
  const start = range ? TAU_NORMALISE(range.start) : 0;
  let end = range ? TAU_NORMALISE(range.end) : 0;
  const full = !range || Math.abs(start - end) < EPSILON;
  if (full) end = start + TWO_PI;
  else if (end < start) end += TWO_PI;
  const [x0, y0] = ellipsePoint(frame, start);
  moveTo(path, x0, y0);
  appendArc(path, frame, start, end);
  if (full) {
    path.closed = true;
    return path;
  }
  const kind = range?.kind ?? 2;
  if (kind === 2) lineTo(path, frame.cx, frame.cy);
  path.closed = kind !== 0;
  return path;
}

/**
 * The outline of the rectangle the matrix makes of the unit square: a parallelogram from the origin (e, f) along (a, b) and (c, d).
 * Corner radii are fractions of the edge lengths; each rounded corner is a quarter of an ellipse with those semi-axes.
 */
export function rectanglePath(m: SkMatrix, radius1: number, radius2: number): SkSubpath {
  const path = emptySubpath();
  const [a, b, c, d, e, f] = m;
  const r1 = Math.min(radius1, 0.5);
  const r2 = Math.min(radius2, 0.5);
  if (!(r1 > 0 && r2 > 0)) {
    moveTo(path, e, f);
    lineTo(path, e + a, f + b);
    lineTo(path, e + a + c, f + b + d);
    lineTo(path, e + c, f + d);
    path.closed = true;
    return path;
  }
  const ux = a * r1;
  const uy = b * r1;
  const vx = c * r2;
  const vy = d * r2;
  // Corner centres in the order the outline visits them; each corner turns a quarter from the angle after the previous one.
  const corners: Array<{ cx: number; cy: number; from: number }> = [
    { cx: e + ux + vx, cy: f + uy + vy, from: Math.PI },
    { cx: e + a - ux + vx, cy: f + b - uy + vy, from: 3 * HALF_PI },
    { cx: e + a + c - ux - vx, cy: f + b + d - uy - vy, from: 0 },
    { cx: e + c + ux - vx, cy: f + d + uy - vy, from: HALF_PI },
  ];
  let first = true;
  for (const corner of corners) {
    const frame: EllipseFrame = { cx: corner.cx, cy: corner.cy, ax: ux, ay: uy, bx: vx, by: vy };
    const [sx, sy] = ellipsePoint(frame, corner.from);
    if (first) moveTo(path, sx, sy);
    else lineTo(path, sx, sy);
    first = false;
    appendArc(path, frame, corner.from, corner.from + HALF_PI);
  }
  path.closed = true;
  return path;
}

export interface Extent {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function emptyExtent(): Extent {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
}

export function extentIsEmpty(extent: Extent): boolean {
  return !(extent.maxX >= extent.minX && extent.maxY >= extent.minY);
}

export function includePoint(extent: Extent, x: number, y: number): void {
  if (x < extent.minX) extent.minX = x;
  if (x > extent.maxX) extent.maxX = x;
  if (y < extent.minY) extent.minY = y;
  if (y > extent.maxY) extent.maxY = y;
}

/** The value of a cubic Bezier coordinate at t. */
function cubicAt(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

/** The parameters in (0, 1) where one coordinate of a cubic has a zero derivative. */
function cubicExtremaParameters(p0: number, p1: number, p2: number, p3: number): number[] {
  const a = -p0 + 3 * p1 - 3 * p2 + p3;
  const b = 2 * (p0 - 2 * p1 + p2);
  const c = p1 - p0;
  const roots: number[] = [];
  if (Math.abs(a) < EPSILON) {
    if (Math.abs(b) > EPSILON) roots.push(-c / b);
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const root = Math.sqrt(disc);
      roots.push((-b + root) / (2 * a), (-b - root) / (2 * a));
    }
  }
  return roots.filter((t) => t > 0 && t < 1);
}

function includeCubic(extent: Extent, from: readonly [number, number], pts: readonly number[], at: number): void {
  const [x0, y0] = from;
  includePoint(extent, pts[at + 4], pts[at + 5]);
  for (const t of cubicExtremaParameters(x0, pts[at], pts[at + 2], pts[at + 4])) {
    includePoint(extent, cubicAt(x0, pts[at], pts[at + 2], pts[at + 4], t), cubicAt(y0, pts[at + 1], pts[at + 3], pts[at + 5], t));
  }
  for (const t of cubicExtremaParameters(y0, pts[at + 1], pts[at + 3], pts[at + 5])) {
    includePoint(extent, cubicAt(x0, pts[at], pts[at + 2], pts[at + 4], t), cubicAt(y0, pts[at + 1], pts[at + 3], pts[at + 5], t));
  }
}

/** Adds the exact extent of the outline (the curve itself, not its control points) to `extent`. */
export function includeSubpath(extent: Extent, path: SkSubpath): void {
  let at = 0;
  let current: [number, number] = [0, 0];
  for (const op of path.ops) {
    if (op === SK_CUBIC) {
      includeCubic(extent, current, path.pts, at);
      current = [path.pts[at + 4], path.pts[at + 5]];
      at += 6;
    } else {
      includePoint(extent, path.pts[at], path.pts[at + 1]);
      current = [path.pts[at], path.pts[at + 1]];
      at += 2;
    }
  }
}
