import { CadGeometryUnavailableError, UnsupportedOptionError } from '../types';
import type { AffineMatrix } from './svg-geometry';
import { resolvePaint, type RgbColor } from './svg-paint';
import { buildRamp, colourAt, compositeRampOver, isOpaqueOver, MAX_STEPS, stepsBetween, zeroOpacityOpaqueSpan, type Ramp, type RampStop, type Steps } from './svg-gradient-ramp';
import { cutByDisc, cutByHalfPlane, cutWithPolygon, discCorners, halfPlaneCorners, newScratch, RING_STRIDE, sidesWithin, type CutResult, type CutScratch, type DiscPolygon, type FlatRing, type SpaceMaps, type WorkCount } from './svg-gradient-cut';
import type { PolygonFillRule } from './svg-clip-polygons';

/**
 * Linear and radial gradients (`<linearGradient>`, `<radialGradient>`, in user space, as Poppler writes them) as the stepped
 * polygons that the office suite's metafile writer draws them as: see `svg-gradient-ramp.ts` for the steps and
 * `svg-gradient-cut.ts` for the cuts. A gradient this reader does not take (a box unit, a spread other than pad, a stop that is not
 * opaque where it is seen, a focal point outside the circle, a shape that needs more work than the page has left) is refused as a
 * paint server, as before, and the writers draw that shape as a picture.
 */

export interface GradientNode {
  name: string;
  attrs: ReadonlyMap<string, string>;
  children: readonly GradientNode[];
}

/** What the reader gives this module: the elements by id and the parser of a transform list. */
export interface GradientReader {
  ids: ReadonlyMap<string, GradientNode>;
  transformOf: (value: string) => AffineMatrix;
}

/** A budget of the document that a gradient is charged to: what is left of it, and a charge that fails past it. */
export interface Budget {
  readonly remaining: number;
  charge(count: number): void;
}

/** What is cut: an element of the reader, which only needs its device rings and its fill. */
export interface SteppedElement {
  subpaths: { x: number; y: number }[][];
  fill: RgbColor | null;
  fillRule: PolygonFillRule;
  stepOf?: SteppedElement;
}

const GRADIENT_URL_PATTERN = /^url\(\s*#([^)\s"']+)\s*\)$/;
const GRADIENT_HREF_PATTERN = /^#([^)\s"']+)$/;
/** Upper bound on gradient `href` / `xlink:href` template hops (SVG 1.1 section 13.2.2) so crafted chains fail closed. */
const MAX_GRADIENT_HREF_DEPTH = 16;
const PLAIN_NUMBER_PATTERN = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;
/** How far a polygon that stands for a circle may lie inside it, in device pixels: the tolerance the path reader flattens curves to. */
const TOLERANCE_PIXELS = 0.25;
const MIN_RING_POINTS = 3;
/** A focal point this close to the circle (as a share of the radius) is on it, where the gradient is not defined. */
const FOCUS_ON_CIRCLE = 1e-9;
const SINGULAR_DETERMINANT = 1e-12;

interface LinearGradient {
  kind: 'linear';
  /** The start of the axis and its vector. */
  x: number;
  y: number;
  vx: number;
  vy: number;
  ramp: Ramp;
  transform: AffineMatrix;
}

interface RadialGradient {
  kind: 'radial';
  cx: number;
  cy: number;
  r: number;
  fx: number;
  fy: number;
  ramp: Ramp;
  transform: AffineMatrix;
}

type Gradient = LinearGradient | RadialGradient;

/** A gradient as an element drawn under a matrix sees it: the map from device to gradient space and how it scales. */
export interface GradientPlacement {
  gradient: Gradient;
  /** The value of `fill`, for the messages. */
  value: string;
  /** Device to gradient space and back. */
  inverse: AffineMatrix;
  toDevice: AffineMatrix;
  /** The longest a unit of gradient space is in device pixels. */
  scale: number;
}

function invert(m: AffineMatrix): AffineMatrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) <= SINGULAR_DETERMINANT * Math.max(1, Math.abs(m[0] * m[3]) + Math.abs(m[1] * m[2]))) return null;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}

function multiply(a: AffineMatrix, b: AffineMatrix): AffineMatrix {
  return [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
}

/** The longest stretch the linear part of a matrix gives a unit vector (its largest singular value). */
function largestStretch(m: AffineMatrix): number {
  const [e, f, g] = [m[0] * m[0] + m[1] * m[1], m[0] * m[2] + m[1] * m[3], m[2] * m[2] + m[3] * m[3]];
  return Math.sqrt((e + g + Math.sqrt((e - g) ** 2 + 4 * f * f)) / 2);
}

function refusal(value: string, reason: string): UnsupportedOptionError {
  return new UnsupportedOptionError(`SVG fill paint server "${value.slice(0, 80)}" is not supported by metafile encoders: ${reason}.`);
}

/** A number attribute written as a plain number (no unit, no percentage), which is what a gradient in user space holds. */
function numberOf(node: GradientNode, name: string, value: string, fallback?: number): number {
  const text = node.attrs.get(name)?.trim();
  if (text === undefined && fallback !== undefined) return fallback;
  if (text === undefined || !PLAIN_NUMBER_PATTERN.test(text)) throw refusal(value, `${name} is not a plain number`);
  return Number(text);
}

function stopOffset(text: string | undefined): number {
  const trimmed = (text ?? '0').trim();
  const percent = trimmed.endsWith('%');
  const number = trimmed.slice(0, percent ? -1 : undefined).trim();
  return PLAIN_NUMBER_PATTERN.test(number) ? Number(number) / (percent ? 100 : 1) : 0;
}

/** A property of a stop, from its `style` or its own attribute. */
function stopProperty(stop: GradientNode, name: string): string | undefined {
  for (const declaration of (stop.attrs.get('style') ?? '').split(';')) {
    const colon = declaration.indexOf(':');
    if (colon > 0 && declaration.slice(0, colon).trim().toLowerCase() === name) return declaration.slice(colon + 1).trim();
  }
  return stop.attrs.get(name);
}

function readStops(node: GradientNode, value: string): RampStop[] {
  const stops = node.children
    .filter((child) => child.name === 'stop')
    .map((stop) => {
      const colour = resolvePaint(stopProperty(stop, 'stop-color') ?? 'black', 'black', 'fill');
      if (colour === null) throw refusal(value, 'a stop has no colour');
      const opacity = Number(stopProperty(stop, 'stop-opacity') ?? 1);
      return { offset: stopOffset(stop.attrs.get('offset')), rgb: [colour.r, colour.g, colour.b] as const, opacity: Number.isFinite(opacity) ? opacity : 1 };
    });
  if (stops.length === 0) throw refusal(value, 'it has no stop');
  return stops;
}

/** Resolves the `href` / `xlink:href` template chain of a gradient (SVG 1.1 sections 13.2.2 and 13.2.3), failing closed on missing, non-gradient, cyclic or overly deep targets. */
function resolveGradientChain(root: GradientNode, rootId: string, value: string, ids: ReadonlyMap<string, GradientNode>): GradientNode[] {
  const chain: GradientNode[] = [root];
  const visited = new Set<string>([rootId]);
  let current = root;
  while (true) {
    const rawHref = current.attrs.get('href') ?? current.attrs.get('xlink:href');
    if (rawHref === undefined) return chain;
    if (chain.length > MAX_GRADIENT_HREF_DEPTH) {
      throw new CadGeometryUnavailableError(`SVG gradient "${value.slice(0, 80)}" href chain exceeds the depth limit of ${MAX_GRADIENT_HREF_DEPTH}.`);
    }
    const targetId = GRADIENT_HREF_PATTERN.exec(rawHref.trim())?.[1];
    if (targetId === undefined) throw refusal(value, 'its href is not a local fragment reference');
    if (visited.has(targetId)) {
      throw new CadGeometryUnavailableError(`SVG gradient "${value.slice(0, 80)}" href chain is cyclic.`);
    }
    const target = ids.get(targetId);
    if (target === undefined || (target.name !== 'linearGradient' && target.name !== 'radialGradient')) {
      throw refusal(value, 'it takes its stops or its box from another gradient');
    }
    visited.add(targetId);
    chain.push(target);
    current = target;
  }
}

/** Merges attributes and `<stop>` children along a resolved gradient chain (child takes precedence; geometry attributes inherit from same-kind templates). */
function mergeGradientChain(chain: readonly GradientNode[]): GradientNode {
  if (chain.length === 1) return chain[0];
  const root = chain[0];
  const attrs = new Map<string, string>();
  const sharedKeys = ['gradientUnits', 'gradientTransform', 'spreadMethod'];
  const geomKeys = root.name === 'linearGradient' ? ['x1', 'y1', 'x2', 'y2'] : ['cx', 'cy', 'r', 'fx', 'fy', 'fr'];
  for (const key of sharedKeys) {
    for (const node of chain) {
      const val = node.attrs.get(key);
      if (val !== undefined) {
        attrs.set(key, val);
        break;
      }
    }
  }
  for (const key of geomKeys) {
    for (const node of chain) {
      if (node.name !== root.name) continue;
      const val = node.attrs.get(key);
      if (val !== undefined) {
        attrs.set(key, val);
        break;
      }
    }
  }
  let children: readonly GradientNode[] = root.children;
  for (const node of chain) {
    if (node.children.some((child) => child.name === 'stop')) {
      children = node.children;
      break;
    }
  }
  return { name: root.name, attrs, children };
}

function assertSimple(node: GradientNode, value: string): void {
  const units = node.attrs.get('gradientUnits')?.trim();
  if (units !== 'userSpaceOnUse') throw refusal(value, 'its units are relative to the box of the shape');
  const spread = node.attrs.get('spreadMethod')?.trim();
  if (spread !== undefined && spread !== 'pad') throw refusal(value, `its spread is ${spread.slice(0, 20)}, not pad`);
}

function readGradient(node: GradientNode, id: string, value: string, reader: GradientReader): Gradient {
  const effective = mergeGradientChain(resolveGradientChain(node, id, value, reader.ids));
  assertSimple(effective, value);
  const ramp = buildRamp(readStops(effective, value));
  const transform = reader.transformOf(effective.attrs.get('gradientTransform') ?? '');
  if (effective.name === 'linearGradient') {
    const [x, y] = [numberOf(effective, 'x1', value), numberOf(effective, 'y1', value)];
    return { kind: 'linear', x, y, vx: numberOf(effective, 'x2', value) - x, vy: numberOf(effective, 'y2', value) - y, ramp, transform };
  }
  const [cx, cy] = [numberOf(effective, 'cx', value), numberOf(effective, 'cy', value)];
  const r = numberOf(effective, 'r', value);
  if (effective.attrs.has('fr') && numberOf(effective, 'fr', value) !== 0) throw refusal(value, 'its focal circle has a radius');
  const [fx, fy] = [numberOf(effective, 'fx', value, cx), numberOf(effective, 'fy', value, cy)];
  if (Math.hypot(cx - fx, cy - fy) >= r * (1 - FOCUS_ON_CIRCLE) && r > 0) throw refusal(value, 'its focal point is not inside its circle');
  return { kind: 'radial', cx, cy, r, fx, fy, ramp, transform };
}

/** One piece that paints a shape: the closed rings of the part it covers, their number of points, and the 8-bit colour it covers them in. */
interface Piece {
  subpaths: { x: number; y: number }[][];
  vertices: number;
  colour: readonly number[];
}

/** The offsets of the ramp a shape reaches, how many device pixels that is across, and whether the whole shape has one colour. */
interface Reach {
  from: number;
  to: number;
  pixels: number;
  solid: boolean;
}

/** How a gradient cuts a shape for its step `k`: ring by ring, and the polygon of gradient space that the whole shape is cut by when the rings need it. */
interface StepShape {
  cut: (ring: FlatRing, out: FlatRing, step: number) => CutResult;
  corners: (rings: readonly FlatRing[], step: number) => { x: number; y: number }[];
}

/** The rings of one element that are still to be cut, arrays that are free to cut into, the two spaces, and the points tested. */
interface Working {
  rings: FlatRing[];
  free: FlatRing[];
  scratch: CutScratch;
  work: WorkCount;
  rule: PolygonFillRule;
  maps: SpaceMaps;
}

/** What the steps of one shape need is more than the document has left of its budgets. */
class StepsTooLarge extends Error {}

function samePoint(a: { x: number; y: number }, b: { x: number; y: number }): boolean {
  return a.x === b.x && a.y === b.y;
}

function inputVertices(element: SteppedElement): number {
  return element.subpaths.reduce((total, subpath) => total + subpath.length, 0);
}

function closedRing(ring: FlatRing): { x: number; y: number }[] {
  const points: { x: number; y: number }[] = [];
  for (let i = 0; i < ring.length; i += RING_STRIDE) points.push({ x: ring[i], y: ring[i + 1] });
  points.push({ ...points[0] });
  return points;
}

function withFill<T extends SteppedElement>(element: T, subpaths: T['subpaths'], colour: readonly number[]): T {
  return { ...element, subpaths, fill: { r: Math.round(colour[0]), g: Math.round(colour[1]), b: Math.round(colour[2]) } };
}

/** The offsets of a linear gradient over the points of the rings, which are on an affine function of the position. */
function linearReach(g: LinearGradient, working: Working, placement: GradientPlacement): Reach {
  const length2 = g.vx * g.vx + g.vy * g.vy;
  if (length2 === 0) return { from: 1, to: 1, pixels: 0, solid: true };
  let [from, to] = [Infinity, -Infinity];
  for (const ring of working.rings) {
    for (let i = 0; i < ring.length; i += RING_STRIDE) {
      const t = ((ring[i + 2] - g.x) * g.vx + (ring[i + 3] - g.y) * g.vy) / length2;
      from = Math.min(from, t);
      to = Math.max(to, t);
    }
  }
  const [i0, i1, i2, i3] = placement.inverse;
  const slope = Math.hypot((g.vx * i0 + g.vy * i1) / length2, (g.vx * i2 + g.vy * i3) / length2);
  return { from, to, pixels: (to - from) / slope, solid: false };
}

/**
 * The offsets of a radial gradient over the points of the rings. The offset of a point is the share of the way from the focal point
 * to the circle at which the circle through the point (the focal point is inside the circle, so these circles lie one in another)
 * would be reached; it is the gauge of the disc about the focal point, a convex function, so its largest value on a ring is at
 * a vertex. The least is at least the distance of the focal point from the box of the ring over the reach of the circle past it.
 */
function radialReach(g: RadialGradient, working: Working, placement: GradientPlacement): Reach {
  if (g.r === 0) return { from: 1, to: 1, pixels: 0, solid: true };
  const [dx, dy] = [g.cx - g.fx, g.cy - g.fy];
  const a = dx * dx + dy * dy - g.r * g.r;
  let [to, minX, minY, maxX, maxY] = [0, Infinity, Infinity, -Infinity, -Infinity];
  for (const ring of working.rings) {
    for (let i = 0; i < ring.length; i += RING_STRIDE) {
      const [qx, qy] = [ring[i + 2] - g.fx, ring[i + 3] - g.fy];
      const along = qx * dx + qy * dy;
      to = Math.max(to, (along - Math.sqrt(along * along - a * (qx * qx + qy * qy))) / a);
      [minX, maxX, minY, maxY] = [Math.min(minX, ring[i + 2]), Math.max(maxX, ring[i + 2]), Math.min(minY, ring[i + 3]), Math.max(maxY, ring[i + 3])];
    }
  }
  const distance = Math.hypot(Math.max(minX - g.fx, 0, g.fx - maxX), Math.max(minY - g.fy, 0, g.fy - maxY));
  const from = Math.min(to, distance / (Math.hypot(dx, dy) + g.r));
  return { from, to, pixels: (to - from) * g.r * placement.scale, solid: false };
}

/** The gradient paint servers of a page, read once each and drawn as steps. */
export class GradientPaints {
  private readonly gradients = new Map<string, Gradient>();

  constructor(
    private readonly reader: GradientReader,
    private readonly vertices: Budget,
    private readonly work: Budget
  ) {}

  /** Whether a `fill` value names a gradient element, which this reader then takes or refuses by its own reasons. */
  names(value: string): boolean {
    const id = GRADIENT_URL_PATTERN.exec(value.trim())?.[1];
    const node = id === undefined ? undefined : this.reader.ids.get(id);
    return node?.name === 'linearGradient' || node?.name === 'radialGradient';
  }

  /** The gradient a `fill` value names, placed under the matrix of the element that is filled; refuses what it cannot step. */
  place(value: string, ctm: AffineMatrix): GradientPlacement {
    const id = GRADIENT_URL_PATTERN.exec(value.trim())?.[1] ?? '';
    let gradient = this.gradients.get(id);
    if (gradient === undefined) {
      gradient = readGradient(this.reader.ids.get(id) as GradientNode, id, value, this.reader);
      this.gradients.set(id, gradient);
    }
    const toDevice = multiply(ctm, gradient.transform);
    const inverse = invert(toDevice);
    if (inverse === null) throw refusal(value, 'its matrix cannot be inverted');
    return { gradient, value, inverse, toDevice, scale: largestStretch(toDevice) };
  }

  /**
   * The elements that paint `element` (a filled shape, its fill replaced by the gradient) in steps: the shape in the first step's
   * colour, then what lies past each step's edge in that step's colour. The vertices the pieces add and the points the cuts test
   * are charged to the document; a shape that needs more than is left is refused, with nothing drawn of it.
   *
   * If a gradient has non-opaque stops over the shape:
   * - zero-opacity wings outside a single opaque stretch are clipped away cleanly with no backdrop assumption;
   * - semi-transparent stops are composited over `backdrop` only when the caller proved a uniform opaque backdrop covers the shape.
   */
  paint<T extends SteppedElement>(element: T, placement: GradientPlacement, backdrop?: RgbColor): T[] {
    const working = workingRings(element, placement);
    if (working.rings.length === 0) return [];
    const { gradient } = placement;
    const reach = gradient.kind === 'linear' ? linearReach(gradient, working, placement) : radialReach(gradient, working, placement);
    let ramp = gradient.ramp;
    if (!isOpaqueOver(ramp, reach.from, reach.to)) {
      const span = zeroOpacityOpaqueSpan(ramp, reach.from, reach.to);
      if (span !== null && this.clipToOpaqueSpan(gradient, working, placement, reach, span)) {
        if (working.rings.length === 0) {
          this.work.charge(working.work.points);
          return [];
        }
        ramp = span.ramp;
      } else if (backdrop !== undefined) {
        ramp = compositeRampOver(ramp, [backdrop.r, backdrop.g, backdrop.b]);
      } else {
        throw refusal(placement.value, 'a stop is not opaque where the shape is');
      }
    }
    if (reach.solid) {
      const subpaths = working.rings.map(closedRing);
      const addedVertices = Math.max(0, subpaths.reduce((total, s) => total + s.length, 0) - inputVertices(element));
      if (addedVertices > this.vertices.remaining) throw refusal(placement.value, 'the steps hold more vertices than the page has left');
      if (addedVertices > 0) this.vertices.charge(addedVertices);
      this.work.charge(working.work.points);
      return [withFill(element, subpaths as T['subpaths'], colourAt(ramp, reach.from))];
    }
    const steps = stepsBetween(ramp, reach.from, reach.to, Math.min(MAX_STEPS, Math.max(1, Math.ceil(reach.pixels))));
    const shape = gradient.kind === 'linear' ? linearShape(gradient, steps, working) : radialShape(gradient, steps, working, placement.scale);
    const order = steps.starts.map((_, k) => (gradient.kind === 'linear' ? k : steps.starts.length - 1 - k));
    let pieces: Piece[];
    try {
      pieces = this.stepThrough(working, steps, order, shape, inputVertices(element));
    } catch (error) {
      throw error instanceof StepsTooLarge ? refusal(placement.value, error.message) : error;
    }
    this.vertices.charge(Math.max(0, pieces.reduce((total, piece) => total + piece.vertices, 0) - inputVertices(element)));
    this.work.charge(working.work.points);
    const painted = pieces.map((piece) => withFill(element, piece.subpaths, piece.colour));
    return painted.map((step, k) => (k === 0 ? step : { ...step, stepOf: painted[0] }));
  }

  /** Clips `working.rings` to `[span.from, span.to]` when zero-opacity wings surround an opaque stretch; returns false if radial inner hole is needed. */
  private clipToOpaqueSpan(gradient: Gradient, working: Working, placement: GradientPlacement, reach: Reach, span: { from: number; to: number }): boolean {
    if (span.from > span.to) {
      working.rings = [];
      return true;
    }
    if (gradient.kind === 'linear') {
      const len2 = gradient.vx * gradient.vx + gradient.vy * gradient.vy;
      if (len2 === 0) return false;
      const [a, b, c] = [gradient.vx / len2, gradient.vy / len2, -(gradient.x * gradient.vx + gradient.y * gradient.vy) / len2];
      const clipPlane = (pa: number, pb: number, pc: number): void => {
        const res = cutRings(working, { cut: (ring, out) => cutByHalfPlane(ring, out, pa, pb, pc, working.work), corners: (rings) => halfPlaneCorners(rings, pa, pb, pc) }, 0);
        if (working.work.points > this.work.remaining) throw refusal(placement.value, 'the steps need more work than the page has left');
        working.free.push(...res.retired);
        working.rings = res.next;
      };
      if (span.from > reach.from) clipPlane(a, b, c - span.from);
      if (working.rings.length > 0 && span.to < reach.to) clipPlane(-a, -b, span.to - c);
      reach.from = Math.max(reach.from, span.from);
      reach.to = Math.min(reach.to, span.to);
      return true;
    }
    if (span.from > reach.from || !(span.to < reach.to) || !(span.to > 0)) return false;
    const [dx, dy] = [gradient.cx - gradient.fx, gradient.cy - gradient.fy];
    const disc: DiscPolygon = {
      x: gradient.fx + span.to * dx,
      y: gradient.fy + span.to * dy,
      radius: span.to * gradient.r,
      sides: sidesWithin(span.to * gradient.r * placement.scale, TOLERANCE_PIXELS),
    };
    const res = cutRings(working, { cut: (ring, out) => cutByDisc(ring, out, disc, working.scratch, working.work), corners: () => discCorners(disc) }, 0);
    if (working.work.points > this.work.remaining) throw refusal(placement.value, 'the steps need more work than the page has left');
    working.free.push(...res.retired);
    working.rings = res.next;
    reach.to = span.to;
    return true;
  }

  /**
   * Walks the steps in `order`: the first is the whole shape, each later one is `cut` of what the step before it left. A step that
   * leaves every ring as it was is wholly painted over by the next one, so its colour is dropped and only the later colour stays.
   */
  private stepThrough(working: Working, steps: Steps, order: readonly number[], shape: StepShape, inputCount: number): Piece[] {
    const pieces: Piece[] = [];
    let colour = steps.colours[order[0]];
    for (const k of order.slice(1)) {
      const cut = cutRings(working, shape, k);
      if (working.work.points > this.work.remaining) throw new StepsTooLarge('the steps need more work than the page has left');
      if (cut.next.length === 0) break;
      if (cut.retired.length > 0) {
        this.keep(pieces, working.rings, colour, inputCount);
        working.free.push(...cut.retired);
        working.rings = cut.next;
      }
      colour = steps.colours[k];
    }
    this.keep(pieces, working.rings, colour, inputCount);
    return pieces;
  }

  /** Writes the rings as they stand in `colour`, and refuses when the pieces hold more vertices than the page has left. */
  private keep(pieces: Piece[], rings: readonly FlatRing[], colour: readonly number[], inputCount: number): void {
    const subpaths = rings.map(closedRing);
    const vertices = subpaths.reduce((total, subpath) => total + subpath.length, 0);
    if (pieces.reduce((total, piece) => total + piece.vertices, vertices) > inputCount + this.vertices.remaining) throw new StepsTooLarge('the steps hold more vertices than the page has left');
    pieces.push({ subpaths, vertices, colour });
  }
}

/** The rings of an element as flat points with their gradient-space position, as the cuts take them. */
function workingRings(element: SteppedElement, placement: GradientPlacement): Working {
  const [m0, m1, m2, m3, m4, m5] = placement.inverse;
  const rings: FlatRing[] = [];
  for (const subpath of element.subpaths) {
    const open = subpath.length > MIN_RING_POINTS && samePoint(subpath[0], subpath[subpath.length - 1]) ? subpath.slice(0, -1) : subpath;
    if (open.length < MIN_RING_POINTS) continue;
    const ring: FlatRing = [];
    for (const p of open) ring.push(p.x, p.y, m0 * p.x + m2 * p.y + m4, m1 * p.x + m3 * p.y + m5);
    rings.push(ring);
  }
  return { rings, free: [], scratch: newScratch(), work: { points: 0 }, rule: element.fillRule, maps: { toDevice: placement.toDevice, toGradient: placement.inverse } };
}

/** What one step's cut made of the rings: those that go on to the next step, and those it replaced (none when it left every ring as it was). */
interface CutRings {
  next: FlatRing[];
  retired: FlatRing[];
}

/**
 * Cuts every ring of the shape for step `k`. Ring by ring when no ring is split and a shape of one ring is cut; when a ring comes
 * out as several pieces, or a shape of several rings is cut anywhere, the rings go together to the polygon clipper (`cutWithPolygon`).
 */
function cutRings(working: Working, shape: StepShape, k: number): CutRings {
  const spares = working.rings.map(() => working.free.pop() ?? []);
  const results = working.rings.map((ring, r) => shape.cut(ring, spares[r], k));
  const together = results.includes('multi') || (working.rings.length > 1 && results.includes('cut'));
  if (together) {
    working.free.push(...spares);
    const polygon = shape.corners(working.rings, k);
    return { next: cutWithPolygon(working.rings, polygon, working.rule, working.maps, working.work), retired: [...working.rings] };
  }
  const [next, retired] = [[] as FlatRing[], [] as FlatRing[]];
  results.forEach((result, r) => {
    if (result === 'unchanged') {
      next.push(working.rings[r]);
      working.free.push(spares[r]);
      return;
    }
    retired.push(working.rings[r]);
    if (result === 'cut') next.push(spares[r]);
    else working.free.push(spares[r]);
  });
  return { next, retired };
}

/** The cuts of a linear gradient's step `k`: the shape past the step's start along the axis. */
function linearShape(g: LinearGradient, steps: Steps, working: Working): StepShape {
  const length2 = g.vx * g.vx + g.vy * g.vy;
  const [a, b, c] = [g.vx / length2, g.vy / length2, -(g.x * g.vx + g.y * g.vy) / length2];
  return {
    cut: (ring, out, k) => cutByHalfPlane(ring, out, a, b, c - steps.starts[k], working.work),
    corners: (rings, k) => halfPlaneCorners(rings, a, b, c - steps.starts[k]),
  };
}

/** The cuts of a radial gradient's step `k`: the shape inside the circle at the step's end. */
function radialShape(g: RadialGradient, steps: Steps, working: Working, scale: number): StepShape {
  const [dx, dy] = [g.cx - g.fx, g.cy - g.fy];
  const discAt = (k: number): DiscPolygon => {
    const t = steps.starts[k + 1];
    return { x: g.fx + t * dx, y: g.fy + t * dy, radius: t * g.r, sides: sidesWithin(t * g.r * scale, TOLERANCE_PIXELS) };
  };
  return {
    cut: (ring, out, k) => cutByDisc(ring, out, discAt(k), working.scratch, working.work),
    corners: (_rings, k) => discCorners(discAt(k)),
  };
}
