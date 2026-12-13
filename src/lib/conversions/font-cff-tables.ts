import { ConversionFailedError } from '../types';

/**
 * Compact Font Format (CFF 1) reader and Type 2 charstring interpreter.
 *
 * Implements the Adobe Technical Notes #5176 (CFF) and #5177 (Type 2 charstrings): header, Name /
 * Top DICT / String / Global Subr INDEXes, CharStrings INDEX, charset, Private DICTs with local
 * subroutines, and CID-keyed fonts (ROS, FDArray, FDSelect formats 0 and 3 with a Private DICT
 * and local subroutines per font DICT). Charstrings are interpreted into cubic outlines.
 *
 * Every structural problem and every exceeded limit throws a typed error; there is no clipped or
 * placeholder output. This module does not depend on the rest of the font engine.
 */

/** The CFF structure is malformed or uses an unsupported feature. */
export class CffFormatError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'CffFormatError';
  }
}

/** A Type 2 charstring is malformed or exceeds an execution limit. */
export class CffCharStringError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'CffCharStringError';
  }
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** Type 2 argument stack depth. */
export const CFF_MAX_STACK_DEPTH = 48;
/** Maximum nesting of callsubr / callgsubr. */
export const CFF_MAX_SUBR_DEPTH = 10;
/** Interpreter steps (operators and operands) allowed for one glyph. */
export const CFF_MAX_STEPS_PER_GLYPH = 200_000;
/*
 * Per-font budgets. A real charstring spends at least one byte per interpreter step and per path
 * segment, and subroutine reuse multiplies that by a small factor only, so the font-wide budgets
 * grow with the table size on top of a fixed floor for small fonts. A subroutine tree that expands
 * far beyond what its table size can justify is rejected long before it costs real CPU or memory.
 */
/** Interpreter steps (operators and operands) allowed across all glyphs, before the per-byte share. */
export const CFF_BASE_STEPS_PER_FONT = 2_000_000;
/** Extra interpreter steps allowed per byte of CFF table. */
export const CFF_STEPS_PER_TABLE_BYTE = 4;
/** Path segments allowed across all glyphs, before the per-byte share. */
export const CFF_BASE_SEGMENTS_PER_FONT = 250_000;
/** Extra path segments allowed per byte of CFF table. */
export const CFF_SEGMENTS_PER_TABLE_BYTE = 2;
/*
 * Absolute ceilings that hold whatever the table size, because the API accepts tables of tens of
 * megabytes and zero padding would otherwise buy an attacker any budget. They sit well above real
 * fonts. Measured on the largest fonts available (the Unifont family, 5 MB tables): 5.5 million
 * steps and 4.1 million segments, and a CFF charstring costs about one step per byte. 32 million
 * steps leave room for the largest CJK tables (about 16-20 MB); 8 million segments are about twice the
 * Unifont maximum. Reaching either ceiling costs a few seconds of CPU, not minutes.
 */
/** Interpreter steps allowed across all glyphs of one font, whatever its table size. */
export const CFF_ABSOLUTE_MAX_STEPS_PER_FONT = 32_000_000;
/** Path segments allowed across all glyphs of one font, whatever its table size. */
export const CFF_ABSOLUTE_MAX_SEGMENTS_PER_FONT = 8_000_000;
/** Path segments allowed in one glyph before it is rejected. */
export const CFF_MAX_SEGMENTS_PER_GLYPH = 32_767;
/** Largest CFF table accepted. */
export const CFF_MAX_TABLE_BYTES = 64 * 1024 * 1024;

export const MAX_DICT_OPERANDS = 48;
export const MAX_FONT_DICTS = 256;
export const MAX_GLYPHS = 0xffff;
export const TRANSIENT_ARRAY_SIZE = 32;

export const SUPPORTED_MAJOR_VERSION = 1;
export const HEADER_MIN_BYTES = 4;
export const INDEX_COUNT_BYTES = 2;
export const INDEX_MIN_OFFSET_SIZE = 1;
export const INDEX_MAX_OFFSET_SIZE = 4;
export const SUBR_BIAS_SMALL = 107;
export const SUBR_BIAS_MEDIUM = 1131;
export const SUBR_BIAS_LARGE = 32768;
export const SUBR_COUNT_SMALL_LIMIT = 1240;
export const SUBR_COUNT_MEDIUM_LIMIT = 33900;
export const FIXED_16_16_DIVISOR = 65536;
export const BYTE_RANGE = 256;
// Operand encodings shared by DICT data and charstrings (CFF spec table 3 and Type 2 table 1).
export const OPERAND_INT16 = 28;
export const OPERAND_ONE_BYTE_FIRST = 32;
export const OPERAND_ONE_BYTE_LAST = 246;
export const OPERAND_ONE_BYTE_BIAS = 139;
export const OPERAND_POSITIVE_FIRST = 247;
export const OPERAND_POSITIVE_LAST = 250;
export const OPERAND_NEGATIVE_FIRST = 251;
export const OPERAND_NEGATIVE_LAST = 254;
export const OPERAND_TWO_BYTE_BIAS = 108;
export const DICT_OPERAND_INT32 = 29;
export const DICT_OPERAND_REAL = 30;
export const DICT_LAST_OPERATOR = 21;
export const BITS_PER_BYTE = 8;
export const NIBBLE_BITS = 4;
export const NIBBLE_MASK = 0x0f;
export const UINT16_MAX = 0xffff;
export const UINT16_BYTES = 2;
export const UINT8_BYTES = 1;
export const INT32_BYTES = 4;
export const ROS_OPERANDS = 3;
export const ISO_ADOBE_LAST_SID = 228;
// Charset: predefined ids in the Top DICT operand, then explicit formats 0 (SID array), 1 and 2 (ranges).
export const CHARSET_ISO_ADOBE = 0;
export const CHARSET_EXPERT = 1;
export const CHARSET_EXPERT_SUBSET = 2;
export const CHARSET_FORMAT_ARRAY = 0;
export const CHARSET_FORMAT_RANGES_BYTE = 1;
export const CHARSET_FORMAT_RANGES_WORD = 2;
// FDSelect: format byte, then a glyph-to-FD byte array (0) or ranges of (first u16, fd u8) plus a u16 sentinel (3).
export const FDSELECT_FORMAT_ARRAY = 0;
export const FDSELECT_FORMAT_RANGES = 3;
export const FDSELECT_FORMAT_BYTES = 1;
export const FDSELECT_RANGE_BYTES = 3;
export const CHARSTRING_TYPE_2 = 2;

// ---------------------------------------------------------------------------
// DICT operators (two-byte operators are 1200 + second byte)
// ---------------------------------------------------------------------------

export const DICT_ESCAPE = 12;
export const DICT_ESCAPE_BASE = 1200;
export const OP_CHARSET = 15;
export const OP_CHARSTRINGS = 17;
export const OP_PRIVATE = 18;
export const OP_SUBRS = 19;
export const OP_DEFAULT_WIDTH_X = 20;
export const OP_NOMINAL_WIDTH_X = 21;
export const OP_CHARSTRING_TYPE = DICT_ESCAPE_BASE + 6;
export const OP_FONT_MATRIX = DICT_ESCAPE_BASE + 7;
export const OP_ROS = DICT_ESCAPE_BASE + 30;
export const OP_FD_ARRAY = DICT_ESCAPE_BASE + 36;
export const OP_FD_SELECT = DICT_ESCAPE_BASE + 37;
export const FONT_MATRIX_OPERANDS = 6;


// ---------------------------------------------------------------------------
// Public data model
// ---------------------------------------------------------------------------

export interface CffPoint {
  x: number;
  y: number;
}

export type CffSegment =
  | { kind: 'line'; to: CffPoint }
  | { kind: 'curve'; c1: CffPoint; c2: CffPoint; to: CffPoint };

/** One closed subpath: a start point followed by lines and cubic Bézier curves. */
export interface CffContour {
  start: CffPoint;
  segments: CffSegment[];
}

/** Affine matrix [a b c d tx ty] with x' = a*x + c*y + tx and y' = b*x + d*y + ty. */
export type CffMatrix = readonly [number, number, number, number, number, number];

export interface CffGlyph {
  glyphId: number;
  /** Advance width declared by the charstring (nominalWidthX + delta, or defaultWidthX). */
  width: number;
  contours: CffContour[];
  /** FontMatrix in effect for this glyph, or null when the font declares none. */
  matrix: CffMatrix | null;
}

// ---------------------------------------------------------------------------
// INDEX and DICT readers
// ---------------------------------------------------------------------------

export interface CffIndex {
  count: number;
  offSize: number;
  offsetArrayStart: number;
  /** Position of the byte before the first object; offsets are relative to it. */
  dataBase: number;
  /** Position just past the INDEX. */
  end: number;
}

export interface Range {
  start: number;
  end: number;
}

/** Font-wide interpreter budgets for a CFF table of `tableBytes` bytes: the scaled budget under the absolute ceiling. */
export function cffFontBudgets(tableBytes: number): { steps: number; segments: number } {
  return {
    steps: Math.min(CFF_BASE_STEPS_PER_FONT + CFF_STEPS_PER_TABLE_BYTE * tableBytes, CFF_ABSOLUTE_MAX_STEPS_PER_FONT),
    segments: Math.min(
      CFF_BASE_SEGMENTS_PER_FONT + CFF_SEGMENTS_PER_TABLE_BYTE * tableBytes,
      CFF_ABSOLUTE_MAX_SEGMENTS_PER_FONT
    ),
  };
}

export function readUIntBE(data: Buffer, pos: number, size: number, what: string): number {
  if (pos < 0 || pos + size > data.length) {
    throw new CffFormatError(`CFF ${what} is cut short at byte ${pos}.`);
  }
  return data.readUIntBE(pos, size);
}

export function readIndex(data: Buffer, pos: number, what: string): CffIndex {
  const count = readUIntBE(data, pos, INDEX_COUNT_BYTES, `${what} INDEX count`);
  if (count === 0) {
    return { count: 0, offSize: 0, offsetArrayStart: pos, dataBase: pos, end: pos + INDEX_COUNT_BYTES };
  }
  const offSize = readUIntBE(data, pos + INDEX_COUNT_BYTES, 1, `${what} INDEX offSize`);
  if (offSize < INDEX_MIN_OFFSET_SIZE || offSize > INDEX_MAX_OFFSET_SIZE) {
    throw new CffFormatError(`CFF ${what} INDEX has offSize ${offSize}; it must be 1 to 4.`);
  }
  const offsetArrayStart = pos + INDEX_COUNT_BYTES + 1;
  const offsetArrayBytes = (count + 1) * offSize;
  if (offsetArrayStart + offsetArrayBytes > data.length) {
    throw new CffFormatError(`CFF ${what} INDEX offset array runs past the end of the table.`);
  }
  const dataBase = offsetArrayStart + offsetArrayBytes - 1;
  let previous = readUIntBE(data, offsetArrayStart, offSize, `${what} INDEX offset`);
  if (previous !== 1) {
    throw new CffFormatError(`CFF ${what} INDEX first offset is ${previous}; it must be 1.`);
  }
  for (let i = 1; i <= count; i++) {
    const offset = readUIntBE(data, offsetArrayStart + i * offSize, offSize, `${what} INDEX offset`);
    if (offset < previous) {
      throw new CffFormatError(`CFF ${what} INDEX offsets are not monotonic at entry ${i}.`);
    }
    previous = offset;
  }
  const end = dataBase + previous;
  if (end > data.length) {
    throw new CffFormatError(`CFF ${what} INDEX data runs past the end of the table.`);
  }
  return { count, offSize, offsetArrayStart, dataBase, end };
}

export function indexEntry(data: Buffer, index: CffIndex, i: number): Range {
  const start = index.dataBase + data.readUIntBE(index.offsetArrayStart + i * index.offSize, index.offSize);
  const end = index.dataBase + data.readUIntBE(index.offsetArrayStart + (i + 1) * index.offSize, index.offSize);
  return { start, end };
}

/**
 * Decodes the operand forms DICT data and charstrings have in common: 16-bit integers (28) and the
 * one- and two-byte integers (32-254). Returns null when `b0` starts neither form.
 */
export function decodeSharedOperand(
  data: Buffer,
  b0: number,
  pos: number,
  end: number,
  fail: (message: string) => Error
): { value: number; next: number } | null {
  if (b0 === OPERAND_INT16) {
    if (pos + 2 > end) throw fail('ends inside a 16-bit operand.');
    return { value: data.readInt16BE(pos), next: pos + 2 };
  }
  if (b0 >= OPERAND_ONE_BYTE_FIRST && b0 <= OPERAND_ONE_BYTE_LAST) {
    return { value: b0 - OPERAND_ONE_BYTE_BIAS, next: pos };
  }
  if (b0 >= OPERAND_POSITIVE_FIRST && b0 <= OPERAND_NEGATIVE_LAST) {
    if (pos + 1 > end) throw fail('ends inside a two-byte operand.');
    const low = data[pos];
    if (b0 <= OPERAND_POSITIVE_LAST) {
      return { value: (b0 - OPERAND_POSITIVE_FIRST) * BYTE_RANGE + low + OPERAND_TWO_BYTE_BIAS, next: pos + 1 };
    }
    return { value: -(b0 - OPERAND_NEGATIVE_FIRST) * BYTE_RANGE - low - OPERAND_TWO_BYTE_BIAS, next: pos + 1 };
  }
  return null;
}

export type DictMap = Map<number, number[]>;

export const REAL_NIBBLE_END = 0xf;
/** Text of each real-number nibble: digits, decimal point, E, E-, a reserved slot and the minus sign. */
export const REAL_NIBBLE_TEXT: readonly (string | undefined)[] = [
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '.', 'E', 'E-', undefined, '-',
];

export function decodeRealNumber(data: Buffer, pos: number, end: number, what: string): { value: number; next: number } {
  let text = '';
  let p = pos;
  while (p < end) {
    const byte = data[p++];
    for (const nibble of [byte >> NIBBLE_BITS, byte & NIBBLE_MASK]) {
      if (nibble === REAL_NIBBLE_END) {
        const value = Number(text);
        if (text === '' || !Number.isFinite(value)) {
          throw new CffFormatError(`CFF ${what} contains a malformed real number.`);
        }
        return { value, next: p };
      }
      const piece = REAL_NIBBLE_TEXT[nibble];
      if (piece === undefined) {
        throw new CffFormatError(`CFF ${what} contains a reserved real-number nibble.`);
      }
      text += piece;
    }
  }
  throw new CffFormatError(`CFF ${what} ends inside a real number.`);
}

/** Reads the DICT operator that starts at byte `b0` (already consumed); two-byte operators are 1200 + the second byte. */
export function readDictOperator(data: Buffer, b0: number, pos: number, end: number, what: string): { op: number; next: number } {
  if (b0 !== DICT_ESCAPE) return { op: b0, next: pos };
  if (pos >= end) throw new CffFormatError(`CFF ${what} ends inside an escape operator.`);
  return { op: DICT_ESCAPE_BASE + data[pos], next: pos + 1 };
}

/** Reads one DICT operand introduced by byte `b0` (already consumed). */
export function readDictOperand(data: Buffer, b0: number, pos: number, end: number, what: string): { value: number; next: number } {
  const failDict = (message: string): Error => new CffFormatError(`CFF ${what} ${message}`);
  const shared = decodeSharedOperand(data, b0, pos, end, failDict);
  if (shared !== null) return shared;
  if (b0 === DICT_OPERAND_INT32) {
    if (pos + INT32_BYTES > end) throw failDict('ends inside a 32-bit operand.');
    return { value: data.readInt32BE(pos), next: pos + INT32_BYTES };
  }
  if (b0 === DICT_OPERAND_REAL) return decodeRealNumber(data, pos, end, what);
  throw failDict(`contains the reserved byte ${b0}.`);
}

export function parseDict(data: Buffer, range: Range, what: string): DictMap {
  const dict: DictMap = new Map();
  let operands: number[] = [];
  let p = range.start;
  while (p < range.end) {
    const b0 = data[p++];
    if (b0 <= DICT_LAST_OPERATOR) {
      const operator = readDictOperator(data, b0, p, range.end, what);
      dict.set(operator.op, operands);
      operands = [];
      p = operator.next;
      continue;
    }
    const operand = readDictOperand(data, b0, p, range.end, what);
    p = operand.next;
    if (operands.length >= MAX_DICT_OPERANDS) {
      throw new CffFormatError(`CFF ${what} exceeds ${MAX_DICT_OPERANDS} operands before an operator.`);
    }
    operands.push(operand.value);
  }
  if (operands.length > 0) {
    throw new CffFormatError(`CFF ${what} ends with operands that have no operator.`);
  }
  return dict;
}

export function dictInteger(dict: DictMap, op: number, what: string): number | undefined {
  const operands = dict.get(op);
  if (operands === undefined) return undefined;
  if (operands.length !== 1 || !Number.isInteger(operands[0]) || operands[0] < 0) {
    throw new CffFormatError(`CFF ${what} has an invalid operand for operator ${op}.`);
  }
  return operands[0];
}

export function dictNumber(dict: DictMap, op: number, what: string): number | undefined {
  const operands = dict.get(op);
  if (operands === undefined) return undefined;
  if (operands.length !== 1) {
    throw new CffFormatError(`CFF ${what} has an invalid operand count for operator ${op}.`);
  }
  return operands[0];
}

export function dictMatrix(dict: DictMap, what: string): CffMatrix | null {
  const operands = dict.get(OP_FONT_MATRIX);
  if (operands === undefined) return null;
  if (operands.length !== FONT_MATRIX_OPERANDS) {
    throw new CffFormatError(`CFF ${what} FontMatrix must have 6 operands.`);
  }
  const [a, b, c, d, tx, ty] = operands;
  return [a, b, c, d, tx, ty];
}

/** Composes two matrices so that the result applies `inner` first, then `outer`. */
export function composeMatrices(outer: CffMatrix, inner: CffMatrix): CffMatrix {
  return [
    outer[0] * inner[0] + outer[2] * inner[1],
    outer[1] * inner[0] + outer[3] * inner[1],
    outer[0] * inner[2] + outer[2] * inner[3],
    outer[1] * inner[2] + outer[3] * inner[3],
    outer[0] * inner[4] + outer[2] * inner[5] + outer[4],
    outer[1] * inner[4] + outer[3] * inner[5] + outer[5],
  ];
}

// ---------------------------------------------------------------------------
// Charset, FDSelect, Private DICT
// ---------------------------------------------------------------------------

export function readCharsetArray(data: Buffer, start: number, charset: Uint16Array): Uint16Array {
  let p = start;
  for (let g = 1; g < charset.length; g++, p += UINT16_BYTES) {
    charset[g] = readUIntBE(data, p, UINT16_BYTES, 'charset');
  }
  return charset;
}

export function readCharsetRanges(data: Buffer, start: number, charset: Uint16Array, leftBytes: number): Uint16Array {
  const numGlyphs = charset.length;
  let p = start;
  let g = 1;
  while (g < numGlyphs) {
    const first = readUIntBE(data, p, UINT16_BYTES, 'charset range');
    const nLeft = readUIntBE(data, p + UINT16_BYTES, leftBytes, 'charset range');
    p += UINT16_BYTES + leftBytes;
    if (first + nLeft > UINT16_MAX || g + nLeft + 1 > numGlyphs) {
      throw new CffFormatError('CFF charset range runs past the glyph count.');
    }
    for (let i = 0; i <= nLeft; i++) charset[g++] = first + i;
  }
  return charset;
}

/** Returns the SID (or CID) of every glyph, or null for the predefined Expert charsets. */
export function readCharset(data: Buffer, offset: number, numGlyphs: number): Uint16Array | null {
  const charset = new Uint16Array(numGlyphs);
  if (offset === CHARSET_ISO_ADOBE) {
    if (numGlyphs - 1 > ISO_ADOBE_LAST_SID) {
      throw new CffFormatError('CFF ISOAdobe charset cannot cover more than 229 glyphs.');
    }
    return charset.map((_, g) => g);
  }
  if (offset === CHARSET_EXPERT || offset === CHARSET_EXPERT_SUBSET) return null;
  const format = readUIntBE(data, offset, UINT8_BYTES, 'charset format');
  const start = offset + UINT8_BYTES;
  switch (format) {
    case CHARSET_FORMAT_ARRAY:
      return readCharsetArray(data, start, charset);
    case CHARSET_FORMAT_RANGES_BYTE:
      return readCharsetRanges(data, start, charset, UINT8_BYTES);
    case CHARSET_FORMAT_RANGES_WORD:
      return readCharsetRanges(data, start, charset, UINT16_BYTES);
    default:
      throw new CffFormatError(`CFF charset has the unsupported format ${format}.`);
  }
}

export function readFdSelectArray(data: Buffer, start: number, numGlyphs: number, fdCount: number): Uint8Array {
  if (start + numGlyphs > data.length) throw new CffFormatError('CFF FDSelect format 0 is cut short.');
  const select = new Uint8Array(numGlyphs);
  for (let g = 0; g < numGlyphs; g++) {
    const fd = data[start + g];
    if (fd >= fdCount) throw new CffFormatError(`CFF FDSelect names font DICT ${fd} of ${fdCount}.`);
    select[g] = fd;
  }
  return select;
}

export function readFdSelectRanges(data: Buffer, start: number, numGlyphs: number, fdCount: number): Uint8Array {
  const select = new Uint8Array(numGlyphs);
  const nRanges = readUIntBE(data, start, UINT16_BYTES, 'FDSelect range count');
  if (nRanges === 0) throw new CffFormatError('CFF FDSelect format 3 has no ranges.');
  let p = start + UINT16_BYTES;
  let expectedFirst = 0;
  for (let r = 0; r < nRanges; r++, p += FDSELECT_RANGE_BYTES) {
    const rangeFirst = readUIntBE(data, p, UINT16_BYTES, 'FDSelect range');
    const fd = readUIntBE(data, p + UINT16_BYTES, UINT8_BYTES, 'FDSelect range');
    const next = readUIntBE(data, p + FDSELECT_RANGE_BYTES, UINT16_BYTES, 'FDSelect range');
    if (rangeFirst !== expectedFirst) {
      throw new CffFormatError('CFF FDSelect ranges must start at glyph 0 and be contiguous.');
    }
    if (fd >= fdCount) throw new CffFormatError(`CFF FDSelect names font DICT ${fd} of ${fdCount}.`);
    if (next <= rangeFirst || next > numGlyphs) {
      throw new CffFormatError('CFF FDSelect ranges are not ascending or run past the glyph count.');
    }
    select.fill(fd, rangeFirst, next);
    expectedFirst = next;
  }
  if (expectedFirst !== numGlyphs) {
    throw new CffFormatError('CFF FDSelect sentinel must equal the glyph count.');
  }
  return select;
}

export function readFdSelect(data: Buffer, offset: number, numGlyphs: number, fdCount: number): Uint8Array {
  const format = readUIntBE(data, offset, FDSELECT_FORMAT_BYTES, 'FDSelect format');
  const start = offset + FDSELECT_FORMAT_BYTES;
  if (format === FDSELECT_FORMAT_ARRAY) return readFdSelectArray(data, start, numGlyphs, fdCount);
  if (format === FDSELECT_FORMAT_RANGES) return readFdSelectRanges(data, start, numGlyphs, fdCount);
  throw new CffFormatError(`CFF FDSelect has the unsupported format ${format}.`);
}

export interface PrivateData {
  defaultWidthX: number;
  nominalWidthX: number;
  subrs: CffIndex | null;
  subrBias: number;
}

export function subrBias(count: number): number {
  if (count < SUBR_COUNT_SMALL_LIMIT) return SUBR_BIAS_SMALL;
  if (count < SUBR_COUNT_MEDIUM_LIMIT) return SUBR_BIAS_MEDIUM;
  return SUBR_BIAS_LARGE;
}

export function readPrivate(data: Buffer, size: number, offset: number, what: string): PrivateData {
  if (offset + size > data.length) {
    throw new CffFormatError(`CFF ${what} Private DICT runs past the end of the table.`);
  }
  const dict = parseDict(data, { start: offset, end: offset + size }, `${what} Private DICT`);
  const subrsOffset = dictInteger(dict, OP_SUBRS, `${what} Private DICT`);
  let subrs: CffIndex | null = null;
  if (subrsOffset !== undefined) {
    subrs = readIndex(data, offset + subrsOffset, `${what} local Subr`);
  }
  return {
    defaultWidthX: dictNumber(dict, OP_DEFAULT_WIDTH_X, `${what} Private DICT`) ?? 0,
    nominalWidthX: dictNumber(dict, OP_NOMINAL_WIDTH_X, `${what} Private DICT`) ?? 0,
    subrs,
    subrBias: subrs === null ? 0 : subrBias(subrs.count),
  };
}

export function privateReference(dict: DictMap, what: string): { size: number; offset: number } | null {
  const operands = dict.get(OP_PRIVATE);
  if (operands === undefined) return null;
  if (operands.length !== 2 || !operands.every((v) => Number.isInteger(v) && v >= 0)) {
    throw new CffFormatError(`CFF ${what} has an invalid Private operator.`);
  }
  return { size: operands[0], offset: operands[1] };
}

