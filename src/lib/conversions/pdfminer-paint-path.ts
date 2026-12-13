/**
 * PDF painted-path geometric classifier implementing ISO 32000-1 §8.5 path operators
 * (`m`, `l`, `c`, `v`, `y`, `h`) and 2D affine CTM transformations: splits compound paths
 * into individual subpaths and classifies each painted subpath into a line segment (`LTLine`),
 * an axis-aligned closed rectangle (`LTRect`), or a general curve/polygon (`LTCurve`).
 */
/* eslint-disable camelcase -- public property and helper names are consumed by pdf-content-shapes.ts */

const MAX_INT32 = 2 ** 31 - 1;

export type Point = readonly [number, number];
export type Rect = readonly [number, number, number, number];
export type Matrix = readonly [number, number, number, number, number, number];
/** Path operator tuple: `['h']`, `['m', x, y]`, `['l', x, y]`, `['v', x2, y2, x3, y3]`, `['y', x1, y1, x3, y3]`, or `['c', x1, y1, x2, y2, x3, y3]`. */
export type PathSegment = readonly [string, ...number[]];
/** Path operator tuple with operand pairs transformed into device space. */
export type TransformedPathSegment = readonly [string, ...Point[]];
export type Color = number | readonly number[];

/** Composes two 2D affine PDF transformation matrices (`m1` applied before `m0`). */
export function mult_matrix(m1: Matrix, m0: Matrix): Matrix {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a0, b0, c0, d0, e0, f0] = m0;
  return [
    a0 * a1 + c0 * b1,
    b0 * a1 + d0 * b1,
    a0 * c1 + c0 * d1,
    b0 * c1 + d0 * d1,
    a0 * e1 + c0 * f1 + e0,
    b0 * e1 + d0 * f1 + f0,
  ];
}

/** Transforms a 2D point `(x, y)` through affine matrix `[a, b, c, d, e, f]`. */
export function apply_matrix_pt(matrix: Matrix, pt: Point): Point {
  const [a, b, c, d, e, f] = matrix;
  const [x, y] = pt;
  return [a * x + c * y + e, b * x + d * y + f];
}

/** Computes the axis-aligned bounding box `[minX, minY, maxX, maxY]` of `points`. */
export function get_bound(points: Iterable<Point>): Rect {
  let minX = MAX_INT32;
  let minY = MAX_INT32;
  let maxX = -MAX_INT32;
  let maxY = -MAX_INT32;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function pointsEqual(p: Point, q: Point): boolean {
  return p[0] === q[0] && p[1] === q[1];
}

function isAxisAlignedRect(p0: Point, p1: Point, p2: Point, p3: Point): boolean {
  return (
    (p0[0] === p1[0] && p1[1] === p2[1] && p2[0] === p3[0] && p3[1] === p0[1]) ||
    (p0[1] === p1[1] && p1[0] === p2[0] && p2[1] === p3[1] && p3[0] === p0[0])
  );
}

/** Minimal graphics-state carrier for stroked/filled path properties. */
export class PDFGraphicState {
  linewidth = 0;
  linecap: unknown = null;
  linejoin: unknown = null;
  miterlimit: unknown = null;
  dash: readonly [unknown, unknown] | null = null;
  intent: unknown = null;
  flatness: unknown = null;
  scolor: Color = 0;
  ncolor: Color = 0;
}

/** Base layout primitive carrying a bounding rectangle and derived dimensions. */
export class LTComponent {
  x0!: number;
  y0!: number;
  x1!: number;
  y1!: number;
  width!: number;
  height!: number;
  bbox!: Rect;

  constructor(bbox: Rect) {
    this.set_bbox(bbox);
  }

  set_bbox(bbox: Rect): void {
    const [x0, y0, x1, y1] = bbox;
    this.x0 = x0;
    this.y0 = y0;
    this.x1 = x1;
    this.y1 = y1;
    this.width = x1 - x0;
    this.height = y1 - y0;
    this.bbox = bbox;
  }
}

export interface LTCurveOptions {
  stroke?: boolean;
  fill?: boolean;
  evenodd?: boolean;
  stroking_color?: Color | null;
  non_stroking_color?: Color | null;
  original_path?: TransformedPathSegment[] | null;
  dashing_style?: readonly [unknown, unknown] | null;
}

/** General painted vector path (polygon or Bézier curve). */
export class LTCurve extends LTComponent {
  pts: Point[];
  linewidth: number;
  stroke: boolean;
  fill: boolean;
  evenodd: boolean;
  stroking_color: Color | null;
  non_stroking_color: Color | null;
  original_path: TransformedPathSegment[] | null;
  dashing_style: readonly [unknown, unknown] | null;

  constructor(linewidth: number, pts: Point[], options: LTCurveOptions = {}) {
    super(get_bound(pts));
    this.pts = pts;
    this.linewidth = linewidth;
    this.stroke = options.stroke ?? false;
    this.fill = options.fill ?? false;
    this.evenodd = options.evenodd ?? false;
    this.stroking_color = options.stroking_color ?? null;
    this.non_stroking_color = options.non_stroking_color ?? null;
    this.original_path = options.original_path ?? null;
    this.dashing_style = options.dashing_style ?? null;
  }
}

/** Single two-point straight line segment. */
export class LTLine extends LTCurve {
  constructor(linewidth: number, p0: Point, p1: Point, options: LTCurveOptions = {}) {
    super(linewidth, [p0, p1], options);
  }
}

/** Axis-aligned four-corner rectangle. */
export class LTRect extends LTCurve {
  constructor(linewidth: number, bbox: Rect, options: LTCurveOptions = {}) {
    const [x0, y0, x1, y1] = bbox;
    super(
      linewidth,
      [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ],
      options
    );
  }
}

/** Container accumulating classified path primitives. */
export class LTContainer<LTItemT extends LTComponent = LTComponent> extends LTComponent {
  _objs: LTItemT[] = [];

  get length(): number {
    return this._objs.length;
  }

  add(obj: LTItemT): void {
    this._objs.push(obj);
  }
}

function splitSubpaths(path: readonly PathSegment[]): PathSegment[][] {
  const subpaths: PathSegment[][] = [];
  let current: PathSegment[] | null = null;
  for (const seg of path) {
    if (seg[0] === 'm') {
      if (current !== null) subpaths.push(current);
      current = [seg];
    } else if (current !== null) {
      current.push(seg);
    }
  }
  if (current !== null) subpaths.push(current);
  return subpaths;
}

function transformSegment(ctm: Matrix, segment: PathSegment): TransformedPathSegment {
  const op = String(segment[0]);
  const transformed: Point[] = [];
  for (let i = 1; i + 1 < segment.length; i += 2) {
    transformed.push(apply_matrix_pt(ctm, [Number(segment[i]), Number(segment[i + 1])]));
  }
  return [op, ...transformed];
}

function endpointOf(segment: PathSegment, startSeg: PathSegment): Point {
  const src = segment[0] === 'h' ? startSeg : segment;
  const n = src.length;
  return [Number(src[n - 2]), Number(src[n - 1])];
}

/** Classifies PDF path operator sequences into `LTLine`, `LTRect`, or `LTCurve` items on `cur_item`. */
export class PDFLayoutAnalyzer {
  cur_item!: LTContainer;
  ctm!: Matrix;

  set_ctm(ctm: Matrix): void {
    this.ctm = ctm;
  }

  paint_path(
    gstate: PDFGraphicState,
    stroke: boolean,
    fill: boolean,
    evenodd: boolean,
    path: readonly PathSegment[]
  ): void {
    if (path.length === 0 || path[0][0] !== 'm') return;

    const subpaths = splitSubpaths(path);
    for (const subpath of subpaths) {
      this.classifySubpath(gstate, stroke, fill, evenodd, subpath);
    }
  }

  private classifySubpath(
    gstate: PDFGraphicState,
    stroke: boolean,
    fill: boolean,
    evenodd: boolean,
    subpath: readonly PathSegment[]
  ): void {
    let ops = '';
    let hasDrawingOp = false;
    for (const seg of subpath) {
      const op = seg[0];
      ops += op;
      if (op === 'l' || op === 'c' || op === 'y' || op === 'v') {
        hasDrawingOp = true;
      }
    }
    if (!hasDrawingOp) return;

    const startSeg = subpath[0];
    const vertices: Point[] = [];
    const transformedPath: TransformedPathSegment[] = [];
    for (const seg of subpath) {
      vertices.push(apply_matrix_pt(this.ctm, endpointOf(seg, startSeg)));
      transformedPath.push(transformSegment(this.ctm, seg));
    }

    // Collapse a redundant closing line-to back to the subpath origin immediately before `h`.
    if (ops.length > 3 && ops.endsWith('lh') && pointsEqual(vertices[vertices.length - 2], vertices[0])) {
      ops = `${ops.slice(0, -2)}h`;
      vertices.pop();
    }

    const options: LTCurveOptions = {
      stroke,
      fill,
      evenodd,
      stroking_color: gstate.scolor,
      non_stroking_color: gstate.ncolor,
      original_path: transformedPath,
      dashing_style: gstate.dash,
    };

    if (ops === 'ml' || ops === 'mlh') {
      this.cur_item.add(new LTLine(gstate.linewidth, vertices[0], vertices[1], options));
      return;
    }

    if (
      (ops === 'mlllh' || ops === 'mllll') &&
      pointsEqual(vertices[0], vertices[4]) &&
      isAxisAlignedRect(vertices[0], vertices[1], vertices[2], vertices[3])
    ) {
      const [x0, y0] = vertices[0];
      const [x2, y2] = vertices[2];
      this.cur_item.add(new LTRect(gstate.linewidth, [x0, y0, x2, y2], options));
      return;
    }

    this.cur_item.add(new LTCurve(gstate.linewidth, vertices, options));
  }
}
