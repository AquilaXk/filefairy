import { ConversionFailedError } from '../types';
import { parseCff, type CffContour, type CffGlyph, type CffMatrix } from './font-cff';
import { readGlyfOutlines } from './font-glyf';
import { HMTX_BEARING_ONLY_BYTES, HMTX_LONG_METRIC_BYTES, compactHmtx, shortestLongMetrics } from './font-hmtx';
import {
  POST_HEADER_BYTES,
  calculateTableChecksum,
  encodeSfnt,
  parseFontToSfnt,
  resolveGlyphNames,
  type ParsedFont,
  type SfntTable,
} from './font';
import {
  buildGlyphToUnicodeMap,
  writableUnicode,
  type GlyphPoint,
  type SvgGlyphRecord,
} from './font-svg-codec';

export type BezierPoint = { x: number; y: number };

/**
 * Upper bound on quadratic pieces produced for one cubic; exceeding it fails closed. A cubic spanning
 * the whole 16-bit coordinate range needs about 23 pieces at the default tolerance, so 64 leaves headroom
 * and is reached only by malformed coordinates or a tolerance far below one font unit.
 */
const MAX_QUADRATIC_PIECES_PER_CUBIC = 64;
/**
 * Coefficient of the midpoint-quadratic error bound: the largest distance between a cubic
 * and its quadratic approximation is at most (sqrt(3) / 36) * |P3 - 3*C2 + 3*C1 - P0|.
 */
const CUBIC_TO_QUADRATIC_ERROR_COEFFICIENT = Math.sqrt(3) / 36;
/** Guards the cube root against floating point noise when the bound equals a whole piece count. */
const PIECE_COUNT_EPSILON = 1e-9;

function lerpPoint(a: BezierPoint, b: BezierPoint, t: number): BezierPoint {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function isFinitePoint(pt: BezierPoint): boolean {
  return Number.isFinite(pt.x) && Number.isFinite(pt.y);
}

/**
 * Approximates a cubic Bézier curve with a chain of quadratic Bézier curves.
 *
 * Each quadratic uses the control point that matches the cubic at its midpoint. Its distance to
 * the cubic is bounded by (sqrt(3) / 36) * |third difference|, and uniformly splitting the
 * cubic into n pieces divides that bound by n^3, so the smallest n meeting `tolerance` is chosen
 * directly. Pieces are cut with de Casteljau subdivision. The first piece starts exactly at P0
 * and the last piece ends exactly at P3, so adjacent glyph segments stay watertight.
 *
 * Throws ConversionFailedError for non-finite input, a non-positive tolerance, or when more
 * than MAX_QUADRATIC_PIECES_PER_CUBIC pieces would be needed (no silent loss of accuracy).
 */
export function cubicToQuadraticBezier(
  P0: BezierPoint,
  C1: BezierPoint,
  C2: BezierPoint,
  P3: BezierPoint,
  tolerance = 1.5
): Array<{
  q: BezierPoint;
  p: BezierPoint;
  p0?: BezierPoint;
  p2?: BezierPoint;
}> {
  if (![P0, C1, C2, P3].every(isFinitePoint)) {
    throw new ConversionFailedError('Cannot convert cubic Bézier: control points must be finite numbers.');
  }
  if (!Number.isFinite(tolerance) || tolerance <= 0) {
    throw new ConversionFailedError('Cannot convert cubic Bézier: tolerance must be a positive finite number.');
  }

  const thirdDifference = Math.hypot(
    P3.x - 3 * C2.x + 3 * C1.x - P0.x,
    P3.y - 3 * C2.y + 3 * C1.y - P0.y
  );
  const errorBound = CUBIC_TO_QUADRATIC_ERROR_COEFFICIENT * thirdDifference;
  const pieceCount = Math.max(1, Math.ceil(Math.cbrt(errorBound / tolerance) - PIECE_COUNT_EPSILON));
  if (pieceCount > MAX_QUADRATIC_PIECES_PER_CUBIC) {
    throw new ConversionFailedError(
      `Cannot convert cubic Bézier within tolerance ${tolerance}: ${pieceCount} quadratic pieces exceed the limit of ${MAX_QUADRATIC_PIECES_PER_CUBIC}.`
    );
  }

  const pieces: Array<{ q: BezierPoint; p: BezierPoint; p0: BezierPoint; p2: BezierPoint }> = [];
  let a = P0;
  let b = C1;
  let c = C2;
  const d = P3;
  for (let i = 0; i < pieceCount; i++) {
    const remaining = pieceCount - i;
    let end = d;
    let nextB = b;
    let nextC = c;
    let leftC1 = b;
    let leftC2 = c;
    if (remaining > 1) {
      // De Casteljau split of the remaining cubic at t = 1 / remaining.
      const t = 1 / remaining;
      const ab = lerpPoint(a, b, t);
      const bc = lerpPoint(b, c, t);
      const cd = lerpPoint(c, d, t);
      const abc = lerpPoint(ab, bc, t);
      const bcd = lerpPoint(bc, cd, t);
      end = lerpPoint(abc, bcd, t);
      leftC1 = ab;
      leftC2 = abc;
      nextB = bcd;
      nextC = cd;
    }
    const q = {
      x: (3 * (leftC1.x + leftC2.x) - (a.x + end.x)) / 4,
      y: (3 * (leftC1.y + leftC2.y) - (a.y + end.y)) / 4,
    };
    pieces.push({ q, p: end, p0: a, p2: end });
    a = end;
    b = nextB;
    c = nextC;
  }
  return pieces;
}

/**
 * Exact conversion of a quadratic Bézier curve to a cubic Bézier curve.
 */
export function quadraticToCubicBezier(
  P0: { x: number; y: number },
  Q: { x: number; y: number },
  P2: { x: number; y: number }
): {
  C1: { x: number; y: number };
  C2: { x: number; y: number };
  P3: { x: number; y: number };
  c1: { x: number; y: number };
  c2: { x: number; y: number };
  p3: { x: number; y: number };
} {
  const c1 = {
    x: P0.x + (2 / 3) * (Q.x - P0.x),
    y: P0.y + (2 / 3) * (Q.y - P0.y),
  };
  const c2 = {
    x: P2.x + (2 / 3) * (Q.x - P2.x),
    y: P2.y + (2 / 3) * (Q.y - P2.y),
  };
  return {
    C1: c1,
    C2: c2,
    P3: P2,
    c1,
    c2,
    p3: P2,
  };
}

/**
 * Appends a CFF / Type 2 CharString encoded number directly into `out` without intermediate array allocations.
 */
function pushCffNumber(out: number[], val: number): void {
  val = Math.round(val);
  if (val >= -107 && val <= 107) {
    out.push(val + 139);
  } else if (val >= 108 && val <= 1131) {
    const v = val - 108;
    out.push((v >> 8) + 247, v & 0xff);
  } else if (val >= -1131 && val <= -108) {
    const v = -val - 108;
    out.push((v >> 8) + 251, v & 0xff);
  } else if (val >= -32768 && val <= 32767) {
    out.push(0x1c, (val >> 8) & 0xff, val & 0xff);
  } else {
    out.push(0x1d, (val >> 24) & 0xff, (val >> 16) & 0xff, (val >> 8) & 0xff, val & 0xff);
  }
}

/**
 * Encodes a number into CFF / Type 2 CharString format.
 */
function encodeCffNumber(val: number): number[] {
  const out: number[] = [];
  pushCffNumber(out, val);
  return out;
}

/** Smallest offset size (1-4 bytes) that can hold every INDEX offset up to `largestOffset`. */
function cffIndexOffsetSize(largestOffset: number): number {
  let size = 1;
  while (size < CFF_INDEX_MAX_OFFSET_SIZE && largestOffset >= 2 ** (8 * size)) size++;
  return size;
}

/**
 * Builds a standard CFF INDEX table.
 */
function buildCffIndex(items: Buffer[]): Buffer {
  const count = items.length;
  if (count === 0) {
    return Buffer.from([0x00, 0x00]);
  }
  let totalDataLen = 0;
  for (const it of items) totalDataLen += it.length;
  const offSize = cffIndexOffsetSize(totalDataLen + 1);

  const header = Buffer.alloc(3 + (count + 1) * offSize);
  header.writeUInt16BE(count, 0);
  header.writeUInt8(offSize, 2);

  let curOff = 1;
  const writeOffset = (off: number, pos: number) => {
    for (let b = offSize - 1; b >= 0; b--) {
      header.writeUInt8((off >> (b * 8)) & 0xff, pos + (offSize - 1 - b));
    }
  };

  writeOffset(curOff, 3);
  for (let i = 0; i < count; i++) {
    curOff += items[i].length;
    writeOffset(curOff, 3 + (i + 1) * offSize);
  }

  return Buffer.concat([header, ...items]);
}

const CFF_INDEX_MAX_OFFSET_SIZE = 4;
const CFF_STANDARD_STRING_COUNT = 391;
/** Glyphs after .notdef that a charset can name: custom string ids run from 391 to the 16-bit limit 65535. */
const CFF_MAX_NAMED_GLYPHS = 0xffff - CFF_STANDARD_STRING_COUNT + 1;
const CFF_OP_RMOVETO = 21;
const CFF_OP_RLINETO = 5;
const CFF_OP_RRCURVETO = 8;
const CFF_OP_ENDCHAR = 14;
const CFF_DICT_OP_FONT_BBOX = 5;
const CFF_DICT_OP_CHARSET = 15;
const CFF_DICT_OP_CHARSTRINGS = 17;
const CFF_DICT_OP_PRIVATE = 18;
const CFF_DICT_OP_DEFAULT_WIDTH_X = 20;
const CFF_DICT_OP_NOMINAL_WIDTH_X = 21;
const CFF_DICT_INT32_PREFIX = 29;
const CFF_TYPE2_FIXED_PREFIX = 255;
const CFF_DEFAULT_WIDTH_X = 1000;
const CFF_NOMINAL_WIDTH_X = 0;
const CFF_HEADER = [0x01, 0x00, 0x04, 0x02]; // major, minor, hdrSize, offSize
/** Type 2 operands are 16.16 fixed point, so their integer part must fit 16 signed bits. */
const TYPE2_OPERAND_LIMIT = 32768;
const FIXED_16_16_SCALE = 65536;
/** A quadratic Bezier elevates exactly to a cubic whose controls sit two thirds of the way to the quadratic control. */
const QUADRATIC_TO_CUBIC_WEIGHT = 2 / 3;

interface OutlinePoint {
  x: number;
  y: number;
}

interface OutlineSegment {
  from: OutlinePoint;
  /** Quadratic control point; absent for a straight line. */
  control?: OutlinePoint;
  to: OutlinePoint;
}

function encodeDictInt32(value: number): number[] {
  return [CFF_DICT_INT32_PREFIX, (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

/** Appends a Type 2 charstring operand directly into `out`: a compact integer, or 16.16 fixed point when fractional. */
function pushType2Operand(out: number[], value: number, subject: string): void {
  const fixed = Math.round(value * FIXED_16_16_SCALE);
  if (!Number.isFinite(fixed) || Math.abs(fixed) >= TYPE2_OPERAND_LIMIT * FIXED_16_16_SCALE) {
    throw new ConversionFailedError(
      `Cannot convert ${subject} to CFF: the value ${value} is outside the range of a Type 2 charstring operand (|value| < ${TYPE2_OPERAND_LIMIT}).`
    );
  }
  if (fixed % FIXED_16_16_SCALE === 0) {
    pushCffNumber(out, fixed / FIXED_16_16_SCALE);
    return;
  }
  out.push(CFF_TYPE2_FIXED_PREFIX, (fixed >>> 24) & 0xff, (fixed >>> 16) & 0xff, (fixed >>> 8) & 0xff, fixed & 0xff);
}

/**
 * Splits a TrueType contour into line and quadratic segments. Consecutive off-curve points imply an
 * on-curve point halfway between them, and a contour may start on an off-curve point. The segments
 * form a closed loop: a closing line is added when the last point is not the first. Returns null for
 * a contour with fewer than two points.
 */
function trueTypeContourToSegments(contour: GlyphPoint[]): OutlineSegment[] | null {
  if (contour.length < FEWEST_DISTINCT_POINTS_PER_CONTOUR) return null;
  const ring: GlyphPoint[] = [];
  contour.forEach((point, i) => {
    const next = contour[(i + 1) % contour.length];
    ring.push(point);
    if (!point.onCurve && !next.onCurve) {
      ring.push({ x: (point.x + next.x) / 2, y: (point.y + next.y) / 2, onCurve: true });
    }
  });
  const firstOn = ring.findIndex((point) => point.onCurve);
  const rotated = [...ring.slice(firstOn), ...ring.slice(0, firstOn)];
  const start: OutlinePoint = { x: rotated[0].x, y: rotated[0].y };

  const segments: OutlineSegment[] = [];
  let pen = start;
  let i = 1;
  while (i < rotated.length) {
    const point = rotated[i];
    if (point.onCurve) {
      segments.push({ from: pen, to: { x: point.x, y: point.y } });
      pen = { x: point.x, y: point.y };
      i += 1;
    } else {
      // After expansion an off-curve point is always followed by an on-curve one (the start when wrapping).
      const end = rotated[(i + 1) % rotated.length];
      segments.push({ from: pen, control: { x: point.x, y: point.y }, to: { x: end.x, y: end.y } });
      pen = { x: end.x, y: end.y };
      i += 2;
    }
  }
  if (pen.x !== start.x || pen.y !== start.y) segments.push({ from: pen, to: start });
  return segments;
}

/** The same loop traversed backwards from the same start point. */
function reverseSegments(segments: OutlineSegment[]): OutlineSegment[] {
  return segments
    .map((segment) => ({ from: segment.to, control: segment.control, to: segment.from }))
    .reverse();
}

interface CffWidthBases {
  defaultWidthX: number;
  nominalWidthX: number;
}

/**
 * Picks the Private DICT width bases. A charstring stores its advance as a delta from nominalWidthX
 * and a delta must stay within the Type 2 operand range, so advances from 32768 up (valid in a
 * font with up to 16384 units per em) need a nominal width near them. Fonts whose advances all fit
 * keep the fixed bases; otherwise the most frequent advance becomes defaultWidthX and the median
 * nominalWidthX, or the middle of the range when the median is too far from the extremes.
 */
function chooseCffWidthBases(advances: number[]): CffWidthBases {
  const fixed = { defaultWidthX: CFF_DEFAULT_WIDTH_X, nominalWidthX: CFF_NOMINAL_WIDTH_X };
  if (advances.every((advance) => Math.abs(advance - fixed.nominalWidthX) < TYPE2_OPERAND_LIMIT)) return fixed;
  const counts = new Map<number, number>();
  for (const advance of advances) counts.set(advance, (counts.get(advance) ?? 0) + 1);
  let defaultWidthX = advances[0];
  let defaultCount = 0;
  for (const [advance, count] of counts) {
    if (count > defaultCount || (count === defaultCount && advance < defaultWidthX)) {
      defaultWidthX = advance;
      defaultCount = count;
    }
  }
  const sorted = advances.toSorted((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const fits = (nominal: number): boolean => advances.every((advance) => Math.abs(advance - nominal) < TYPE2_OPERAND_LIMIT);
  const midrange = Math.floor((sorted[0] + sorted[sorted.length - 1]) / 2);
  return { defaultWidthX, nominalWidthX: fits(median) ? median : midrange };
}

/**
 * Encodes glyph outlines as a Type 2 charstring. Quadratics become exact cubics (control points two
 * thirds of the way to the quadratic control). Points are tracked as absolute 16.16 values, so the
 * deltas never accumulate rounding error and every on-curve point lands exactly where the glyf
 * table has it. Contours are reversed: TrueType outer contours run clockwise, CFF counter-clockwise.
 */
function encodeCharstring(contours: GlyphPoint[][], advWidth: number, nominalWidthX: number, subject: string): Buffer {
  const bytes: number[] = [];
  pushType2Operand(bytes, advWidth - nominalWidthX, subject);
  let penX = 0;
  let penY = 0;
  const pushMoveBy = (x: number, y: number): void => {
    const snappedX = Math.round(x * FIXED_16_16_SCALE) / FIXED_16_16_SCALE;
    const snappedY = Math.round(y * FIXED_16_16_SCALE) / FIXED_16_16_SCALE;
    const dx = snappedX - penX;
    const dy = snappedY - penY;
    penX += dx;
    penY += dy;
    pushType2Operand(bytes, dx, subject);
    pushType2Operand(bytes, dy, subject);
  };

  for (let c = 0; c < contours.length; c++) {
    const forward = trueTypeContourToSegments(contours[c]);
    if (forward === null) continue;
    const segments = reverseSegments(forward);
    const start = segments[0].from;
    const penBeforeX = penX;
    const penBeforeY = penY;
    const contourStartLen = bytes.length;
    pushMoveBy(start.x, start.y);
    bytes.push(CFF_OP_RMOVETO);
    const bodyStartLen = bytes.length;
    const lastIndex = segments.length - 1;
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      const isClosingLine =
        index === lastIndex && segment.control === undefined && segment.to.x === start.x && segment.to.y === start.y;
      if (isClosingLine) continue; // the subpath closes implicitly back to its start
      if (segment.control === undefined) {
        const snappedToX = Math.round(segment.to.x * FIXED_16_16_SCALE) / FIXED_16_16_SCALE;
        const snappedToY = Math.round(segment.to.y * FIXED_16_16_SCALE) / FIXED_16_16_SCALE;
        if (snappedToX === penX && snappedToY === penY) continue;
        pushMoveBy(segment.to.x, segment.to.y);
        bytes.push(CFF_OP_RLINETO);
        continue;
      }
      const { from, control, to } = segment;
      pushMoveBy(
        from.x + QUADRATIC_TO_CUBIC_WEIGHT * (control.x - from.x),
        from.y + QUADRATIC_TO_CUBIC_WEIGHT * (control.y - from.y)
      );
      pushMoveBy(
        to.x + QUADRATIC_TO_CUBIC_WEIGHT * (control.x - to.x),
        to.y + QUADRATIC_TO_CUBIC_WEIGHT * (control.y - to.y)
      );
      pushMoveBy(to.x, to.y);
      bytes.push(CFF_OP_RRCURVETO);
    }
    if (bytes.length === bodyStartLen) {
      bytes.length = contourStartLen;
      penX = penBeforeX;
      penY = penBeforeY;
    }
  }

  bytes.push(CFF_OP_ENDCHAR);
  return Buffer.from(bytes);
}

/**
 * Builds an OpenType CFF table (Adobe TN 5176) from glyph contours: one Type 2 charstring per
 * glyph, a charset naming the glyphs with custom strings, and a Top DICT whose FontBBox is the
 * supplied box (or the extent of the glyph points).
 */
export function buildCffTable(
  fontFamily: string,
  glyphData: Array<{ contours: GlyphPoint[][]; advWidth: number }>,
  options: { fontBBox?: [number, number, number, number]; glyphNames?: string[] } = {}
): Buffer {
  const fontName = (fontFamily || 'FileFairyFont').replace(/[^a-zA-Z0-9]/g, '') || 'CustomFont';
  const nameIndex = buildCffIndex([Buffer.from(fontName, 'ascii')]);

  if (glyphData.length - 1 > CFF_MAX_NAMED_GLYPHS) {
    throw new ConversionFailedError(
      `Cannot write the CFF table: a charset names its glyphs with 16-bit string ids, so it holds at most ${CFF_MAX_NAMED_GLYPHS + 1} glyphs (the font has ${glyphData.length}).`
    );
  }
  const { defaultWidthX, nominalWidthX } = chooseCffWidthBases(glyphData.map((glyph) => glyph.advWidth));
  const charStrings = glyphData.map((glyph, g) => encodeCharstring(glyph.contours, glyph.advWidth, nominalWidthX, `glyph ${g}`));
  const charStringsIndex = buildCffIndex(charStrings);

  // Glyphs after .notdef are named by custom strings, whose string ids start after the standard strings.
  const glyphNames = resolveGlyphNames(options.glyphNames, glyphData.length);
  const stringIndex = buildCffIndex(glyphNames.slice(1).map((name) => Buffer.from(name, 'ascii')));
  const charset = Buffer.alloc(1 + Math.max(0, glyphData.length - 1) * 2); // format 0
  for (let g = 1; g < glyphData.length; g++) {
    charset.writeUInt16BE(CFF_STANDARD_STRING_COUNT + g - 1, 1 + (g - 1) * 2);
  }
  const globalSubrsIndex = buildCffIndex([]);

  let bbox = options.fontBBox;
  if (bbox === undefined) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, hasPoint = false;
    for (const glyph of glyphData) {
      for (const contour of glyph.contours) {
        for (const pt of contour) {
          hasPoint = true;
          if (pt.x < minX) minX = pt.x;
          if (pt.y < minY) minY = pt.y;
          if (pt.x > maxX) maxX = pt.x;
          if (pt.y > maxY) maxY = pt.y;
        }
      }
    }
    bbox = hasPoint ? [Math.floor(minX), Math.floor(minY), Math.ceil(maxX), Math.ceil(maxY)] : [0, 0, 0, 0];
  }

  const privateDict = Buffer.from([
    ...encodeCffNumber(defaultWidthX),
    CFF_DICT_OP_DEFAULT_WIDTH_X,
    ...encodeCffNumber(nominalWidthX),
    CFF_DICT_OP_NOMINAL_WIDTH_X,
  ]);

  // Offsets are written as fixed-width 32-bit integers, so the Top DICT has the same size on every pass.
  const buildTopDict = (charsetOffset: number, charStringsOffset: number, privateOffset: number): Buffer =>
    Buffer.from([
      ...bbox.flatMap((value) => encodeCffNumber(value)),
      CFF_DICT_OP_FONT_BBOX,
      ...encodeDictInt32(charsetOffset),
      CFF_DICT_OP_CHARSET,
      ...encodeDictInt32(charStringsOffset),
      CFF_DICT_OP_CHARSTRINGS,
      ...encodeCffNumber(privateDict.length),
      ...encodeDictInt32(privateOffset),
      CFF_DICT_OP_PRIVATE,
    ]);
  const topDictSize = buildCffIndex([buildTopDict(0, 0, 0)]).length;
  const charsetOffset = CFF_HEADER.length + nameIndex.length + topDictSize + stringIndex.length + globalSubrsIndex.length;
  const charStringsOffset = charsetOffset + charset.length;
  const privateOffset = charStringsOffset + charStringsIndex.length;
  const topDictIndex = buildCffIndex([buildTopDict(charsetOffset, charStringsOffset, privateOffset)]);

  return Buffer.concat([
    Buffer.from(CFF_HEADER),
    nameIndex,
    topDictIndex,
    stringIndex,
    globalSubrsIndex,
    charset,
    charStringsIndex,
    privateDict,
  ]);
}

/** One glyph encoded as a simple glyf record, with the statistics maxp, hmtx and head need. */
export interface EncodedGlyph {
  data: Buffer;
  numPoints: number;
  numContours: number;
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
}

function glyfDelta(value: number, axis: string): number {
  if (!Number.isInteger(value) || value < INT16_MIN || value > INT16_MAX) {
    throw new ConversionFailedError(
      `Cannot write a glyf outline: a ${axis} step of ${value} does not fit the 16-bit coordinate deltas of the glyf format.`
    );
  }
  return value;
}

/**
 * Encodes contours as one simple glyf record (no instructions, 16-bit deltas). Returns null for a
 * glyph without contours. Coordinates and deltas outside the 16-bit range, and glyphs with more
 * than 65,535 points, throw a ConversionFailedError.
 */
export function encodeGlyfGlyph(contours: GlyphPoint[][]): EncodedGlyph | null {
  const numContours = contours.length;
  if (numContours === 0) return null;
  let totalPts = 0, xMin = INT16_MAX, yMin = INT16_MAX, xMax = INT16_MIN, yMax = INT16_MIN;
  for (let c = 0; c < numContours; c++) {
    const contour = contours[c];
    if (contour.length === 0) throw new ConversionFailedError('Cannot write a glyf outline: a contour has no points.');
    totalPts += contour.length;
    for (let p = 0; p < contour.length; p++) {
      const pt = contour[p];
      if (pt.x < xMin) xMin = pt.x;
      if (pt.y < yMin) yMin = pt.y;
      if (pt.x > xMax) xMax = pt.x;
      if (pt.y > yMax) yMax = pt.y;
    }
  }
  if (totalPts > TRUETYPE_MAX_POINTS_PER_GLYPH) {
    throw new ConversionFailedError(`Cannot write a glyf outline: ${totalPts} points exceed the limit of ${TRUETYPE_MAX_POINTS_PER_GLYPH}.`);
  }
  const flagsOffset = GLYF_HEADER_BYTES + numContours * GLYF_COORDINATE_BYTES + GLYF_INSTRUCTION_LENGTH_BYTES;
  const xOffset = flagsOffset + totalPts;
  const yOffset = xOffset + totalPts * GLYF_COORDINATE_BYTES;
  const bodyLen = yOffset + totalPts * GLYF_COORDINATE_BYTES;
  const out = Buffer.alloc(bodyLen + (bodyLen % GLYF_ALIGNMENT));
  out.writeInt16BE(numContours, 0);
  out.writeInt16BE(glyfDelta(xMin, 'x'), 2);
  out.writeInt16BE(glyfDelta(yMin, 'y'), 4);
  out.writeInt16BE(glyfDelta(xMax, 'x'), 6);
  out.writeInt16BE(glyfDelta(yMax, 'y'), 8);
  let lastPoint = -1, ptIdx = 0, lastX = 0, lastY = 0;
  for (let c = 0; c < numContours; c++) {
    const contour = contours[c];
    lastPoint += contour.length;
    out.writeUInt16BE(lastPoint, GLYF_HEADER_BYTES + c * GLYF_COORDINATE_BYTES);
    for (let p = 0; p < contour.length; p++) {
      const pt = contour[p];
      out[flagsOffset + ptIdx] = pt.onCurve ? GLYF_FLAG_ON_CURVE : 0;
      out.writeInt16BE(glyfDelta(pt.x - lastX, 'x'), xOffset + ptIdx * GLYF_COORDINATE_BYTES);
      out.writeInt16BE(glyfDelta(pt.y - lastY, 'y'), yOffset + ptIdx * GLYF_COORDINATE_BYTES);
      lastX = pt.x;
      lastY = pt.y;
      ptIdx++;
    }
  }
  return { data: out, numPoints: totalPts, numContours, xMin, yMin, xMax, yMax };
}

/** Accumulates glyf records one glyph at a time and finishes with glyf, loca (long format) and maxp. */
export class GlyfTableBuilder {
  private readonly chunks: Buffer[] = [];
  private readonly offsets: number[] = [0];
  private glyfLength = 0;
  private maxPoints = 0;
  private maxContours = 0;
  private totalPoints = 0;

  constructor(private readonly pointBudget: number) {}

  /** Adds the next glyph (contours may be empty) and returns its encoding, or null when it is empty. */
  add(contours: GlyphPoint[][]): EncodedGlyph | null {
    const encoded = encodeGlyfGlyph(contours);
    if (encoded !== null) {
      this.totalPoints += encoded.numPoints;
      if (this.totalPoints > this.pointBudget) {
        throw new ConversionFailedError(
          `Cannot convert the font to TrueType: its outlines need more than ${this.pointBudget} points in total.`
        );
      }
      this.chunks.push(encoded.data);
      this.glyfLength += encoded.data.length;
      this.maxPoints = Math.max(this.maxPoints, encoded.numPoints);
      this.maxContours = Math.max(this.maxContours, encoded.numContours);
    }
    this.offsets.push(this.glyfLength);
    return encoded;
  }

  finish(): { glyf: Buffer; loca: Buffer; indexToLocFormat: number; maxp: Buffer } {
    const loca = Buffer.alloc(this.offsets.length * LOCA_LONG_ENTRY_BYTES);
    this.offsets.forEach((offset, i) => loca.writeUInt32BE(offset, i * LOCA_LONG_ENTRY_BYTES));

    const maxp = Buffer.alloc(MAXP_VERSION_1_BYTES);
    maxp.writeUInt32BE(MAXP_VERSION_1, 0);
    maxp.writeUInt16BE(this.offsets.length - 1, MAXP_NUM_GLYPHS_OFFSET);
    maxp.writeUInt16BE(this.maxPoints, MAXP_MAX_POINTS_OFFSET);
    maxp.writeUInt16BE(this.maxContours, MAXP_MAX_CONTOURS_OFFSET);
    return { glyf: Buffer.concat(this.chunks), loca, indexToLocFormat: LOCA_FORMAT_LONG, maxp };
  }
}

/**
 * Builds standard TrueType 'glyf' and 'loca' tables from glyph outlines.
 */
export function buildGlyfAndLoca(
  glyphData: Array<{ contours: GlyphPoint[][]; advWidth: number }>
): {
  glyf: Buffer;
  loca: Buffer;
  indexToLocFormat: number;
  maxp: Buffer;
} {
  const builder = new GlyfTableBuilder(Number.POSITIVE_INFINITY);
  for (const g of glyphData) builder.add(g.contours ?? []);
  return builder.finish();
}

/** The font carries no outlines this engine can read (neither glyf nor a parsable CFF table). */
export class FontOutlinesMissingError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'FontOutlinesMissingError';
  }
}

const HEAD_MIN_BYTES = 54;
const HHEA_MIN_BYTES = 36;
const MAXP_MIN_BYTES = 6;
const MAXP_VERSION_1 = 0x00010000;
const MAXP_VERSION_1_BYTES = 32;
const MAXP_NUM_GLYPHS_OFFSET = 4;
const MAXP_MAX_POINTS_OFFSET = 6;
const MAXP_MAX_CONTOURS_OFFSET = 8;
export const MAXP_MAX_ZONES_OFFSET = 14;
export const MAXP_ZONES_WITHOUT_TWILIGHT = 1;
export const HEAD_UNITS_PER_EM_OFFSET = 18;
const HEAD_UNITS_PER_EM_END = 20;
const HEAD_BBOX_OFFSET = 36;
const HEAD_FIELD_BYTES = 2;
const HEAD_INDEX_TO_LOC_FORMAT_OFFSET = 50;
const LOCA_FORMAT_LONG = 1;
const LOCA_LONG_ENTRY_BYTES = 4;
const GLYF_HEADER_BYTES = 10;
const GLYF_COORDINATE_BYTES = 2;
const GLYF_INSTRUCTION_LENGTH_BYTES = 2;
const GLYF_FLAG_ON_CURVE = 0x01;
const GLYF_ALIGNMENT = 2;
export const HHEA_ASCENDER_OFFSET = 4;
export const HHEA_DESCENDER_OFFSET = 6;
export const HHEA_VERTICAL_METRICS_END = 8;
const HHEA_ADVANCE_WIDTH_MAX_OFFSET = 10;
const HHEA_MIN_LSB_OFFSET = 12;
const HHEA_MIN_RSB_OFFSET = 14;
const HHEA_X_MAX_EXTENT_OFFSET = 16;
const HHEA_NUMBER_OF_HMETRICS_OFFSET = 34;
export const MIN_UNITS_PER_EM = 16;
export const MAX_UNITS_PER_EM = 16384;
const DEFAULT_UNITS_PER_EM = 1000;
/** Ascent as a share of the em when a font has no hhea table to read it from. */
export const DEFAULT_ASCENT_PER_EM = 0.8;
export const TRUETYPE_MAX_POINTS_PER_GLYPH = 0xffff;
export const INT16_MIN = -0x8000;
export const INT16_MAX = 0x7fff;
export const UINT16_MAX = 0xffff;
const SFNT_VERSION_TRUETYPE = 0x00010000;
/** Cubic to quadratic approximation error allowed per em (CFF and SVG outlines), so 0.5 font units at 1000 units per em. */
export const QUADRATIC_TOLERANCE_PER_EM = 0.0005;
export const FEWEST_DISTINCT_POINTS_PER_CONTOUR = 2;
const FONT_MATRIX_IDENTITY_EPSILON = 1e-9;
const SVG_PATH_DECIMALS = 100;
/** Output points allowed across all glyphs of an SVG font; far above real fonts, and it bounds hostile input. */
export const SVG_FONT_MAX_TOTAL_POINTS = 4_000_000;
/**
 * Output points allowed across all glyphs of a CFF conversion: a floor for small fonts plus a share
 * per byte of CFF table, so a tiny table cannot expand into a huge glyf table.
 */
const CFF_BASE_OUTPUT_POINTS = 250_000;
const CFF_OUTPUT_POINTS_PER_TABLE_BYTE = 2;
/**
 * Output points allowed whatever the table size (padding must not buy a bigger budget). The largest
 * real CFF tables measured need about 4.5 million; 12 million points are a 60 MB glyf table.
 */
const CFF_ABSOLUTE_MAX_OUTPUT_POINTS = 12_000_000;
/**
 * Characters of SVG path data allowed across all glyphs of a CFF to SVG conversion. The largest real
 * font measured (4.1 million line segments) writes about 50 million; the cap keeps the document far
 * below the string length limit of the runtime.
 */
export const CFF_SVG_MAX_PATH_CHARS = 96_000_000;
/** Coordinates beyond this magnitude are not written to an SVG path (no exponent notation, no overflow). */
const SVG_MAX_COORDINATE_MAGNITUDE = 1e9;

function makeSfntTable(tag: string, data: Buffer): SfntTable {
  return { tag, checkSum: calculateTableChecksum(data), offset: 0, length: data.length, data };
}

function requireTable(font: ParsedFont, tag: string, minBytes: number): Buffer {
  const table = font.tables[tag];
  if (!table || table.data.length < minBytes) {
    throw new ConversionFailedError(
      `Cannot convert the font: the '${tag}' table is missing or shorter than ${minBytes} bytes.`
    );
  }
  return table.data;
}

/** Units per em from head, or the default when the font has no usable head table. */
export function readUnitsPerEm(font: ParsedFont): number {
  const head = font.tables['head'];
  if (!head || head.data.length < HEAD_UNITS_PER_EM_END) return DEFAULT_UNITS_PER_EM;
  return head.data.readUInt16BE(HEAD_UNITS_PER_EM_OFFSET);
}

/**
 * Advance width of a glyph from hmtx: glyphs past the long metrics share the last advance. Returns
 * `fallback` when the font has no usable hmtx entry.
 */
export function readAdvanceWidth(hmtx: Buffer | undefined, metrics: number, glyphId: number, fallback: number): number {
  if (!hmtx || metrics < 1) return fallback;
  const offset = Math.min(glyphId, metrics - 1) * HMTX_LONG_METRIC_BYTES;
  if (offset + HMTX_BEARING_ONLY_BYTES > hmtx.length) return fallback;
  return hmtx.readUInt16BE(offset);
}

/**
 * Reads the advance widths of the first `numGlyphs` glyphs from hmtx/hhea. Returns null when the
 * font has no hmtx; a table that is too short for its declared metrics is rejected.
 */
function readHorizontalAdvances(font: ParsedFont, numGlyphs: number): number[] | null {
  const hmtx = font.tables['hmtx'];
  if (!hmtx) return null;
  const hhea = requireTable(font, 'hhea', HHEA_MIN_BYTES);
  const metrics = hhea.readUInt16BE(HHEA_NUMBER_OF_HMETRICS_OFFSET);
  const requiredBytes = metrics * HMTX_LONG_METRIC_BYTES + (numGlyphs - metrics) * HMTX_BEARING_ONLY_BYTES;
  if (metrics < 1 || metrics > numGlyphs || hmtx.data.length < requiredBytes) {
    throw new ConversionFailedError(
      `Invalid font: 'hhea' declares ${metrics} horizontal metrics but 'hmtx' (${hmtx.data.length} bytes) cannot hold them for ${numGlyphs} glyphs.`
    );
  }
  return Array.from({ length: numGlyphs }, (_, g) => readAdvanceWidth(hmtx.data, metrics, g, 0));
}

/**
 * Scales a CFF FontMatrix to the units of the head table (matrix x unitsPerEm). Returns null when
 * the result is the identity, which is the normal case.
 */
function fontMatrixToUnits(matrix: CffMatrix | null, unitsPerEm: number): CffMatrix | null {
  if (matrix === null) return null;
  const scaled: CffMatrix = [
    matrix[0] * unitsPerEm,
    matrix[1] * unitsPerEm,
    matrix[2] * unitsPerEm,
    matrix[3] * unitsPerEm,
    matrix[4] * unitsPerEm,
    matrix[5] * unitsPerEm,
  ];
  const [a, b, c, d] = scaled;
  if (!scaled.every(Number.isFinite) || Math.abs(a * d - b * c) < FONT_MATRIX_IDENTITY_EPSILON) {
    throw new ConversionFailedError('Cannot convert the CFF font: its FontMatrix is singular or not finite.');
  }
  const identity = [1, 0, 0, 1, 0, 0];
  if (scaled.every((v, i) => Math.abs(v - identity[i]) < FONT_MATRIX_IDENTITY_EPSILON)) return null;
  return scaled;
}

function transformPoint(pt: { x: number; y: number }, m: CffMatrix | null): { x: number; y: number } {
  if (m === null) return pt;
  return { x: m[0] * pt.x + m[2] * pt.y + m[4], y: m[1] * pt.x + m[3] * pt.y + m[5] };
}

export function roundedGlyphPoint(pt: { x: number; y: number }, onCurve: boolean, subject: string): GlyphPoint {
  const x = Math.round(pt.x);
  const y = Math.round(pt.y);
  if (![x, y].every((v) => Number.isFinite(v) && v >= INT16_MIN && v <= INT16_MAX)) {
    throw new ConversionFailedError(
      `${subject} has a coordinate (${pt.x}, ${pt.y}) outside the 16-bit glyf range.`
    );
  }
  return { x, y, onCurve };
}

function sameOnCurvePoint(a: GlyphPoint, b: GlyphPoint): boolean {
  return a.onCurve && b.onCurve && a.x === b.x && a.y === b.y;
}

/** Drops consecutive repeated on-curve points and the end point of a subpath that returns to its start. */
export function dropRepeatedPoints(points: GlyphPoint[]): GlyphPoint[] {
  const kept: GlyphPoint[] = [];
  for (const pt of points) {
    const previous = kept.at(-1);
    if (previous === undefined || !sameOnCurvePoint(previous, pt)) kept.push(pt);
  }
  const last = kept.at(-1);
  if (kept.length > 1 && last !== undefined && sameOnCurvePoint(kept[0], last)) kept.pop();
  return kept;
}

/** One CFF subpath as TrueType points: lines stay on-curve points, each cubic becomes a quadratic chain. */
function cffContourToPoints(contour: CffContour, matrix: CffMatrix | null, tolerance: number, glyphId: number): GlyphPoint[] {
  const subject = `Cannot convert the CFF font to TrueType: glyph ${glyphId}`;
  const start = transformPoint(contour.start, matrix);
  const points: GlyphPoint[] = [roundedGlyphPoint(start, true, subject)];
  let current = start;
  for (const segment of contour.segments) {
    const to = transformPoint(segment.to, matrix);
    if (segment.kind === 'line') {
      points.push(roundedGlyphPoint(to, true, subject));
    } else {
      const c1 = transformPoint(segment.c1, matrix);
      const c2 = transformPoint(segment.c2, matrix);
      for (const piece of cubicToQuadraticBezier(current, c1, c2, to, tolerance)) {
        points.push(roundedGlyphPoint(piece.q, false, subject), roundedGlyphPoint(piece.p, true, subject));
      }
    }
    current = to;
    // Stop early: a hostile glyph must not build millions of points before the size check below.
    if (points.length > TRUETYPE_MAX_POINTS_PER_GLYPH) {
      throw new ConversionFailedError(
        `Cannot convert the CFF font to TrueType: glyph ${glyphId} needs more than ${TRUETYPE_MAX_POINTS_PER_GLYPH} points.`
      );
    }
  }
  return dropRepeatedPoints(points);
}

/**
 * Converts one CFF glyph to TrueType contours: cubic curves become chains of quadratics, points are
 * rounded to the integer grid, and every contour is reversed (CFF outer contours run
 * counter-clockwise, TrueType outer contours clockwise; both fill rules are non-zero winding).
 */
function cffGlyphToTrueTypeContours(glyph: CffGlyph, matrix: CffMatrix | null, tolerance: number): GlyphPoint[][] {
  // A mirroring FontMatrix already turns counter-clockwise outer contours clockwise.
  const flipsOrientation = matrix !== null && matrix[0] * matrix[3] - matrix[1] * matrix[2] < 0;
  const contours: GlyphPoint[][] = [];
  let totalPoints = 0;
  for (const contour of glyph.contours) {
    const points = cffContourToPoints(contour, matrix, tolerance, glyph.glyphId);
    if (points.length < FEWEST_DISTINCT_POINTS_PER_CONTOUR) continue;
    totalPoints += points.length;
    if (totalPoints > TRUETYPE_MAX_POINTS_PER_GLYPH) {
      throw new ConversionFailedError(
        `Cannot convert the CFF font to TrueType: glyph ${glyph.glyphId} needs more than ${TRUETYPE_MAX_POINTS_PER_GLYPH} points.`
      );
    }
    contours.push(flipsOrientation ? points : points.toReversed());
  }
  return contours;
}

/**
 * Collects hmtx, hhea and head figures glyph by glyph: each glyph's left side bearing is its xMin,
 * and the font-wide extents come from the converted points.
 */
export class HorizontalMetricsBuilder {
  private readonly advances: number[] = [];
  private readonly bearings: number[] = [];
  private maxAdvance = 0;
  private box: GlyphBounds | null = null;
  private minLsb = INT16_MAX;
  private minRsb = INT16_MAX;
  private xMaxExtent = INT16_MIN;

  get numberOfMetrics(): number {
    return shortestLongMetrics(this.advances);
  }

  get table(): Buffer {
    return compactHmtx(this.advances, this.bearings);
  }

  add(advance: number, bounds: GlyphBounds | null): void {
    this.advances.push(advance);
    this.bearings.push(bounds === null ? 0 : bounds.xMin);
    this.maxAdvance = Math.max(this.maxAdvance, advance);
    if (bounds === null) return;
    this.box = this.box === null ? { ...bounds } : unionBounds(this.box, bounds);
    this.minLsb = Math.min(this.minLsb, bounds.xMin);
    this.minRsb = Math.min(this.minRsb, advance - bounds.xMax);
    this.xMaxExtent = Math.max(this.xMaxExtent, bounds.xMax);
  }

  /** Writes the collected figures into the head and hhea tables (copies owned by the caller). */
  applyTo(head: Buffer, hhea: Buffer): void {
    const box = this.box ?? { xMin: 0, yMin: 0, xMax: 0, yMax: 0 };
    const rsb = this.box === null ? 0 : this.minRsb;
    if (rsb < INT16_MIN || rsb > INT16_MAX) {
      throw new ConversionFailedError('Cannot convert the CFF font to TrueType: a right side bearing exceeds the 16-bit range.');
    }
    head.writeInt16BE(box.xMin, HEAD_BBOX_OFFSET);
    head.writeInt16BE(box.yMin, HEAD_BBOX_OFFSET + HEAD_FIELD_BYTES);
    head.writeInt16BE(box.xMax, HEAD_BBOX_OFFSET + 2 * HEAD_FIELD_BYTES);
    head.writeInt16BE(box.yMax, HEAD_BBOX_OFFSET + 3 * HEAD_FIELD_BYTES);
    head.writeInt16BE(LOCA_FORMAT_LONG, HEAD_INDEX_TO_LOC_FORMAT_OFFSET);

    hhea.writeUInt16BE(this.maxAdvance, HHEA_ADVANCE_WIDTH_MAX_OFFSET);
    hhea.writeInt16BE(this.box === null ? 0 : this.minLsb, HHEA_MIN_LSB_OFFSET);
    hhea.writeInt16BE(rsb, HHEA_MIN_RSB_OFFSET);
    hhea.writeInt16BE(this.box === null ? 0 : this.xMaxExtent, HHEA_X_MAX_EXTENT_OFFSET);
    hhea.writeUInt16BE(this.numberOfMetrics, HHEA_NUMBER_OF_HMETRICS_OFFSET);
  }
}

interface GlyphBounds {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
}

function unionBounds(a: GlyphBounds, b: GlyphBounds): GlyphBounds {
  return {
    xMin: Math.min(a.xMin, b.xMin),
    yMin: Math.min(a.yMin, b.yMin),
    xMax: Math.max(a.xMax, b.xMax),
    yMax: Math.max(a.yMax, b.yMax),
  };
}

function checkedAdvanceWidth(advance: number, glyphId: number): number {
  if (!Number.isInteger(advance) || advance < 0 || advance > UINT16_MAX) {
    throw new ConversionFailedError(`Cannot convert the CFF font: glyph ${glyphId} has the advance width ${advance}.`);
  }
  return advance;
}

/**
 * Converts an OpenType CFF font to TrueType: interprets every Type 2 charstring, rebuilds
 * glyf/loca/maxp/hmtx from the real outlines, updates head and hhea, and drops the CFF table.
 * Glyphs are interpreted, converted and encoded one at a time so that memory stays proportional to
 * the output, which is itself capped.
 */
function convertCffFontToTrueType(font: ParsedFont): ParsedFont {
  const cffData = font.tables['CFF '].data;
  const head = Buffer.from(requireTable(font, 'head', HEAD_MIN_BYTES));
  const hhea = Buffer.from(requireTable(font, 'hhea', HHEA_MIN_BYTES));
  const maxpSource = requireTable(font, 'maxp', MAXP_MIN_BYTES);

  const unitsPerEm = head.readUInt16BE(HEAD_UNITS_PER_EM_OFFSET);
  if (unitsPerEm < MIN_UNITS_PER_EM || unitsPerEm > MAX_UNITS_PER_EM) {
    throw new ConversionFailedError(`Invalid font: head.unitsPerEm ${unitsPerEm} is outside ${MIN_UNITS_PER_EM}-${MAX_UNITS_PER_EM}.`);
  }
  const cff = parseCff(cffData);
  const declaredGlyphs = maxpSource.readUInt16BE(MAXP_NUM_GLYPHS_OFFSET);
  if (cff.numGlyphs !== declaredGlyphs) {
    throw new ConversionFailedError(
      `Invalid font: the CFF table holds ${cff.numGlyphs} glyphs but 'maxp' declares ${declaredGlyphs}.`
    );
  }

  const tolerance = unitsPerEm * QUADRATIC_TOLERANCE_PER_EM;
  // Advances come from hmtx when the font has one (the OpenType authority), else from the charstrings.
  const hmtxAdvances = readHorizontalAdvances(font, cff.numGlyphs);
  const pointBudget = Math.min(
    CFF_BASE_OUTPUT_POINTS + CFF_OUTPUT_POINTS_PER_TABLE_BYTE * cffData.length,
    CFF_ABSOLUTE_MAX_OUTPUT_POINTS
  );
  const glyf = new GlyfTableBuilder(pointBudget);
  const metrics = new HorizontalMetricsBuilder();
  for (let g = 0; g < cff.numGlyphs; g++) {
    const glyph = cff.glyph(g);
    const contours = cffGlyphToTrueTypeContours(glyph, fontMatrixToUnits(glyph.matrix, unitsPerEm), tolerance);
    const advance = hmtxAdvances === null ? Math.round(glyph.width) : hmtxAdvances[g];
    metrics.add(checkedAdvanceWidth(advance, g), glyf.add(contours));
  }

  const tables = glyfTablesFor(glyf.finish());
  metrics.applyTo(head, hhea);
  const rebuilt = { ...font.tables };
  delete rebuilt['CFF '];
  delete rebuilt['VORG']; // vertical origins exist only for CFF outlines
  Object.assign(rebuilt, tables, {
    head: makeSfntTable('head', head),
    hhea: makeSfntTable('hhea', hhea),
    hmtx: makeSfntTable('hmtx', metrics.table),
  });

  return {
    ...font,
    sfntVersion: SFNT_VERSION_TRUETYPE,
    flavor: 'TrueType',
    numTables: Object.keys(rebuilt).length,
    tables: rebuilt,
  };
}

/** glyf, loca and maxp table entries from a finished glyf builder. */
function glyfTablesFor(built: ReturnType<GlyfTableBuilder['finish']>): Record<string, SfntTable> {
  built.maxp.writeUInt16BE(MAXP_ZONES_WITHOUT_TWILIGHT, MAXP_MAX_ZONES_OFFSET);
  return {
    glyf: makeSfntTable('glyf', built.glyf),
    loca: makeSfntTable('loca', built.loca),
    maxp: makeSfntTable('maxp', built.maxp),
  };
}

function formatSvgNumber(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) > SVG_MAX_COORDINATE_MAGNITUDE) {
    throw new ConversionFailedError(`Cannot write an SVG path: the coordinate ${value} is not a usable finite number.`);
  }
  return String(Math.round(value * SVG_PATH_DECIMALS) / SVG_PATH_DECIMALS);
}

/** Writes CFF contours as an SVG path, keeping the cubic curves exactly. */
function cffContoursToSvgPath(contours: CffContour[], matrix: CffMatrix | null): string {
  const fmt = (pt: { x: number; y: number }): string => {
    const moved = transformPoint(pt, matrix);
    return `${formatSvgNumber(moved.x)} ${formatSvgNumber(moved.y)}`;
  };
  const parts: string[] = [];
  for (const contour of contours) {
    let d = `M${fmt(contour.start)}`;
    for (const segment of contour.segments) {
      if (segment.kind === 'line') {
        d += ` L${fmt(segment.to)}`;
      } else {
        d += ` C${fmt(segment.c1)} ${fmt(segment.c2)} ${fmt(segment.to)}`;
      }
    }
    parts.push(`${d} Z`);
  }
  return parts.join(' ');
}

/**
 * Reads the glyphs of an OpenType CFF font as SVG paths with their advances: .notdef always, other
 * glyphs only when a character or a name addresses them. The path data of all glyphs together is
 * bounded by `maxPathChars`.
 */
export function readCffGlyphRecords(font: ParsedFont, maxPathChars = CFF_SVG_MAX_PATH_CHARS): SvgGlyphRecord[] {
  const cffTable = font.tables['CFF '];
  if (!cffTable) return [];
  const cff = parseCff(cffTable.data);
  const unitsPerEm = readUnitsPerEm(font);
  const glyphToUnicode = buildGlyphToUnicodeMap(font.tables['cmap']);
  const advances = readHorizontalAdvances(font, cff.numGlyphs);

  const records: SvgGlyphRecord[] = [];
  let pathChars = 0;
  for (let g = 0; g < cff.numGlyphs; g++) {
    const unicode = writableUnicode(glyphToUnicode, g);
    const name = font.glyphNames?.[g] ?? '';
    if (g > 0 && unicode === '' && name === '') continue;
    const glyph = cff.glyph(g);
    const d = cffContoursToSvgPath(glyph.contours, fontMatrixToUnits(glyph.matrix, unitsPerEm));
    pathChars += d.length;
    if (pathChars > maxPathChars) {
      throw new ConversionFailedError(
        `Cannot write an SVG font: the glyph outlines need more than ${maxPathChars} characters of path data.`
      );
    }
    const advance = advances === null ? Math.round(glyph.width) : advances[g];
    records.push({ glyphId: g, unicode, name, d, advWidth: checkedAdvanceWidth(advance, g) });
  }
  return records;
}


/**
 * Extracts real vector glyphs from the CFF table of an OpenType font. Only glyphs the cmap maps to
 * a character are returned, since an SVG font addresses glyphs by character.
 */
export function extractCffGlyphs(
  font: ParsedFont,
  maxPathChars = CFF_SVG_MAX_PATH_CHARS
): Array<{ unicode: string; d: string; advWidth: number }> {
  return readCffGlyphRecords(font, maxPathChars)
    .filter((record) => record.unicode !== '')
    .map(({ unicode, d, advWidth }) => ({ unicode, d, advWidth }));
}

const BITMAP_DATA_HEADER_MIN_BYTES = 4;
const BITMAP_LOCATOR_HEADER_MIN_BYTES = 8;
const BITMAP_STRIKE_COUNT_OFFSET = 4;

function hasValidBitmapPair(dataTable: SfntTable | undefined, locatorTable: SfntTable | undefined): boolean {
  return Boolean(
    dataTable &&
      locatorTable &&
      dataTable.data.length >= BITMAP_DATA_HEADER_MIN_BYTES &&
      locatorTable.data.length >= BITMAP_LOCATOR_HEADER_MIN_BYTES &&
      locatorTable.data.readUInt32BE(BITMAP_STRIKE_COUNT_OFFSET) >= 1
  );
}

function hasBitmapGlyphTables(font: ParsedFont): boolean {
  const sbix = font.tables['sbix'];
  return (
    hasValidBitmapPair(font.tables['CBDT'], font.tables['CBLC']) ||
    hasValidBitmapPair(font.tables['EBDT'], font.tables['EBLC']) ||
    Boolean(sbix && sbix.data.length >= BITMAP_LOCATOR_HEADER_MIN_BYTES && sbix.data.readUInt32BE(BITMAP_STRIKE_COUNT_OFFSET) >= 1)
  );
}

/**
 * Transcodes an OpenType (CFF) font into standard TrueType (glyf/loca) format. A font that already
 * has glyf and loca (or bitmap glyph tables such as CBDT/CBLC, EBDT/EBLC or sbix) is returned
 * unchanged; a font with neither glyf, bitmap strikes nor a parsable CFF table is rejected, since
 * no glyphs can be produced for it.
 */
export function convertFontToTrueType(font: ParsedFont): ParsedFont;
export function convertFontToTrueType(buffer: Buffer): Buffer;
export function convertFontToTrueType(fontOrBuffer: ParsedFont | Buffer): ParsedFont | Buffer;
export function convertFontToTrueType(fontOrBuffer: ParsedFont | Buffer): ParsedFont | Buffer {
  const isBuf = Buffer.isBuffer(fontOrBuffer);
  const font: ParsedFont = isBuf
    ? parseFontToSfnt(
        fontOrBuffer,
        fontOrBuffer.subarray(0, 4).toString('ascii') === 'OTTO' ? 'otf' : 'ttf',
        'FileFairyFont'
      )
    : fontOrBuffer;

  if (font.tables['glyf'] && font.tables['loca']) {
    return isBuf ? encodeSfnt(font, SFNT_VERSION_TRUETYPE) : font;
  }
  if (font.tables['glyf'] || font.tables['loca']) {
    throw new FontOutlinesMissingError("Invalid font: 'glyf' and 'loca' must both be present.");
  }
  if (hasBitmapGlyphTables(font)) {
    return isBuf ? encodeSfnt(font, SFNT_VERSION_TRUETYPE) : font;
  }
  if (font.tables['CFF2']) {
    throw new ConversionFailedError('CFF2 (variable CFF) outlines cannot be converted to TrueType yet.');
  }
  if (!font.tables['CFF ']) {
    throw new FontOutlinesMissingError(
      'Cannot convert to TrueType: the font has no glyph outlines (neither glyf/loca nor a CFF table).'
    );
  }

  const result = convertCffFontToTrueType(font);
  return isBuf ? encodeSfnt(result, SFNT_VERSION_TRUETYPE) : result;
}

const MAXP_VERSION_0_5 = 0x00005000;
const MAXP_VERSION_0_5_BYTES = 6;
const SFNT_VERSION_CFF = 0x4f54544f;
export const POST_VERSION_3 = 0x00030000;
/** TrueType hinting programs: meaningless next to CFF outlines. */
const TRUETYPE_ONLY_TABLES = ['glyf', 'loca', 'cvt ', 'fpgm', 'prep'];

/**
 * Converts a TrueType font to OpenType CFF: reads every glyph from glyf/loca (composites
 * flattened), builds a Type 2 charstring per glyph and swaps the outline tables for 'CFF '.
 */
function convertGlyfFontToCff(font: ParsedFont): ParsedFont {
  const glyfTable = font.tables['glyf'];
  const locaTable = font.tables['loca'];
  if (!glyfTable && !locaTable) {
    throw new FontOutlinesMissingError(
      'Cannot convert to OpenType CFF: the font has no glyph outlines (neither glyf/loca nor a CFF table).'
    );
  }
  if (!glyfTable || !locaTable) {
    throw new FontOutlinesMissingError("Invalid font: 'glyf' and 'loca' must both be present.");
  }
  const head = requireTable(font, 'head', HEAD_MIN_BYTES);
  const maxp = requireTable(font, 'maxp', MAXP_MIN_BYTES);
  const numGlyphs = maxp.readUInt16BE(4);
  const outlines = readGlyfOutlines({
    glyf: glyfTable.data,
    loca: locaTable.data,
    indexToLocFormat: head.readInt16BE(HEAD_INDEX_TO_LOC_FORMAT_OFFSET),
    numGlyphs,
  });
  if (!outlines.some((contours) => contours.length > 0)) {
    throw new FontOutlinesMissingError('Cannot convert to OpenType CFF: none of the font glyphs has an outline.');
  }
  const advances = readHorizontalAdvances(font, numGlyphs);
  if (advances === null) {
    throw new ConversionFailedError("Cannot convert to OpenType CFF: the font has no 'hmtx' table for the glyph advances.");
  }

  const glyphs = outlines.map((contours, g) => ({ contours, advWidth: advances[g] }));
  const cffData = buildCffTable(font.fontFamily || 'FileFairyFont', glyphs, {
    fontBBox: [
      head.readInt16BE(HEAD_BBOX_OFFSET),
      head.readInt16BE(HEAD_BBOX_OFFSET + 2),
      head.readInt16BE(HEAD_BBOX_OFFSET + 4),
      head.readInt16BE(HEAD_BBOX_OFFSET + 6),
    ],
    glyphNames: font.glyphNames,
  });

  const tables = { ...font.tables };
  for (const tag of TRUETYPE_ONLY_TABLES) delete tables[tag];
  tables['CFF '] = makeSfntTable('CFF ', cffData);

  const newMaxp = Buffer.alloc(MAXP_VERSION_0_5_BYTES);
  newMaxp.writeUInt32BE(MAXP_VERSION_0_5, 0);
  newMaxp.writeUInt16BE(numGlyphs, 4);
  tables['maxp'] = makeSfntTable('maxp', newMaxp);

  // CFF fonts name their glyphs in the charset, so 'post' must be version 3.0 (no glyph names).
  const post = tables['post'];
  if (post && post.data.length >= POST_HEADER_BYTES && post.data.readUInt32BE(0) !== POST_VERSION_3) {
    const header = Buffer.from(post.data.subarray(0, POST_HEADER_BYTES));
    header.writeUInt32BE(POST_VERSION_3, 0);
    tables['post'] = makeSfntTable('post', header);
  }

  return {
    ...font,
    sfntVersion: SFNT_VERSION_CFF,
    flavor: 'OTTO',
    numTables: Object.keys(tables).length,
    tables,
  };
}

/**
 * Transcodes a TrueType font (with glyf/loca) into standard OpenType CFF ('OTTO') format. A font
 * that already has a CFF table is returned unchanged; a font without glyph outlines is rejected
 * with FontOutlinesMissingError, since no glyphs can be produced for it.
 */
export function convertFontToOpenTypeCff(font: ParsedFont): ParsedFont;
export function convertFontToOpenTypeCff(buffer: Buffer): Buffer;
export function convertFontToOpenTypeCff(fontOrBuffer: ParsedFont | Buffer): ParsedFont | Buffer;
export function convertFontToOpenTypeCff(fontOrBuffer: ParsedFont | Buffer): ParsedFont | Buffer {
  const isBuf = Buffer.isBuffer(fontOrBuffer);
  const font: ParsedFont = isBuf ? parseFontToSfnt(fontOrBuffer, 'ttf', 'FileFairyFont') : fontOrBuffer;

  if (font.tables['CFF ']) {
    return isBuf ? encodeSfnt(font, SFNT_VERSION_CFF) : font;
  }
  const result = convertGlyfFontToCff(font);
  return isBuf ? encodeSfnt(result, SFNT_VERSION_CFF) : result;
}

