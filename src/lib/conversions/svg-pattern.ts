import { UnsupportedOptionError } from '../types';
import type { AffineMatrix, SvgGeometryElement, SvgLinecap, SvgLinejoin } from './svg-geometry';
import { cutAreasAtRegion, engineWork, GRID_UNITS_PER_PIXEL, polygonRegion, type PolygonFillRule, type PolygonRegion } from './svg-clip-polygons';
import type { Budget } from './svg-gradient';
import { parseLength } from './svg-length';
import { resolvePaint, type RgbColor } from './svg-paint';
import { extractBilevelMaskRects, extractOpaquePngTile, imagePlacementMatrix, type GridRect, type PatternNode } from './svg-pattern-tile';

/**
 * SVG `<pattern>` paint servers (`patternUnits="userSpaceOnUse"`) expanded into bounded vector fill and stroke records clipped
 * strictly to the target shape, so EMF, WMF, and CGM keep tiled fills as vector records without rasterizing the surrounding text.
 *
 * Supports:
 * 1. Pure vector tiles (`<path>`, `<rect>`, `<line>`, `<polyline>`, `<polygon>`, `<circle>`, `<ellipse>`, `<g>`, `<use>`).
 * 2. Poppler/Cairo 1-bit bilevel stipple tiles (`<mask>` with luminance-to-alpha `<feColorMatrix>` over a tiny `<= 32x32` PNG).
 * 3. Small opaque low-colour PNG tiles (`<= 32x32`, `<= 16` colours, no alpha).
 *
 * Fails closed (`UnsupportedOptionError` naming `paint server`, caught by `RasterRegions` for bitmap fallback) on `objectBoundingBox`
 * units, chained `href`, non-invertible transforms, recursive patterns, soft masks, large/transparent PNGs, or tile/vertex/work
 * counts past strict budgets.
 */

export interface Point {
  x: number;
  y: number;
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface PatternReader {
  ids: ReadonlyMap<string, PatternNode>;
  declaredOf: (node: PatternNode) => Map<string, string>;
  shapeOf: (node: PatternNode) => { subpaths: Point[][]; isClosed: boolean } | null;
  transformOf: (value: string) => AffineMatrix;
}

export type PatternElement = SvgGeometryElement;

/** Maximum grid tiles `(cols * rows)` expanded for a single shape before falling back to a bitmap region. */
export const MAX_PATTERN_TILES = 4096;
/** Maximum vector primitives allowed inside one compiled tile definition. */
const MAX_TILE_PRIMITIVES = 512;
/** Maximum vertices emitted per batched element (stays below CGM's 5,461 polygon-set vertex limit). */
const MAX_BATCH_VERTICES = 4096;
/** Maximum vertices a single pattern-filled shape may add. */
const MAX_SHAPE_PATTERN_VERTICES = 200_000;
const MAX_TILE_DEPTH = 32;
const SINGULAR_DETERMINANT = 1e-12;
const UNIFORM_TOLERANCE = 1e-9;
const COORD_EPS = 1e-7;

const IDENTITY: AffineMatrix = [1, 0, 0, 1, 0, 0];
const URL_PATTERN = /^url\(\s*#([^)\s"']+)\s*\)$/;
const PLAIN_NUMBER = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;
const SHAPE_NAMES = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon']);
const VALID_LINECAPS = new Set<SvgLinecap>(['butt', 'round', 'square']);
const VALID_LINEJOINS = new Set<SvgLinejoin>(['miter', 'round', 'bevel']);
const ALIGN_FACTORS: Readonly<Record<string, number>> = { min: 0, mid: 0.5, max: 1 };

interface TileFill {
  kind: 'fill';
  rings: Point[][];
  fill: RgbColor;
  fillRule: PolygonFillRule;
  /** True when rings within a tile are mutually disjoint non-overlapping boxes (safe to batch across tiles of this same primitive under even-odd). */
  disjoint: boolean;
  /** True when every ring is convex so Sutherland-Hodgman against convex targets introduces no bridge slivers. */
  convexRings: boolean;
}

interface TileStroke {
  kind: 'stroke';
  lines: Point[][];
  stroke: RgbColor;
  strokeWidth: number;
  linecap: SvgLinecap;
  linejoin: SvgLinejoin;
  miterlimit: number;
}

type TilePrimitive = TileFill | TileStroke;

interface CompiledPattern {
  x: number;
  y: number;
  width: number;
  height: number;
  transform: AffineMatrix;
  background?: RgbColor;
  primitives: TilePrimitive[];
  hasStrokes: boolean;
}

export interface PatternPlacement {
  pattern: CompiledPattern;
  value: string;
  tileToDevice: AffineMatrix;
  deviceToTile: AffineMatrix;
  strokeScale: number;
}

interface TileStyle {
  ctm: AffineMatrix;
  clip: Box;
  fill: string;
  stroke: string;
  color: string;
  strokeWidth: string;
  strokeLinecap: string;
  strokeLinejoin: string;
  strokeMiterlimit: string;
  fillRule: string;
  visibility: string;
}

interface HalfPlane {
  nx: number;
  ny: number;
  c: number;
}

interface ConvexTarget {
  kind: 'convex';
  planes: HalfPlane[];
  box: Box;
  ring: Point[];
  region?: PolygonRegion;
}

interface RingEdges {
  coords: Float64Array;
  box: Box;
}

interface GeneralTarget {
  kind: 'general';
  region: PolygonRegion;
  edges: RingEdges[];
  box: Box;
}

type ClipTarget = ConvexTarget | GeneralTarget;

function refusal(value: string, reason: string): UnsupportedOptionError {
  return new UnsupportedOptionError(`SVG fill paint server "${value.slice(0, 80)}" is not supported by metafile encoders: ${reason}.`);
}

function multiply(a: AffineMatrix, b: AffineMatrix): AffineMatrix {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

function apply(m: AffineMatrix, x: number, y: number): Point {
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

function invert(m: AffineMatrix): AffineMatrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) <= SINGULAR_DETERMINANT * Math.max(1, Math.abs(m[0] * m[3]) + Math.abs(m[1] * m[2]))) {
    return null;
  }
  return [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ];
}

function isUniformScale(m: AffineMatrix): boolean {
  const lx = m[0] * m[0] + m[1] * m[1];
  const ly = m[2] * m[2] + m[3] * m[3];
  const dot = m[0] * m[2] + m[1] * m[3];
  const tol = UNIFORM_TOLERANCE * Math.max(lx, ly);
  return Math.abs(lx - ly) <= tol && Math.abs(dot) <= tol;
}

function lengthScale(m: AffineMatrix): number {
  return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
}

function boxOfPoints(groups: readonly (readonly Point[])[]): Box {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const pts of groups) {
    for (const p of pts) {
      if (p.x < x0) x0 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
  }
  return { x0, y0, x1, y1 };
}

function boxesDisjoint(a: Box, b: Box): boolean {
  return a.x1 < b.x0 - COORD_EPS || a.x0 > b.x1 + COORD_EPS || a.y1 < b.y0 - COORD_EPS || a.y0 > b.y1 + COORD_EPS;
}

function intersectBox(a: Box, b: Box): Box | null {
  const x0 = Math.max(a.x0, b.x0);
  const y0 = Math.max(a.y0, b.y0);
  const x1 = Math.min(a.x1, b.x1);
  const y1 = Math.min(a.y1, b.y1);
  return x1 > x0 + COORD_EPS && y1 > y0 + COORD_EPS ? { x0, y0, x1, y1 } : null;
}

function boxToPlanes(box: Box): HalfPlane[] {
  return [
    { nx: 1, ny: 0, c: -box.x0 },
    { nx: -1, ny: 0, c: box.x1 },
    { nx: 0, ny: 1, c: -box.y0 },
    { nx: 0, ny: -1, c: box.y1 },
  ];
}

function rectRing(box: Box): Point[] {
  return [
    { x: box.x0, y: box.y0 },
    { x: box.x1, y: box.y0 },
    { x: box.x1, y: box.y1 },
    { x: box.x0, y: box.y1 },
    { x: box.x0, y: box.y0 },
  ];
}

function samePoint(a: Point, b: Point): boolean {
  return Math.abs(a.x - b.x) <= COORD_EPS && Math.abs(a.y - b.y) <= COORD_EPS;
}

function openRing(ring: readonly Point[]): Point[] {
  const out: Point[] = [];
  for (const p of ring) {
    if (out.length === 0 || !samePoint(out[out.length - 1], p)) out.push(p);
  }
  if (out.length > 1 && samePoint(out[0], out[out.length - 1])) out.pop();
  return out;
}

/** Clips one closed polygon ring against convex inward half-planes (Sutherland-Hodgman). */
function clipRingByPlanes(ring: readonly Point[], planes: readonly HalfPlane[]): Point[] {
  let kept = openRing(ring);
  if (kept.length < 3) return [];
  for (const plane of planes) {
    const input = kept;
    kept = [];
    for (let i = 0; i < input.length; i++) {
      const cur = input[i];
      const prev = input[(i + input.length - 1) % input.length];
      const dCur = plane.nx * cur.x + plane.ny * cur.y + plane.c;
      const dPrev = plane.nx * prev.x + plane.ny * prev.y + plane.c;
      if ((dCur >= 0) !== (dPrev >= 0)) {
        const t = dPrev / (dPrev - dCur);
        kept.push({ x: prev.x + t * (cur.x - prev.x), y: prev.y + t * (cur.y - prev.y) });
      }
      if (dCur >= 0) kept.push(cur);
    }
    if (kept.length < 3) return [];
  }
  const clean = openRing(kept);
  return clean.length >= 3 ? [...clean, { ...clean[0] }] : [];
}

/** Clips one polyline against convex inward half-planes (Cyrus-Beck). */
function clipLineByPlanes(line: readonly Point[], planes: readonly HalfPlane[]): Point[][] {
  const pieces: Point[][] = [];
  let current: Point[] | null = null;
  for (let i = 1; i < line.length; i++) {
    const [p, q] = [line[i - 1], line[i]];
    let [t0, t1] = [0, 1];
    let kept = true;
    for (const plane of planes) {
      const s = plane.nx * p.x + plane.ny * p.y + plane.c;
      const ds = plane.nx * (q.x - p.x) + plane.ny * (q.y - p.y);
      if (Math.abs(ds) <= 1e-12) {
        if (s < -COORD_EPS) {
          kept = false;
          break;
        }
      } else if (ds > 0) {
        t0 = Math.max(t0, -s / ds);
      } else {
        t1 = Math.min(t1, -s / ds);
      }
      if (t0 >= t1 - 1e-12) {
        kept = false;
        break;
      }
    }
    if (!kept) {
      current = null;
      continue;
    }
    const start = t0 > 0 ? { x: p.x + t0 * (q.x - p.x), y: p.y + t0 * (q.y - p.y) } : p;
    const end = t1 < 1 ? { x: p.x + t1 * (q.x - p.x), y: p.y + t1 * (q.y - p.y) } : q;
    if (samePoint(start, end)) {
      current = null;
      continue;
    }
    if (!current || t0 > 0) {
      current = [start];
      pieces.push(current);
    }
    current.push(end);
    if (t1 < 1) current = null;
  }
  return pieces;
}

function allPointsInside(pts: readonly Point[], planes: readonly HalfPlane[]): boolean {
  for (const p of pts) {
    for (const plane of planes) {
      if (plane.nx * p.x + plane.ny * p.y + plane.c < -COORD_EPS) return false;
    }
  }
  return true;
}

function buildConvexTarget(ring: readonly Point[]): ConvexTarget | null {
  const verts = openRing(ring);
  if (verts.length < 3) return null;
  let sign = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % verts.length];
    const c = verts[(i + 2) % verts.length];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) <= 1e-9) continue;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return null;
  }
  if (sign === 0) return null;
  const planes: HalfPlane[] = [];
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % verts.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len <= COORD_EPS) continue;
    const nx = (-sign * dy) / len;
    const ny = (sign * dx) / len;
    planes.push({ nx, ny, c: -(nx * a.x + ny * a.y) });
  }
  return planes.length >= 3 ? { kind: 'convex', planes, box: boxOfPoints([verts]), ring: verts } : null;
}

function regionEdges(region: PolygonRegion): RingEdges[] {
  return region.paths.map((path) => {
    const coords = new Float64Array(path.length * 4);
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < path.length; i++) {
      const a = path[i];
      const b = path[(i + 1) % path.length];
      const ax = a.x / GRID_UNITS_PER_PIXEL;
      const ay = a.y / GRID_UNITS_PER_PIXEL;
      const bx = b.x / GRID_UNITS_PER_PIXEL;
      const by = b.y / GRID_UNITS_PER_PIXEL;
      coords[i * 4] = ax;
      coords[i * 4 + 1] = ay;
      coords[i * 4 + 2] = bx;
      coords[i * 4 + 3] = by;
      if (ax < x0) x0 = ax;
      if (ay < y0) y0 = ay;
      if (ax > x1) x1 = ax;
      if (ay > y1) y1 = ay;
    }
    return { coords, box: { x0, y0, x1, y1 } };
  });
}

function safePolygonRegion(subpaths: readonly Point[][], rule: PolygonFillRule, work: Budget, value: string): PolygonRegion {
  chargeWork(work, engineWork({ paths: [], edgeCount: 0 }, subpaths), value);
  try {
    return polygonRegion([{ rule, polygons: subpaths }]);
  } catch {
    throw refusal(value, 'the polygon clipper stopped on this shape');
  }
}

function safeCutAreas(region: PolygonRegion, rings: readonly Point[][], rule: PolygonFillRule, work: Budget, value: string): Point[][] {
  chargeWork(work, engineWork(region, rings), value);
  try {
    return cutAreasAtRegion(region, rings, rule);
  } catch {
    throw refusal(value, 'the polygon clipper stopped while cutting a pattern tile');
  }
}

function buildClipTarget(subpaths: readonly Point[][], rule: PolygonFillRule, work: Budget, value: string): ClipTarget {
  if (subpaths.length === 1) {
    const convex = buildConvexTarget(subpaths[0]);
    if (convex) return convex;
  }
  const region = safePolygonRegion(subpaths, rule, work, value);
  return { kind: 'general', region, edges: regionEdges(region), box: boxOfPoints(subpaths) };
}

function insideGeneralTarget(edges: readonly RingEdges[], x: number, y: number): boolean {
  let winding = 0;
  for (const ring of edges) {
    if (y < ring.box.y0 - COORD_EPS || y > ring.box.y1 + COORD_EPS || x < ring.box.x0 - COORD_EPS) continue;
    const c = ring.coords;
    for (let i = 0; i < c.length; i += 4) {
      const [ax, ay, bx, by] = [c[i], c[i + 1], c[i + 2], c[i + 3]];
      if (ay === by || (ay <= y) === (by <= y)) continue;
      if (ax + ((y - ay) * (bx - ax)) / (by - ay) < x) winding += by > ay ? 1 : -1;
    }
  }
  return winding !== 0;
}

function chargeWork(work: Budget, cost: number, value: string): void {
  if (cost > work.remaining) throw refusal(value, 'the pattern needs more work than the page has left');
  work.charge(cost);
}

function segmentCutsAgainstTarget(p: Point, q: Point, target: GeneralTarget): number[] {
  const [rx, ry] = [q.x - p.x, q.y - p.y];
  const segBox: Box = { x0: Math.min(p.x, q.x), y0: Math.min(p.y, q.y), x1: Math.max(p.x, q.x), y1: Math.max(p.y, q.y) };
  const cuts = [0, 1];
  for (const ring of target.edges) {
    if (boxesDisjoint(segBox, ring.box)) continue;
    const c = ring.coords;
    for (let e = 0; e < c.length; e += 4) {
      const [sx, sy] = [c[e + 2] - c[e], c[e + 3] - c[e + 1]];
      const denom = rx * sy - ry * sx;
      if (denom === 0) continue;
      const [px, py] = [c[e] - p.x, c[e + 1] - p.y];
      const t = (px * sy - py * sx) / denom;
      const u = (px * ry - py * rx) / denom;
      if (t > 1e-9 && t < 1 - 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) cuts.push(t);
    }
  }
  cuts.sort((a, b) => a - b);
  return cuts;
}

function clipLineByGeneralTarget(line: readonly Point[], target: GeneralTarget, work: Budget, value: string): Point[][] {
  const edgeCount = target.region.edgeCount;
  const pieces: Point[][] = [];
  let current: Point[] | null = null;
  for (let i = 1; i < line.length; i++) {
    const [p, q] = [line[i - 1], line[i]];
    const segBox: Box = { x0: Math.min(p.x, q.x), y0: Math.min(p.y, q.y), x1: Math.max(p.x, q.x), y1: Math.max(p.y, q.y) };
    if (boxesDisjoint(segBox, target.box)) {
      current = null;
      continue;
    }
    chargeWork(work, Math.max(1, edgeCount), value);
    const cuts = segmentCutsAgainstTarget(p, q, target);
    chargeWork(work, Math.max(1, (cuts.length - 1) * edgeCount), value);
    const [rx, ry] = [q.x - p.x, q.y - p.y];
    for (let k = 1; k < cuts.length; k++) {
      const [a, b] = [cuts[k - 1], cuts[k]];
      if (b - a <= 1e-9) continue;
      const midT = (a + b) / 2;
      if (!insideGeneralTarget(target.edges, p.x + midT * rx, p.y + midT * ry)) {
        current = null;
        continue;
      }
      const start = a === 0 ? p : { x: p.x + a * rx, y: p.y + a * ry };
      const end = b === 1 ? q : { x: p.x + b * rx, y: p.y + b * ry };
      if (!current) {
        current = [start];
        pieces.push(current);
      }
      current.push(end);
    }
  }
  return pieces;
}

function patternNumber(node: PatternNode, name: string, value: string, fallback?: number): number {
  const text = node.attrs.get(name)?.trim();
  if (text === undefined && fallback !== undefined) return fallback;
  if (text === undefined || !PLAIN_NUMBER.test(text)) throw refusal(value, `${name} is not a plain number`);
  const n = Number(text);
  if (!Number.isFinite(n)) throw refusal(value, `${name} is not finite`);
  return n;
}

function viewBoxToTileMatrix(node: PatternNode, width: number, height: number, value: string): AffineMatrix {
  const raw = node.attrs.get('viewBox')?.trim();
  if (!raw) return IDENTITY;
  const parts = raw.split(/\s*,\s*|\s+/).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) || !(parts[2] > 0) || !(parts[3] > 0)) {
    throw refusal(value, 'invalid pattern viewBox');
  }
  const [vx, vy, vw, vh] = parts;
  const par = (node.attrs.get('preserveAspectRatio') ?? 'xMidYMid meet').trim().split(/\s+/);
  const align = par[0] ?? 'xMidYMid';
  if (align === 'none') {
    const [sx, sy] = [width / vw, height / vh];
    return [sx, 0, 0, sy, -vx * sx, -vy * sy];
  }
  const match = /^x(Min|Mid|Max)Y(Min|Mid|Max)$/.exec(align);
  if (!match) throw refusal(value, 'unsupported pattern preserveAspectRatio');
  const uniform = par[1] === 'slice' ? Math.max(width / vw, height / vh) : Math.min(width / vw, height / vh);
  const tx = (width - vw * uniform) * ALIGN_FACTORS[match[1].toLowerCase()];
  const ty = (height - vh * uniform) * ALIGN_FACTORS[match[2].toLowerCase()];
  return [uniform, 0, 0, uniform, tx - vx * uniform, ty - vy * uniform];
}

function assertOpaqueDeclared(declared: ReadonlyMap<string, string>, value: string): void {
  for (const prop of ['opacity', 'fill-opacity', 'stroke-opacity']) {
    const raw = declared.get(prop);
    if (raw === undefined || raw.trim() === '' || raw.trim() === 'inherit') continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1) throw refusal(value, `tile has ${prop} ${raw.trim()}`);
  }
  const dash = declared.get('stroke-dasharray')?.trim().toLowerCase();
  if (dash && dash !== 'none' && dash !== 'inherit') throw refusal(value, 'tile stroke has a dash array');
  const filter = declared.get('filter')?.trim().toLowerCase();
  if (filter && filter !== 'none') throw refusal(value, 'tile uses an unsupported filter');
}

function deriveTileStyle(parent: TileStyle, node: PatternNode, declared: ReadonlyMap<string, string>, reader: PatternReader): TileStyle {
  const next: TileStyle = { ...parent };
  const map: ReadonlyArray<[string, keyof Omit<TileStyle, 'ctm' | 'clip'>]> = [
    ['fill', 'fill'],
    ['stroke', 'stroke'],
    ['color', 'color'],
    ['stroke-width', 'strokeWidth'],
    ['stroke-linecap', 'strokeLinecap'],
    ['stroke-linejoin', 'strokeLinejoin'],
    ['stroke-miterlimit', 'strokeMiterlimit'],
    ['fill-rule', 'fillRule'],
    ['visibility', 'visibility'],
  ];
  for (const [css, key] of map) {
    const v = declared.get(css);
    if (v !== undefined && v !== 'inherit') next[key] = v;
  }
  const t = node.attrs.get('transform');
  if (t && t.trim() !== '') next.ctm = multiply(parent.ctm, reader.transformOf(t));
  return next;
}

/** Returns the bounding box of `ring` iff it is a non-degenerate, non-self-intersecting axis-aligned rectangle; otherwise null. */
function axisAlignedRectBox(ring: readonly Point[]): Box | null {
  const pts = openRing(ring);
  if (pts.length !== 4) return null;
  const box = boxOfPoints([pts]);
  const [w, h] = [box.x1 - box.x0, box.y1 - box.y0];
  if (!(w > COORD_EPS) || !(h > COORD_EPS)) return null;
  let twiceArea = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    const onX = Math.abs(a.x - box.x0) <= COORD_EPS || Math.abs(a.x - box.x1) <= COORD_EPS;
    const onY = Math.abs(a.y - box.y0) <= COORD_EPS || Math.abs(a.y - box.y1) <= COORD_EPS;
    if (!onX || !onY) return null;
    if ((Math.abs(b.x - a.x) <= COORD_EPS) === (Math.abs(b.y - a.y) <= COORD_EPS)) return null;
    twiceArea += a.x * b.y - b.x * a.y;
  }
  const rectArea = w * h;
  return Math.abs(Math.abs(twiceArea) / 2 - rectArea) <= 1e-4 * Math.max(1, rectArea) ? box : null;
}

/** Extracts an axis-aligned rectangle clip from a `<clipPath>` inside a pattern tile, or returns null. */
function rectClipBox(clipRef: string, ctm: AffineMatrix, reader: PatternReader): Box | null {
  const id = URL_PATTERN.exec(clipRef.trim())?.[1];
  const node = id ? reader.ids.get(id) : undefined;
  if (!node || node.name !== 'clipPath' || node.attrs.get('clipPathUnits') === 'objectBoundingBox') return null;
  if (reader.declaredOf(node).get('display') === 'none' || node.children.length !== 1) return null;
  const clipCtm = node.attrs.has('transform') ? multiply(ctm, reader.transformOf(node.attrs.get('transform') ?? '')) : ctm;
  const child = node.children[0];
  if (reader.declaredOf(child).get('display') === 'none') return null;
  const shape = reader.shapeOf(child);
  if (!shape || shape.subpaths.length !== 1) return null;
  const childCtm = child.attrs.has('transform') ? multiply(clipCtm, reader.transformOf(child.attrs.get('transform') ?? '')) : clipCtm;
  return axisAlignedRectBox(shape.subpaths[0].map((p) => apply(childCtm, p.x, p.y)));
}

function gridRectsToTileRings(rects: readonly GridRect[], toTile: AffineMatrix, clipPlanes: readonly HalfPlane[]): Point[][] {
  const rings: Point[][] = [];
  for (const r of rects) {
    const quad = [
      apply(toTile, r.x0, r.y0),
      apply(toTile, r.x1, r.y0),
      apply(toTile, r.x1, r.y1),
      apply(toTile, r.x0, r.y1),
      apply(toTile, r.x0, r.y0),
    ];
    const clipped = clipRingByPlanes(quad, clipPlanes);
    if (clipped.length >= 4) rings.push(clipped);
  }
  return rings;
}

function boxCoversTile(box: Box, width: number, height: number): boolean {
  return box.x0 <= COORD_EPS && box.y0 <= COORD_EPS && box.x1 >= width - COORD_EPS && box.y1 >= height - COORD_EPS;
}

interface CompileContext {
  reader: PatternReader;
  work: Budget;
  value: string;
  tileWidth: number;
  tileHeight: number;
  background?: RgbColor;
  primitives: TilePrimitive[];
  hasStrokes: boolean;
  useChain: string[];
}

function pushPrimitive(ctx: CompileContext, primitive: TilePrimitive): void {
  if (ctx.primitives.length >= MAX_TILE_PRIMITIVES) throw refusal(ctx.value, 'tile has too many primitives');
  ctx.primitives.push(primitive);
  if (primitive.kind === 'stroke') ctx.hasStrokes = true;
}

function addMaskedGroup(node: PatternNode, style: TileStyle, maskRef: string, ctx: CompileContext): void {
  const id = URL_PATTERN.exec(maskRef.trim())?.[1];
  const maskNode = id ? ctx.reader.ids.get(id) : undefined;
  if (!maskNode) throw refusal(ctx.value, 'tile mask reference not found');
  const bilevel = extractBilevelMaskRects(maskNode, ctx.reader.ids, ctx.reader.transformOf);
  if (!bilevel) throw refusal(ctx.value, 'tile mask is not a small bilevel stipple');
  if (node.children.length !== 1) throw refusal(ctx.value, 'tile masked group has multiple shapes');
  const child = node.children[0];
  const declared = ctx.reader.declaredOf(child);
  assertOpaqueDeclared(declared, ctx.value);
  if (declared.get('display') === 'none') return;
  const childClip = (declared.get('clip-path') ?? child.attrs.get('clip-path') ?? '').trim().toLowerCase();
  if (childClip && childClip !== 'none') throw refusal(ctx.value, 'tile masked shape has nested clip-path');
  const childMask = (declared.get('mask') ?? child.attrs.get('mask') ?? '').trim().toLowerCase();
  if (childMask && childMask !== 'none') throw refusal(ctx.value, 'tile masked shape has nested mask');
  const childStyle = deriveTileStyle(style, child, declared, ctx.reader);
  if (childStyle.visibility !== 'visible') return;
  const fill = resolvePaint(childStyle.fill, childStyle.color, 'fill');
  const stroke = resolvePaint(childStyle.stroke, childStyle.color, 'stroke');
  if (!fill || stroke) throw refusal(ctx.value, 'tile masked shape must be a solid fill');
  const shape = ctx.reader.shapeOf(child);
  if (!shape || shape.subpaths.length !== 1) throw refusal(ctx.value, 'tile masked shape is not a single filled polygon');
  const transformed = shape.subpaths[0].map((p) => apply(childStyle.ctm, p.x, p.y));
  const convexChild = buildConvexTarget(transformed);
  if (!convexChild) throw refusal(ctx.value, 'tile masked shape is not a convex polygon');
  if (boxesDisjoint(style.clip, convexChild.box)) return;
  const clipPlanes = [...boxToPlanes(style.clip), ...convexChild.planes];
  const toTile = multiply(style.ctm, bilevel.transform);
  const rings = gridRectsToTileRings(bilevel.rects, toTile, clipPlanes);
  if (rings.length > 0) {
    pushPrimitive(ctx, { kind: 'fill', rings, fill, fillRule: 'evenodd', disjoint: true, convexRings: true });
  }
}

function addTileImage(node: PatternNode, style: TileStyle, ctx: CompileContext): void {
  const href = node.attrs.get('href') ?? node.attrs.get('xlink:href') ?? '';
  const pngTile = extractOpaquePngTile(href);
  if (!pngTile) throw refusal(ctx.value, 'tile image is not a small opaque low-colour PNG');
  const x = patternNumber(node, 'x', ctx.value, 0);
  const y = patternNumber(node, 'y', ctx.value, 0);
  const w = patternNumber(node, 'width', ctx.value, pngTile.width);
  const h = patternNumber(node, 'height', ctx.value, pngTile.height);
  if (!(w > 0) || !(h > 0)) return;
  const placement = imagePlacementMatrix(node.attrs.get('preserveAspectRatio'), { x, y, width: w, height: h }, { width: pngTile.width, height: pngTile.height });
  if (!placement) throw refusal(ctx.value, 'tile image has unsupported preserveAspectRatio');
  const pixelToTile = multiply(style.ctm, placement);
  const clipPlanes = boxToPlanes(style.clip);
  const fullQuad = [
    apply(pixelToTile, 0, 0),
    apply(pixelToTile, pngTile.width, 0),
    apply(pixelToTile, pngTile.width, pngTile.height),
    apply(pixelToTile, 0, pngTile.height),
    apply(pixelToTile, 0, 0),
  ];
  const fullConvex = buildConvexTarget(fullQuad);
  if (
    ctx.primitives.length === 0 &&
    fullConvex !== null &&
    boxCoversTile(style.clip, ctx.tileWidth, ctx.tileHeight) &&
    allPointsInside(rectRing(style.clip), fullConvex.planes)
  ) {
    ctx.background = pngTile.dominant;
  } else {
    const bgRing = clipRingByPlanes(fullQuad, clipPlanes);
    if (bgRing.length >= 4) pushPrimitive(ctx, { kind: 'fill', rings: [bgRing], fill: pngTile.dominant, fillRule: 'evenodd', disjoint: true, convexRings: true });
  }
  for (const layer of pngTile.layers) {
    const rings = gridRectsToTileRings(layer.rects, pixelToTile, clipPlanes);
    if (rings.length > 0) pushPrimitive(ctx, { kind: 'fill', rings, fill: layer.color, fillRule: 'evenodd', disjoint: true, convexRings: true });
  }
}

function addTileShape(node: PatternNode, style: TileStyle, ctx: CompileContext): void {
  if (style.visibility !== 'visible') return;
  const shape = ctx.reader.shapeOf(node);
  if (!shape || shape.subpaths.length === 0) return;
  const fill = node.name === 'line' ? null : resolvePaint(style.fill, style.color, 'fill');
  const sw = Math.max(0, parseLength(style.strokeWidth, 'stroke-width'));
  const stroke = sw > 0 ? resolvePaint(style.stroke, style.color, 'stroke') : null;
  if (stroke && !isUniformScale(style.ctm)) throw refusal(ctx.value, 'tile stroke is non-uniformly scaled');
  const tileSubpaths = shape.subpaths.map((sub) => sub.map((p) => apply(style.ctm, p.x, p.y)));
  const clipPlanes = boxToPlanes(style.clip);

  if (fill) {
    const fillRule: PolygonFillRule = style.fillRule.trim() === 'evenodd' ? 'evenodd' : 'nonzero';
    const convexFill = tileSubpaths.length === 1 ? buildConvexTarget(tileSubpaths[0]) : null;
    if (
      ctx.primitives.length === 0 &&
      !stroke &&
      convexFill !== null &&
      boxCoversTile(style.clip, ctx.tileWidth, ctx.tileHeight) &&
      allPointsInside(rectRing(style.clip), convexFill.planes)
    ) {
      ctx.background = fill;
    } else if (convexFill !== null) {
      const ring = clipRingByPlanes(tileSubpaths[0], clipPlanes);
      if (ring.length >= 4) {
        pushPrimitive(ctx, { kind: 'fill', rings: [ring], fill, fillRule, disjoint: true, convexRings: true });
      }
    } else {
      const tileRegion = safePolygonRegion([rectRing(style.clip)], 'nonzero', ctx.work, ctx.value);
      const clippedRings = safeCutAreas(tileRegion, tileSubpaths, fillRule, ctx.work, ctx.value);
      if (clippedRings.length > 0) {
        pushPrimitive(ctx, { kind: 'fill', rings: clippedRings, fill, fillRule: 'nonzero', disjoint: false, convexRings: false });
      }
    }
  }
  if (stroke) {
    const linecap = style.strokeLinecap.trim() as SvgLinecap;
    const linejoin = style.strokeLinejoin.trim() as SvgLinejoin;
    const rawMiter = Number(style.strokeMiterlimit);
    const lines: Point[][] = [];
    for (const sub of tileSubpaths) lines.push(...clipLineByPlanes(sub, clipPlanes));
    if (lines.length > 0) {
      pushPrimitive(ctx, {
        kind: 'stroke',
        lines,
        stroke,
        strokeWidth: sw * lengthScale(style.ctm),
        linecap: VALID_LINECAPS.has(linecap) ? linecap : 'butt',
        linejoin: VALID_LINEJOINS.has(linejoin) ? linejoin : 'miter',
        miterlimit: Number.isFinite(rawMiter) && rawMiter >= 1 ? rawMiter : 4,
      });
    }
  }
}

function collectTileNode(node: PatternNode, parent: TileStyle, ctx: CompileContext, depth: number): void {
  if (depth > MAX_TILE_DEPTH) throw refusal(ctx.value, 'tile nesting exceeds depth limit');
  const declared = ctx.reader.declaredOf(node);
  assertOpaqueDeclared(declared, ctx.value);
  if (declared.get('display') === 'none') return;
  const style = deriveTileStyle(parent, node, declared, ctx.reader);
  const clipRef = declared.get('clip-path') ?? node.attrs.get('clip-path');
  if (clipRef && clipRef.trim() !== '' && clipRef.trim().toLowerCase() !== 'none') {
    const box = rectClipBox(clipRef, style.ctm, ctx.reader);
    if (!box) throw refusal(ctx.value, 'tile clip-path is not an axis-aligned rectangle');
    const narrowed = intersectBox(style.clip, box);
    if (!narrowed) return;
    style.clip = narrowed;
  }
  const maskRef = declared.get('mask') ?? node.attrs.get('mask');
  if (maskRef && maskRef.trim() !== '' && maskRef.trim().toLowerCase() !== 'none') {
    addMaskedGroup(node, style, maskRef, ctx);
    return;
  }
  if (node.name === 'g' || node.name === 'a') {
    for (const child of node.children) collectTileNode(child, style, ctx, depth + 1);
    return;
  }
  if (node.name === 'use') {
    const href = (node.attrs.get('href') ?? node.attrs.get('xlink:href') ?? '').trim();
    if (!href.startsWith('#')) throw refusal(ctx.value, 'tile <use> has non-local href');
    const id = href.slice(1);
    const target = ctx.reader.ids.get(id);
    if (!target || ctx.useChain.includes(id)) throw refusal(ctx.value, 'tile <use> is missing or cyclic');
    const ux = patternNumber(node, 'x', ctx.value, 0);
    const uy = patternNumber(node, 'y', ctx.value, 0);
    const useStyle = ux !== 0 || uy !== 0 ? { ...style, ctm: multiply(style.ctm, [1, 0, 0, 1, ux, uy]) } : style;
    ctx.useChain.push(id);
    try {
      collectTileNode(target, useStyle, ctx, depth + 1);
    } finally {
      ctx.useChain.pop();
    }
    return;
  }
  if (node.name === 'image') {
    addTileImage(node, style, ctx);
    return;
  }
  if (SHAPE_NAMES.has(node.name)) {
    addTileShape(node, style, ctx);
    return;
  }
  throw refusal(ctx.value, `tile contains unsupported <${node.name}>`);
}

function compilePattern(node: PatternNode, value: string, reader: PatternReader, work: Budget): CompiledPattern {
  if (node.attrs.get('patternUnits')?.trim() !== 'userSpaceOnUse') {
    throw refusal(value, 'patternUnits must be userSpaceOnUse');
  }
  const contentUnits = node.attrs.get('patternContentUnits')?.trim();
  if (contentUnits && contentUnits !== 'userSpaceOnUse') {
    throw refusal(value, 'patternContentUnits must be userSpaceOnUse');
  }
  if (node.attrs.has('href') || node.attrs.has('xlink:href')) {
    throw refusal(value, 'chained pattern href is not supported');
  }
  const patDeclared = reader.declaredOf(node);
  assertOpaqueDeclared(patDeclared, value);
  const overflow = (patDeclared.get('overflow') ?? node.attrs.get('overflow') ?? '').trim().toLowerCase();
  if (overflow === 'visible') throw refusal(value, 'overflow="visible" pattern is not supported');
  const patMask = (patDeclared.get('mask') ?? node.attrs.get('mask') ?? '').trim().toLowerCase();
  if (patMask && patMask !== 'none') throw refusal(value, 'masked <pattern> is not supported');
  const patClip = (patDeclared.get('clip-path') ?? node.attrs.get('clip-path') ?? '').trim().toLowerCase();
  if (patClip && patClip !== 'none') throw refusal(value, 'clipped <pattern> is not supported');
  const x = patternNumber(node, 'x', value, 0);
  const y = patternNumber(node, 'y', value, 0);
  const width = patternNumber(node, 'width', value);
  const height = patternNumber(node, 'height', value);
  if (!(width > 0) || !(height > 0)) throw refusal(value, 'pattern width and height must be positive');
  const transform = reader.transformOf(node.attrs.get('patternTransform') ?? '');
  const vbMatrix = viewBoxToTileMatrix(node, width, height, value);
  const initialStyle: TileStyle = {
    ctm: vbMatrix,
    clip: { x0: 0, y0: 0, x1: width, y1: height },
    fill: 'black',
    stroke: 'none',
    color: 'black',
    strokeWidth: '1',
    strokeLinecap: 'butt',
    strokeLinejoin: 'miter',
    strokeMiterlimit: '4',
    fillRule: 'nonzero',
    visibility: 'visible',
  };
  // Inherit presentation attributes declared on <pattern> itself without applying <pattern transform> (patternTransform is separate).
  const baseStyle = { ...deriveTileStyle(initialStyle, { name: node.name, attrs: new Map(), children: [] }, patDeclared, reader), ctm: vbMatrix };
  const ctx: CompileContext = { reader, work, value, tileWidth: width, tileHeight: height, primitives: [], hasStrokes: false, useChain: [] };
  for (const child of node.children) collectTileNode(child, baseStyle, ctx, 0);
  return { x, y, width, height, transform, background: ctx.background, primitives: ctx.primitives, hasStrokes: ctx.hasStrokes };
}

function clipFillAgainstTarget(
  rings: readonly Point[][],
  prim: Pick<TileFill, 'fillRule' | 'convexRings'>,
  target: ClipTarget,
  work: Budget,
  value: string
): Point[][] {
  if (boxesDisjoint(boxOfPoints(rings), target.box)) return [];
  if (target.kind === 'convex' && prim.convexRings) {
    const out: Point[][] = [];
    for (const ring of rings) {
      if (allPointsInside(ring, target.planes)) {
        out.push(ring);
      } else {
        const clipped = clipRingByPlanes(ring, target.planes);
        if (clipped.length >= 4) out.push(clipped);
      }
    }
    return out;
  }
  if (target.kind === 'convex') {
    if (rings.every((ring) => allPointsInside(ring, target.planes))) return rings.map((r) => [...r]);
    target.region ??= safePolygonRegion([target.ring], 'nonzero', work, value);
    return safeCutAreas(target.region, rings, prim.fillRule, work, value);
  }
  return safeCutAreas(target.region, rings, prim.fillRule, work, value);
}

function clipStrokeAgainstTarget(lines: readonly Point[][], target: ClipTarget, work: Budget, value: string): Point[][] {
  if (boxesDisjoint(boxOfPoints(lines), target.box)) return [];
  if (target.kind === 'convex') {
    const out: Point[][] = [];
    for (const line of lines) {
      if (allPointsInside(line, target.planes)) out.push(line);
      else out.push(...clipLineByPlanes(line, target.planes));
    }
    return out;
  }
  const out: Point[][] = [];
  for (const line of lines) out.push(...clipLineByGeneralTarget(line, target, work, value));
  return out;
}

function sameColor(a: RgbColor, b: RgbColor): boolean {
  return a.r === b.r && a.g === b.g && a.b === b.b;
}

function sameStroke(a: PatternElement, b: TileStroke, scale: number): boolean {
  return (
    a.stroke !== null &&
    sameColor(a.stroke, b.stroke) &&
    Math.abs(a.strokeWidth - b.strokeWidth * scale) <= 1e-6 &&
    a.strokeLinecap === b.linecap &&
    a.strokeLinejoin === b.linejoin &&
    a.strokeMiterlimit === b.miterlimit
  );
}

/** Tiling pattern paint servers of a page, compiled once per id and expanded into clipped vector records. */
export class PatternPaints {
  private readonly compiled = new Map<string, CompiledPattern>();
  private readonly resolving = new Set<string>();

  constructor(
    private readonly reader: PatternReader,
    private readonly vertices: Budget,
    private readonly work: Budget
  ) {}

  names(value: string): boolean {
    const id = URL_PATTERN.exec(value.trim())?.[1];
    return id !== undefined && this.reader.ids.get(id)?.name === 'pattern';
  }

  place(value: string, ctm: AffineMatrix): PatternPlacement {
    const id = URL_PATTERN.exec(value.trim())?.[1] ?? '';
    if (this.resolving.has(id)) throw refusal(value, 'pattern references itself');
    let pattern = this.compiled.get(id);
    if (pattern === undefined) {
      const node = this.reader.ids.get(id);
      if (!node || node.name !== 'pattern') throw refusal(value, 'pattern not found');
      this.resolving.add(id);
      try {
        pattern = compilePattern(node, value, this.reader, this.work);
      } finally {
        this.resolving.delete(id);
      }
      this.compiled.set(id, pattern);
    }
    const tileToDevice = multiply(ctm, pattern.transform);
    const deviceToTile = invert(tileToDevice);
    if (!deviceToTile) throw refusal(value, 'its matrix cannot be inverted');
    if (pattern.hasStrokes && !isUniformScale(tileToDevice)) {
      throw refusal(value, 'stroked pattern under a non-uniform scale or skew');
    }
    return { pattern, value, tileToDevice, deviceToTile, strokeScale: lengthScale(tileToDevice) };
  }

  paint(element: PatternElement, placement: PatternPlacement): PatternElement[] {
    const { pattern, tileToDevice, deviceToTile, strokeScale, value } = placement;
    const target = buildClipTarget(element.subpaths, element.fillRule, this.work, value);
    const [ixMin, ixMax, iyMin, iyMax] = this.tileBounds(target.box, deviceToTile, pattern, value);
    const inputVerts = element.subpaths.reduce((n, s) => n + s.length, 0);
    const vertexCap = Math.min(MAX_SHAPE_PATTERN_VERTICES, inputVerts + this.vertices.remaining);
    let emittedVertices = 0;

    const out: PatternElement[] = [];
    let lastBatchKey = -1;
    let lastBatchVerts = 0;
    const chargeVerts = (count: number): void => {
      emittedVertices += count;
      if (emittedVertices > vertexCap) throw refusal(value, 'the pattern needs more vertices than the page has left');
    };

    if (pattern.background) {
      chargeVerts(inputVerts);
      out.push({ ...element, subpaths: element.subpaths.map((s) => [...s]), fill: pattern.background, stroke: null });
      lastBatchKey = -1;
      lastBatchVerts = inputVerts;
    }

    const pushFillBatch = (rings: Point[][], prim: TileFill, batchKey: number): void => {
      if (rings.length === 0) return;
      const added = rings.reduce((n, r) => n + r.length, 0);
      chargeVerts(added);
      const prev = out[out.length - 1];
      if (prim.disjoint && lastBatchKey === batchKey && prev && prev.fill && !prev.stroke && prev.fillRule === 'evenodd' && sameColor(prev.fill, prim.fill) && lastBatchVerts + added <= MAX_BATCH_VERTICES) {
        prev.subpaths.push(...rings);
        lastBatchVerts += added;
        return;
      }
      out.push({
        subpaths: [...rings],
        isClosed: true,
        fillable: true,
        fill: prim.fill,
        fillRule: prim.disjoint ? 'evenodd' : prim.fillRule,
        stroke: null,
        strokeWidth: 0,
        strokeLinecap: 'butt',
        strokeLinejoin: 'miter',
        strokeMiterlimit: 4,
        strokeDash: null,
      });
      lastBatchKey = prim.disjoint ? batchKey : -1;
      lastBatchVerts = added;
    };

    const pushStrokeBatch = (lines: Point[][], prim: TileStroke, batchKey: number): void => {
      if (lines.length === 0) return;
      const added = lines.reduce((n, l) => n + l.length, 0);
      chargeVerts(added);
      const prev = out[out.length - 1];
      if (lastBatchKey === batchKey && prev && !prev.fill && sameStroke(prev, prim, strokeScale) && lastBatchVerts + added <= MAX_BATCH_VERTICES) {
        prev.subpaths.push(...lines);
        lastBatchVerts += added;
        return;
      }
      out.push({
        subpaths: [...lines],
        isClosed: false,
        fillable: false,
        fill: null,
        fillRule: 'nonzero',
        stroke: prim.stroke,
        strokeWidth: prim.strokeWidth * strokeScale,
        strokeLinecap: prim.linecap,
        strokeLinejoin: prim.linejoin,
        strokeMiterlimit: prim.miterlimit,
        strokeDash: null,
      });
      lastBatchKey = batchKey;
      lastBatchVerts = added;
    };

    const emitTilePrim = (prim: TilePrimitive, primIndex: number, m: AffineMatrix): void => {
      if (prim.kind === 'fill') {
        const mapped = prim.rings.map((r) => r.map((p) => apply(m, p.x, p.y)));
        const clipped = clipFillAgainstTarget(mapped, prim, target, this.work, value);
        pushFillBatch(clipped, prim, primIndex);
      } else {
        const mapped = prim.lines.map((l) => l.map((p) => apply(m, p.x, p.y)));
        const clipped = clipStrokeAgainstTarget(mapped, target, this.work, value);
        pushStrokeBatch(clipped, prim, primIndex);
      }
    };

    const tileMatrix = (ix: number, iy: number): AffineMatrix => {
      const ox = pattern.x + ix * pattern.width;
      const oy = pattern.y + iy * pattern.height;
      return [
        tileToDevice[0],
        tileToDevice[1],
        tileToDevice[2],
        tileToDevice[3],
        tileToDevice[0] * ox + tileToDevice[2] * oy + tileToDevice[4],
        tileToDevice[1] * ox + tileToDevice[3] * oy + tileToDevice[5],
      ];
    };

    if (!pattern.hasStrokes) {
      // Fill tiles are strictly clipped to disjoint cells, so primitive-major order preserves painter's order per cell while batching each primitive across tiles without ever mixing overlapping primitives.
      for (let primIndex = 0; primIndex < pattern.primitives.length; primIndex++) {
        const prim = pattern.primitives[primIndex];
        for (let iy = iyMin; iy <= iyMax; iy++) {
          for (let ix = ixMin; ix <= ixMax; ix++) emitTilePrim(prim, primIndex, tileMatrix(ix, iy));
        }
      }
    } else {
      for (let iy = iyMin; iy <= iyMax; iy++) {
        for (let ix = ixMin; ix <= ixMax; ix++) {
          const m = tileMatrix(ix, iy);
          for (let primIndex = 0; primIndex < pattern.primitives.length; primIndex++) emitTilePrim(pattern.primitives[primIndex], primIndex, m);
        }
      }
    }

    if (emittedVertices > inputVerts) this.vertices.charge(emittedVertices - inputVerts);
    return out;
  }

  private tileBounds(targetBox: Box, deviceToTile: AffineMatrix, pattern: CompiledPattern, value: string): [number, number, number, number] {
    const corners = [
      apply(deviceToTile, targetBox.x0, targetBox.y0),
      apply(deviceToTile, targetBox.x1, targetBox.y0),
      apply(deviceToTile, targetBox.x1, targetBox.y1),
      apply(deviceToTile, targetBox.x0, targetBox.y1),
    ];
    let [px0, py0, px1, py1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const c of corners) {
      if (c.x < px0) px0 = c.x;
      if (c.y < py0) py0 = c.y;
      if (c.x > px1) px1 = c.x;
      if (c.y > py1) py1 = c.y;
    }
    const ixMin = Math.floor((px0 - pattern.x) / pattern.width);
    const ixMax = Math.max(ixMin, Math.floor((px1 - pattern.x - COORD_EPS) / pattern.width));
    const iyMin = Math.floor((py0 - pattern.y) / pattern.height);
    const iyMax = Math.max(iyMin, Math.floor((py1 - pattern.y - COORD_EPS) / pattern.height));
    if (!Number.isSafeInteger(ixMin) || !Number.isSafeInteger(ixMax) || !Number.isSafeInteger(iyMin) || !Number.isSafeInteger(iyMax)) {
      throw refusal(value, 'pattern tile coordinates exceed safe integer bounds');
    }
    const cols = ixMax - ixMin + 1;
    const rows = iyMax - iyMin + 1;
    if (!Number.isSafeInteger(cols) || !Number.isSafeInteger(rows) || cols <= 0 || rows <= 0 || cols * rows > MAX_PATTERN_TILES) {
      throw refusal(value, `pattern expands to ${cols * rows} tiles, above the ${MAX_PATTERN_TILES}-tile limit`);
    }
    return [ixMin, ixMax, iyMin, iyMax];
  }
}
