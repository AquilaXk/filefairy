import { CadGeometryUnavailableError, UnsupportedOptionError } from '../types';
import type { AffineMatrix } from './svg-geometry';
import { cutAreasAtRegion, engineWork, GRID_UNITS_PER_PIXEL, holeVertices, joinedPolygons, polygonRegion, type PolygonRegion, type RegionShape } from './svg-clip-polygons';
import { EdgeIndex } from './svg-clip-edge-index';
import { PAGE_CLIP_TOLERANCE_PIXELS, type ClipNode } from './svg-page-clip';
import { excerpt, type SvgPenMode } from './svg-pen';

/**
 * The clips of the geometry readers, which write formats that hold no clip path. A non-page `clip-path` is measured against
 * what is drawn under it on the flattened device-space geometry: it is dropped when no vertex of what it clips is more than
 * the tolerance outside its region (PAGE_CLIP_TOLERANCE_PIXELS, one point of the page, for the DXF writer, policy 79; none for
 * the metafile encoders, which paint what they draw). Past that, the clip cuts the drawing (`ActiveClips.cut`), whatever its region.
 * A region of one convex polygon with straight edges (Poppler writes every clip as one) is cut the textbook way: the lines of a
 * path keep their pieces inside the region (Cyrus and Beck, "Generalized two- and three-dimensional clipping", Computers &
 * Graphics 3(1), 1978) and a filled area keeps its part inside it (Sutherland and Hodgman, "Reentrant polygon clipping", CACM
 * 17(1), 1974). Any other region (a curve flattened to a polygon, a concave or holed path, several shapes) cuts the lines of a
 * path at the edges the segment crosses and keeps the pieces whose middle is inside, the measure's own test, and cuts a filled
 * area with the polygon clipper of Clipper2 (`svg-clip-polygons.ts`, policy 473).
 *
 * The region of a clip is the union of the shapes of its `<clipPath>` (SVG 1.1 section 14.3.5), each filled by its own
 * `clip-rule`, in the user space of the clipped element; a point is inside by the winding count of the edges to its left that
 * cairo's `_cairo_path_fixed_in_fill` keeps (src/cairo-path-in-fill.c master, `_cairo_in_fill_add_edge` lines 100 to 148: half-open in y;
 * `_cairo_path_fixed_in_fill` lines 255 to 298: nonzero is a count other than zero, evenodd an odd count, a point on an edge is
 * inside). Poppler's SVG comes from cairo's SVG surface, which writes a clip as `<clipPath id="clip-N"><path clip-rule="..."
 * d="..."/></clipPath>` (src/cairo-svg-surface.c master, lines 1007 to 1011 and 3870 to 3874); cairo is LGPL/MPL, so only its
 * behaviour is followed.
 * The distance of a point outside is its distance to the nearest edge (closest point on a segment: Ericson, Real-Time
 * Collision Detection, section 5.1.2). That is its distance to the region when every edge borders the region: the winding count
 * on the two sides of an edge differs by one, so one side is inside, unless another edge of the same shape lies on it. Such
 * edges (the bars of a table frame that share an edge, a spike of no width, a path drawn twice under evenodd) may border
 * nothing, so the polygons of that shape are first joined into the polygons that it fills, by its rule, with the polygon clipper
 * (`joinedPolygons`, policy 475), and the region is the edges of the join; a polygon whose points are all on one line fills
 * nothing and adds nothing to any count, so it is left out.
 *
 * The limits are this reader's own (neither reference has any): MAX_ACTIVE_CLIPS clips under one element, MAX_CLIP_EDGES edges
 * in one clip, MAX_CLIP_WORK edge tests in a document, on top of the document's vertex budget, which the clip shapes are
 * charged to once per clip. A point or a segment is tested against the edges of a shape that share its y (`EdgeIndex`, policy 475),
 * and the edges it meets are charged before they are tested, so a table frame of hundreds of edges costs a few for each vertex. A clip that cannot be measured exactly (a bounding-box unit, a clip on the clip, text, a picture or
 * a group as its shape) stays refused.
 */

/** How far outside a clip what it hides may lie before it is cut: one point for the centre lines of a DXF (policy 79), none for the metafile encoders, which paint what they draw. */
export const CLIP_TOLERANCE_PIXELS: Readonly<Record<SvgPenMode, number>> = { 'centre-line': PAGE_CLIP_TOLERANCE_PIXELS, metafile: 0 };

export const MAX_ACTIVE_CLIPS = 8;
export const MAX_CLIP_EDGES = 1024;
/** 3.5 times the most any real page needed (policy 79 gives the measurement); a hostile page that spends all of it costs well under a second. */
export const MAX_CLIP_WORK = 1 << 23;
/**
 * The largest coordinate of a clip or of what is drawn under it, in device pixels. The largest page a PDF reader accepts is
 * 14,400 points a side (ISO 32000-1 Annex C.2, `MAX_PAGE_POINTS`), 19,200 pixels; this is 50,000 times that, and keeps the
 * squared distances below 1e19, where a coordinate past 1e154 would overflow them to Infinity and their difference to NaN.
 */
export const MAX_CLIP_COORDINATE = 1e9;

interface Point {
  x: number;
  y: number;
}

/** The path commands that draw a curve: arcs, cubic and quadratic Béziers, smooth or not. */
const CURVE_COMMAND_PATTERN = /[AaCcQqSsTt]/;
const hasRadius = (attrs: ReadonlyMap<string, string>): boolean => ['rx', 'ry'].some((name) => attrs.has(name) && Number.parseFloat(attrs.get(name) ?? '') !== 0);

/**
 * The elements whose fill is a clip shape this reader measures, each with whether an element draws straight edges only. A curve
 * is the polygon the path reader flattens it to, off the curve by up to its 0.25 user units (its Bézier test stops at 8 halvings
 * and reads the distance to the chord's line, arcs take steps of a sixteenth of a turn, circles 36 sides), times the scale of the
 * clipped element: the drawing under the clip is flattened the same way, so the clip is cut at the polygon and not at the curve,
 * as the flattened shapes themselves are written. The edges of a flattened curve are never exact, so such a region is cut by
 * the general route (a coincident edge of the drawing is within the rounding of the cut, `GRID_UNITS_PER_PIXEL`). `text`,
 * `use` and groups are not shapes this reader flattens.
 */
const CLIP_SHAPE_IS_STRAIGHT: ReadonlyMap<string, (attrs: ReadonlyMap<string, string>) => boolean> = new Map([
  ['path', (attrs) => !CURVE_COMMAND_PATTERN.test(attrs.get('d') ?? '')],
  ['rect', (attrs) => !hasRadius(attrs)],
  ['polygon', () => true],
  ['circle', () => false],
  ['ellipse', () => false],
]);
const CLIP_URL_PATTERN = /^url\(\s*#([^)\s"']+)\s*\)$/;
const MAX_REPORTED_DECIMALS = 2;
/** How far outside the region the middle of a piece of a line may lie and still be kept: the rounding of the polygon cut, a thousandth of a pixel. */
const CUT_SNAP_PIXELS = 1 / GRID_UNITS_PER_PIXEL;
const FULL_TURN = 2 * Math.PI;
const TURN_EPSILON = 1e-6;

type FillRule = 'nonzero' | 'evenodd';

/** What the reader gives this module: the element index, the flattened outline of a shape and the style of an element. */
export interface ClipReader {
  ids: ReadonlyMap<string, ClipNode>;
  /** The user-space subpaths of a shape, charged to the document's vertex budget; null for a shape with no geometry. */
  outlineOf: (shape: ClipNode) => Point[][] | null;
  /** The declared properties of an element (attributes, `style` and stylesheet), `clip-rule`, `display` and `visibility` among them. */
  declaredOf: (node: ClipNode) => ReadonlyMap<string, string>;
  /** The element an element is a child of; undefined for the root. */
  parentOf: (node: ClipNode) => ClipNode | undefined;
  transformOf: (value: string) => AffineMatrix;
}

/** The two inherited properties a clip shape is read by, as computed for one element. */
interface InheritedClipStyle {
  rule: FillRule;
  hidden: boolean;
}

const INITIAL_CLIP_STYLE: InheritedClipStyle = { rule: 'nonzero', hidden: false };
/** The keywords of `clip-rule` and `visibility`; `inherit` and any other value are not among them, so the parent's value holds. */
const CLIP_RULE_KEYWORDS: ReadonlyMap<string, FillRule> = new Map([
  ['nonzero', 'nonzero'],
  ['evenodd', 'evenodd'],
]);
const VISIBILITY_HIDES: ReadonlyMap<string, boolean> = new Map([
  ['visible', false],
  ['hidden', true],
  ['collapse', true],
]);

/** Counts the edge tests of a document and fails as soon as the cap is crossed. */
export class ClipWork {
  private used = 0;

  constructor(private readonly limit: number = MAX_CLIP_WORK) {}

  /** How many more edge tests the document may make. */
  get remaining(): number {
    return Math.max(0, this.limit - this.used);
  }

  charge(count: number): void {
    this.used += count;
    if (this.used > this.limit) {
      throw new CadGeometryUnavailableError(`SVG clip-path work exceeds ${this.limit} edge tests; the clips are too complex to measure.`);
    }
  }
}

/** The shapes of a clip as closed polygons in the user space of the clipped element, and the number of their points. */
interface ClipDefinition {
  shapes: { rule: FillRule; polygons: Point[][]; curved: boolean; joined: boolean }[];
  pointCount: number;
}

/** One shape in device space: the edges as `ax, ay, bx, by` runs, and their index by extent in y. */
interface DeviceShape {
  rule: FillRule;
  edges: Float64Array;
  index: EdgeIndex;
}

/** A convex polygon in device space, its vertices in order without a repeated first one, and the sign of its area. */
export interface ConvexRegion {
  vertices: readonly Point[];
  orientation: number;
}

export interface ClipRegion {
  shapes: DeviceShape[];
  edgeCount: number;
  /** Whether the region is one convex polygon, flattened from a curve or not. A segment with both ends inside a convex region is inside, so only the vertices are measured. */
  isConvex: boolean;
  /** The region when it is one convex polygon with straight edges, else null: such a region is cut by the two textbook algorithms. */
  convex: ConvexRegion | null;
  /** The polygons of each shape in device space, for the polygon clipper. */
  outlines: RegionShape[];
  /** The shapes joined by the polygon clipper, made when the first area is cut at the region or measured against its holes. */
  polygons?: PolygonRegion;
  /** One vertex of each hole of `polygons`. */
  holes?: Point[];
}

/** A polygon whose points are all on one line, which adds nothing to the winding count of any point off that line. */
function fillsNothing(polygon: readonly Point[]): boolean {
  if (polygon.length < 3) return true;
  const [a, b] = polygon;
  return polygon.every((p) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x) === 0);
}

/** The edges of closed polygons as `ax, ay, bx, by` runs. */
function edgeRuns(polygons: readonly (readonly Point[])[]): Float64Array {
  const edges = new Float64Array(polygons.reduce((total, polygon) => total + polygon.length, 0) * 4);
  let at = 0;
  for (const polygon of polygons) {
    polygon.forEach((a, i) => {
      const b = polygon[(i + 1) % polygon.length];
      edges.set([a.x, a.y, b.x, b.y], at);
      at += 4;
    });
  }
  return edges;
}

/** Whether the edges at runs `i` and `j` are on one line and share a piece of it longer than a point. */
function overlap(edges: Float64Array, i: number, j: number): boolean {
  const [ax, ay, dx, dy] = [edges[i], edges[i + 1], edges[i + 2] - edges[i], edges[i + 3] - edges[i + 1]];
  const cross = (x: number, y: number): number => dx * (y - ay) - dy * (x - ax);
  if (cross(edges[j], edges[j + 1]) !== 0 || cross(edges[j + 2], edges[j + 3]) !== 0) return false;
  const along = (x: number, y: number): number => (x - ax) * dx + (y - ay) * dy;
  const [s, t] = [along(edges[j], edges[j + 1]), along(edges[j + 2], edges[j + 3])];
  return Math.min(Math.max(s, t), dx * dx + dy * dy) > Math.max(Math.min(s, t), 0);
}

/**
 * Whether two edges of the polygons of one shape lie on one another. Edges on one line overlap their extents on both axes, so
 * the edges are sorted by their left end and each is tested only against those that start before it ends; every such pair is
 * charged to the work, which is the pairs of a hostile clip (all of the edges across one another) and a few for a real one.
 */
function hasOverlappingEdges(polygons: readonly (readonly Point[])[], work: ClipWork): boolean {
  const edges = edgeRuns(polygons);
  const count = edges.length / 4;
  const left = (run: number): number => Math.min(edges[run], edges[run + 2]);
  const order = Array.from({ length: count }, (_, i) => i * 4).sort((a, b) => left(a) - left(b));
  work.charge(count * Math.ceil(Math.log2(count + 1)));
  for (let k = 0; k < count; k++) {
    const i = order[k];
    const right = Math.max(edges[i], edges[i + 2]);
    let next = k + 1;
    while (next < count && left(order[next]) <= right) next++;
    work.charge(next - k - 1);
    for (let m = k + 1; m < next; m++) if (overlap(edges, i, order[m])) return true;
  }
  return false;
}

/** A polygon without its closing repeat of the first point and without consecutive equal points. */
function simplePolygon(points: readonly Point[]): Point[] {
  const kept = points.filter((p, i) => i === 0 || p.x !== points[i - 1].x || p.y !== points[i - 1].y);
  while (kept.length > 1 && kept[0].x === kept[kept.length - 1].x && kept[0].y === kept[kept.length - 1].y) kept.pop();
  return kept;
}

/** Convex and simple: the turns all go one way and add up to one full turn (a star turns the same way twice round). */
function isConvexPolygon(polygon: readonly Point[]): boolean {
  if (polygon.length < 3) return false;
  let direction = 0;
  let turning = 0;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const c = polygon[(i + 2) % polygon.length];
    const [abx, aby, bcx, bcy] = [b.x - a.x, b.y - a.y, c.x - b.x, c.y - b.y];
    const cross = abx * bcy - aby * bcx;
    if (cross !== 0) {
      if (direction !== 0 && Math.sign(cross) !== direction) return false;
      direction = Math.sign(cross);
    }
    turning += Math.atan2(cross, abx * bcx + aby * bcy);
  }
  return Math.abs(Math.abs(turning) - FULL_TURN) < TURN_EPSILON;
}

function pointOnPage(p: Point): Point {
  if (!(Math.abs(p.x) <= MAX_CLIP_COORDINATE && Math.abs(p.y) <= MAX_CLIP_COORDINATE)) {
    throw new CadGeometryUnavailableError(`SVG clip-path measures a coordinate that is not a finite number within ${MAX_CLIP_COORDINATE} device pixels.`);
  }
  return p;
}

const transformPoint = (m: AffineMatrix, p: Point): Point => pointOnPage({ x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] });

function multiply(m1: AffineMatrix, m2: AffineMatrix): AffineMatrix {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

/** Twice the signed area of a polygon (the shoelace formula). */
function twiceSignedArea(polygon: readonly Point[]): number {
  return polygon.reduce((total, a, i) => {
    const b = polygon[(i + 1) % polygon.length];
    return total + a.x * b.y - b.x * a.y;
  }, 0);
}

/**
 * The device-space region of a clip under `ctm`; a polygon that a singular `ctm` puts on one line fills nothing and is left out.
 * A shape with edges on one another is joined into the polygons it fills, and the work of the polygon clipper is charged first.
 */
function deviceRegion(definition: ClipDefinition, ctm: AffineMatrix, work: ClipWork): ClipRegion {
  const shapes: DeviceShape[] = [];
  const outlines: RegionShape[] = [];
  const devicePolygons: Point[][] = [];
  for (const shape of definition.shapes) {
    const placed = shape.polygons.map((polygon) => simplePolygon(polygon.map((p) => transformPoint(ctm, p)))).filter((polygon) => !fillsNothing(polygon));
    if (shape.joined) work.charge(engineWork({ paths: [], edgeCount: 0 }, placed));
    const [rule, polygons] = shape.joined ? (['nonzero', joinedPolygons({ rule: shape.rule, polygons: placed })] as const) : ([shape.rule, placed] as const);
    if (polygons.length > 0) {
      const edges = edgeRuns(polygons);
      work.charge(EdgeIndex.buildCost(edges.length / 4));
      shapes.push({ rule, edges, index: new EdgeIndex(edges) });
    }
    outlines.push({ rule, polygons });
    devicePolygons.push(...polygons);
  }
  const [only] = definition.shapes;
  const isConvex = shapes.length === 1 && definition.shapes.length === 1 && !only.joined && only.polygons.length === 1 && isConvexPolygon(simplePolygon(only.polygons[0]));
  const convex = isConvex && !only.curved ? { vertices: devicePolygons[0], orientation: Math.sign(twiceSignedArea(devicePolygons[0])) } : null;
  return { shapes, edgeCount: shapes.reduce((total, shape) => total + shape.edges.length / 4, 0), isConvex, convex, outlines };
}

/**
 * Zero for a point inside the region, otherwise its distance to the region when that is at most `cap`, and a value above `cap`
 * (Infinity when no edge is near) when it is not. One pass over the edges of a shape gives both the winding count of cairo's
 * `_cairo_in_fill_add_edge` and the nearest edge. Only the edges whose extent in y meets `[y - cap, y + cap]` are passed: the
 * edges that count in the winding of the point span `y`, and an edge within `cap` of the point reaches into that band, so neither
 * is missed, and the others are farther than `cap`.
 */
function distanceOutside(region: ClipRegion, x: number, y: number, cap: number, work: ClipWork): number {
  let nearest = Infinity;
  for (const { rule, edges, index } of region.shapes) {
    const count = index.collect(y - cap, y + cap, work);
    let winding = 0;
    let shapeNearest = Infinity;
    for (let k = 0; k < count; k++) {
      const i = index.found[k];
      const [ax, ay, bx, by] = [edges[i], edges[i + 1], edges[i + 2], edges[i + 3]];
      const [dx, dy] = [bx - ax, by - ay];
      const lengthSquared = dx * dx + dy * dy;
      const along = lengthSquared === 0 ? 0 : Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / lengthSquared));
      const [ex, ey] = [ax + along * dx - x, ay + along * dy - y];
      shapeNearest = Math.min(shapeNearest, ex * ex + ey * ey);
      if (ay === by) continue;
      const [lowY, highY, lowX, highX, direction] = ay < by ? [ay, by, ax, bx, 1] : [by, ay, bx, ax, -1];
      if (highY <= y || lowY > y) continue;
      if (lowX + ((y - lowY) * (highX - lowX)) / (highY - lowY) < x) winding += direction;
    }
    if (shapeNearest === 0 || (rule === 'evenodd' ? (winding & 1) !== 0 : winding !== 0)) return 0;
    nearest = Math.min(nearest, shapeNearest);
  }
  return Math.sqrt(nearest);
}

/** Where a segment from `p` to `q` crosses an edge of the region, as parameters strictly between 0 and 1, in order. */
function crossings(region: ClipRegion, p: Point, q: Point, work: ClipWork): number[] {
  const [rx, ry] = [q.x - p.x, q.y - p.y];
  const found: number[] = [];
  for (const { edges, index } of region.shapes) {
    const count = index.collect(Math.min(p.y, q.y), Math.max(p.y, q.y), work);
    for (let k = 0; k < count; k++) {
      const i = index.found[k];
      const [sx, sy] = [edges[i + 2] - edges[i], edges[i + 3] - edges[i + 1]];
      const denominator = rx * sy - ry * sx;
      if (denominator === 0) continue;
      const [px, py] = [edges[i] - p.x, edges[i + 1] - p.y];
      const t = (px * sy - py * sx) / denominator;
      const u = (px * ry - py * rx) / denominator;
      if (t > 0 && t < 1 && u >= 0 && u <= 1) found.push(t);
    }
  }
  return found.sort((a, b) => a - b);
}

/** How far outside a point may lie before the measure stops (`tolerance`), and how far `distanceOutside` measures it exactly (`cap`): the same, or infinite when the farthest point is wanted. */
interface DistanceBounds {
  tolerance: number;
  cap: number;
}

/** A piece of a segment between parameters `a` and `b`, with the distances outside the region of its two ends. */
type Piece = [a: number, distanceA: number, b: number, distanceB: number];

/**
 * The most a piece of the segment from `p` to `q` that crosses no edge of the region is outside it, or the first distance past
 * `tolerance`. No edge crosses the piece, so it is inside or outside as a whole, and its middle says which. The distance to
 * a region changes by at most the distance moved, so on a piece of length L with ends at d0 and d1 no point is farther than
 * (d0 + d1 + L) / 2; a piece is halved, each middle measured (its edges charged to the work), until that bound is within the tolerance.
 */
function farthestOnPiece(region: ClipRegion, p: Point, q: Point, piece: Piece, { tolerance, cap }: DistanceBounds, work: ClipWork): number {
  const length = Math.hypot(q.x - p.x, q.y - p.y);
  const pending: Piece[] = [piece];
  let farthest = 0;
  while (pending.length > 0) {
    const [a, distanceA, b, distanceB] = pending.pop() as Piece;
    if ((distanceA + distanceB + (b - a) * length) / 2 <= tolerance) continue;
    const middle = (a + b) / 2;
    const distance = distanceOutside(region, p.x + middle * (q.x - p.x), p.y + middle * (q.y - p.y), cap, work);
    farthest = Math.max(farthest, distance);
    if (distance === 0) continue;
    if (!(distance <= tolerance)) return farthest;
    pending.push([a, distanceA, middle, distance], [middle, distance, b, distanceB]);
  }
  return farthest;
}

/**
 * Whether any point of `subpaths` is outside the region by more than `tolerance`, measured on its vertices and, against a
 * region that is not one convex polygon, on each piece of a segment between its crossings of the region's edges. Returns the
 * first distance found past the tolerance, which is not the farthest and is exact only when `exact` is set (then no distance is
 * capped and the farthest of all is returned), else the largest distance within the tolerance. Against a convex region the
 * distance along a segment is convex, so the vertices hold its largest value. A crossing is on an edge, and every edge borders
 * the region (`deviceRegion`), so a crossing is at distance 0.
 */
function farthestOutside(region: ClipRegion, subpaths: readonly (readonly Point[])[], tolerance: number, work: ClipWork, exact = false): number {
  const cap = exact ? Infinity : tolerance;
  let farthest = 0;
  for (const subpath of subpaths) {
    let previous = 0;
    for (let i = 0; i < subpath.length; i++) {
      pointOnPage(subpath[i]);
      const distance = distanceOutside(region, subpath[i].x, subpath[i].y, cap, work);
      farthest = Math.max(farthest, distance);
      if (!exact && !(distance <= tolerance)) return farthest;
      if (!region.isConvex && i > 0) {
        const [p, q] = [subpath[i - 1], subpath[i]];
        const cuts = [0, ...crossings(region, p, q, work), 1];
        for (let k = 1; k < cuts.length; k++) {
          const piece: Piece = [cuts[k - 1], k === 1 ? previous : 0, cuts[k], k === cuts.length - 1 ? distance : 0];
          farthest = Math.max(farthest, farthestOnPiece(region, p, q, piece, { tolerance, cap }, work));
          if (!exact && !(farthest <= tolerance)) return farthest;
        }
      }
      previous = distance;
    }
  }
  return farthest;
}

/** How far inside the line of the region's edge from `a` to `b` a point is: at or above zero on the inner side. */
function inside(region: ConvexRegion, a: Point, b: Point, p: Point): number {
  return region.orientation * ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x));
}

/** Whether the point is inside the filled area of the subpaths by the fill rule: the winding count of the edges to its left, as the clip region counts. */
function insideFill(subpaths: readonly (readonly Point[])[], rule: FillRule, x: number, y: number): boolean {
  let winding = 0;
  for (const subpath of subpaths) {
    for (let i = 0; i < subpath.length; i++) {
      const [a, b] = [subpath[i], subpath[(i + 1) % subpath.length]];
      if (a.y === b.y || (a.y <= y) === (b.y <= y)) continue;
      if (a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y) < x) winding += b.y > a.y ? 1 : -1;
    }
  }
  return rule === 'evenodd' ? (winding & 1) !== 0 : winding !== 0;
}

const pointAt = (p: Point, q: Point, t: number): Point => ({ x: p.x + t * (q.x - p.x), y: p.y + t * (q.y - p.y) });

/** The parameters between which the segment from `p` to `q` is inside the region (Cyrus and Beck), or null when no piece of it longer than a point is. */
function insideSpan(region: ConvexRegion, p: Point, q: Point): [number, number] | null {
  const { vertices } = region;
  let [entering, leaving] = [0, 1];
  for (let i = 0; i < vertices.length; i++) {
    const [a, b] = [vertices[i], vertices[(i + 1) % vertices.length]];
    const start = inside(region, a, b, p);
    const change = inside(region, a, b, q) - start;
    if (change === 0) {
      if (start < 0) return null;
    } else if (change > 0) {
      entering = Math.max(entering, -start / change);
    } else {
      leaving = Math.min(leaving, -start / change);
    }
    if (entering >= leaving) return null;
  }
  return [entering, leaving];
}

/** A closed polyline (first point repeated last, to the rounding of a flattened curve) that is cut keeps its pieces through the first point joined: the one that ends at the start continues into the one that begins there. */
function joinThroughStart(pieces: Point[][], line: readonly Point[], cut: boolean): Point[][] {
  const closed = line.length > 2 && Math.abs(line[0].x - line[line.length - 1].x) <= CUT_SNAP_PIXELS && Math.abs(line[0].y - line[line.length - 1].y) <= CUT_SNAP_PIXELS;
  const [first, last] = [pieces[0], pieces[pieces.length - 1]];
  if (closed && cut && pieces.length > 1 && first[0] === line[0] && last[last.length - 1] === line[line.length - 1]) {
    pieces[0] = [...last, ...first.slice(1)];
    pieces.pop();
  }
  return pieces;
}

/** The pieces of a polyline inside the region. */
function cutLines(region: ConvexRegion, line: readonly Point[]): Point[][] {
  const pieces: Point[][] = [];
  let open: Point[] | null = null;
  let cut = false;
  for (let i = 1; i < line.length; i++) {
    const [p, q] = [line[i - 1], line[i]];
    const span = insideSpan(region, p, q);
    if (span === null) {
      [open, cut] = [null, true];
      continue;
    }
    if (open === null || span[0] > 0) {
      open = [span[0] > 0 ? pointAt(p, q, span[0]) : p];
      pieces.push(open);
    }
    open.push(span[1] < 1 ? pointAt(p, q, span[1]) : q);
    if (span[0] > 0 || span[1] < 1) cut = true;
    if (span[1] < 1) open = null;
  }
  return joinThroughStart(pieces, line, cut);
}

/**
 * The pieces of a polyline inside any region: each segment is split where it crosses an edge, and a piece is kept when its
 * middle is inside, a point on an edge or within the rounding of the polygon cut being inside, so a line along the edge of its
 * clip stays whole. Each segment is charged the edges that share its y for its crossings and each piece those that share the y of its middle. The structure is that of
 * `ConcaveClippingPolygon2d.clip_line` of ezdxf (mozman/ezdxf, `src/ezdxf/math/clipping.py`, MIT): the crossings of the segment with
 * the edges in order, and a test of the middle of a piece that may lie on an edge, where collinear counts as inside. No code is copied.
 */
function cutLinesAtRegion(region: ClipRegion, line: readonly Point[], work: ClipWork): Point[][] {
  const pieces: Point[][] = [];
  let open: Point[] | null = null;
  let cut = false;
  for (let i = 1; i < line.length; i++) {
    const [p, q] = [line[i - 1], line[i]];
    const bounds = [0, ...crossings(region, p, q, work), 1];
    const length = Math.hypot(q.x - p.x, q.y - p.y);
    for (let k = 1; k < bounds.length; k++) {
      const [a, b] = [bounds[k - 1], bounds[k]];
      // A piece within the rounding is a crossing at a corner of the region counted twice, not a piece.
      if ((b - a) * length <= CUT_SNAP_PIXELS) continue;
      const middle = pointAt(p, q, (a + b) / 2);
      if (distanceOutside(region, middle.x, middle.y, CUT_SNAP_PIXELS, work) > CUT_SNAP_PIXELS) {
        [open, cut] = [null, true];
        continue;
      }
      if (open === null) {
        open = [a === 0 ? p : pointAt(p, q, a)];
        pieces.push(open);
      }
      open.push(b === 1 ? q : pointAt(p, q, b));
    }
  }
  return joinThroughStart(pieces, line, cut);
}

/** The part of a ring (closed implicitly) inside the region, closed by its first point repeated, or nothing (Sutherland and Hodgman). */
function cutArea(region: ConvexRegion, ring: readonly Point[]): Point[] {
  let kept = simplePolygon(ring);
  const { vertices } = region;
  for (let i = 0; i < vertices.length && kept.length > 0; i++) {
    const [a, b] = [vertices[i], vertices[(i + 1) % vertices.length]];
    const input = kept;
    kept = [];
    input.forEach((current, k) => {
      const previous = input[(k + input.length - 1) % input.length];
      const [here, before] = [inside(region, a, b, current), inside(region, a, b, previous)];
      if ((here >= 0) !== (before >= 0)) kept.push(pointAt(previous, current, before / (before - here)));
      if (here >= 0) kept.push(current);
    });
  }
  return kept.length >= 3 ? [...kept, kept[0]] : [];
}

/** What a cut keeps of a shape: the pieces of its lines inside the region, or the part of its filled area inside it. */
export type ClipCut = 'lines' | 'area';

/** What `cutElement` reads of an element: its device-space subpaths and whether it paints a fill and a stroke. */
interface CutElement {
  subpaths: Point[][];
  fillRule: FillRule;
  fillable: boolean;
  fill: unknown;
  stroke: unknown;
}

function formatPixels(value: number): string {
  return String(Number(value.toFixed(MAX_REPORTED_DECIMALS)));
}

/** The refusal of a clip: the same words as for any clip the reader cannot drop, and why this one is not. */
function clipRefusal(value: string, reason: string): UnsupportedOptionError {
  return new UnsupportedOptionError(`SVG clip-path "${excerpt(value)}" is not supported: ${reason}.`);
}

interface ActiveClip {
  value: string;
  id: string;
  ctm: AffineMatrix;
  /** Read when a shape is first measured against the clip: a clip with nothing drawn under it (a group of pictures a DXF leaves out) hides nothing, whatever its shape. */
  region?: ClipRegion;
}

/**
 * The clips an element is drawn under, innermost last. `enter` opens a clip when its element starts, `assertWithin` measures
 * each shape drawn under it, `leave` closes it. A clip is read once per id however many elements refer to it; its region is
 * placed under each referring element's matrix.
 */
export class ActiveClips {
  private readonly stack: ActiveClip[] = [];
  private readonly definitions = new Map<string, ClipDefinition>();
  private readonly inherited = new Map<ClipNode, InheritedClipStyle>();

  private readonly tolerance: number;
  /** Whether the writer paints filled areas, which a clip with a hole hides inside the outline of the area (a DXF paints lines only). */
  private readonly paintsAreas: boolean;

  constructor(
    private readonly reader: ClipReader,
    pens: SvgPenMode,
    private readonly work: ClipWork = new ClipWork()
  ) {
    this.tolerance = CLIP_TOLERANCE_PIXELS[pens];
    this.paintsAreas = pens === 'metafile';
  }

  /** Opens the clip named by a `clip-path` value for an element drawn under `ctm`; refuses a clip it cannot measure. */
  enter(value: string, ctm: AffineMatrix): true {
    const id = CLIP_URL_PATTERN.exec(value)?.[1];
    if (id === undefined) throw clipRefusal(value, 'it is not a reference to a <clipPath>');
    if (this.stack.length >= MAX_ACTIVE_CLIPS) throw clipRefusal(value, `clips are nested more than ${MAX_ACTIVE_CLIPS} deep`);
    this.stack.push({ value, id, ctm });
    return true;
  }

  leave(): void {
    this.stack.pop();
  }

  /**
   * Refuses a shape that cannot be cut (the box of a bitmap-font character) when it reaches past a clip it is drawn under: by
   * more than the tolerance under one clip, by anything under more than one. A point a little outside each of two clips can
   * be far outside their intersection, which can even be empty, and the intersection is not measured, so under nested clips
   * the shape must be inside each.
   */
  assertWithin(subpaths: readonly (readonly Point[])[]): void {
    const [first] = this.reaching(subpaths);
    if (first) throw clipRefusal(first.value, this.reach(farthestOutside(first.region, subpaths, this.toleranceUnderClips(), this.work, true), this.stack.length > 1));
  }

  /**
   * The regions of the clips that hide more than the tolerance of a shape, outermost first (none when the shape is drawn as
   * it is). Under nested clips the tolerance is none, as for `assertWithin`, and each clip that hides anything cuts, so the
   * shape is cut to their intersection. A shape painted as a filled area (`filledBy`, the rule of its fill; a DXF paints none)
   * is hidden by a clip whose outline it never reaches past when it covers a hole of the clip.
   */
  hiding(subpaths: readonly (readonly Point[])[], filledBy: FillRule | null = null): readonly ClipRegion[] {
    return this.reaching(subpaths, filledBy).map(({ region }) => region);
  }

  /**
   * The shape cut by the regions `hiding` gave. A convex region is charged as the vertices of the shape times its edges, a line
   * at any other region as its segments are cut, a filled area at one by the work of the polygon clipper (`engineWork`).
   * `rule` fills the polygons of an area.
   */
  cut(regions: readonly ClipRegion[], subpaths: readonly (readonly Point[])[], kind: ClipCut, rule: FillRule): Point[][] {
    return regions.reduce<Point[][]>((pieces, region) => {
      if (region.convex === null) return kind === 'lines' ? pieces.flatMap((line) => cutLinesAtRegion(region, line, this.work)) : this.cutAreaAtRegion(region, pieces, rule);
      const { convex } = region;
      this.work.charge(pieces.reduce((total, piece) => total + piece.length, 0) * convex.vertices.length);
      return kind === 'lines' ? pieces.flatMap((line) => cutLines(convex, line)) : pieces.map((ring) => cutArea(convex, ring)).filter((ring) => ring.length > 0);
    }, subpaths.map((subpath) => [...subpath]));
  }

  private cutAreaAtRegion(region: ClipRegion, rings: Point[][], rule: FillRule): Point[][] {
    region.polygons ??= polygonRegion(region.outlines);
    this.work.charge(engineWork(region.polygons, rings));
    return cutAreasAtRegion(region.polygons, rings, rule);
  }

  /**
   * An element cut at the regions that hide part of it. A DXF writes every path as its line, so each path is cut as lines; a
   * metafile paints the fill and the stroke, so the fill is cut as an area and the stroke as lines, one element each where the
   * shape has both. The vertices the cut adds are charged to `vertices`, the document's budget.
   */
  cutElement<T extends CutElement>(element: T, regions: readonly ClipRegion[], pens: SvgPenMode, vertices: { charge: (count: number) => void }): T[] {
    const lines = (): Point[][] => this.cut(regions, element.subpaths, 'lines', element.fillRule);
    const pieces: T[] =
      pens === 'centre-line'
        ? [{ ...element, subpaths: lines() }]
        : [
            ...(element.fillable && element.fill !== null ? [{ ...element, stroke: null, subpaths: this.cut(regions, element.subpaths, 'area', element.fillRule) }] : []),
            ...(element.stroke !== null ? [{ ...element, fill: null, subpaths: lines() }] : []),
          ];
    const drawn = pieces.filter((piece) => piece.subpaths.length > 0);
    const vertexCount = (subpaths: readonly (readonly Point[])[]): number => subpaths.reduce((total, subpath) => total + subpath.length, 0);
    vertices.charge(Math.max(0, drawn.reduce((total, piece) => total + vertexCount(piece.subpaths), 0) - vertexCount(element.subpaths)));
    return drawn;
  }

  /** None under nested clips, where a point a little outside each can be far outside their intersection. */
  private toleranceUnderClips(): number {
    return this.stack.length > 1 ? 0 : this.tolerance;
  }

  private reaching(subpaths: readonly (readonly Point[])[], filledBy: FillRule | null = null): (ActiveClip & { region: ClipRegion; farthest: number })[] {
    const tolerance = this.toleranceUnderClips();
    return this.stack
      .map((clip) => {
        const region = this.regionOf(clip);
        const farthest = farthestOutside(region, subpaths, tolerance, this.work);
        return { ...clip, region, farthest: farthest <= tolerance && this.coversHole(region, subpaths, filledBy) ? Infinity : farthest };
      })
      .filter(({ farthest }) => !(farthest <= tolerance));
  }

  /** Whether the filled area of the subpaths encloses a hole of the region, the outline of the area being inside the region. */
  private coversHole(region: ClipRegion, subpaths: readonly (readonly Point[])[], filledBy: FillRule | null): boolean {
    if (filledBy === null || !this.paintsAreas || region.isConvex) return false;
    region.polygons ??= polygonRegion(region.outlines);
    region.holes ??= holeVertices(region.polygons);
    this.work.charge(region.holes.length * subpaths.reduce((total, subpath) => total + subpath.length, 0));
    return region.holes.some((hole) => insideFill(subpaths, filledBy, hole.x, hole.y));
  }

  private regionOf(clip: ActiveClip): ClipRegion {
    if (clip.region === undefined) {
      const definition = this.definitionOf(clip.id, clip.value);
      this.work.charge(definition.pointCount);
      clip.region = deviceRegion(definition, clip.ctm, this.work);
      if (clip.region.edgeCount > MAX_CLIP_EDGES) throw clipRefusal(clip.value, `it has more than ${MAX_CLIP_EDGES} edges`);
    }
    return clip.region;
  }

  private reach(farthest: number, nested: boolean): string {
    if (!Number.isFinite(farthest)) return 'it hides everything under it';
    const past = `a drawn path reaches ${formatPixels(farthest)} pixels past it`;
    if (nested) return `${past}, and a path under more than one clip must be inside each of them`;
    return this.tolerance > 0 ? `${past}, more than the ${formatPixels(this.tolerance)} pixels (one point) a clip may hide` : past;
  }

  private definitionOf(id: string, value: string): ClipDefinition {
    const known = this.definitions.get(id);
    if (known !== undefined) return known;
    const definition = this.readDefinition(id, value);
    this.definitions.set(id, definition);
    return definition;
  }

  private readDefinition(id: string, value: string): ClipDefinition {
    const { ids, declaredOf, outlineOf, transformOf } = this.reader;
    const clip = ids.get(id);
    if (clip === undefined) throw clipRefusal(value, `no element has the id "${excerpt(id)}"`);
    if (clip.name !== 'clipPath') throw clipRefusal(value, `#${excerpt(id)} is not a <clipPath>`);
    const hasClipOfItsOwn = (node: ClipNode, declared: ReadonlyMap<string, string>): boolean => node.attrs.has('clip-path') || declared.has('clip-path');
    const clipDeclared = declaredOf(clip);
    if (hasClipOfItsOwn(clip, clipDeclared)) throw clipRefusal(value, 'the <clipPath> has a clip-path of its own');
    const units = clip.attrs.get('clipPathUnits');
    if (units !== undefined && units.trim() !== 'userSpaceOnUse') throw clipRefusal(value, `clipPathUnits="${excerpt(units)}" is relative to the box of the clipped element, which is not exact on flattened geometry (only userSpaceOnUse is measured)`);
    const clipTransform = transformOf(clip.attrs.get('transform') ?? '');
    const shapes: ClipDefinition['shapes'] = [];
    let edges = 0;
    for (const shape of clip.children) {
      const isStraight = CLIP_SHAPE_IS_STRAIGHT.get(shape.name);
      if (isStraight === undefined) throw clipRefusal(value, `it holds <${excerpt(shape.name)}>, which is not a shape this reader measures`);
      const declared = declaredOf(shape);
      if (hasClipOfItsOwn(shape, declared)) throw clipRefusal(value, 'a shape of the <clipPath> has a clip-path of its own');
      const style = this.inheritedOf(shape);
      if (declared.get('display') === 'none' || style.hidden) continue;
      const outline = outlineOf(shape);
      if (outline === null) continue;
      const toClipSpace = multiply(clipTransform, transformOf(shape.attrs.get('transform') ?? ''));
      const polygons = outline.map((subpath) => simplePolygon(subpath.map((p) => transformPoint(toClipSpace, p)))).filter((polygon) => !fillsNothing(polygon));
      edges += polygons.reduce((total, polygon) => total + polygon.length, 0);
      if (edges > MAX_CLIP_EDGES) throw clipRefusal(value, `it has more than ${MAX_CLIP_EDGES} edges`);
      shapes.push({ rule: style.rule, polygons, curved: !isStraight(shape.attrs), joined: hasOverlappingEdges(polygons, this.work) });
    }
    return { shapes, pointCount: edges };
  }

  /**
   * `clip-rule` and `visibility` of an element: its own keyword, else its parent's value, else the initial one. Both are
   * inherited properties, and a clip shape inherits from the ancestors of its `<clipPath>`, not from the element the clip is on
   * (SVG 1.1 section 14.3.5). Each element is computed once, so a deep tree costs one pass.
   */
  private inheritedOf(node: ClipNode): InheritedClipStyle {
    const known = this.inherited.get(node);
    if (known !== undefined) return known;
    const parent = this.reader.parentOf(node);
    const base = parent === undefined ? INITIAL_CLIP_STYLE : this.inheritedOf(parent);
    const declared = this.reader.declaredOf(node);
    const keyword = (name: string): string => declared.get(name)?.trim().toLowerCase() ?? '';
    const style = { rule: CLIP_RULE_KEYWORDS.get(keyword('clip-rule')) ?? base.rule, hidden: VISIBILITY_HIDES.get(keyword('visibility')) ?? base.hidden };
    this.inherited.set(node, style);
    return style;
  }
}
