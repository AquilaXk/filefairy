import { cutAreasAtRegion, engineWork, polygonRegion, type PolygonFillRule } from './svg-clip-polygons';

/**
 * Cuts of a ring (a filled outline, closed implicitly) for the steps of a gradient: by a half plane for a linear gradient and by a
 * regular polygon that stands for a circle for a radial one. Both are Sutherland and Hodgman cuts. A ring that the cut line crosses
 * twice (every convex ring, and most others) gives one clean polygon; a concave ring that it crosses more often gives the right area
 * but joins the pieces by edges that lie on one another, and a shape of several rings (an outline and its holes) cut ring by ring
 * leaves the edges of its rings on the cut line on one another: a coarse grid (the whole pixel of a CGM) rounds those into
 * slivers. So such a shape is cut again by the polygon clipper of Clipper2, all its rings together, which gives the pieces apart
 * (`cutWithPolygon`).
 *
 * A ring is a flat array of points, four numbers a point: the device position `x, y`, then the same point in the gradient's own
 * space `gx, gy`, where the cut is measured. A cut gives its new point on both by one interpolation, which is exact because the
 * two spaces differ by an affine map. A cut writes into an array the caller owns, so a gradient of many steps allocates nothing but
 * its output.
 */

export type FlatRing = number[];

export const RING_STRIDE = 4;

/** What a cut left of its ring: nothing, the ring as it was, the cut ring in `dst`, or a cut ring that is more than one piece and is not in `dst`. */
export type CutResult = 'empty' | 'unchanged' | 'cut' | 'multi';

/** The count of points tested, which a caller adds to the document's work meter. */
export interface WorkCount {
  points: number;
}

/** The side of a half plane `a * gx + b * gy + c`, which is at least zero inside. */
function side(ring: FlatRing, i: number, a: number, b: number, c: number): number {
  return a * ring[i + 2] + b * ring[i + 3] + c;
}

/**
 * Cuts `src` at the line `a * gx + b * gy + c = 0`, keeping the side where it is at least zero, into `dst`. `src` is left as it is.
 * A ring wholly on the kept side is `unchanged` and `dst` is not written.
 */
export function cutByHalfPlane(src: FlatRing, dst: FlatRing, a: number, b: number, c: number, work: WorkCount): CutResult {
  const length = src.length;
  work.points += length / RING_STRIDE;
  let kept = 0;
  for (let i = 0; i < length; i += RING_STRIDE) if (side(src, i, a, b, c) >= 0) kept++;
  if (kept === length / RING_STRIDE) return 'unchanged';
  dst.length = 0;
  if (kept === 0) return 'empty';
  let before = length - RING_STRIDE;
  let sideBefore = side(src, before, a, b, c);
  let crossings = 0;
  for (let i = 0; i < length; i += RING_STRIDE) {
    const here = side(src, i, a, b, c);
    if (here >= 0 !== sideBefore >= 0) {
      crossings++;
      const s = sideBefore / (sideBefore - here);
      for (let k = 0; k < RING_STRIDE; k++) dst.push(src[before + k] + s * (src[i + k] - src[before + k]));
    }
    if (here >= 0) for (let k = 0; k < RING_STRIDE; k++) dst.push(src[i + k]);
    before = i;
    sideBefore = here;
  }
  return crossings > 2 ? 'multi' : 'cut';
}

/** Two arrays a convex cut passes a ring through, so that it allocates none. */
export interface CutScratch {
  first: FlatRing;
  second: FlatRing;
}

export function newScratch(): CutScratch {
  return { first: [], second: [] };
}

/** The circle of radius `radius` about `(x, y)` in gradient space as a polygon of `sides` sides inside it, by the half plane of each side. */
export interface DiscPolygon {
  x: number;
  y: number;
  radius: number;
  sides: number;
}

const MIN_SIDES = 8;
/** The most sides of the polygon that stands for a circle; the polygon of a circle of 1,000 pixels at the tolerance of the path reader has 141. */
const MAX_SIDES = 256;

/**
 * The fewest sides whose polygon, inscribed in a circle of `deviceRadius` pixels, lies within `tolerance` pixels of it: the sagitta
 * of a side is `radius * (1 - cos(pi / sides))`.
 */
export function sidesWithin(deviceRadius: number, tolerance: number): number {
  if (!(deviceRadius > tolerance)) return MIN_SIDES;
  return Math.min(MAX_SIDES, Math.max(MIN_SIDES, Math.ceil(Math.PI / Math.acos(1 - tolerance / deviceRadius))));
}

/** The part of a ring inside the polygon of a disc, into `dst`: `empty` when the ring's box misses the disc, `unchanged` when every point is inside the polygon's inscribed circle. */
export function cutByDisc(src: FlatRing, dst: FlatRing, disc: DiscPolygon, scratch: CutScratch, work: WorkCount): CutResult {
  const { x: cx, y: cy, radius, sides } = disc;
  const length = src.length;
  work.points += length / RING_STRIDE;
  const inner = radius * Math.cos(Math.PI / sides);
  const innerSquared = inner * inner;
  let [minX, minY, maxX, maxY, inside] = [Infinity, Infinity, -Infinity, -Infinity, true];
  for (let i = 0; i < length; i += RING_STRIDE) {
    const [gx, gy] = [src[i + 2], src[i + 3]];
    minX = Math.min(minX, gx);
    maxX = Math.max(maxX, gx);
    minY = Math.min(minY, gy);
    maxY = Math.max(maxY, gy);
    inside &&= (gx - cx) ** 2 + (gy - cy) ** 2 <= innerSquared;
  }
  if (maxX < cx - radius || minX > cx + radius || maxY < cy - radius || minY > cy + radius) {
    dst.length = 0;
    return 'empty';
  }
  return inside ? 'unchanged' : cutByPolygonSides(src, dst, disc, scratch, work);
}

/** The cut of a ring by each side of the polygon in turn, the last into `dst`. */
function cutByPolygonSides(src: FlatRing, dst: FlatRing, { x: cx, y: cy, radius, sides }: DiscPolygon, scratch: CutScratch, work: WorkCount): CutResult {
  const apothem = radius * Math.cos(Math.PI / sides);
  let current = src;
  for (let k = 0; k < sides; k++) {
    // The side faces the angle (k + 1/2) turns of 1/sides: the points on its inner side are those with (g - centre) . u <= apothem.
    const angle = ((k + 0.5) * 2 * Math.PI) / sides;
    const [ux, uy] = [Math.cos(angle), Math.sin(angle)];
    const target = current === scratch.first ? scratch.second : scratch.first;
    const result = cutByHalfPlane(current, target, -ux, -uy, cx * ux + cy * uy + apothem, work);
    if (result === 'empty' || result === 'multi') {
      dst.length = 0;
      return result;
    }
    if (result === 'cut') current = target;
  }
  if (current === src) return 'unchanged';
  dst.length = 0;
  for (let i = 0; i < current.length; i++) dst.push(current[i]);
  return 'cut';
}

/** A point in gradient space or in device space. */
interface Point {
  x: number;
  y: number;
}

/** The two maps between device and gradient space, which turn a clip polygon of gradient space into device pixels and a piece back. */
export interface SpaceMaps {
  toDevice: readonly [number, number, number, number, number, number];
  toGradient: readonly [number, number, number, number, number, number];
}

function mapPoint(m: SpaceMaps['toDevice'], x: number, y: number): Point {
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

/** The polygon of a disc in gradient space, its corners on the circle. */
export function discCorners({ x, y, radius, sides }: DiscPolygon): Point[] {
  return Array.from({ length: sides }, (_, k) => ({ x: x + radius * Math.cos((2 * Math.PI * k) / sides), y: y + radius * Math.sin((2 * Math.PI * k) / sides) }));
}

/** A rectangle of gradient space that holds the part of `rings` on the kept side of `a * gx + b * gy + c = 0` and has one side on that line. */
export function halfPlaneCorners(rings: readonly FlatRing[], a: number, b: number, c: number): Point[] {
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i += RING_STRIDE) {
      [minX, maxX, minY, maxY] = [Math.min(minX, ring[i + 2]), Math.max(maxX, ring[i + 2]), Math.min(minY, ring[i + 3]), Math.max(maxY, ring[i + 3])];
    }
  }
  const [cx, cy, norm] = [(minX + maxX) / 2, (minY + maxY) / 2, Math.hypot(a, b)];
  const [nx, ny] = [a / norm, b / norm];
  const from = (a * cx + b * cy + c) / norm;
  // The point of the line nearest the middle of the ring, and a reach that covers the ring from there.
  const [px, py, reach] = [cx - from * nx, cy - from * ny, Math.abs(from) + Math.hypot(maxX - minX, maxY - minY) + 1];
  const [tx, ty] = [-ny * reach, nx * reach];
  return [
    { x: px - tx, y: py - ty },
    { x: px + tx, y: py + ty },
    { x: px + tx + nx * reach, y: py + ty + ny * reach },
    { x: px - tx + nx * reach, y: py - ty + ny * reach },
  ];
}

/**
 * The part of the area of `rings` (one shape, filled by `rule`) inside a polygon of gradient space as separate closed rings, cut by the
 * polygon clipper in device pixels (where the rings are) so that rings the polygon splits come out as their pieces and not as
 * outlines with a seam. The points the clipper tests are added to `work`.
 */
export function cutWithPolygon(rings: readonly FlatRing[], corners: readonly Point[], rule: PolygonFillRule, maps: SpaceMaps, work: WorkCount): FlatRing[] {
  const subject = rings.map((ring) => {
    const points: Point[] = [];
    for (let i = 0; i < ring.length; i += RING_STRIDE) points.push({ x: ring[i], y: ring[i + 1] });
    return points;
  });
  const region = polygonRegion([{ rule: 'nonzero', polygons: [corners.map((p) => mapPoint(maps.toDevice, p.x, p.y))] }]);
  work.points += engineWork(region, subject);
  return cutAreasAtRegion(region, subject, rule).map((piece) => {
    const flat: FlatRing = [];
    // The clipper closes a piece by its first point repeated; a ring here is closed implicitly.
    for (const p of piece.slice(0, -1)) {
      const g = mapPoint(maps.toGradient, p.x, p.y);
      flat.push(p.x, p.y, g.x, g.y);
    }
    return flat;
  });
}
