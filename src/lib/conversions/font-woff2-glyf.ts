import {
  GrowBuffer,
  U255_BYTE_1_BASE,
  U255_BYTE_2_BASE,
  U255_ONE_MORE_BYTE_1,
  U255_ONE_MORE_BYTE_2,
  U255_WORD_CODE,
  WOFF2_MAX_DECODED_BYTES,
  WOFF2_MAX_POINTS_PER_GLYPH,
  Woff2FormatError,
  Woff2LimitError,
  truncated,
} from './font-woff2-primitives';

/**
 * The glyf/loca and hmtx transforms of the W3C WOFF2 Recommendation (transformed glyf table format,
 * transformed loca table, transformed hmtx table), in both directions.
 *
 * Layout of the transformed glyf table: a 36 byte header (version, option flags, glyph count, loca
 * format, then the byte sizes of seven streams), followed by the streams: contour counts, point
 * counts per contour, point flags, coordinate triplets plus instruction lengths, composite glyph
 * records, bounding boxes (a bitmap with one bit per glyph, then the explicit boxes) and instructions;
 * an optional bitmap of glyphs whose first flag carries the overlap bit comes last.
 */

const GLYF_TRANSFORM_HEADER_BYTES = 36;
const GLYF_STREAM_COUNT = 7;
const GLYF_SIZE_FIELDS_AT = 8;
const GLYF_OPTION_OVERLAP_BITMAP = 0x0001;
const GLYPH_HEADER_BYTES = 10;
const GLYPH_ALIGNMENT_MASK = 3;
const COMPOSITE_CONTOURS = -1;
const INT16_MIN = -32768;
const INT16_MAX = 32767;
const LOCA_SHORT_MAX_BYTES = 0x1fffe;
const BYTES_PER_UINT16 = 2;
const BYTES_PER_UINT32 = 4;
const BBOX_BYTES = 8;
const MAX_FLAG_RUN = 256;
const BITS_PER_BYTE = 8;
const FIRST_BIT = 0x80;
const BITS_PER_BYTE_MASK = 7;
const BITMAP_WORD_SHIFT = 5;
const BITMAP_WORD_BYTES_SHIFT = 2;
/** Worst case bytes a point adds to a simple glyph: one flag and two coordinate bytes per axis. */
const WORST_BYTES_PER_POINT = 5;

/** sfnt simple glyph flags. */
const FLAG_ON_CURVE = 0x01;
const FLAG_X_SHORT = 0x02;
const FLAG_Y_SHORT = 0x04;
const FLAG_REPEAT = 0x08;
const FLAG_X_SAME_OR_POSITIVE = 0x10;
const FLAG_Y_SAME_OR_POSITIVE = 0x20;
const FLAG_OVERLAP_SIMPLE = 0x40;
const SHORT_VECTOR_LIMIT = 256;

/** Composite glyph component flags. */
const COMPONENT_ARG_WORDS = 0x0001;
const COMPONENT_HAVE_SCALE = 0x0008;
const COMPONENT_MORE = 0x0020;
const COMPONENT_HAVE_XY_SCALE = 0x0040;
const COMPONENT_HAVE_2X2 = 0x0080;
const COMPONENT_HAVE_INSTRUCTIONS = 0x0100;
const COMPONENT_FIXED_BYTES = 4;
const COMPONENT_WORD_ARGS_BYTES = 4;
const COMPONENT_BYTE_ARGS_BYTES = 2;
const COMPONENT_SCALE_BYTES = 2;
const COMPONENT_XY_SCALE_BYTES = 4;
const COMPONENT_2X2_BYTES = 8;

/**
 * Triplet encoding: the flag byte of a point (low seven bits) selects how many bytes the point takes
 * and how they split into dx and dy; bit 7 is set for off-curve points.
 */
const TRIPLET_OFF_CURVE = 0x80;
const TRIPLET_KIND_MASK = 0x7f;
const TRIPLET_Y_ONLY_END = 10;
const TRIPLET_X_ONLY_END = 20;
const TRIPLET_ONE_BYTE_END = 84;
const TRIPLET_TWO_BYTE_END = 120;
const TRIPLET_THREE_BYTE_END = 124;
const TRIPLET_NIBBLE_HIGH_BITS = 0x30;
const TRIPLET_NIBBLE_Y_HIGH_BITS = 0x0c;
const TRIPLET_BLOCKS_PER_X_STEP = 12;
const TRIPLET_AXIS_HIGH_BITS = 14;
const TRIPLET_AXIS_HIGH_SHIFT = 7;
const TRIPLET_Y_HIGH_SHIFT = 2;
const TRIPLET_X_POSITIVE_BIT = 0x01;
const TRIPLET_Y_POSITIVE_BIT = 0x02;
/** Steps of the one and two byte forms start at 1: a zero step has its own, axis-only form. */
const TRIPLET_MIN_STEP = 1;
const TRIPLET_ONE_BYTE = 1;
const TRIPLET_TWO_BYTES = 2;
const TRIPLET_THREE_BYTES = 3;
const TRIPLET_FOUR_BYTES = 4;
const TRIPLET_Y_BLOCK_SHIFT = 2;
const NIBBLE_BITS = 4;
const NIBBLE_MASK = 0x0f;
const BYTE_BITS = 8;
const BYTE_MASK = 0xff;
const UINT16_MASK = 0xffff;

const HMTX_NO_LSB_ARRAY = 0x01;
const HMTX_NO_TAIL_ARRAY = 0x02;
const HMTX_RESERVED_BITS = 0xfc;
const BYTES_PER_LONG_HOR_METRIC = 4;

export interface GlyfReconstruction {
  glyf: Uint8Array;
  /** Offsets of the glyphs in glyf, numGlyphs + 1 entries. */
  offsets: Uint32Array;
  indexFormat: number;
  numGlyphs: number;
  /** xMin of every glyph (0 for empty glyphs), the left side bearing the hmtx transform omits. */
  xMin: Int16Array;
}

/** Reads a 255UInt16 from data[cursor.at, end); advances the cursor. */
function read255(data: Uint8Array, cursor: { at: number }, end: number, what: string): number {
  const at = cursor.at;
  if (at >= end) throw truncated(what);
  const code = data[at];
  if (code === U255_WORD_CODE) {
    if (at + 3 > end) throw truncated(what);
    cursor.at = at + 3;
    return (data[at + 1] << BYTE_BITS) | data[at + 2];
  }
  if (code === U255_ONE_MORE_BYTE_1 || code === U255_ONE_MORE_BYTE_2) {
    if (at + 2 > end) throw truncated(what);
    cursor.at = at + 2;
    return data[at + 1] + (code === U255_ONE_MORE_BYTE_1 ? U255_BYTE_1_BASE : U255_BYTE_2_BASE);
  }
  cursor.at = at + 1;
  return code;
}

interface GlyfDecodeStreams {
  data: Uint8Array;
  view: DataView;
  numGlyphs: number;
  pointsCursor: { at: number };
  glyphCursor: { at: number };
  pointsEnd: number;
  flagAt: number;
  flagsEnd: number;
  glyphEnd: number;
  compositeAt: number;
  compositeEnd: number;
  boxAt: number;
  bboxEnd: number;
  instructionAt: number;
  instructionEnd: number;
  overlapStart: number;
  overlapBytes: number;
  deltaX: Int32Array;
  deltaY: Int32Array;
  sfntFlags: Uint8Array;
  endPoints: Uint16Array;
  out: GrowBuffer;
  xMin: Int16Array;
}

function reconstructCompositeGlyph(s: GlyfDecodeStreams, glyph: number, hasBox: boolean): void {
  const { data, view, out } = s;
  if (!hasBox) throw new Woff2FormatError(`Invalid WOFF2: composite glyph ${glyph} has no bounding box.`);
  if (s.boxAt + BBOX_BYTES > s.bboxEnd) throw truncated('the bounding box stream');
  out.reserve(GLYPH_HEADER_BYTES);
  out.i16(out.length, COMPOSITE_CONTOURS);
  out.bytes.set(data.subarray(s.boxAt, s.boxAt + BBOX_BYTES), out.length + BYTES_PER_UINT16);
  s.xMin[glyph] = view.getInt16(s.boxAt);
  s.boxAt += BBOX_BYTES;
  out.length += GLYPH_HEADER_BYTES;
  let haveInstructions = false;
  for (let more = true; more; ) {
    if (s.compositeAt + COMPONENT_FIXED_BYTES > s.compositeEnd) throw truncated('the composite stream');
    const flags = view.getUint16(s.compositeAt);
    const component = view.getUint16(s.compositeAt + BYTES_PER_UINT16);
    if (component >= s.numGlyphs) {
      throw new Woff2FormatError(`Invalid WOFF2: glyph ${glyph} refers to glyph ${component} of ${s.numGlyphs}.`);
    }
    let size = COMPONENT_FIXED_BYTES + ((flags & COMPONENT_ARG_WORDS) !== 0 ? COMPONENT_WORD_ARGS_BYTES : COMPONENT_BYTE_ARGS_BYTES);
    if ((flags & COMPONENT_HAVE_SCALE) !== 0) size += COMPONENT_SCALE_BYTES;
    else if ((flags & COMPONENT_HAVE_XY_SCALE) !== 0) size += COMPONENT_XY_SCALE_BYTES;
    else if ((flags & COMPONENT_HAVE_2X2) !== 0) size += COMPONENT_2X2_BYTES;
    if (s.compositeAt + size > s.compositeEnd) throw truncated('the composite stream');
    out.reserve(size);
    out.bytes.set(data.subarray(s.compositeAt, s.compositeAt + size), out.length);
    out.length += size;
    s.compositeAt += size;
    haveInstructions ||= (flags & COMPONENT_HAVE_INSTRUCTIONS) !== 0;
    more = (flags & COMPONENT_MORE) !== 0;
  }
  if (haveInstructions) {
    const length = read255(data, s.glyphCursor, s.glyphEnd, 'the glyph stream');
    if (s.instructionAt + length > s.instructionEnd) throw truncated('the instruction stream');
    out.reserve(BYTES_PER_UINT16 + length);
    out.u16(out.length, length);
    out.bytes.set(data.subarray(s.instructionAt, s.instructionAt + length), out.length + BYTES_PER_UINT16);
    out.length += BYTES_PER_UINT16 + length;
    s.instructionAt += length;
  }
}

// Precomputed high-byte offsets for 2-byte triplets (kind 84..119, base 0..35) to eliminate Math.floor/modulo per point.
const TRIPLET_TWO_BYTE_DX_HIGH = new Uint16Array(TRIPLET_TWO_BYTE_END - TRIPLET_ONE_BYTE_END);
const TRIPLET_TWO_BYTE_DY_HIGH = new Uint16Array(TRIPLET_TWO_BYTE_END - TRIPLET_ONE_BYTE_END);
for (let base = 0; base < TRIPLET_TWO_BYTE_DX_HIGH.length; base += 1) {
  TRIPLET_TWO_BYTE_DX_HIGH[base] = TRIPLET_MIN_STEP + (Math.floor(base / TRIPLET_BLOCKS_PER_X_STEP) << BYTE_BITS);
  TRIPLET_TWO_BYTE_DY_HIGH[base] =
    TRIPLET_MIN_STEP + (((base % TRIPLET_BLOCKS_PER_X_STEP) >> TRIPLET_Y_BLOCK_SHIFT) << BYTE_BITS);
}

// Reusable 3-element Int32 scratch `[dx, dy, nextAt]` avoids per-point heap boxing while keeping decodeSimpleGlyphPoints small.
const TRIPLET_SCRATCH = new Int32Array(3);

function decodeTripletInto(data: Uint8Array, kind: number, at: number, glyphEnd: number): void {
  let dx: number;
  let dy: number;
  let nextAt = at;
  if (kind < TRIPLET_ONE_BYTE_END) {
    if (at + TRIPLET_ONE_BYTE > glyphEnd) throw truncated('the glyph stream');
    const b = data[at];
    nextAt = at + TRIPLET_ONE_BYTE;
    if (kind < TRIPLET_Y_ONLY_END) {
      dx = 0;
      dy = ((kind & TRIPLET_AXIS_HIGH_BITS) << TRIPLET_AXIS_HIGH_SHIFT) + b;
      if ((kind & TRIPLET_X_POSITIVE_BIT) === 0) dy = -dy;
      TRIPLET_SCRATCH[0] = dx;
      TRIPLET_SCRATCH[1] = dy;
      TRIPLET_SCRATCH[2] = nextAt;
      return;
    }
    if (kind < TRIPLET_X_ONLY_END) {
      dx = (((kind - TRIPLET_Y_ONLY_END) & TRIPLET_AXIS_HIGH_BITS) << TRIPLET_AXIS_HIGH_SHIFT) + b;
      if ((kind & TRIPLET_X_POSITIVE_BIT) === 0) dx = -dx;
      TRIPLET_SCRATCH[0] = dx;
      TRIPLET_SCRATCH[1] = 0;
      TRIPLET_SCRATCH[2] = nextAt;
      return;
    }
    const base = kind - TRIPLET_X_ONLY_END;
    dx = TRIPLET_MIN_STEP + (base & TRIPLET_NIBBLE_HIGH_BITS) + (b >> NIBBLE_BITS);
    dy = TRIPLET_MIN_STEP + ((base & TRIPLET_NIBBLE_Y_HIGH_BITS) << TRIPLET_Y_HIGH_SHIFT) + (b & NIBBLE_MASK);
  } else if (kind < TRIPLET_TWO_BYTE_END) {
    if (at + TRIPLET_TWO_BYTES > glyphEnd) throw truncated('the glyph stream');
    const base = kind - TRIPLET_ONE_BYTE_END;
    dx = TRIPLET_TWO_BYTE_DX_HIGH[base] + data[at];
    dy = TRIPLET_TWO_BYTE_DY_HIGH[base] + data[at + 1];
    nextAt = at + TRIPLET_TWO_BYTES;
  } else if (kind < TRIPLET_THREE_BYTE_END) {
    if (at + TRIPLET_THREE_BYTES > glyphEnd) throw truncated('the glyph stream');
    dx = (data[at] << NIBBLE_BITS) + (data[at + 1] >> NIBBLE_BITS);
    dy = ((data[at + 1] & NIBBLE_MASK) << BYTE_BITS) + data[at + 2];
    nextAt = at + TRIPLET_THREE_BYTES;
  } else {
    if (at + TRIPLET_FOUR_BYTES > glyphEnd) throw truncated('the glyph stream');
    dx = (data[at] << BYTE_BITS) + data[at + 1];
    dy = (data[at + 2] << BYTE_BITS) + data[at + 3];
    nextAt = at + TRIPLET_FOUR_BYTES;
  }
  if ((kind & TRIPLET_X_POSITIVE_BIT) === 0) dx = -dx;
  if ((kind & TRIPLET_Y_POSITIVE_BIT) === 0) dy = -dy;
  TRIPLET_SCRATCH[0] = dx;
  TRIPLET_SCRATCH[1] = dy;
  TRIPLET_SCRATCH[2] = nextAt;
}

function decodeSimpleGlyphPoints(
  s: GlyfDecodeStreams,
  glyph: number,
  points: number
): { minX: number; minY: number; maxX: number; maxY: number } {
  const { data, deltaX, deltaY, sfntFlags, glyphEnd } = s;
  const flagBase = s.flagAt;
  let x = 0;
  let y = 0;
  let minX = INT16_MAX;
  let minY = INT16_MAX;
  let maxX = INT16_MIN;
  let maxY = INT16_MIN;
  let at = s.glyphCursor.at;

  for (let i = 0; i < points; i++) {
    const flag = data[flagBase + i];
    decodeTripletInto(data, flag & TRIPLET_KIND_MASK, at, glyphEnd);
    const dx = TRIPLET_SCRATCH[0];
    const dy = TRIPLET_SCRATCH[1];
    at = TRIPLET_SCRATCH[2];
    x += dx;
    y += dy;
    if (x < INT16_MIN || x > INT16_MAX || y < INT16_MIN || y > INT16_MAX) {
      throw new Woff2FormatError(`Invalid WOFF2: glyph ${glyph} has a coordinate outside the 16-bit range.`);
    }
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    deltaX[i] = dx;
    deltaY[i] = dy;
    let sfntFlag = (flag & TRIPLET_OFF_CURVE) === 0 ? FLAG_ON_CURVE : 0;
    if (dx === 0) sfntFlag |= FLAG_X_SAME_OR_POSITIVE;
    else if (dx > -SHORT_VECTOR_LIMIT && dx < SHORT_VECTOR_LIMIT) sfntFlag |= dx > 0 ? FLAG_X_SHORT | FLAG_X_SAME_OR_POSITIVE : FLAG_X_SHORT;
    if (dy === 0) sfntFlag |= FLAG_Y_SAME_OR_POSITIVE;
    else if (dy > -SHORT_VECTOR_LIMIT && dy < SHORT_VECTOR_LIMIT) sfntFlag |= dy > 0 ? FLAG_Y_SHORT | FLAG_Y_SAME_OR_POSITIVE : FLAG_Y_SHORT;
    sfntFlags[i] = sfntFlag;
  }
  s.glyphCursor.at = at;
  s.flagAt += points;
  if (s.overlapBytes > 0 && (data[s.overlapStart + (glyph >> 3)] & (FIRST_BIT >> (glyph & BITS_PER_BYTE_MASK))) !== 0) {
    sfntFlags[0] |= FLAG_OVERLAP_SIMPLE;
  }
  return { minX, minY, maxX, maxY };
}

function writeSfntSimpleGlyphBody(
  s: GlyfDecodeStreams,
  contours: number,
  points: number,
  instructionLength: number,
  box: readonly [number, number, number, number]
): void {
  const { data, out, endPoints, sfntFlags, deltaX, deltaY } = s;
  out.reserve(
    GLYPH_HEADER_BYTES + contours * BYTES_PER_UINT16 + BYTES_PER_UINT16 + instructionLength + points * WORST_BYTES_PER_POINT + GLYPH_ALIGNMENT_MASK
  );
  const bytes = out.bytes;
  let o = out.length;
  out.i16(o, contours);
  out.i16(o + 2, box[0]);
  out.i16(o + 4, box[1]);
  out.i16(o + 6, box[2]);
  out.i16(o + 8, box[3]);
  o += GLYPH_HEADER_BYTES;
  for (let c = 0; c < contours; c++, o += BYTES_PER_UINT16) out.u16(o, endPoints[c]);
  out.u16(o, instructionLength);
  o += BYTES_PER_UINT16;
  bytes.set(data.subarray(s.instructionAt, s.instructionAt + instructionLength), o);
  o += instructionLength;
  s.instructionAt += instructionLength;

  for (let i = 0; i < points; ) {
    const f = sfntFlags[i];
    let run = 1;
    while (i + run < points && run < MAX_FLAG_RUN && sfntFlags[i + run] === f) run++;
    if (run > 1) {
      bytes[o++] = f | FLAG_REPEAT;
      bytes[o++] = run - 1;
    } else {
      bytes[o++] = f;
    }
    i += run;
  }
  for (let i = 0; i < points; i++) {
    const f = sfntFlags[i];
    const d = deltaX[i];
    if ((f & FLAG_X_SHORT) !== 0) bytes[o++] = d < 0 ? -d : d;
    else if ((f & FLAG_X_SAME_OR_POSITIVE) === 0) {
      bytes[o++] = (d >> BYTE_BITS) & BYTE_MASK;
      bytes[o++] = d & BYTE_MASK;
    }
  }
  for (let i = 0; i < points; i++) {
    const f = sfntFlags[i];
    const d = deltaY[i];
    if ((f & FLAG_Y_SHORT) !== 0) bytes[o++] = d < 0 ? -d : d;
    else if ((f & FLAG_Y_SAME_OR_POSITIVE) === 0) {
      bytes[o++] = (d >> BYTE_BITS) & BYTE_MASK;
      bytes[o++] = d & BYTE_MASK;
    }
  }
  out.length = o;
}

function reconstructSimpleGlyph(s: GlyfDecodeStreams, glyph: number, contours: number, hasBox: boolean): void {
  const { data, view } = s;
  let points = 0;
  for (let c = 0; c < contours; c++) {
    const inContour = read255(data, s.pointsCursor, s.pointsEnd, 'the point count stream');
    if (inContour === 0) throw new Woff2FormatError(`Invalid WOFF2: glyph ${glyph} has a contour without points.`);
    points += inContour;
    if (points > WOFF2_MAX_POINTS_PER_GLYPH) {
      throw new Woff2LimitError(`Glyph ${glyph} has more than ${WOFF2_MAX_POINTS_PER_GLYPH} points.`);
    }
    s.endPoints[c] = points - 1;
  }
  if (s.flagAt + points > s.flagsEnd) throw truncated('the flag stream');

  const ext = decodeSimpleGlyphPoints(s, glyph, points);
  const instructionLength = read255(data, s.glyphCursor, s.glyphEnd, 'the glyph stream');
  if (s.instructionAt + instructionLength > s.instructionEnd) throw truncated('the instruction stream');

  let box: [number, number, number, number] = [ext.minX, ext.minY, ext.maxX, ext.maxY];
  if (hasBox) {
    if (s.boxAt + BBOX_BYTES > s.bboxEnd) throw truncated('the bounding box stream');
    box = [view.getInt16(s.boxAt), view.getInt16(s.boxAt + 2), view.getInt16(s.boxAt + 4), view.getInt16(s.boxAt + 6)];
    s.boxAt += BBOX_BYTES;
  }
  s.xMin[glyph] = box[0];
  writeSfntSimpleGlyphBody(s, contours, points, instructionLength, box);
}

/**
 * Reverses the glyf transform. The streams are consumed in one pass; each glyph is written to the
 * output in place with its flags run-length packed, its coordinates in the shortest sfnt form, and
 * four-byte alignment between glyphs. `lengthHint` is the origLength of the directory; it only sizes
 * the first allocation, because encoders pack flags differently and so disagree on the exact length.
 */
export function reconstructGlyf(data: Uint8Array, lengthHint: number | null): GlyfReconstruction {
  if (data.length < GLYF_TRANSFORM_HEADER_BYTES) throw truncated('the transformed glyf table header');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint16(0) !== 0) throw new Woff2FormatError('Invalid WOFF2: the transformed glyf table has a version other than 0.');
  const optionFlags = view.getUint16(2);
  if ((optionFlags & ~GLYF_OPTION_OVERLAP_BITMAP) !== 0) {
    throw new Woff2FormatError('Invalid WOFF2: the transformed glyf table sets reserved option flags.');
  }
  const numGlyphs = view.getUint16(4);
  const indexFormat = view.getUint16(6);
  if (indexFormat > 1) throw new Woff2FormatError(`Invalid WOFF2: glyf indexFormat ${indexFormat} is neither 0 nor 1.`);

  const bound: number[] = [GLYF_TRANSFORM_HEADER_BYTES];
  for (let i = 0; i < GLYF_STREAM_COUNT; i++) bound.push(bound[i] + view.getUint32(GLYF_SIZE_FIELDS_AT + i * BYTES_PER_UINT32));
  const overlapBytes = (optionFlags & GLYF_OPTION_OVERLAP_BITMAP) !== 0 ? (numGlyphs + BITS_PER_BYTE_MASK) >> 3 : 0;
  if (bound[GLYF_STREAM_COUNT] + overlapBytes !== data.length) {
    throw new Woff2FormatError('Invalid WOFF2: the stream sizes of the transformed glyf table do not add up to its length.');
  }
  const [contourStart, pointsStart, flagsStart, glyphStart, compositeStart, bboxStart, instructionStart, overlapStart] = bound;
  const bitmapBytes = ((numGlyphs + 31) >> BITMAP_WORD_SHIFT) << BITMAP_WORD_BYTES_SHIFT;
  if (instructionStart - bboxStart < bitmapBytes) throw truncated('the bounding box bitmap');
  if (pointsStart - contourStart !== numGlyphs * BYTES_PER_UINT16) {
    throw new Woff2FormatError('Invalid WOFF2: the contour count stream does not hold one entry per glyph.');
  }

  const scratchPoints = Math.min(WOFF2_MAX_POINTS_PER_GLYPH, glyphStart - flagsStart);
  const out = new GrowBuffer(
    Math.min(lengthHint ?? data.length * 2, data.length * 4 + 1024),
    WOFF2_MAX_DECODED_BYTES,
    () => new Woff2LimitError(`The reconstructed glyf table would exceed ${WOFF2_MAX_DECODED_BYTES} bytes.`)
  );
  const offsets = new Uint32Array(numGlyphs + 1);
  const xMin = new Int16Array(numGlyphs);
  const streams: GlyfDecodeStreams = {
    data,
    view,
    numGlyphs,
    pointsCursor: { at: pointsStart },
    glyphCursor: { at: glyphStart },
    pointsEnd: flagsStart,
    flagAt: flagsStart,
    flagsEnd: glyphStart,
    glyphEnd: compositeStart,
    compositeAt: compositeStart,
    compositeEnd: bboxStart,
    boxAt: bboxStart + bitmapBytes,
    bboxEnd: instructionStart,
    instructionAt: instructionStart,
    instructionEnd: overlapStart,
    overlapStart,
    overlapBytes,
    deltaX: new Int32Array(scratchPoints),
    deltaY: new Int32Array(scratchPoints),
    sfntFlags: new Uint8Array(scratchPoints),
    endPoints: new Uint16Array(Math.min(INT16_MAX, flagsStart - pointsStart)),
    out,
    xMin,
  };

  let contourAt = contourStart;
  for (let glyph = 0; glyph < numGlyphs; glyph++) {
    offsets[glyph] = out.length;
    const contours = view.getInt16(contourAt);
    contourAt += BYTES_PER_UINT16;
    const hasBox = (data[bboxStart + (glyph >> 3)] & (FIRST_BIT >> (glyph & BITS_PER_BYTE_MASK))) !== 0;

    if (contours === 0) {
      if (hasBox) throw new Woff2FormatError(`Invalid WOFF2: empty glyph ${glyph} carries a bounding box.`);
      continue;
    }
    if (contours === COMPOSITE_CONTOURS) {
      reconstructCompositeGlyph(streams, glyph, hasBox);
    } else if (contours > 0) {
      reconstructSimpleGlyph(streams, glyph, contours, hasBox);
    } else {
      throw new Woff2FormatError(`Invalid WOFF2: glyph ${glyph} declares ${contours} contours.`);
    }

    out.reserve(GLYPH_ALIGNMENT_MASK);
    while ((out.length & GLYPH_ALIGNMENT_MASK) !== 0) out.bytes[out.length++] = 0;
    out.commit();
  }
  offsets[numGlyphs] = out.length;

  return { glyf: out.finish(), offsets, indexFormat, numGlyphs, xMin };
}

/** Writes the loca table for the glyph offsets in the given index format. */
export function serializeLoca(offsets: Uint32Array, indexFormat: number): Uint8Array {
  const long = indexFormat === 1;
  if (!long && offsets[offsets.length - 1] > LOCA_SHORT_MAX_BYTES) {
    throw new Woff2FormatError('Invalid WOFF2: the glyf table is too large for the short loca format its indexFormat selects.');
  }
  const loca = new Uint8Array(offsets.length * (long ? BYTES_PER_UINT32 : BYTES_PER_UINT16));
  const view = new DataView(loca.buffer);
  for (let i = 0; i < offsets.length; i++) {
    if (long) view.setUint32(i * BYTES_PER_UINT32, offsets[i]);
    else view.setUint16(i * BYTES_PER_UINT16, offsets[i] / BYTES_PER_UINT16);
  }
  return loca;
}

/** xMin of every glyph of an untransformed glyf table (0 for empty glyphs). */
export function readXMins(glyf: Uint8Array, loca: Uint8Array, longLoca: boolean, numGlyphs: number): Int16Array {
  const entry = longLoca ? BYTES_PER_UINT32 : BYTES_PER_UINT16;
  if (loca.length < (numGlyphs + 1) * entry) throw truncated('the loca table');
  const locaView = new DataView(loca.buffer, loca.byteOffset, loca.byteLength);
  const glyfView = new DataView(glyf.buffer, glyf.byteOffset, glyf.byteLength);
  const offsetOf = (i: number): number => (longLoca ? locaView.getUint32(i * entry) : locaView.getUint16(i * entry) * BYTES_PER_UINT16);
  const xMin = new Int16Array(numGlyphs);
  for (let g = 0; g < numGlyphs; g++) {
    const start = offsetOf(g);
    const end = offsetOf(g + 1);
    if (end < start || end > glyf.length) throw new Woff2FormatError(`Invalid WOFF2: loca offsets of glyph ${g} lie outside glyf.`);
    if (end > start) {
      if (start + GLYPH_HEADER_BYTES > glyf.length) throw truncated('a glyph header');
      xMin[g] = glyfView.getInt16(start + BYTES_PER_UINT16);
    }
  }
  return xMin;
}

/** Reverses the hmtx transform: advance widths come from the stream, omitted side bearings from the glyph boxes. */
export function reconstructHmtx(data: Uint8Array, expectedLength: number, numGlyphs: number, numHMetrics: number, xMin: Int16Array): Uint8Array {
  if (data.length < 1) throw truncated('the transformed hmtx table');
  const flags = data[0];
  if ((flags & HMTX_RESERVED_BITS) !== 0) throw new Woff2FormatError('Invalid WOFF2: the transformed hmtx table sets reserved flags.');
  const hasLsb = (flags & HMTX_NO_LSB_ARRAY) === 0;
  const hasTail = (flags & HMTX_NO_TAIL_ARRAY) === 0;
  if (hasLsb && hasTail) {
    throw new Woff2FormatError('Invalid WOFF2: a transformed hmtx table must omit at least one of its side bearing arrays.');
  }
  if (numHMetrics < 1 || numHMetrics > numGlyphs) {
    throw new Woff2FormatError(`Invalid WOFF2: hhea declares ${numHMetrics} horizontal metrics for ${numGlyphs} glyphs.`);
  }
  const tailCount = numGlyphs - numHMetrics;
  const storedLength = 1 + numHMetrics * BYTES_PER_UINT16 + (hasLsb ? numHMetrics * BYTES_PER_UINT16 : 0) + (hasTail ? tailCount * BYTES_PER_UINT16 : 0);
  if (data.length !== storedLength) {
    throw new Woff2FormatError(`Invalid WOFF2: the transformed hmtx table is ${data.length} bytes, expected ${storedLength}.`);
  }
  const length = numHMetrics * BYTES_PER_LONG_HOR_METRIC + tailCount * BYTES_PER_UINT16;
  if (length !== expectedLength) {
    throw new Woff2FormatError(`Invalid WOFF2: hmtx reconstructs to ${length} bytes but the directory declares ${expectedLength}.`);
  }
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  const source = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const advanceAt = 1;
  const lsbAt = advanceAt + numHMetrics * BYTES_PER_UINT16;
  const tailAt = lsbAt + (hasLsb ? numHMetrics * BYTES_PER_UINT16 : 0);
  for (let i = 0; i < numHMetrics; i++) {
    view.setUint16(i * BYTES_PER_LONG_HOR_METRIC, source.getUint16(advanceAt + i * BYTES_PER_UINT16));
    view.setInt16(i * BYTES_PER_LONG_HOR_METRIC + BYTES_PER_UINT16, hasLsb ? source.getInt16(lsbAt + i * BYTES_PER_UINT16) : xMin[i]);
  }
  const tailOut = numHMetrics * BYTES_PER_LONG_HOR_METRIC;
  for (let i = 0; i < tailCount; i++) {
    view.setInt16(tailOut + i * BYTES_PER_UINT16, hasTail ? source.getInt16(tailAt + i * BYTES_PER_UINT16) : xMin[numHMetrics + i]);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Forward transforms (encoder)
// ---------------------------------------------------------------------------------------------

const COORDINATE_ONE_BYTE_AXIS_LIMIT = 1280;
const COORDINATE_NIBBLE_LIMIT = 65;
const COORDINATE_ONE_BYTE_PAIR_LIMIT = 769;
const COORDINATE_THREE_BYTE_LIMIT = 4096;
const TRIPLET_AXIS_HIGH_MASK = 0xf00;
const TRIPLET_AXIS_HIGH_SHIFT_OUT = 7;
const TRIPLET_X_ONLY_BASE = 10;
const TRIPLET_NIBBLE_BASE = 20;
const TRIPLET_BYTE_PAIR_BASE = 84;
const TRIPLET_THREE_BYTE_BASE = 120;
const TRIPLET_FOUR_BYTE_BASE = 124;
const TRIPLET_PAIR_HIGH_MASK = 0x300;
const TRIPLET_PAIR_Y_SHIFT = 6;
const LOCA_ENTRY_SHORT = 2;
const LOCA_ENTRY_LONG = 4;

function glyphProblem(glyph: number, what: string): Woff2FormatError {
  return new Woff2FormatError(`Cannot encode glyph ${glyph} as WOFF2: ${what}.`);
}

/** Writes the triplet of one point: its flag byte to `flags`, its coordinate bytes to `glyphs`. */
function writeTriplet(flags: GrowBuffer, glyphs: GrowBuffer, dx: number, dy: number, onCurve: boolean): void {
  const absX = dx < 0 ? -dx : dx;
  const absY = dy < 0 ? -dy : dy;
  const offCurveBit = onCurve ? 0 : TRIPLET_OFF_CURVE;
  const xSign = dx < 0 ? 0 : 1;
  const ySign = dy < 0 ? 0 : 1;
  const signs = xSign + 2 * ySign;
  if (dx === 0 && absY < COORDINATE_ONE_BYTE_AXIS_LIMIT) {
    flags.u8(offCurveBit + ((absY & TRIPLET_AXIS_HIGH_MASK) >> TRIPLET_AXIS_HIGH_SHIFT_OUT) + ySign);
    glyphs.u8(absY & BYTE_MASK);
  } else if (dy === 0 && absX < COORDINATE_ONE_BYTE_AXIS_LIMIT) {
    flags.u8(offCurveBit + TRIPLET_X_ONLY_BASE + ((absX & TRIPLET_AXIS_HIGH_MASK) >> TRIPLET_AXIS_HIGH_SHIFT_OUT) + xSign);
    glyphs.u8(absX & BYTE_MASK);
  } else if (absX < COORDINATE_NIBBLE_LIMIT && absY < COORDINATE_NIBBLE_LIMIT) {
    flags.u8(offCurveBit + TRIPLET_NIBBLE_BASE + ((absX - 1) & TRIPLET_NIBBLE_HIGH_BITS) + (((absY - 1) & TRIPLET_NIBBLE_HIGH_BITS) >> TRIPLET_Y_HIGH_SHIFT) + signs);
    glyphs.u8((((absX - 1) & NIBBLE_MASK) << NIBBLE_BITS) | ((absY - 1) & NIBBLE_MASK));
  } else if (absX < COORDINATE_ONE_BYTE_PAIR_LIMIT && absY < COORDINATE_ONE_BYTE_PAIR_LIMIT) {
    const xBlock = ((absX - 1) & TRIPLET_PAIR_HIGH_MASK) >> BYTE_BITS;
    const yBlock = ((absY - 1) & TRIPLET_PAIR_HIGH_MASK) >> TRIPLET_PAIR_Y_SHIFT;
    flags.u8(offCurveBit + TRIPLET_BYTE_PAIR_BASE + TRIPLET_BLOCKS_PER_X_STEP * xBlock + yBlock + signs);
    glyphs.u8((absX - 1) & BYTE_MASK);
    glyphs.u8((absY - 1) & BYTE_MASK);
  } else if (absX < COORDINATE_THREE_BYTE_LIMIT && absY < COORDINATE_THREE_BYTE_LIMIT) {
    flags.u8(offCurveBit + TRIPLET_THREE_BYTE_BASE + signs);
    glyphs.u8(absX >> NIBBLE_BITS);
    glyphs.u8(((absX & NIBBLE_MASK) << NIBBLE_BITS) | (absY >> BYTE_BITS));
    glyphs.u8(absY & BYTE_MASK);
  } else {
    flags.u8(offCurveBit + TRIPLET_FOUR_BYTE_BASE + signs);
    glyphs.u8(absX >> BYTE_BITS);
    glyphs.u8(absX & BYTE_MASK);
    glyphs.u8(absY >> BYTE_BITS);
    glyphs.u8(absY & BYTE_MASK);
  }
}

interface GlyfEncodeState {
  glyf: Uint8Array;
  view: DataView;
  numGlyphs: number;
  pointStream: GrowBuffer;
  flagStream: GrowBuffer;
  glyphStream: GrowBuffer;
  compositeStream: GrowBuffer;
  bboxStream: GrowBuffer;
  instructionStream: GrowBuffer;
  bboxBitmap: Uint8Array;
  overlapBitmap: Uint8Array;
  anyOverlap: boolean;
  flags: Uint8Array;
  xs: Int32Array;
  ys: Int32Array;
}

function transformCompositeGlyph(
  st: GlyfEncodeState,
  glyph: number,
  start: number,
  end: number,
  headerBox: Uint8Array
): void {
  const { glyf, view } = st;
  let p = start + GLYPH_HEADER_BYTES;
  let haveInstructions = false;
  for (let more = true; more; ) {
    if (p + COMPONENT_FIXED_BYTES > end) throw glyphProblem(glyph, 'a component record is cut short');
    const componentFlags = view.getUint16(p);
    const component = view.getUint16(p + BYTES_PER_UINT16);
    if (component >= st.numGlyphs) throw glyphProblem(glyph, `it refers to glyph ${component} of ${st.numGlyphs}`);
    let size = COMPONENT_FIXED_BYTES + ((componentFlags & COMPONENT_ARG_WORDS) !== 0 ? COMPONENT_WORD_ARGS_BYTES : COMPONENT_BYTE_ARGS_BYTES);
    if ((componentFlags & COMPONENT_HAVE_SCALE) !== 0) size += COMPONENT_SCALE_BYTES;
    else if ((componentFlags & COMPONENT_HAVE_XY_SCALE) !== 0) size += COMPONENT_XY_SCALE_BYTES;
    else if ((componentFlags & COMPONENT_HAVE_2X2) !== 0) size += COMPONENT_2X2_BYTES;
    if (p + size > end) throw glyphProblem(glyph, 'a component record is cut short');
    st.compositeStream.append(glyf.subarray(p, p + size));
    p += size;
    haveInstructions ||= (componentFlags & COMPONENT_HAVE_INSTRUCTIONS) !== 0;
    more = (componentFlags & COMPONENT_MORE) !== 0;
  }
  if (haveInstructions) {
    if (p + BYTES_PER_UINT16 > end) throw glyphProblem(glyph, 'its instruction length is missing');
    const length = view.getUint16(p);
    p += BYTES_PER_UINT16;
    if (p + length > end) throw glyphProblem(glyph, 'its instructions run past the glyph');
    st.glyphStream.u255(length);
    st.instructionStream.append(glyf.subarray(p, p + length));
  }
  st.bboxBitmap[glyph >> 3] |= FIRST_BIT >> (glyph & BITS_PER_BYTE_MASK);
  st.bboxStream.append(headerBox);
}

function readSfntAxisCoords(
  st: GlyfEncodeState,
  glyph: number,
  points: number,
  startPos: number,
  end: number,
  axis: 'x' | 'y'
): number {
  const { glyf, view, flags } = st;
  const shortMask = axis === 'x' ? FLAG_X_SHORT : FLAG_Y_SHORT;
  const sameMask = axis === 'x' ? FLAG_X_SAME_OR_POSITIVE : FLAG_Y_SAME_OR_POSITIVE;
  const dest = axis === 'x' ? st.xs : st.ys;
  let p = startPos;
  let coord = 0;
  for (let i = 0; i < points; i++) {
    const f = flags[i];
    if ((f & shortMask) !== 0) {
      if (p >= end) throw glyphProblem(glyph, `its ${axis} coordinates are cut short`);
      const delta = glyf[p++];
      coord += (f & sameMask) !== 0 ? delta : -delta;
    } else if ((f & sameMask) === 0) {
      if (p + BYTES_PER_UINT16 > end) throw glyphProblem(glyph, `its ${axis} coordinates are cut short`);
      coord += view.getInt16(p);
      p += BYTES_PER_UINT16;
    }
    dest[i] = coord;
  }
  return p;
}

function transformSimpleGlyph(
  st: GlyfEncodeState,
  glyph: number,
  contours: number,
  start: number,
  end: number,
  headerBox: Uint8Array
): void {
  const { glyf, view, flags, xs, ys } = st;
  let p = start + GLYPH_HEADER_BYTES;
  if (p + contours * BYTES_PER_UINT16 + BYTES_PER_UINT16 > end) throw glyphProblem(glyph, 'its contour end points are cut short');
  let previous = -1;
  for (let c = 0; c < contours; c++) {
    const endPoint = view.getUint16(p + c * BYTES_PER_UINT16);
    if (endPoint <= previous) throw glyphProblem(glyph, 'contour end points do not increase');
    if (endPoint - previous > UINT16_MASK) throw glyphProblem(glyph, `a contour has more than ${UINT16_MASK} points`);
    st.pointStream.u255(endPoint - previous);
    previous = endPoint;
  }
  const points = previous + 1;
  p += contours * BYTES_PER_UINT16;
  const instructionLength = view.getUint16(p);
  p += BYTES_PER_UINT16;
  if (p + instructionLength > end) throw glyphProblem(glyph, 'its instructions run past the glyph');
  const instructionsAt = p;
  p += instructionLength;

  for (let i = 0; i < points; ) {
    if (p >= end) throw glyphProblem(glyph, 'its flags are cut short');
    const flag = glyf[p++];
    flags[i++] = flag;
    if ((flag & FLAG_REPEAT) !== 0) {
      if (p >= end) throw glyphProblem(glyph, 'its flags are cut short');
      const repeats = glyf[p++];
      if (i + repeats > points) throw glyphProblem(glyph, 'a flag repeats past the last point');
      flags.fill(flag, i, i + repeats);
      i += repeats;
    }
  }

  p = readSfntAxisCoords(st, glyph, points, p, end, 'x');
  readSfntAxisCoords(st, glyph, points, p, end, 'y');

  let minX = INT16_MAX;
  let minY = INT16_MAX;
  let maxX = INT16_MIN;
  let maxY = INT16_MIN;
  let previousX = 0;
  let previousY = 0;
  for (let i = 0; i < points; i++) {
    const px = xs[i];
    const py = ys[i];
    if (px < INT16_MIN || px > INT16_MAX || py < INT16_MIN || py > INT16_MAX) {
      throw glyphProblem(glyph, 'a coordinate lies outside the 16-bit range');
    }
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
    writeTriplet(st.flagStream, st.glyphStream, px - previousX, py - previousY, (flags[i] & FLAG_ON_CURVE) !== 0);
    previousX = px;
    previousY = py;
  }
  st.glyphStream.u255(instructionLength);
  st.instructionStream.append(glyf.subarray(instructionsAt, instructionsAt + instructionLength));

  const bitmapMask = FIRST_BIT >> (glyph & BITS_PER_BYTE_MASK);
  if ((flags[0] & FLAG_OVERLAP_SIMPLE) !== 0) {
    st.overlapBitmap[glyph >> 3] |= bitmapMask;
    st.anyOverlap = true;
  }
  const sameBox =
    view.getInt16(start + 2) === minX && view.getInt16(start + 4) === minY && view.getInt16(start + 6) === maxX && view.getInt16(start + 8) === maxY;
  if (!sameBox) {
    st.bboxBitmap[glyph >> 3] |= bitmapMask;
    st.bboxStream.append(headerBox);
  }
}

/**
 * Applies the glyf transform to an sfnt glyf table. Throws {@link Woff2FormatError} for glyph data the
 * transform cannot represent (truncated or inconsistent glyphs); it never writes a reduced glyph.
 * The returned table carries the loca format of the source in its header; the caller may patch it.
 */
export function transformGlyf(glyf: Uint8Array, loca: Uint8Array, numGlyphs: number, longLoca: boolean): Uint8Array {
  const entry = longLoca ? LOCA_ENTRY_LONG : LOCA_ENTRY_SHORT;
  if (loca.length < (numGlyphs + 1) * entry) {
    throw new Woff2FormatError(`Cannot encode WOFF2: loca holds ${Math.floor(loca.length / entry)} offsets for ${numGlyphs} glyphs.`);
  }
  const locaView = new DataView(loca.buffer, loca.byteOffset, loca.byteLength);
  const offsets = new Uint32Array(numGlyphs + 1);
  for (let i = 0; i <= numGlyphs; i++) {
    offsets[i] = longLoca ? locaView.getUint32(i * entry) : locaView.getUint16(i * entry) * LOCA_ENTRY_SHORT;
    if (i > 0 && offsets[i] < offsets[i - 1]) throw new Woff2FormatError(`Cannot encode WOFF2: loca offset ${i} runs backwards.`);
  }
  if (offsets[numGlyphs] > glyf.length) throw new Woff2FormatError('Cannot encode WOFF2: loca points past the end of glyf.');
  const view = new DataView(glyf.buffer, glyf.byteOffset, glyf.byteLength);

  const overflow = (): Error => new Woff2LimitError(`The glyf transform would exceed ${WOFF2_MAX_DECODED_BYTES} bytes.`);
  const stream = (initial: number): GrowBuffer => new GrowBuffer(initial, WOFF2_MAX_DECODED_BYTES, overflow);
  const contourStream = stream(numGlyphs * BYTES_PER_UINT16);
  const bitmapBytes = ((numGlyphs + 31) >> BITMAP_WORD_SHIFT) << BITMAP_WORD_BYTES_SHIFT;
  const st: GlyfEncodeState = {
    glyf,
    view,
    numGlyphs,
    pointStream: stream(numGlyphs + 64),
    flagStream: stream(glyf.length >> 2),
    glyphStream: stream(glyf.length >> 1),
    compositeStream: stream(64),
    bboxStream: stream(64),
    instructionStream: stream(glyf.length >> 3),
    bboxBitmap: new Uint8Array(bitmapBytes),
    overlapBitmap: new Uint8Array((numGlyphs + BITS_PER_BYTE_MASK) >> 3),
    anyOverlap: false,
    flags: new Uint8Array(WOFF2_MAX_POINTS_PER_GLYPH),
    xs: new Int32Array(WOFF2_MAX_POINTS_PER_GLYPH),
    ys: new Int32Array(WOFF2_MAX_POINTS_PER_GLYPH),
  };

  for (let glyph = 0; glyph < numGlyphs; glyph++) {
    const start = offsets[glyph];
    const end = offsets[glyph + 1];
    if (start === end) {
      contourStream.u16be(0);
      continue;
    }
    if (end - start < GLYPH_HEADER_BYTES) throw glyphProblem(glyph, 'it is shorter than a glyph header');
    const contours = view.getInt16(start);
    if (contours === 0) {
      for (let at = start + BYTES_PER_UINT16; at < start + GLYPH_HEADER_BYTES; at++) {
        if (glyf[at] !== 0) throw glyphProblem(glyph, 'it has no contours but a bounding box');
      }
      contourStream.u16be(0);
      continue;
    }
    contourStream.u16be(contours & UINT16_MASK);
    const headerBox = glyf.subarray(start + BYTES_PER_UINT16, start + GLYPH_HEADER_BYTES);
    if (contours === COMPOSITE_CONTOURS) {
      transformCompositeGlyph(st, glyph, start, end, headerBox);
    } else if (contours > 0) {
      transformSimpleGlyph(st, glyph, contours, start, end, headerBox);
    } else {
      throw glyphProblem(glyph, `a contour count of ${contours} is not 0, -1 or positive`);
    }
  }

  const boxes = st.bboxStream.finish();
  const bbox = new Uint8Array(bitmapBytes + boxes.length);
  bbox.set(st.bboxBitmap);
  bbox.set(boxes, bitmapBytes);
  const streams = [
    contourStream.finish(),
    st.pointStream.finish(),
    st.flagStream.finish(),
    st.glyphStream.finish(),
    st.compositeStream.finish(),
    bbox,
    st.instructionStream.finish(),
  ];
  const overlapBytes = st.anyOverlap ? st.overlapBitmap.length : 0;
  const total = GLYF_TRANSFORM_HEADER_BYTES + streams.reduce((sum, part) => sum + part.length, 0) + overlapBytes;
  if (total > WOFF2_MAX_DECODED_BYTES) throw overflow();
  const out = new Uint8Array(total);
  const header = new DataView(out.buffer);
  header.setUint16(2, st.anyOverlap ? GLYF_OPTION_OVERLAP_BITMAP : 0);
  header.setUint16(4, numGlyphs);
  header.setUint16(6, longLoca ? 1 : 0);
  let at = GLYF_TRANSFORM_HEADER_BYTES;
  streams.forEach((part, i) => {
    header.setUint32(GLYF_SIZE_FIELDS_AT + i * BYTES_PER_UINT32, part.length);
    out.set(part, at);
    at += part.length;
  });
  if (st.anyOverlap) out.set(st.overlapBitmap, at);
  return out;
}

/**
 * Applies the hmtx transform when at most one of the side bearing arrays has to be kept, that is when
 * the left side bearings of the proportional glyphs, or those of the monospaced tail, all equal xMin.
 * Returns null when no transform applies; the table is then stored as is.
 */
export function transformHmtx(hmtx: Uint8Array, numGlyphs: number, numHMetrics: number, xMin: Int16Array): Uint8Array | null {
  if (numHMetrics < 1 || numHMetrics > numGlyphs) return null;
  const tailCount = numGlyphs - numHMetrics;
  if (hmtx.length !== numHMetrics * BYTES_PER_LONG_HOR_METRIC + tailCount * BYTES_PER_UINT16) return null;
  const view = new DataView(hmtx.buffer, hmtx.byteOffset, hmtx.byteLength);
  let keepLsb = false;
  for (let i = 0; i < numHMetrics && !keepLsb; i++) {
    keepLsb = view.getInt16(i * BYTES_PER_LONG_HOR_METRIC + BYTES_PER_UINT16) !== xMin[i];
  }
  const tailAt = numHMetrics * BYTES_PER_LONG_HOR_METRIC;
  let keepTail = false;
  for (let i = 0; i < tailCount && !keepTail; i++) {
    keepTail = view.getInt16(tailAt + i * BYTES_PER_UINT16) !== xMin[numHMetrics + i];
  }
  if (keepLsb && keepTail) return null;
  const size = 1 + numHMetrics * BYTES_PER_UINT16 + (keepLsb ? numHMetrics * BYTES_PER_UINT16 : 0) + (keepTail ? tailCount * BYTES_PER_UINT16 : 0);
  const out = new Uint8Array(size);
  const outView = new DataView(out.buffer);
  out[0] = (keepLsb ? 0 : HMTX_NO_LSB_ARRAY) | (keepTail ? 0 : HMTX_NO_TAIL_ARRAY);
  let at = 1;
  for (let i = 0; i < numHMetrics; i++, at += BYTES_PER_UINT16) outView.setUint16(at, view.getUint16(i * BYTES_PER_LONG_HOR_METRIC));
  if (keepLsb) {
    for (let i = 0; i < numHMetrics; i++, at += BYTES_PER_UINT16) outView.setInt16(at, view.getInt16(i * BYTES_PER_LONG_HOR_METRIC + BYTES_PER_UINT16));
  }
  if (keepTail) {
    for (let i = 0; i < tailCount; i++, at += BYTES_PER_UINT16) outView.setInt16(at, view.getInt16(tailAt + i * BYTES_PER_UINT16));
  }
  return out;
}
