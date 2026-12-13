import { CadGeometryUnavailableError, UnsupportedOptionError } from '../types';
import {
  CGM_CLASS,
  CGM_DASH_CAP_INDICATOR,
  CGM_ID,
  CGM_JOIN_INDICATOR,
  CGM_LINE_CAP_INDICATOR,
  CGM_MAX_PARAMETER_BYTES,
  CGM_MAX_POINTS,
  CGM_MAX_POLYGON_SET_VERTICES,
  POINT_BYTES,
  POLYGON_SET_VERTEX_BYTES,
  cgmColour,
  cgmElement,
  cgmInt16,
  cgmIntegers,
  cgmLineCap,
  cgmLineJoin,
  cgmPoints,
  cgmPolygonSetPoints,
  cgmString,
} from './cgm-binary';
import { stretchDibRecordBytes, cgmCellArrays, emfStretchDib, wmfStretchDib, type RegionBitmap } from './metafile-bitmap';
import { coveredByRegion, elementExtent, pageRect, pageSizeFromRoot, RasterRegions, type PixelRect, type RefusalKind } from './svg-raster-regions';
import { parseSvgGeometries, type ParsedSvgVectorDocument, type RgbColor, type SvgGeometryElement, type SvgLinecap, type SvgLinejoin } from './svg-geometry';
import { planElement, nonzeroDiffersFromEvenOdd, WorkMeter, miterRatios, strokedLines, type DrawOp, type FillOp, type PlanPen, type PlanPoint } from './metafile-draw-plan';

export {
  parseCssColor,
  parseSvgGeometries,
  parseSvgPathToPoints,
  parseSvgPathToBezierPoints,
  type RgbColor,
  type SvgGeometryElement,
  type ParsedSvgVectorDocument,
} from './svg-geometry';

const SVG_ROOT_PATTERN = /<svg\b/i;

/**
 * Parses the SVG input for a metafile encoder and fails closed when there is
 * nothing to encode: empty input, a non-SVG payload, or no drawable geometry.
 */
function parseDrawableSvg(svgBuffer: Buffer, targetLabel: string, regions?: RasterRegions, extraRegions?: readonly PixelRect[]): ParsedSvgVectorDocument {
  if (!svgBuffer || svgBuffer.length === 0) {
    throw new CadGeometryUnavailableError(`${targetLabel} encoding failed: SVG buffer is empty.`);
  }
  const svgText = svgBuffer.toString('utf-8');
  if (!SVG_ROOT_PATTERN.test(svgText)) {
    throw new CadGeometryUnavailableError(`${targetLabel} encoding failed: input is not an SVG document.`);
  }
  const doc = parseSvgGeometries(svgText, { rasterRegions: regions, extraRegions });
  const hasDrawable = (regions?.rects.length ?? 0) > 0 || doc.elements.some((el) => planElement(el).length > 0);
  if (!hasDrawable) {
    throw new CadGeometryUnavailableError(`${targetLabel} encoding failed: SVG contains no drawable vector geometry.`);
  }
  return doc;
}

// ============================================================================
// EMF ENCODER (MS-EMF Enhanced Metafile)
// ============================================================================

// MS-EMF 2.1.1 RecordType values
const EMR_HEADER = 1;
const EMR_EOF = 14;
const EMR_SETMAPMODE = 17;
const EMR_SETBKMODE = 18;
const EMR_SETPOLYFILLMODE = 19;
const EMR_SELECTOBJECT = 37;
const EMR_CREATEBRUSHINDIRECT = 39;
const EMR_DELETEOBJECT = 40;
const EMR_POLYGON16 = 86;
const EMR_POLYLINE16 = 87;
const EMR_POLYPOLYGON16 = 91;
const EMR_EXTCREATEPEN = 95;
/** Type, Size, ihPen, offBmi, cbBmi, offBits, cbBits + LogPenEx (6 fields, no style entries). */
const EMF_EXTCREATEPEN_SIZE = 52;
/** Type, Size and one 32-bit field. */
const EMF_SMALL_RECORD_SIZE = 12;
const EMF_BS_SOLID = 0;
const EMF_POLYFILL_ALTERNATE = 1;
const EMF_MM_TEXT = 1;
const EMF_MM_ANISOTROPIC = 8;
const EMR_SETWINDOWEXTEX = 9;
const EMR_SETVIEWPORTEXTEX = 11;
const EMF_BK_TRANSPARENT = 1;
const EMF_POLYFILL_WINDING = 2;
const EMF_STOCK_NULL_BRUSH = 0x80000005;
const EMF_STOCK_NULL_PEN = 0x80000008;
const EMF_HEADER_SIZE = 88;
const EMF_EOF_SIZE = 20;
/** EMR_EOF offPalEntries when nPalEntries is 0: the offset just past the fixed fields (type, size, nPalEntries, offPalEntries). */
const EMF_EOF_OFF_PAL_ENTRIES = 16;
const EMF_VERSION_1_0 = 0x00010000;
/** Object table: index 0 is reserved, the pen uses 1 and the brush 2. */
const EMF_PEN_HANDLE = 1;
const EMF_BRUSH_HANDLE = 2;
const EMF_HANDLE_COUNT = EMF_BRUSH_HANDLE + 1;
/** Reference resolution: CSS pixels at 96 DPI, frame in 0.01 mm units. */
const CSS_PX_PER_INCH = 96;
const MM_PER_INCH = 25.4;
const HUNDREDTHS_MM_PER_PX = (MM_PER_INCH * 100) / CSS_PX_PER_INCH;
const INT16_MAX = 32767;
/** Coarsest logical resolution accepted; below it small geometry collapses onto the integer grid. */
const MIN_UNITS_PER_INCH = 8;

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;

/** Rounds to an unsigned integer within `max`, throwing the typed error instead of a RangeError. */
function toUnsigned(value: number, max: number, what: string, logicalPerPixel = 1): number {
  const v = Math.round(value);
  if (!Number.isFinite(v) || v < 0 || v > max) {
    // The message names the width of the drawing, in pixels, not the finer logical unit it is written in.
    throw new CadGeometryUnavailableError(`${what} ${value / logicalPerPixel} does not fit the metafile's ${max}-limited field.`);
  }
  return v;
}

/** Rounds to a signed 16-bit value; the logical space is pre-scaled so this never clamps. */
function toInt16(value: number, what = 'Coordinate'): number {
  const v = Math.round(value);
  if (!Number.isFinite(v) || v < -INT16_MAX || v > INT16_MAX) {
    throw new CadGeometryUnavailableError(`${what} ${v} does not fit the 16-bit metafile range.`);
  }
  return v;
}

/**
 * Logical coordinate space for 16-bit metafile formats. When device
 * coordinates exceed the int16 range, logical units are scaled uniformly by
 * unitsPerInch / 96 so the physical picture size stays unchanged.
 */
interface LogicalSpace {
  unitsPerInch: number;
  scale: number;
}

/** The finest refinement of the EMF logical space: 16 logical units per pixel keeps a vertex within 1/32 pixel of its position. */
const MAX_REFINEMENT = 16;
/** MS-WMF 2.3.2.3 / Aldus placeable header convention caps Inch below 1440 twips/inch; 14 * 96 = 1344 keeps vertices within 1/28 pixel. */
const WMF_MAX_UNITS_PER_INCH = 1440;
const WMF_MAX_REFINEMENT = Math.floor((WMF_MAX_UNITS_PER_INCH - 1) / CSS_PX_PER_INCH);

interface LogicalSpaceOptions {
  /** Upper multiplier on 96 units/inch when geometry fits inside signed 16-bit coordinates (default 1: no refinement). */
  maxRefinement?: number;
  /** Maximum logical pen width allowed in the format (e.g. INT16_MAX for WMF LogPen.Width); caps refinement without shrinking scale below 1. */
  maxPenLogical?: number;
  /** Region bitmap extents whose scaled coordinates must also fit inside signed 16-bit space. */
  bitmaps?: readonly RegionBitmap[];
}

function computeLogicalSpace(ops: DrawOp[], width: number, height: number, options: LogicalSpaceOptions = {}): LogicalSpace {
  const { maxRefinement = 1, maxPenLogical, bitmaps } = options;
  let maxAbs = Math.max(width, height);
  let maxPenWidth = 0;
  let nonFinitePen = false;
  for (const op of ops) {
    const groups = op.kind === 'fill' ? op.rings : op.lines;
    for (const pts of groups) {
      for (const p of pts) maxAbs = Math.max(maxAbs, Math.abs(p.x), Math.abs(p.y));
    }
    if (maxPenLogical !== undefined && op.pen) {
      if (!Number.isFinite(op.pen.width)) nonFinitePen = true;
      else maxPenWidth = Math.max(maxPenWidth, Math.abs(op.pen.width));
    }
  }
  if (bitmaps) {
    for (const bitmap of bitmaps) {
      const { x0, y0, x1, y1 } = bitmap.rect;
      maxAbs = Math.max(maxAbs, Math.abs(x0), Math.abs(y0), Math.abs(x1), Math.abs(y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    }
  }
  if (!Number.isFinite(maxAbs)) {
    throw new CadGeometryUnavailableError('Drawing extent is not a finite number.');
  }
  if (maxAbs <= INT16_MAX) {
    // Whole-pixel vertices move every curved edge and thin fill by up to half a pixel; a finer logical unit carries them to the metafile.
    let scale = 1;
    if (maxRefinement > 1 && !nonFinitePen) {
      const coordCap = Math.floor(INT16_MAX / maxAbs);
      const penCap = maxPenLogical !== undefined && maxPenWidth > 0 ? Math.floor(maxPenLogical / maxPenWidth) : maxRefinement;
      scale = Math.max(1, Math.min(maxRefinement, coordCap, penCap));
      while (scale > 1 && (Math.round(maxAbs * scale) > INT16_MAX || (maxPenLogical !== undefined && Math.round(maxPenWidth * scale) > maxPenLogical))) {
        scale--;
      }
    }
    return { unitsPerInch: CSS_PX_PER_INCH * scale, scale };
  }
  const unitsPerInch = Math.floor((CSS_PX_PER_INCH * INT16_MAX) / maxAbs);
  if (unitsPerInch < MIN_UNITS_PER_INCH) {
    throw new CadGeometryUnavailableError(
      `Drawing extent of ${Math.round(maxAbs)} px is too large for the 16-bit metafile coordinate range at a usable resolution (minimum ${MIN_UNITS_PER_INCH} units per inch).`
    );
  }
  const scale = unitsPerInch / CSS_PX_PER_INCH;
  if (scale <= 0) {
    throw new CadGeometryUnavailableError('Logical coordinate scale must be positive.');
  }
  return { unitsPerInch, scale };
}

function scalePoints(points: PlanPoint[], s: number): PlanPoint[] {
  return points.map((p) => ({ x: p.x * s, y: p.y * s }));
}

/** Maps planned operations into the logical space (coordinates and pen widths). */
function scaleOps(ops: DrawOp[], s: number): DrawOp[] {
  if (s === 1) return ops;
  return ops.map((op) => {
    if (op.kind === 'stroke') {
      return { ...op, lines: op.lines.map((l) => scalePoints(l, s)), pen: { ...op.pen, width: op.pen.width * s } };
    }
    return { ...op, rings: op.rings.map((r) => scalePoints(r, s)), pen: op.pen ? { ...op.pen, width: op.pen.width * s } : null };
  });
}

/** Largest metafile the encoders will produce; beyond it the drawing is rejected as too complex. */
const MAX_METAFILE_OUTPUT_BYTES = 50 * 1024 * 1024;

function assertOutputSize(bytes: number, format: string): void {
  if (bytes > MAX_METAFILE_OUTPUT_BYTES) {
    throw new CadGeometryUnavailableError(
      `${format} output would exceed ${MAX_METAFILE_OUTPUT_BYTES} bytes; the drawing is too complex to encode.`
    );
  }
}

// Upper-bound size model per draw operation, derived from the records each encoder writes.
const EMF_FILE_OVERHEAD = 256; // header, state records, window/viewport extents, EOF
const EMF_OP_OVERHEAD = 160; // fill mode, pen, brush, selects and deletes
const EMF_STROKE_LINE_HEADER = 28;
const WMF_FILE_OVERHEAD = 96; // placeable + META_HEADER, window org/ext, EOF
const WMF_OP_OVERHEAD = 80; // fill mode, pen, brush, selects and deletes
const CGM_FILE_OVERHEAD = 256; // metafile/picture descriptors and terminators
const CGM_OP_OVERHEAD = 32; // LINECOLR, LINEWIDTH, FILLCOLR elements
const CGM_ELEMENT_OVERHEAD = 4; // command header and length word

function pointCount(lines: PlanPoint[][]): number {
  return lines.reduce((n, l) => n + l.length, 0);
}

function estimateOpBytes(op: DrawOp, format: MetafileFormat): number {
  const lines = op.kind === 'fill' ? op.rings : op.lines;
  const points = pointCount(lines);
  if (format === 'emf') {
    const body =
      op.kind === 'fill'
        ? EMF_POLYPOLY16_HEADER_SIZE + EMF_COUNT_SIZE * lines.length + EMF_POINT16_SIZE * points
        : EMF_STROKE_LINE_HEADER * lines.length + EMF_POINT16_SIZE * points;
    return EMF_OP_OVERHEAD + body;
  }
  if (format === 'wmf') {
    const words = WMF_POLY_HEADER_WORDS * lines.length + lines.length + WMF_POINT_WORDS * points;
    return WMF_OP_OVERHEAD + words * BYTES_PER_WORD;
  }
  // A filled shape with a pen is its polygon, written with an edge flag for each vertex, and a polyline of each ring and its first point.
  const bytes = POLYGON_SET_VERTEX_BYTES * points + (op.kind === 'fill' && op.pen ? POINT_BYTES * (points + lines.length) : 0);
  return CGM_OP_OVERHEAD + CGM_ELEMENT_OVERHEAD * (2 * lines.length + Math.ceil(bytes / CGM_MAX_PARAMETER_BYTES)) + bytes;
}

export type MetafileFormat = 'emf' | 'wmf' | 'cgm';

const FILE_OVERHEAD: Record<MetafileFormat, number> = {
  emf: EMF_FILE_OVERHEAD,
  wmf: WMF_FILE_OVERHEAD,
  cgm: CGM_FILE_OVERHEAD,
};

function estimateOpsBytes(ops: DrawOp[], format: MetafileFormat, extra = 0): number {
  return ops.reduce((n, op) => n + estimateOpBytes(op, format), FILE_OVERHEAD[format] + extra);
}

/** Checks the estimated output size against the cap before any record buffer is allocated. */
function assertEstimatedSize(ops: DrawOp[], format: MetafileFormat, extra = 0): void {
  assertOutputSize(estimateOpsBytes(ops, format, extra), format.toUpperCase());
}

/**
 * Upper bound, in bytes, of the metafile the encoder would write for an SVG,
 * computed from record and point counts without allocating any record.
 */
export function estimateMetafileBytes(svgBuffer: Buffer, format: MetafileFormat): number {
  const doc = parseDrawableSvg(svgBuffer, format.toUpperCase());
  return estimateOpsBytes(planDocument(doc), format);
}

function totalLength(records: Buffer[]): number {
  return records.reduce((sum, r) => sum + r.length, 0);
}

function planDocument(doc: ParsedSvgVectorDocument): DrawOp[] {
  return doc.elements.flatMap((el) => planElement(el));
}

/** EMF record sizes in bytes; every record starts with Type and Size (MS-EMF 2.3.1). */
const EMF_POLY16_HEADER_SIZE = 28; // Type, Size, Bounds (16), Count
const EMF_POLYPOLY16_HEADER_SIZE = 32; // Type, Size, Bounds (16), NumberOfPolygons, Count
const EMF_POINT16_SIZE = 4; // PointS
const EMF_COUNT_SIZE = 4; // one 32-bit polygon point count
const EMF_PAIR_RECORD_SIZE = 16; // Type, Size and two 32-bit fields
const EMF_BRUSH_RECORD_SIZE = 24; // Type, Size, ihBrush, LogBrush32 (12)

/** Allocates an EMF record with its Type and Size header written. */
function emfRecord(type: number, size: number): Buffer {
  const rec = Buffer.alloc(size);
  rec.writeUInt32LE(type, 0);
  rec.writeUInt32LE(size, 4);
  return rec;
}

function emfPairRecord(type: number, x: number, y: number): Buffer {
  const rec = emfRecord(type, EMF_PAIR_RECORD_SIZE);
  rec.writeInt32LE(x, 8);
  rec.writeInt32LE(y, 12);
  return rec;
}

function createEmfStateRecords(space: LogicalSpace): Buffer[] {
  const scaled = space.scale !== 1;
  const mapModeRec = emfRecord(EMR_SETMAPMODE, EMF_SMALL_RECORD_SIZE);
  mapModeRec.writeUInt32LE(scaled ? EMF_MM_ANISOTROPIC : EMF_MM_TEXT, 8);
  // unitsPerInch logical units map onto 96 device pixels, isotropically
  const mapping = scaled
    ? [
        emfPairRecord(EMR_SETWINDOWEXTEX, space.unitsPerInch, space.unitsPerInch),
        emfPairRecord(EMR_SETVIEWPORTEXTEX, CSS_PX_PER_INCH, CSS_PX_PER_INCH),
      ]
    : [];

  const bkModeRec = emfRecord(EMR_SETBKMODE, EMF_SMALL_RECORD_SIZE);
  bkModeRec.writeUInt32LE(EMF_BK_TRANSPARENT, 8);

  const fillModeRec = emfRecord(EMR_SETPOLYFILLMODE, EMF_SMALL_RECORD_SIZE);
  fillModeRec.writeUInt32LE(EMF_POLYFILL_WINDING, 8);

  return [mapModeRec, ...mapping, bkModeRec, fillModeRec];
}

function computeBounds(pts: { x: number; y: number }[]): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of pts) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  return { minX, minY, maxX, maxY };
}

/** MS-EMF 2.1.25 PenStyle: geometric pen type, required for widths other than 1 (LogPen 2.2.19). */
const EMF_PS_GEOMETRIC = 0x00010000;
const EMF_PS_SOLID = 0x00000000;

/** PenStyle end-cap and join bits, shared by MS-EMF 2.1.25 and MS-WMF 2.1.1.23. */
const PEN_ENDCAP_BITS: Record<SvgLinecap, number> = { round: 0x0000, square: 0x0100, butt: 0x0200 };
const PEN_JOIN_BITS: Record<SvgLinejoin, number> = { round: 0x0000, bevel: 0x1000, miter: 0x2000 };

function penCapJoinBits(pen: PlanPen): number {
  return PEN_ENDCAP_BITS[pen.cap] | PEN_JOIN_BITS[pen.join];
}

function emfColorRef(c: RgbColor): number {
  return (c.b << 16) | (c.g << 8) | c.r;
}

function emfSelect(handle: number): Buffer {
  const rec = emfRecord(EMR_SELECTOBJECT, EMF_SMALL_RECORD_SIZE);
  rec.writeUInt32LE(handle, 8);
  return rec;
}

/** Creates and selects a geometric pen, or selects the stock NULL_PEN; returns whether one was created. */
function emitEmfPen(pen: PlanPen | null, out: Buffer[], scale: number): boolean {
  if (!pen) {
    out.push(emfSelect(EMF_STOCK_NULL_PEN));
    return false;
  }
  out.push(emfExtCreatePen(pen, scale), emfSelect(EMF_PEN_HANDLE));
  return true;
}

/** EMR_EXTCREATEPEN (MS-EMF 2.3.7.9) with a solid geometric LogPenEx and no DIB pattern. */
function emfExtCreatePen(pen: PlanPen, scale: number): Buffer {
  const rec = emfRecord(EMR_EXTCREATEPEN, EMF_EXTCREATEPEN_SIZE);
  rec.writeUInt32LE(EMF_PEN_HANDLE, 8);
  // offBmi, cbBmi, offBits, cbBits stay 0: no pattern bitmap
  rec.writeUInt32LE(EMF_PS_GEOMETRIC | EMF_PS_SOLID | penCapJoinBits(pen), 28);
  rec.writeUInt32LE(toUnsigned(Math.max(1, pen.width), UINT32_MAX, 'EMF pen width', scale), 32);
  rec.writeUInt32LE(EMF_BS_SOLID, 36);
  rec.writeUInt32LE(emfColorRef(pen.color), 40);
  rec.writeUInt32LE(0, 44); // BrushHatch, ignored for BS_SOLID
  rec.writeUInt32LE(0, 48); // NumStyleEntries
  return rec;
}

function emitEmfBrush(fill: RgbColor, out: Buffer[]): void {
  const brushRec = emfRecord(EMR_CREATEBRUSHINDIRECT, EMF_BRUSH_RECORD_SIZE);
  brushRec.writeUInt32LE(EMF_BRUSH_HANDLE, 8);
  brushRec.writeUInt32LE(EMF_BS_SOLID, 12);
  brushRec.writeUInt32LE(emfColorRef(fill), 16);
  brushRec.writeUInt32LE(0, 20); // BrushHatch, ignored for BS_SOLID
  out.push(brushRec, emfSelect(EMF_BRUSH_HANDLE));
}

/** Record Bounds are in device units; logical points are divided by the logical scale. */
function writeEmfBounds(rec: Buffer, points: PlanPoint[], scale: number): void {
  const bounds = computeBounds(points);
  rec.writeInt32LE(Math.round(bounds.minX / scale), 8);
  rec.writeInt32LE(Math.round(bounds.minY / scale), 12);
  rec.writeInt32LE(Math.round(bounds.maxX / scale), 16);
  rec.writeInt32LE(Math.round(bounds.maxY / scale), 20);
}

function writeEmfRingBounds(rec: Buffer, rings: PlanPoint[][], scale: number): void {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r];
    for (let i = 0; i < ring.length; i++) {
      const pt = ring[i];
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 0;
    maxY = 0;
  }
  rec.writeInt32LE(Math.round(minX / scale), 8);
  rec.writeInt32LE(Math.round(minY / scale), 12);
  rec.writeInt32LE(Math.round(maxX / scale), 16);
  rec.writeInt32LE(Math.round(maxY / scale), 20);
}

function writePoints16(rec: Buffer, at: number, points: PlanPoint[]): void {
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    rec.writeInt16LE(toInt16(pt.x), at + i * 4);
    rec.writeInt16LE(toInt16(pt.y), at + i * 4 + 2);
  }
}

/** EMR_POLYGON16 / EMR_POLYLINE16 (MS-EMF 2.3.5.35 / 2.3.5.37). */
function emfPoly16(type: number, points: PlanPoint[], scale: number): Buffer {
  const rec = emfRecord(type, EMF_POLY16_HEADER_SIZE + EMF_POINT16_SIZE * points.length);
  writeEmfBounds(rec, points, scale);
  rec.writeUInt32LE(points.length, 24);
  writePoints16(rec, 28, points);
  return rec;
}

/** EMR_POLYPOLYGON16 (MS-EMF 2.3.5.31): one fill area made of several rings. */
function emfPolyPolygon16(rings: PlanPoint[][], scale: number): Buffer {
  let totalPoints = 0;
  for (let i = 0; i < rings.length; i++) totalPoints += rings[i].length;
  const rec = emfRecord(
    EMR_POLYPOLYGON16,
    EMF_POLYPOLY16_HEADER_SIZE + EMF_COUNT_SIZE * rings.length + EMF_POINT16_SIZE * totalPoints
  );
  writeEmfRingBounds(rec, rings, scale);
  rec.writeUInt32LE(rings.length, 24);
  rec.writeUInt32LE(totalPoints, 28);
  let pointOffset = 32 + 4 * rings.length;
  for (let i = 0; i < rings.length; i++) {
    const ring = rings[i];
    rec.writeUInt32LE(ring.length, 32 + i * 4);
    writePoints16(rec, pointOffset, ring);
    pointOffset += EMF_POINT16_SIZE * ring.length;
  }
  return rec;
}

function deleteEmfObject(handle: number): Buffer {
  const delRec = emfRecord(EMR_DELETEOBJECT, EMF_SMALL_RECORD_SIZE);
  delRec.writeUInt32LE(handle, 8);
  return delRec;
}

function emfPolyFillMode(mode: number): Buffer {
  const rec = emfRecord(EMR_SETPOLYFILLMODE, EMF_SMALL_RECORD_SIZE);
  rec.writeUInt32LE(mode, 8);
  return rec;
}

interface EmfState {
  fillMode: number;
  scale: number;
}

function encodeEmfOp(op: DrawOp, state: EmfState, out: Buffer[]): void {
  // EMR_SETMITERLIMIT is read as UInt32 by some readers and FLOAT by GDI, so it is
  // never written; corners must agree with GDI's default limit instead.
  assertMiterCorners(op, 'EMF', GDI_DEFAULT_MITER_LIMIT);
  if (op.kind === 'stroke') {
    emitEmfPen(op.pen, out, state.scale);
    out.push(emfSelect(EMF_STOCK_NULL_BRUSH));
    for (const line of op.lines) out.push(emfPoly16(EMR_POLYLINE16, line, state.scale));
    out.push(deleteEmfObject(EMF_PEN_HANDLE));
    return;
  }
  const mode = op.fillRule === 'evenodd' ? EMF_POLYFILL_ALTERNATE : EMF_POLYFILL_WINDING;
  if (mode !== state.fillMode) {
    out.push(emfPolyFillMode(mode));
    state.fillMode = mode;
  }
  const createdPen = emitEmfPen(op.pen, out, state.scale);
  emitEmfBrush(op.fill, out);
  out.push(op.rings.length === 1 ? emfPoly16(EMR_POLYGON16, op.rings[0], state.scale) : emfPolyPolygon16(op.rings, state.scale));
  if (createdPen) out.push(deleteEmfObject(EMF_PEN_HANDLE));
  out.push(deleteEmfObject(EMF_BRUSH_HANDLE));
}

/** MS-EMF 2.1.14 FormatSignature ENHMETA_SIGNATURE: the ASCII string " EMF" read as a little-endian UInt32. */
const EMF_ENHMETA_SIGNATURE = 0x464d4520;

function buildEmfHeader(width: number, height: number, totalFileSize: number, totalRecordCount: number): Buffer {
  const headerRec = Buffer.alloc(EMF_HEADER_SIZE);
  headerRec.writeUInt32LE(EMR_HEADER, 0);
  headerRec.writeUInt32LE(EMF_HEADER_SIZE, 4);
  headerRec.writeInt32LE(0, 8); // rclBounds
  headerRec.writeInt32LE(0, 12);
  headerRec.writeInt32LE(width, 16);
  headerRec.writeInt32LE(height, 20);
  headerRec.writeInt32LE(0, 24); // rclFrame
  headerRec.writeInt32LE(0, 28);
  headerRec.writeInt32LE(Math.round(width * HUNDREDTHS_MM_PER_PX), 32);
  headerRec.writeInt32LE(Math.round(height * HUNDREDTHS_MM_PER_PX), 36);
  headerRec.writeUInt32LE(EMF_ENHMETA_SIGNATURE, 40);
  headerRec.writeUInt32LE(EMF_VERSION_1_0, 44);
  headerRec.writeUInt32LE(totalFileSize, 48);
  headerRec.writeUInt32LE(totalRecordCount, 52);
  headerRec.writeUInt16LE(EMF_HANDLE_COUNT, 56);
  headerRec.writeUInt16LE(0, 58);
  headerRec.writeUInt32LE(0, 60);
  headerRec.writeUInt32LE(0, 64);
  headerRec.writeUInt32LE(0, 68);
  headerRec.writeUInt32LE(width, 72);
  headerRec.writeUInt32LE(height, 76);
  headerRec.writeUInt32LE(Math.max(1, Math.round((width * MM_PER_INCH) / CSS_PX_PER_INCH)), 80);
  headerRec.writeUInt32LE(Math.max(1, Math.round((height * MM_PER_INCH) / CSS_PX_PER_INCH)), 84);
  return headerRec;
}

function assembleMetafile(headers: readonly Buffer[], records: readonly Buffer[], totalBytes: number): Buffer {
  const out = Buffer.allocUnsafe(totalBytes);
  let offset = 0;
  for (let i = 0; i < headers.length; i++) {
    const buf = headers[i];
    buf.copy(out, offset);
    offset += buf.length;
  }
  for (let i = 0; i < records.length; i++) {
    const buf = records[i];
    buf.copy(out, offset);
    offset += buf.length;
  }
  return out;
}

/**
 * Encodes an SVG document into a genuine Win32 Enhanced Metafile (EMF) binary buffer.
 */
export function encodeEmf(svgBuffer: Buffer): Buffer {
  return writeEmf(parseDrawableSvg(svgBuffer, 'EMF'), []);
}

function writeEmf(doc: ParsedSvgVectorDocument, bitmaps: readonly RegionBitmap[]): Buffer {
  const width = Math.max(1, Math.round(doc.width));
  const height = Math.max(1, Math.round(doc.height));

  const deviceOps = planDocument(doc);
  assertEstimatedSize(deviceOps, 'emf', bitmapBytes(bitmaps, 'emf'));
  const space = computeLogicalSpace(deviceOps, width, height, { maxRefinement: MAX_REFINEMENT, bitmaps });
  const records: Buffer[] = [...createEmfStateRecords(space)];

  const state: EmfState = { fillMode: EMF_POLYFILL_WINDING, scale: space.scale };
  for (const op of scaleOps(deviceOps, space.scale)) encodeEmfOp(op, state, records);
  // The pictures of the refused regions come last, over everything they stand for (cairo paints its fallback images after its native operations).
  for (const bitmap of bitmaps) records.push(emfStretchDib(bitmap, space.scale));

  // EMR_EOF
  const eofRec = emfRecord(EMR_EOF, EMF_EOF_SIZE);
  eofRec.writeUInt32LE(0, 8);
  eofRec.writeUInt32LE(EMF_EOF_OFF_PAL_ENTRIES, 12);
  eofRec.writeUInt32LE(EMF_EOF_SIZE, 16); // nSizeLast
  records.push(eofRec);

  const bodySize = totalLength(records);
  const totalBytes = EMF_HEADER_SIZE + bodySize;
  assertOutputSize(totalBytes, 'EMF');
  const headerRec = buildEmfHeader(width, height, totalBytes, records.length + 1);

  return assembleMetafile([headerRec], records, totalBytes);
}

// ============================================================================
// WMF ENCODER (MS-WMF Windows Metafile with Aldus Placeable Header)
// ============================================================================

// MS-WMF 2.1.1.1 RecordType values
const META_EOF = 0x0000;
const META_SETWINDOWORG = 0x020b;
const META_SETWINDOWEXT = 0x020c;
const META_SELECTOBJECT = 0x012d;
const META_DELETEOBJECT = 0x01f0;
const META_CREATEPENINDIRECT = 0x02fa;
const META_CREATEBRUSHINDIRECT = 0x02fc;
const META_POLYGON = 0x0324;
const META_POLYLINE = 0x0325;
const META_POLYPOLYGON = 0x0538;
const META_SETPOLYFILLMODE = 0x0106;
const WMF_POLYFILL_ALTERNATE = 1;
const WMF_POLYFILL_WINDING = 2;
const WMF_PS_SOLID = 0;
const WMF_PS_NULL = 5;
const WMF_BS_SOLID = 0;
const WMF_BS_HOLLOW = 1;
/** Object table slots: the pen takes 0 and the brush 1 for every shape. */
const WMF_PEN_SLOT = 0;
const WMF_BRUSH_SLOT = 1;
const WMF_OBJECT_COUNT = 2;
const WMF_PLACEABLE_KEY = 0x9ac6cdd7;
const WMF_PLACEABLE_CHECKSUM_WORDS = 10;
const WMF_MEMORY_METAFILE = 1;
const WMF_HEADER_WORDS = 9;
const WMF_VERSION_3_0 = 0x0300;

/** WMF record sizes in WORDs: RecordSize (2 words) + RecordFunction (1 word) + parameters. */
const BYTES_PER_WORD = 2;
const WMF_EOF_RECORD_WORDS = 3;
const WMF_ONE_PARAM_RECORD_WORDS = 4;
const WMF_TWO_PARAM_RECORD_WORDS = 5;
const WMF_BRUSH_RECORD_WORDS = 7; // LogBrush: style, ColorRef (2), hatch
const WMF_PEN_RECORD_WORDS = 8; // LogPen: style, PointS width (2), ColorRef (2)
const WMF_POLY_HEADER_WORDS = 4; // header + point or polygon count
const WMF_POINT_WORDS = 2;
const WMF_PLACEABLE_HEADER_SIZE = 22;

/** Allocates a WMF record with its RecordSize (in WORDs) and RecordFunction written. */
function wmfRecord(fn: number, words: number): Buffer {
  const rec = Buffer.alloc(words * BYTES_PER_WORD);
  rec.writeUInt32LE(words, 0);
  rec.writeUInt16LE(fn, 4);
  return rec;
}

function emitWmfPen(pen: PlanPen | null, out: Buffer[]): void {
  const penRec = wmfRecord(META_CREATEPENINDIRECT, WMF_PEN_RECORD_WORDS);
  if (pen) {
    penRec.writeUInt16LE(WMF_PS_SOLID | penCapJoinBits(pen), 6);
    penRec.writeInt16LE(toInt16(Math.max(1, pen.width), 'WMF pen width'), 8);
    penRec.writeUInt16LE(0, 10);
    penRec.writeUInt32LE(emfColorRef(pen.color), 12);
  } else {
    penRec.writeUInt16LE(WMF_PS_NULL, 6);
  }
  out.push(penRec, wmfSelect(WMF_PEN_SLOT));
}

function emitWmfBrush(fill: RgbColor | null, out: Buffer[]): void {
  const brushRec = wmfRecord(META_CREATEBRUSHINDIRECT, WMF_BRUSH_RECORD_WORDS);
  if (fill) {
    brushRec.writeUInt16LE(WMF_BS_SOLID, 6);
    brushRec.writeUInt32LE(emfColorRef(fill), 8);
  } else {
    brushRec.writeUInt16LE(WMF_BS_HOLLOW, 6);
  }
  out.push(brushRec, wmfSelect(WMF_BRUSH_SLOT));
}

function wmfSelect(slot: number): Buffer {
  const rec = wmfRecord(META_SELECTOBJECT, WMF_ONE_PARAM_RECORD_WORDS);
  rec.writeUInt16LE(slot, 6);
  return rec;
}

/** META_POLYGON / META_POLYLINE NumberOfPoints is a signed 16-bit field. */
const WMF_MAX_POLY_POINTS = INT16_MAX;

function assertWmfPointCount(count: number): void {
  if (count > WMF_MAX_POLY_POINTS) {
    throw new CadGeometryUnavailableError(
      `WMF encoding failed: sub-path has ${count} points, above the ${WMF_MAX_POLY_POINTS}-point record limit.`
    );
  }
}

function wmfPoly(fnCode: number, points: PlanPoint[]): Buffer {
  assertWmfPointCount(points.length);
  const rec = wmfRecord(fnCode, WMF_POLY_HEADER_WORDS + WMF_POINT_WORDS * points.length);
  rec.writeInt16LE(points.length, 6);
  writePoints16(rec, 8, points);
  return rec;
}

/** META_POLYPOLYGON (MS-WMF 2.3.3.16): one fill area made of several rings. */
function wmfPolyPolygon(rings: PlanPoint[][]): Buffer {
  let totalPoints = 0;
  for (let i = 0; i < rings.length; i++) {
    const len = rings[i].length;
    assertWmfPointCount(len);
    totalPoints += len;
  }
  const rec = wmfRecord(META_POLYPOLYGON, WMF_POLY_HEADER_WORDS + rings.length + WMF_POINT_WORDS * totalPoints);
  rec.writeUInt16LE(toUnsigned(rings.length, UINT16_MAX, 'WMF polygon count'), 6);
  let pointOffset = 8 + 2 * rings.length;
  for (let i = 0; i < rings.length; i++) {
    const ring = rings[i];
    rec.writeUInt16LE(ring.length, 8 + i * 2);
    writePoints16(rec, pointOffset, ring);
    pointOffset += 4 * ring.length;
  }
  return rec;
}

function wmfPolyFillMode(mode: number): Buffer {
  const rec = wmfRecord(META_SETPOLYFILLMODE, WMF_ONE_PARAM_RECORD_WORDS);
  rec.writeUInt16LE(mode, 6);
  return rec;
}

function deleteWmfObject(index: number): Buffer {
  const del = wmfRecord(META_DELETEOBJECT, WMF_ONE_PARAM_RECORD_WORDS);
  del.writeUInt16LE(index, 6);
  return del;
}

interface WmfState {
  fillMode: number;
}

/** GDI's default miter limit; WMF has no record to change it and EMF's is ambiguous, so neither sets it. */
const GDI_DEFAULT_MITER_LIMIT = 10;

/** Rejects miter corners where SVG and a fixed device limit would choose different joins. */
function assertMiterCorners(op: DrawOp, format: string, deviceLimit: number | null): void {
  for (const { points, closed } of strokedLines(op)) {
    const pen = op.pen;
    if (!pen || pen.join !== 'miter') return;
    for (const r of miterRatios(points, closed)) {
      const svgBevels = r > pen.miterLimit;
      const deviceBevels = deviceLimit === null ? false : r > deviceLimit;
      if (deviceLimit === null ? svgBevels : svgBevels !== deviceBevels) {
        throw new UnsupportedOptionError(
          `${format} cannot reproduce an SVG miter join with ratio ${r.toFixed(2)} under stroke-miterlimit ${pen.miterLimit}.`
        );
      }
    }
  }
}

function encodeWmfOp(op: DrawOp, state: WmfState, out: Buffer[]): void {
  assertMiterCorners(op, 'WMF', GDI_DEFAULT_MITER_LIMIT);
  if (op.kind === 'stroke') {
    emitWmfPen(op.pen, out);
    emitWmfBrush(null, out);
    for (const line of op.lines) out.push(wmfPoly(META_POLYLINE, line));
  } else {
    const mode = op.fillRule === 'evenodd' ? WMF_POLYFILL_ALTERNATE : WMF_POLYFILL_WINDING;
    if (mode !== state.fillMode) {
      out.push(wmfPolyFillMode(mode));
      state.fillMode = mode;
    }
    emitWmfPen(op.pen, out);
    emitWmfBrush(op.fill, out);
    out.push(op.rings.length === 1 ? wmfPoly(META_POLYGON, op.rings[0]) : wmfPolyPolygon(op.rings));
  }
  out.push(deleteWmfObject(WMF_PEN_SLOT), deleteWmfObject(WMF_BRUSH_SLOT));
}

function buildAldusHeader(width: number, height: number, unitsPerInch: number): Buffer {
  const aldusHeader = Buffer.alloc(WMF_PLACEABLE_HEADER_SIZE);
  aldusHeader.writeUInt32LE(WMF_PLACEABLE_KEY, 0);
  aldusHeader.writeUInt16LE(0, 4); // Handle
  aldusHeader.writeInt16LE(0, 6); // Left
  aldusHeader.writeInt16LE(0, 8); // Top
  aldusHeader.writeInt16LE(toInt16(width), 10); // Right
  aldusHeader.writeInt16LE(toInt16(height), 12); // Bottom
  aldusHeader.writeUInt16LE(unitsPerInch, 14); // Inch: logical units per inch
  aldusHeader.writeUInt32LE(0, 16); // Reserved

  let checksum = 0;
  for (let off = 0; off < WMF_PLACEABLE_CHECKSUM_WORDS * 2; off += 2) {
    checksum ^= aldusHeader.readUInt16LE(off);
  }
  aldusHeader.writeUInt16LE(checksum, 20);
  return aldusHeader;
}

/**
 * Encodes an SVG document into a genuine Windows Metafile (WMF) binary buffer.
 */
export function encodeWmf(svgBuffer: Buffer): Buffer {
  return writeWmf(parseDrawableSvg(svgBuffer, 'WMF'), []);
}

function writeWmf(doc: ParsedSvgVectorDocument, bitmaps: readonly RegionBitmap[]): Buffer {
  // Bitmap-backed pages carry unrounded full-page StretchDIB rects (`doc.width` / `doc.height`), so scale their frame
  // before rounding to match `wmfStretchDib`. Pure-vector pages keep integer CSS-pixel dimensions, matching `writeEmf` and `writeCgm`.
  const width = Math.max(1, bitmaps.length > 0 ? doc.width : Math.round(doc.width));
  const height = Math.max(1, bitmaps.length > 0 ? doc.height : Math.round(doc.height));

  const deviceOps = planDocument(doc);
  assertEstimatedSize(deviceOps, 'wmf', bitmapBytes(bitmaps, 'wmf'));
  const space = computeLogicalSpace(deviceOps, width, height, {
    maxRefinement: WMF_MAX_REFINEMENT,
    maxPenLogical: INT16_MAX,
    bitmaps,
  });
  const logicalOps = scaleOps(deviceOps, space.scale);
  const logicalWidth = Math.max(1, Math.round(width * space.scale));
  const logicalHeight = Math.max(1, Math.round(height * space.scale));

  const records: Buffer[] = [];

  // Window Org & Ext
  const setOrg = wmfRecord(META_SETWINDOWORG, WMF_TWO_PARAM_RECORD_WORDS);
  setOrg.writeInt16LE(0, 6);
  setOrg.writeInt16LE(0, 8);

  const setExt = wmfRecord(META_SETWINDOWEXT, WMF_TWO_PARAM_RECORD_WORDS);
  setExt.writeInt16LE(toInt16(logicalHeight), 6);
  setExt.writeInt16LE(toInt16(logicalWidth), 8);

  records.push(setOrg, setExt);

  // GDI starts with ALTERNATE; META_SETPOLYFILLMODE is written before the first shape that needs WINDING.
  const state: WmfState = { fillMode: WMF_POLYFILL_ALTERNATE };
  for (const op of logicalOps) encodeWmfOp(op, state, records);
  for (const bitmap of bitmaps) records.push(wmfStretchDib(bitmap, space.scale));

  const eofRec = wmfRecord(META_EOF, WMF_EOF_RECORD_WORDS);
  records.push(eofRec);

  let stdBytes = 0;
  let maxRecordWords = 0;
  for (const r of records) {
    stdBytes += r.length;
    // META_HEADER.MaxRecord: size in WORDs of the largest record actually written
    maxRecordWords = Math.max(maxRecordWords, r.readUInt32LE(0));
  }
  const stdWords = Math.floor((WMF_HEADER_WORDS * BYTES_PER_WORD + stdBytes) / BYTES_PER_WORD);

  const stdHeader = Buffer.alloc(WMF_HEADER_WORDS * BYTES_PER_WORD);
  stdHeader.writeUInt16LE(WMF_MEMORY_METAFILE, 0);
  stdHeader.writeUInt16LE(WMF_HEADER_WORDS, 2);
  stdHeader.writeUInt16LE(WMF_VERSION_3_0, 4);
  stdHeader.writeUInt32LE(stdWords, 6); // FileSize in words
  stdHeader.writeUInt16LE(WMF_OBJECT_COUNT, 10);
  stdHeader.writeUInt32LE(maxRecordWords, 12);
  stdHeader.writeUInt16LE(0, 16);

  const totalBytes = WMF_PLACEABLE_HEADER_SIZE + WMF_HEADER_WORDS * BYTES_PER_WORD + stdBytes;
  assertOutputSize(totalBytes, 'WMF');
  const aldusHeader = buildAldusHeader(logicalWidth, logicalHeight, space.unitsPerInch);
  return assembleMetafile([aldusHeader, stdHeader], records, totalBytes);
}

// ============================================================================
// A page with parts the writers cannot draw (a picture of those parts stands for them)
// ============================================================================

function bitmapBytes(bitmaps: readonly RegionBitmap[], format: MetafileFormat): number {
  return bitmaps.reduce((sum, bitmap) => sum + stretchDibRecordBytes(bitmap, format), 0);
}

function writePage(doc: ParsedSvgVectorDocument, format: MetafileFormat, bitmaps: readonly RegionBitmap[]): Buffer {
  if (format === 'emf') return writeEmf(doc, bitmaps);
  return format === 'wmf' ? writeWmf(doc, bitmaps) : writeCgm(doc, bitmaps, PAGE_NAME);
}

/** The name a CGM page is given in its BEGIN METAFILE and BEGIN PICTURE elements. */
const PAGE_NAME = 'drawing';

/** The page of an SVG as an EMF, WMF or CGM writer reads it when the parts it cannot draw are left to pictures. */
export interface MetafilePage {
  /** The rectangles, in device pixels of the page, that need a picture each (none when the page is all vector). Pictures are given to `write` in this order. */
  readonly regions: readonly PixelRect[];
  /** What the refused parts were. */
  readonly kinds: ReadonlySet<RefusalKind>;
  /** Size of the page in device pixels. */
  readonly width: number;
  readonly height: number;
  write(bitmaps: readonly RegionBitmap[]): Buffer;
}

/**
 * Reads an SVG page for the writer of `format`, refusing no element the reader can measure: an element it refuses (a clip it cannot
 * cut, a mask, a filter, a gradient, a pen the format lacks, a picture) adds its extent to the regions a picture stands for, and the
 * vector elements that lie wholly inside a region are left out, as cairo's analysis surface leaves out an operation inside its fallback region.
 * @throws what `encodeEmf` or `encodeWmf` throws for a page that is refused as a whole (malformed, too large, no drawing, a bitmap font).
 */
export function readMetafilePage(svgBuffer: Buffer, format: MetafileFormat, extraRegions?: readonly PixelRect[]): MetafilePage {
  const label = format.toUpperCase();
  const regions = new RasterRegions();
  const doc = parseDrawableSvg(svgBuffer, label, regions, extraRegions);
  const meter = new WorkMeter();
  const refusedOf = (op: DrawOp): void => (format === 'cgm' ? assertCgmPageOp(op, meter) : assertMiterCorners(op, label, GDI_DEFAULT_MITER_LIMIT));
  // The later steps of a gradient lie inside its first, which is judged whole.
  const judged = new Set<SvgGeometryElement>();
  const drawable = doc.elements.filter((element) => {
    try {
      if (element.stepOf === undefined || !judged.has(element.stepOf)) for (const op of planElement(element)) refusedOf(op);
      judged.add(element);
      return true;
    } catch (error) {
      if (!(error instanceof UnsupportedOptionError)) throw error;
      regions.add(elementExtent(element), error);
      return false;
    }
  });
  const native = drawable.filter((element) => {
    const extent = elementExtent(element);
    return extent === undefined || !coveredByRegion(extent, regions.rects, doc);
  });
  const written = { ...doc, elements: native };
  return {
    regions: [...regions.rects],
    kinds: regions.kinds,
    width: doc.width,
    height: doc.height,
    write(bitmaps) {
      if (bitmaps.length !== regions.rects.length) {
        throw new CadGeometryUnavailableError(`${label} page has ${regions.rects.length} regions to draw as pictures and was given ${bitmaps.length}.`);
      }
      return writePage(written, format, bitmaps);
    },
  };
}

/**
 * A page with nothing but a picture of the whole page, for a page that is too large for the vector readers to read (more elements,
 * vertices or coordinates than they hold; `isTooComplexToDraw`).
 * @throws `refusal` again when the root of the SVG does not give the size of the page.
 */
export function wholePageAsPicture(svgBuffer: Buffer, format: MetafileFormat, refusal: Error): MetafilePage {
  const size = pageSizeFromRoot(svgBuffer);
  const rect = size && pageRect({ x0: 0, y0: 0, x1: size.width, y1: size.height }, size);
  if (!size || !rect) throw refusal;
  const doc: ParsedSvgVectorDocument = { width: size.width, height: size.height, unitPx: 1, elements: [] };
  return {
    regions: [rect],
    kinds: new Set<RefusalKind>(['other']),
    width: size.width,
    height: size.height,
    write: (bitmaps) => writePage(doc, format, bitmaps),
  };
}

// ============================================================================
// CGM ENCODER (ISO/IEC 8632-3 Binary Encoding)
// ============================================================================

/** Version 3 of the format (ISO/IEC 8632-1:1999) adds the line cap and line join elements, and its element list is the version 3 set. */
const CGM_VERSION = 3;
/** The integer, VDC integer and colour component widths the writer declares, in bits. */
const CGM_INTEGER_BITS = 16;
const CGM_COLOUR_BITS = 8;
const CGM_COLOUR_MAX = 255;
const CGM_VDC_INTEGER = 0;
const CGM_DIRECT_COLOUR = 1;
const CGM_ABSOLUTE_LINE_WIDTH = 0;
const CGM_INTERIOR_SOLID = 1;
/** The shorthand of the element list for the version 3 set (ISO 8632-1 clause 8.2), which holds every element this writer uses. */
const CGM_VERSION_3_SET = [-1, 5];
const CGM_WHITE = { r: CGM_COLOUR_MAX, g: CGM_COLOUR_MAX, b: CGM_COLOUR_MAX };
const CGM_DESCRIPTION = 'Generated by FileFairy Vector Engine';

/**
 * CGM has no fill-rule control: POLYGON and POLYGONSET interiors use the even-odd rule. A nonzero fill is encoded only when
 * even-odd gives the same area; otherwise it is rejected rather than drawn differently.
 */
function assertCgmFillRule(op: FillOp, meter: WorkMeter): void {
  if (op.fillRule === 'nonzero' && nonzeroDiffersFromEvenOdd(op.rings, meter)) {
    throw new CadGeometryUnavailableError(
      'CGM encoding failed: CGM fills with the even-odd rule and this shape uses fill-rule nonzero with overlapping or same-direction nested contours.'
    );
  }
}

/** A polygon is one element, which holds `CGM_MAX_POINTS` points (a polygon set `CGM_MAX_POLYGON_SET_VERTICES` vertices); a longer polyline is written as several. */
function assertCgmPolygonSize(op: FillOp): void {
  const vertices = op.rings.reduce((sum, ring) => sum + ring.length, 0);
  if (vertices > (op.rings.length === 1 ? CGM_MAX_POINTS : CGM_MAX_POLYGON_SET_VERTICES)) {
    throw new UnsupportedOptionError(`CGM cannot hold a polygon of ${vertices} vertices in one element.`);
  }
}

/** Everything the writer refuses of an operation: a miter corner that SVG bevels (CGM has no miter limit), a fill rule, a polygon of more vertices than an element holds. */
function assertCgmOp(op: DrawOp, meter: WorkMeter): void {
  // CGM has no join control: any corner SVG would bevel cannot be expressed.
  assertMiterCorners(op, 'CGM', null);
  if (op.kind === 'fill') {
    assertCgmPolygonSize(op);
    assertCgmFillRule(op, meter);
  }
}

/** The same refusals for the page reader, which leaves a refused element to a picture: a fill rule it cannot decide within its budget is one too. */
function assertCgmPageOp(op: DrawOp, meter: WorkMeter): void {
  try {
    assertCgmOp(op, meter);
  } catch (error) {
    if (error instanceof CadGeometryUnavailableError && op.kind === 'fill') throw new UnsupportedOptionError(error.message);
    throw error;
  }
}

/** Line cap and line join indicator tables (ISO/IEC 8632-1 clauses 7.7.37–7.7.38). */
const CGM_CAP: Readonly<Record<PlanPen['cap'], number>> = {
  butt: CGM_LINE_CAP_INDICATOR.butt,
  round: CGM_LINE_CAP_INDICATOR.round,
  square: CGM_LINE_CAP_INDICATOR.projectingSquare,
};
const CGM_JOIN: Readonly<Record<PlanPen['join'], number>> = {
  miter: CGM_JOIN_INDICATOR.mitre,
  round: CGM_JOIN_INDICATOR.round,
  bevel: CGM_JOIN_INDICATOR.bevel,
};

/** The line and fill attributes last written, so that an element repeats an attribute only when it changes. */
interface CgmAttributes {
  line?: PlanPen;
  fill?: RgbColor;
}

function sameColour(a: RgbColor | undefined, b: RgbColor): boolean {
  return a !== undefined && a.r === b.r && a.g === b.g && a.b === b.b;
}

function cgmWidth(pen: PlanPen): number {
  return Math.max(1, Math.round(pen.width));
}

function cgmLineAttributes(pen: PlanPen, state: CgmAttributes, out: Buffer[]): void {
  const last = state.line;
  const { attribute } = CGM_CLASS;
  if (!sameColour(last?.color, pen.color)) out.push(cgmElement(attribute, CGM_ID.lineColour, cgmColour(pen.color)));
  if (last === undefined || cgmWidth(last) !== cgmWidth(pen)) out.push(cgmElement(attribute, CGM_ID.lineWidth, cgmIntegers(cgmInt16(cgmWidth(pen), 'CGM line width'))));
  // ISO 8632-1 clause 7.7.37: dash cap indicator takes only 1=unspecified, 2=butt, 3=match (not the line cap value 4).
  if (last?.cap !== pen.cap) out.push(cgmElement(attribute, CGM_ID.lineCap, cgmLineCap(CGM_CAP[pen.cap], CGM_DASH_CAP_INDICATOR.match)));
  if (last?.join !== pen.join) out.push(cgmElement(attribute, CGM_ID.lineJoin, cgmLineJoin(CGM_JOIN[pen.join])));
  state.line = pen;
}

/** A polyline as one element, or as elements of `CGM_MAX_POINTS` points that each begin where the one before ended. */
function cgmPolylines(points: readonly PlanPoint[], out: Buffer[]): void {
  for (let from = 0; ; from += CGM_MAX_POINTS - 1) {
    out.push(cgmElement(CGM_CLASS.primitive, CGM_ID.polyline, cgmPoints(points.slice(from, from + CGM_MAX_POINTS))));
    if (from + CGM_MAX_POINTS >= points.length) return;
  }
}

function cgmOpElements(op: DrawOp, state: CgmAttributes, out: Buffer[]): void {
  if (op.kind === 'stroke') {
    cgmLineAttributes(op.pen, state, out);
    for (const line of op.lines) cgmPolylines(line, out);
    return;
  }
  if (!sameColour(state.fill, op.fill)) out.push(cgmElement(CGM_CLASS.attribute, CGM_ID.fillColour, cgmColour(op.fill)));
  state.fill = op.fill;
  out.push(
    op.rings.length === 1
      ? cgmElement(CGM_CLASS.primitive, CGM_ID.polygon, cgmPoints(op.rings[0]))
      : cgmElement(CGM_CLASS.primitive, CGM_ID.polygonSet, cgmPolygonSetPoints(op.rings))
  );
  if (op.pen) {
    cgmLineAttributes(op.pen, state, out);
    for (const ring of op.rings) cgmPolylines([...ring, ring[0]], out);
  }
}

/**
 * The elements before the picture body: the descriptors of the metafile and of one picture whose VDC space is `width` by `height`
 * integers, on a white page. VDC space has its y axis pointing up; listing the bottom-left corner as (0,height) and the top-right as
 * (width,0) keeps SVG coordinates unmirrored (the extent's corners fix the direction of the axes, ISO 8632-1 clause 8.3), and every
 * coordinate is written as the SVG gives it.
 */
function cgmPrologue(name: string, width: number, height: number): Buffer[] {
  const { delimiter, metafileDescriptor, pictureDescriptor, control, attribute } = CGM_CLASS;
  return [
    cgmElement(delimiter, CGM_ID.beginMetafile, cgmString(name)),
    cgmElement(metafileDescriptor, CGM_ID.metafileVersion, cgmIntegers(CGM_VERSION)),
    cgmElement(metafileDescriptor, CGM_ID.metafileDescription, cgmString(CGM_DESCRIPTION)),
    cgmElement(metafileDescriptor, CGM_ID.vdcType, cgmIntegers(CGM_VDC_INTEGER)),
    cgmElement(metafileDescriptor, CGM_ID.integerPrecision, cgmIntegers(CGM_INTEGER_BITS)),
    cgmElement(metafileDescriptor, CGM_ID.colourPrecision, cgmIntegers(CGM_COLOUR_BITS)),
    cgmElement(metafileDescriptor, CGM_ID.colourValueExtent, Buffer.from([0, 0, 0, CGM_COLOUR_MAX, CGM_COLOUR_MAX, CGM_COLOUR_MAX])),
    cgmElement(metafileDescriptor, CGM_ID.metafileElementList, cgmIntegers(1, ...CGM_VERSION_3_SET)),
    cgmElement(delimiter, CGM_ID.beginPicture, cgmString(name)),
    cgmElement(pictureDescriptor, CGM_ID.colourMode, cgmIntegers(CGM_DIRECT_COLOUR)),
    // Line widths are absolute VDC lengths, matching device-scaled SVG stroke widths.
    cgmElement(pictureDescriptor, CGM_ID.lineWidthMode, cgmIntegers(CGM_ABSOLUTE_LINE_WIDTH)),
    cgmElement(pictureDescriptor, CGM_ID.vdcExtent, cgmIntegers(0, height, width, 0)),
    cgmElement(pictureDescriptor, CGM_ID.backgroundColour, cgmColour(CGM_WHITE)),
    cgmElement(delimiter, CGM_ID.beginPictureBody),
    cgmElement(control, CGM_ID.vdcIntegerPrecision, cgmIntegers(CGM_INTEGER_BITS)),
    cgmElement(attribute, CGM_ID.interiorStyle, cgmIntegers(CGM_INTERIOR_SOLID)),
  ];
}

function writeCgm(doc: ParsedSvgVectorDocument, bitmaps: readonly RegionBitmap[], baseName: string): Buffer {
  const width = Math.max(1, Math.round(doc.width));
  const height = Math.max(1, Math.round(doc.height));
  const name = baseName || 'drawing';

  // VDC integers are 16-bit, so large drawings use a scaled VDC space.
  const deviceOps = planDocument(doc);
  assertEstimatedSize(deviceOps, 'cgm', name.length * 2 + bitmapBytes(bitmaps, 'cgm'));
  const space = computeLogicalSpace(deviceOps, width, height, { bitmaps });
  const elements = cgmPrologue(name, Math.round(width * space.scale), Math.round(height * space.scale));

  const meter = new WorkMeter();
  const state: CgmAttributes = {};
  for (const op of scaleOps(deviceOps, space.scale)) {
    assertCgmOp(op, meter);
    cgmOpElements(op, state, elements);
  }
  for (const bitmap of bitmaps) elements.push(...cgmCellArrays(bitmap, space.scale));
  elements.push(cgmElement(CGM_CLASS.delimiter, CGM_ID.endPicture), cgmElement(CGM_CLASS.delimiter, CGM_ID.endMetafile));

  const file = Buffer.concat(elements);
  assertOutputSize(file.length, 'CGM');
  return file;
}

/**
 * Encodes an SVG document into a binary Computer Graphics Metafile (ISO/IEC 8632-3), the encoding the office suite and the viewers read.
 */
export function encodeCgm(svgBuffer: Buffer, baseName: string = PAGE_NAME): Buffer {
  return writeCgm(parseDrawableSvg(svgBuffer, 'CGM'), [], baseName);
}
