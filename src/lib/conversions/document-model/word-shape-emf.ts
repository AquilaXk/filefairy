import { CLOSE, COORDINATES_OF, CURVE_TO, extentOf, LINE_TO, MOVE_TO, QUADRATIC_TO } from '../pdf-content-shapes';
import type { PageShape } from './model';

/**
 * A run of solid vector shapes as one Enhanced Metafile, for the dense pages of `word-shape-batch.ts`.
 *
 * The office suite keeps every drawing object of a document in one model and tells all of them about each change of any one, so
 * the cost of opening and printing grows with the square of the number of objects whatever their geometry, stroke or fill is
 * (entry 520 of `docs/policy-decisions.md`). A metafile is one object that Word and the office suite both draw as vectors and in the
 * order the records come, so the painter order of the page holds without the batching of `word-shape-batch.ts`.
 *
 * The records follow [MS-EMF] (the Enhanced Metafile Format open specification): the header (2.3.4.2), brush and pen creation (2.3.7),
 * path bracket and path painting (2.3.5). The unit of the logical space is 0.01 mm, which is the unit of the header's frame, and the
 * reference device has one pixel per unit, so a reader that maps units to pixels with the header's device and millimetre sizes and one
 * that maps them to the frame agree.
 */

/** Logical units per point: the frame of an enhanced metafile is in hundredths of a millimetre. */
export const EMF_UNITS_PER_POINT = 2540 / 72;
const MM_PER_POINT = 25.4 / 72;
const EMU_PER_MM = 36_000;

const EMR_HEADER = 1;
const EMR_POLYBEZIERTO = 5;
const EMR_EOF = 14;
const EMR_SETBKMODE = 18;
const EMR_SETPOLYFILLMODE = 19;
const EMR_SETMITERLIMIT = 58;
const EMR_MOVETOEX = 27;
const EMR_SELECTOBJECT = 37;
const EMR_CREATEBRUSHINDIRECT = 39;
const EMR_LINETO = 54;
const EMR_BEGINPATH = 59;
const EMR_ENDPATH = 60;
const EMR_CLOSEFIGURE = 61;
const EMR_FILLPATH = 62;
const EMR_STROKEANDFILLPATH = 63;
const EMR_STROKEPATH = 64;
const EMR_EXTCREATEPEN = 95;

const TRANSPARENT = 1;
/** Even-odd filling, as the office suite fills a custom geometry. */
const ALTERNATE = 1;
const MITER_LIMIT = 10;
const NULL_BRUSH = 0x8000_0005;
const NULL_PEN = 0x8000_0008;
const BS_SOLID = 0;
const PS_USERSTYLE = 7;
const PS_GEOMETRIC = 0x0001_0000;
const PS_ENDCAP_FLAT = 0x0000_0200;
const PS_JOIN_MITER = 0x0000_2000;
/** `a:prstDash val="dash"`: a dash of four line widths and a gap of three. */
const DASH_LENGTH = 4;
const DASH_GAP = 3;

const HEADER_BYTES = 88;
const EMF_SIGNATURE = 0x464d_4520;
const EMF_VERSION = 0x0001_0000;
const MAX_COORDINATE = 0x3fff_ffff;

export interface ShapeMetafile {
  data: Uint8Array;
  /** Where the picture's top left corner lies on the page, in points. */
  xPt: number;
  yPt: number;
  /** The picture's size in EMU: whole millimetres, as the header can say no finer. */
  widthEmu: number;
  heightEmu: number;
}

class RecordWriter {
  private bytes = new Uint8Array(1 << 16);
  private view = new DataView(this.bytes.buffer);
  length = 0;
  records = 0;

  private reserve(extra: number): void {
    if (this.length + extra <= this.bytes.length) return;
    let capacity = this.bytes.length;
    while (capacity < this.length + extra) capacity *= 2;
    const grown = new Uint8Array(capacity);
    grown.set(this.bytes.subarray(0, this.length));
    this.bytes = grown;
    this.view = new DataView(grown.buffer);
  }

  /** Starts a record of `size` bytes (a multiple of four) and writes its type and size. */
  begin(type: number, size: number): void {
    this.reserve(size);
    this.view.setUint32(this.length, type, true);
    this.view.setUint32(this.length + 4, size, true);
    this.length += 8;
    this.records += 1;
  }

  u32(value: number): void {
    this.view.setUint32(this.length, value >>> 0, true);
    this.length += 4;
  }

  i32(value: number): void {
    this.view.setInt32(this.length, value, true);
    this.length += 4;
  }

  patch32(at: number, value: number): void {
    this.view.setUint32(at, value >>> 0, true);
  }

  finish(): Uint8Array {
    return this.bytes.slice(0, this.length);
  }
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function strokePad(shape: PageShape): number {
  return shape.stroke === undefined ? 0 : Math.max(0, shape.strokeWidthPt ?? 0) / 2;
}

function shapeBox(shape: PageShape): Box {
  if (shape.kind === 'path' && shape.path) {
    const extent = extentOf(shape.path);
    return { x0: shape.x + extent.x0, y0: shape.y + extent.y0, x1: shape.x + extent.x1, y1: shape.y + extent.y1 };
  }
  return { x0: shape.x, y0: shape.y, x1: shape.x + shape.width, y1: shape.y + shape.height };
}

function colorRef(hex: string): number {
  const rgb = Number.parseInt(hex, 16);
  return ((rgb & 0xff) << 16) | (rgb & 0xff00) | (rgb >> 16);
}

const HEX_COLOR = /^[0-9A-Fa-f]{6}$/;

/** The records of one metafile: the objects a shape selects and the path it paints. A method that cannot write its argument returns false. */
class MetafileWriter {
  readonly out = new RecordWriter();
  private readonly brushes = new Map<string, number>();
  private readonly pens = new Map<string, number>();
  private nextHandle = 1;
  private brush = NULL_BRUSH;
  private pen = NULL_PEN;

  constructor(
    private readonly originX: number,
    private readonly originY: number,
    private readonly widthUnits: number,
    private readonly heightUnits: number
  ) {
    this.out.begin(EMR_HEADER, HEADER_BYTES);
    this.out.length += HEADER_BYTES - 8; // filled in by `finish`
    this.out.begin(EMR_SETBKMODE, 12);
    this.out.u32(TRANSPARENT);
    this.out.begin(EMR_SETPOLYFILLMODE, 12);
    this.out.u32(ALTERNATE);
    this.out.begin(EMR_SETMITERLIMIT, 12);
    this.out.u32(MITER_LIMIT);
  }

  /** Handles in use, the metafile itself being index 0. */
  get handles(): number {
    return this.nextHandle;
  }

  private select(handle: number): void {
    this.out.begin(EMR_SELECTOBJECT, 12);
    this.out.u32(handle);
  }

  private brushOf(hex: string): number | null {
    let handle = this.brushes.get(hex);
    if (handle === undefined) {
      if (!HEX_COLOR.test(hex)) return null;
      handle = this.nextHandle++;
      this.brushes.set(hex, handle);
      this.out.begin(EMR_CREATEBRUSHINDIRECT, 24);
      this.out.u32(handle);
      this.out.u32(BS_SOLID);
      this.out.u32(colorRef(hex));
      this.out.u32(0);
    }
    return handle;
  }

  private penOf(hex: string, widthPt: number, dashed: boolean): number | null {
    const width = Math.max(1, Math.round(widthPt * EMF_UNITS_PER_POINT));
    const key = `${hex}|${width}|${dashed ? 1 : 0}`;
    let handle = this.pens.get(key);
    if (handle === undefined) {
      if (!HEX_COLOR.test(hex)) return null;
      handle = this.nextHandle++;
      this.pens.set(key, handle);
      const entries = dashed ? [width * DASH_LENGTH, width * DASH_GAP] : [0];
      const out = this.out;
      out.begin(EMR_EXTCREATEPEN, 56 + 4 * (entries.length - 1));
      out.u32(handle);
      for (let i = 0; i < 4; i++) out.u32(0); // offBmi, cbBmi, offBits, cbBits: no bitmap
      out.u32((dashed ? PS_USERSTYLE : 0) | PS_GEOMETRIC | PS_ENDCAP_FLAT | PS_JOIN_MITER);
      out.u32(width);
      out.u32(BS_SOLID);
      out.u32(colorRef(hex));
      out.u32(0);
      out.u32(dashed ? entries.length : 0);
      for (const entry of entries) out.u32(entry);
    }
    return handle;
  }

  private unitsX(x: number): number {
    return Math.round((x - this.originX) * EMF_UNITS_PER_POINT);
  }

  private unitsY(y: number): number {
    return Math.round((y - this.originY) * EMF_UNITS_PER_POINT);
  }

  private point(type: number, x: number, y: number): boolean {
    const px = this.unitsX(x);
    const py = this.unitsY(y);
    if (Math.abs(px) > MAX_COORDINATE || Math.abs(py) > MAX_COORDINATE) return false;
    this.out.begin(type, 16);
    this.out.i32(px);
    this.out.i32(py);
    return true;
  }

  private curve(points: readonly number[]): boolean {
    const converted = points.map((value, index) => (index % 2 === 0 ? this.unitsX(value) : this.unitsY(value)));
    if (converted.some((value) => Math.abs(value) > MAX_COORDINATE)) return false;
    this.out.begin(EMR_POLYBEZIERTO, 8 + 16 + 4 + 4 * converted.length);
    for (let i = 0; i < 4; i++) this.out.i32(0); // bounds: readers draw by the points
    this.out.u32(converted.length / 2);
    for (const value of converted) this.out.i32(value);
    return true;
  }

  /** The segments of a path, after the path's own corner. The quadratic is the cubic of the same curve: its control points lie two thirds of the way from each end to the quadratic's. */
  private segments(shape: PageShape & { path: number[] }): boolean {
    const path = shape.path;
    let current = { x: shape.x, y: shape.y };
    let at = 0;
    while (at < path.length) {
      const code = path[at++];
      const count = COORDINATES_OF[code];
      if (count === undefined || at + count > path.length) return false;
      const x = (i: number): number => shape.x + path[at + i];
      const y = (i: number): number => shape.y + path[at + i + 1];
      let ok = true;
      if (code === MOVE_TO || code === LINE_TO) {
        ok = this.point(code === MOVE_TO ? EMR_MOVETOEX : EMR_LINETO, x(0), y(0));
        current = { x: x(0), y: y(0) };
      } else if (code === CURVE_TO) {
        ok = this.curve([x(0), y(0), x(2), y(2), x(4), y(4)]);
        current = { x: x(4), y: y(4) };
      } else if (code === QUADRATIC_TO) {
        const third = 2 / 3;
        ok = this.curve([current.x + third * (x(0) - current.x), current.y + third * (y(0) - current.y), x(2) + third * (x(0) - x(2)), y(2) + third * (y(0) - y(2)), x(2), y(2)]);
        current = { x: x(2), y: y(2) };
      } else if (code === CLOSE) {
        this.out.begin(EMR_CLOSEFIGURE, 8);
      }
      if (!ok) return false;
      at += count;
    }
    return true;
  }

  private rectangle(shape: PageShape): boolean {
    const right = shape.x + shape.width;
    const bottom = shape.y + shape.height;
    const ok = this.point(EMR_MOVETOEX, shape.x, shape.y) && this.point(EMR_LINETO, right, shape.y) && this.point(EMR_LINETO, right, bottom) && this.point(EMR_LINETO, shape.x, bottom);
    this.out.begin(EMR_CLOSEFIGURE, 8);
    return ok;
  }

  /** Selects the shape's brush and pen, and fills, strokes or both along its outline. */
  paint(shape: PageShape): boolean {
    const filled = shape.fill !== undefined;
    const stroked = shape.stroke !== undefined;
    if (!filled && !stroked) return true;
    const brush = filled ? this.brushOf(shape.fill as string) : NULL_BRUSH;
    const pen = stroked ? this.penOf(shape.stroke as string, shape.strokeWidthPt ?? 0, shape.dashed === true) : NULL_PEN;
    if (brush === null || pen === null) return false;
    if (brush !== this.brush) this.select(brush);
    if (pen !== this.pen) this.select(pen);
    this.brush = brush;
    this.pen = pen;
    this.out.begin(EMR_BEGINPATH, 8);
    const outlined = shape.kind === 'path' && shape.path ? this.segments({ ...shape, path: shape.path }) : this.rectangle(shape);
    if (!outlined) return false;
    this.out.begin(EMR_ENDPATH, 8);
    this.out.begin(PAINT_OF[`${filled}|${stroked}`], 24);
    this.out.i32(0);
    this.out.i32(0);
    this.out.i32(this.widthUnits);
    this.out.i32(this.heightUnits);
    return true;
  }

  /** Ends the metafile and writes the header's fields, which need the totals. */
  finish(widthMm: number, heightMm: number): Uint8Array {
    this.out.begin(EMR_EOF, 20);
    this.out.u32(0); // no palette entries
    this.out.u32(16); // offset of the palette entries
    this.out.u32(20); // size of the record, repeated
    const total = this.out.length;
    const records = this.out.records;
    const data = this.out.finish();
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    // From byte 8: bounds, frame, signature, version, size, records, handles and a reserved word, description (none), palette (none), device, millimetres.
    const fields = [0, 0, this.widthUnits - 1, this.heightUnits - 1, 0, 0, this.widthUnits, this.heightUnits, EMF_SIGNATURE, EMF_VERSION, total, records];
    fields.forEach((value, index) => view.setInt32(8 + 4 * index, value, true));
    view.setUint16(8 + 4 * fields.length, this.handles, true);
    const after = [0, 0, 0, this.widthUnits, this.heightUnits, widthMm, heightMm];
    after.forEach((value, index) => view.setInt32(8 + 4 * (fields.length + 1 + index), value, true));
    return data;
  }
}

const PAINT_OF: Readonly<Record<string, number>> = {
  'true|false': EMR_FILLPATH,
  'true|true': EMR_STROKEANDFILLPATH,
  'false|true': EMR_STROKEPATH,
};

/**
 * The shapes as a metafile in painter order, or null when one of them cannot be written (a colour that is not six hex digits, a
 * coordinate that is not finite or that no 32-bit record holds). Every shape must be solid and opaque: the metafile has no
 * gradient, pattern, shadow or opacity.
 */
export function shapesToMetafile(shapes: readonly PageShape[]): ShapeMetafile | null {
  if (shapes.length === 0) return null;
  const bounds: Box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const shape of shapes) {
    const box = shapeBox(shape);
    const pad = strokePad(shape);
    bounds.x0 = Math.min(bounds.x0, box.x0 - pad);
    bounds.y0 = Math.min(bounds.y0, box.y0 - pad);
    bounds.x1 = Math.max(bounds.x1, box.x1 + pad);
    bounds.y1 = Math.max(bounds.y1, box.y1 + pad);
  }
  if (![bounds.x0, bounds.y0, bounds.x1, bounds.y1].every(Number.isFinite)) return null;
  const widthMm = Math.max(1, Math.ceil((bounds.x1 - bounds.x0) * MM_PER_POINT));
  const heightMm = Math.max(1, Math.ceil((bounds.y1 - bounds.y0) * MM_PER_POINT));
  if (widthMm * 100 > MAX_COORDINATE || heightMm * 100 > MAX_COORDINATE) return null;

  const writer = new MetafileWriter(bounds.x0, bounds.y0, widthMm * 100, heightMm * 100);
  for (const shape of shapes) if (!writer.paint(shape)) return null;
  return { data: writer.finish(widthMm, heightMm), xPt: bounds.x0, yPt: bounds.y0, widthEmu: widthMm * EMU_PER_MM, heightEmu: heightMm * EMU_PER_MM };
}
