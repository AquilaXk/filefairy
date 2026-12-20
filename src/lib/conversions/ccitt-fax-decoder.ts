/**
 * Clean-room ITU-T T.4 (Group 3 1D and 2D) and ITU-T T.6 (Group 4) bilevel fax decoder.
 *
 * Implements the white and black terminating/make-up Huffman tables of ITU-T T.4 Tables 2 and 3,
 * the two-dimensional pass/horizontal/vertical mode codes of ITU-T T.4 Table 4 and ITU-T T.6 Table 1,
 * EOL/fill-bit synchronization, EOFB termination, and direct bit/run-length row helpers for W2D Group 3X.
 */

import {
  CCITT_BLACK_MAKEUP_BITS as BLACK_MAKEUP_BITS,
  CCITT_BLACK_TERMINATING_BITS as BLACK_TERM_BITS,
  CCITT_EXTENDED_MAKEUP_BITS as EXTENDED_MAKEUP_BITS,
  CCITT_WHITE_MAKEUP_BITS as WHITE_MAKEUP_BITS,
  CCITT_WHITE_TERMINATING_BITS as WHITE_TERM_BITS,
} from './ccitt-tables';

export const CCITT_MAX_COLUMNS = 65_535;

/** Typed refusal thrown when decoder options or stream inputs violate bounds. */
export class CcittFaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CcittFaxError';
  }
}

export interface CcittByteSource {
  next(): number;
}

export interface CCITTFaxDecoderOptions {
  K: number;
  EndOfLine: boolean;
  EncodedByteAlign: boolean;
  Columns: number;
  Rows: number;
  EndOfBlock: boolean;
  BlackIs1: boolean;
  DamagedRowsBeforeError?: number;
  StartAtFirstBit?: boolean;
}

const WHITE_LUT_BITS = 12;
const BLACK_LUT_BITS = 13;
const MODE_LUT_BITS = 12;

const CODE_EOL = 0xfff0;
const CODE_FILL_ZEROS = 0xfff1;
const CODE_EOF = -1;
const CODE_INVALID = -2;

const MODE_PASS = 1;
const MODE_HORIZ = 2;
const MODE_V0 = 3;
const MODE_VR1 = 4;
const MODE_VR2 = 5;
const MODE_VR3 = 6;
const MODE_VL1 = 7;
const MODE_VL2 = 8;
const MODE_VL3 = 9;
/** Horizontal offset from `b1` for vertical modes `MODE_V0`..`MODE_VL3`, indexed by mode id. */
const VERTICAL_DELTA = new Int8Array([0, 0, 0, 0, 1, 2, 3, -1, -2, -3]);

function fillPrefixEntries(table: Int32Array, tableBits: number, pattern: string, value: number): void {
  const len = pattern.length;
  const shift = tableBits - len;
  const base = Number.parseInt(pattern, 2) << shift;
  const span = 1 << shift;
  const packed = (len << 16) | value;
  for (let i = 0; i < span; i++) {
    table[base + i] = packed;
  }
}

function buildRunTable(termBits: readonly string[], makeupBits: readonly string[], tableBits: number): Int32Array {
  const table = new Int32Array(1 << tableBits);
  for (let i = 0; i < termBits.length; i++) {
    fillPrefixEntries(table, tableBits, termBits[i], i);
  }
  for (let i = 0; i < makeupBits.length; i++) {
    fillPrefixEntries(table, tableBits, makeupBits[i], (i + 1) * 64);
  }
  for (let i = 0; i < EXTENDED_MAKEUP_BITS.length; i++) {
    fillPrefixEntries(table, tableBits, EXTENDED_MAKEUP_BITS[i], 1792 + i * 64);
  }
  fillPrefixEntries(table, tableBits, '000000000001', CODE_EOL);
  fillPrefixEntries(table, tableBits, '000000000000', CODE_FILL_ZEROS);
  return table;
}

function buildModeTable(): Int32Array {
  const table = new Int32Array(1 << MODE_LUT_BITS);
  fillPrefixEntries(table, MODE_LUT_BITS, '1', MODE_V0);
  fillPrefixEntries(table, MODE_LUT_BITS, '011', MODE_VR1);
  fillPrefixEntries(table, MODE_LUT_BITS, '010', MODE_VL1);
  fillPrefixEntries(table, MODE_LUT_BITS, '001', MODE_HORIZ);
  fillPrefixEntries(table, MODE_LUT_BITS, '0001', MODE_PASS);
  fillPrefixEntries(table, MODE_LUT_BITS, '000011', MODE_VR2);
  fillPrefixEntries(table, MODE_LUT_BITS, '000010', MODE_VL2);
  fillPrefixEntries(table, MODE_LUT_BITS, '0000011', MODE_VR3);
  fillPrefixEntries(table, MODE_LUT_BITS, '0000010', MODE_VL3);
  fillPrefixEntries(table, MODE_LUT_BITS, '000000000001', CODE_EOL);
  fillPrefixEntries(table, MODE_LUT_BITS, '000000000000', CODE_FILL_ZEROS);
  return table;
}

const WHITE_TABLE = buildRunTable(WHITE_TERM_BITS, WHITE_MAKEUP_BITS, WHITE_LUT_BITS);
const BLACK_TABLE = buildRunTable(BLACK_TERM_BITS, BLACK_MAKEUP_BITS, BLACK_LUT_BITS);
const MODE_TABLE = buildModeTable();

/** Sets bits `[from, to)` to 1 in a big-endian bit-packed row. */
function setBitSpan(row: Uint8Array, from: number, to: number): void {
  if (to <= from) return;
  const first = from >> 3;
  const last = (to - 1) >> 3;
  const head = 0xff >> (from & 7);
  const tail = (0xff << (8 - (to - (last << 3)))) & 0xff;
  if (first === last) {
    row[first] |= head & tail;
    return;
  }
  row[first] |= head;
  row.fill(0xff, first + 1, last);
  row[last] |= tail;
}

/** Clears bits `[from, to)` to 0 in a big-endian bit-packed row. */
function clearBitSpan(row: Uint8Array, from: number, to: number): void {
  if (to <= from) return;
  const first = from >> 3;
  const last = (to - 1) >> 3;
  const head = 0xff >> (from & 7);
  const tail = (0xff << (8 - (to - (last << 3)))) & 0xff;
  if (first === last) {
    row[first] &= ~(head & tail);
    return;
  }
  row[first] &= ~head;
  row.fill(0x00, first + 1, last);
  row[last] &= ~tail;
}

function bitMask(bits: number): number {
  return bits <= 0 ? 0 : 0xffffffff >>> (32 - bits);
}

/**
 * Stateful ITU-T T.4 / T.6 CCITT fax decoder emitting packed big-endian raster bytes.
 */
export class CCITTFaxDecoder {
  eof = false;
  outputBits = 0;
  badCodes = 0;
  codingLine: Int32Array;

  private readonly source: CcittByteSource;
  private readonly k: number;
  private readonly endOfLine: boolean;
  private readonly encodedByteAlign: boolean;
  private readonly columns: number;
  private readonly rows: number;
  private readonly endOfBlock: boolean;
  private readonly blackIs1: boolean;

  private refLine: Int32Array;
  private refCount = 0;
  private readonly rowBuf: Uint8Array;
  private rowBytePos = 0;
  private rowsDecoded = 0;
  private nextLine2D = false;

  private bitBuf = 0;
  private bitCount = 0;
  private inputEof = false;

  constructor(source: CcittByteSource, options: CCITTFaxDecoderOptions) {
    if (!source || typeof source.next !== 'function') {
      throw new CcittFaxError('CCITT decoder requires a byte source with next().');
    }
    const { K, Columns, Rows, EndOfLine, EncodedByteAlign, EndOfBlock, BlackIs1, StartAtFirstBit } = options;
    if (!Number.isInteger(Columns) || Columns < 1 || Columns > CCITT_MAX_COLUMNS) {
      throw new CcittFaxError(`CCITT Columns must be an integer in 1..${CCITT_MAX_COLUMNS}, got ${Columns}.`);
    }
    if (!Number.isInteger(Rows) || Rows < 0) {
      throw new CcittFaxError(`CCITT Rows must be a non-negative integer, got ${Rows}.`);
    }
    if (!Number.isInteger(K)) {
      throw new CcittFaxError(`CCITT K must be an integer, got ${K}.`);
    }

    this.source = source;
    this.k = K;
    this.endOfLine = Boolean(EndOfLine);
    this.encodedByteAlign = Boolean(EncodedByteAlign);
    this.columns = Columns;
    this.rows = Rows;
    this.endOfBlock = Boolean(EndOfBlock);
    this.blackIs1 = Boolean(BlackIs1);

    // Extra slots for sentinels so reference lookups never read past the buffer.
    this.codingLine = new Int32Array(Columns + 4);
    this.refLine = new Int32Array(Columns + 4);
    this.refLine[0] = Columns;
    this.refLine[1] = Columns;
    this.refLine[2] = Columns;
    this.rowBuf = new Uint8Array(Math.ceil(Columns / 8));

    if (!StartAtFirstBit) {
      this.skipLeadingEol();
      if (K > 0 && this.hasBits()) {
        this.nextLine2D = this.readBits(1) === 0;
      }
    }
  }

  private refill(): void {
    while (this.bitCount <= 24 && !this.inputEof) {
      const nextByte = this.source.next();
      if (nextByte < 0) {
        this.inputEof = true;
        break;
      }
      this.bitBuf = ((this.bitBuf << 8) | (nextByte & 0xff)) >>> 0;
      this.bitCount += 8;
    }
  }

  private peekPadded(count: number): number {
    if (this.bitCount < count) this.refill();
    if (this.bitCount >= count) {
      return (this.bitBuf >>> (this.bitCount - count)) & bitMask(count);
    }
    if (this.bitCount === 0) return 0;
    return ((this.bitBuf << (count - this.bitCount)) & bitMask(count)) >>> 0;
  }

  private dropBits(count: number): void {
    const consume = Math.min(count, this.bitCount);
    this.bitCount -= consume;
    if (this.bitCount === 0) {
      this.bitBuf = 0;
    } else {
      this.bitBuf = (this.bitBuf & bitMask(this.bitCount)) >>> 0;
    }
  }

  private alignByte(): void {
    const rem = this.bitCount & 7;
    if (rem > 0) this.dropBits(rem);
  }

  hasBits(): boolean {
    if (this.bitCount === 0 && !this.inputEof) this.refill();
    return this.bitCount > 0;
  }

  readBits(count: number): number {
    if (count <= 0) return 0;
    if (count > 24) {
      const high = this.readBits(count - 16);
      const low = this.readBits(16);
      return (high * 0x10000 + low) >>> 0;
    }
    if (this.bitCount < count) this.refill();
    if (this.bitCount === 0) return 0;
    if (this.bitCount >= count) {
      const value = (this.bitBuf >>> (this.bitCount - count)) & bitMask(count);
      this.dropBits(count);
      return value;
    }
    const value = ((this.bitBuf << (count - this.bitCount)) & bitMask(count)) >>> 0;
    this.bitCount = 0;
    this.bitBuf = 0;
    return value;
  }

  /** Consumes 11+ zero bits followed by a single `1` bit using `Math.clz32` to skip zero runs in bulk. */
  private consumeFillAndEol(): boolean {
    let zeros = 0;
    while (true) {
      if (this.bitCount === 0) {
        if (this.inputEof) return false;
        this.refill();
        if (this.bitCount === 0) return false;
      }
      const activeBits = this.bitCount;
      const aligned = (this.bitBuf << (32 - activeBits)) >>> 0;
      if (aligned === 0) {
        zeros += activeBits;
        this.bitBuf = 0;
        this.bitCount = 0;
        continue;
      }
      const leadZeros = Math.clz32(aligned);
      zeros += leadZeros;
      this.dropBits(leadZeros + 1);
      return zeros >= 11;
    }
  }

  private hasAtLeastBits(count: number): boolean {
    if (this.bitCount < count && !this.inputEof) this.refill();
    return this.bitCount >= count;
  }

  private skipLeadingEol(): void {
    let skippedZeros = 0;
    while (this.hasAtLeastBits(12) && this.peekPadded(12) === 0) {
      this.dropBits(1);
      skippedZeros += 1;
    }
    if (this.hasAtLeastBits(12) && this.peekPadded(12) === 1) {
      this.dropBits(12);
    } else if (skippedZeros > 0 && this.bitCount === 11 && this.bitBuf === 0) {
      // Preserve 12 non-EOL zero bits so a corrupt all-zero stream reports a damaged code instead of silent EOF.
      this.bitCount = 12;
    }
  }

  private decodeTableCode(table: Int32Array, tableBits: number): number {
    if (!this.hasBits()) return CODE_EOF;
    const idx = this.peekPadded(tableBits);
    const packed = table[idx];
    if (packed === 0) return CODE_INVALID;
    const len = packed >>> 16;
    const value = packed & 0xffff;
    if (value === CODE_FILL_ZEROS) {
      if (this.bitCount < 12) {
        // Fewer than 12 zero bits remain at EOF (padding zeros, not an EOL).
        this.dropBits(this.bitCount);
        return CODE_EOF;
      }
      return this.consumeFillAndEol() ? CODE_EOL : CODE_INVALID;
    }
    if (len > this.bitCount) {
      // Truncated code at EOF.
      this.dropBits(this.bitCount);
      return CODE_EOF;
    }
    this.dropBits(len);
    return value;
  }

  private readRun(isBlack: boolean): number {
    const table = isBlack ? BLACK_TABLE : WHITE_TABLE;
    const bits = isBlack ? BLACK_LUT_BITS : WHITE_LUT_BITS;
    let total = 0;
    while (true) {
      const code = this.decodeTableCode(table, bits);
      if (code < 0 || code === CODE_EOL) {
        return code;
      }
      total += code;
      if (code < 64) {
        return total;
      }
      if (total > this.columns) {
        return CODE_INVALID;
      }
    }
  }

  /**
   * Decodes one 1D Modified Huffman row into `this.codingLine` and returns the index of the final
   * `Columns` sentinel (used directly by W2D Group 3X).
   */
  readRunLengthRow(): number {
    let pos = 0;
    let count = 0;
    let isBlack = false;
    const maxChanges = this.columns + 1;
    while (pos < this.columns && count < maxChanges) {
      const run = this.readRun(isBlack);
      if (run === CODE_EOF || run === CODE_EOL) {
        break;
      }
      if (run === CODE_INVALID || (run === 0 && (isBlack || count > 0))) {
        this.badCodes += 1;
        break;
      }
      pos = Math.min(pos + run, this.columns);
      this.codingLine[count++] = pos;
      isBlack = !isBlack;
    }
    if (count === 0 || this.codingLine[count - 1] < this.columns) {
      this.codingLine[count++] = this.columns;
    }
    this.codingLine[count] = this.columns;
    this.codingLine[count + 1] = this.columns;
    return count - 1;
  }

  private horizA0 = 0;
  private horizCount = 0;

  private decodeHorizontalMode(a0: number, isBlack: boolean, count: number): boolean {
    const cols = this.columns;
    const a0Pos = a0 < 0 ? 0 : a0;
    const run1 = this.readRun(isBlack);
    if (run1 < 0 || run1 === CODE_EOL) {
      if (run1 === CODE_INVALID) this.badCodes += 1;
      return false;
    }
    const run2 = this.readRun(!isBlack);
    if (run2 < 0 || run2 === CODE_EOL) {
      if (run2 === CODE_INVALID) this.badCodes += 1;
      return false;
    }
    if (a0 >= 0 && run1 === 0 && run2 === 0) {
      this.badCodes += 1;
      return false;
    }
    const a1 = Math.min(a0Pos + run1, cols);
    this.codingLine[count++] = a1;
    const a2 = Math.min(a1 + run2, cols);
    if (a1 < cols && count < cols + 1) {
      this.codingLine[count++] = a2;
    }
    this.horizA0 = a2;
    this.horizCount = count;
    return true;
  }

  private decode2DRow(): { ok: boolean; count: number; hitEol: boolean } {
    let a0 = -1;
    let isBlack = false;
    let count = 0;
    let refIdx = 0;
    const cols = this.columns;
    const maxChanges = cols + 1;
    const ref = this.refLine;
    const refCount = this.refCount;

    while (a0 < cols && count < maxChanges) {
      const mode = this.decodeTableCode(MODE_TABLE, MODE_LUT_BITS);
      if (mode === CODE_EOF) {
        if (a0 < 0) return { ok: false, count: 0, hitEol: false };
        break;
      }
      if (mode === CODE_EOL) {
        if (a0 < 0) return { ok: false, count: 0, hitEol: true };
        return { ok: true, count, hitEol: true };
      }
      if (mode === CODE_INVALID) {
        this.badCodes += 1;
        break;
      }
      if (mode === MODE_HORIZ) {
        if (!this.decodeHorizontalMode(a0, isBlack, count)) break;
        a0 = this.horizA0;
        count = this.horizCount;
        continue;
      }

      // Advance reference pointer to first changing element strictly right of a0.
      while (refIdx < refCount && ref[refIdx] <= a0) refIdx += 1;
      let b1Idx = refIdx;
      const wantOdd = isBlack ? 1 : 0;
      if ((b1Idx & 1) !== wantOdd) b1Idx += 1;
      const b1 = b1Idx < refCount ? ref[b1Idx] : cols;

      if (mode === MODE_PASS) {
        const b2 = b1Idx + 1 < refCount ? ref[b1Idx + 1] : cols;
        if (b2 <= a0) {
          this.badCodes += 1;
          break;
        }
        a0 = b2;
        continue;
      }

      const a1 = b1 + VERTICAL_DELTA[mode];
      if (a1 <= a0 || a1 > cols) {
        this.badCodes += 1;
        break;
      }
      this.codingLine[count++] = a1;
      a0 = a1;
      isBlack = !isBlack;
    }

    return { ok: true, count, hitEol: false };
  }

  private decode1DRow(): { ok: boolean; count: number; hitEol: boolean } {
    let pos = 0;
    let count = 0;
    let isBlack = false;
    const cols = this.columns;
    const maxChanges = cols + 1;

    while (pos < cols && count < maxChanges) {
      const run = this.readRun(isBlack);
      if (run === CODE_EOF) {
        if (count === 0) return { ok: false, count: 0, hitEol: false };
        break;
      }
      if (run === CODE_EOL) {
        if (count === 0) return { ok: false, count: 0, hitEol: true };
        return { ok: true, count, hitEol: true };
      }
      if (run === CODE_INVALID || (run === 0 && (isBlack || count > 0))) {
        this.badCodes += 1;
        break;
      }
      pos = Math.min(pos + run, cols);
      this.codingLine[count++] = pos;
      isBlack = !isBlack;
    }

    return { ok: true, count, hitEol: false };
  }

  private consumeInterRowEol(): boolean {
    if (this.endOfLine) {
      while (this.hasAtLeastBits(12)) {
        if (this.peekPadded(12) === 1) {
          this.dropBits(12);
          return true;
        }
        this.dropBits(1);
      }
      return false;
    }
    while (this.hasAtLeastBits(12) && this.peekPadded(12) === 0) {
      this.dropBits(1);
    }
    if (this.hasAtLeastBits(12) && this.peekPadded(12) === 1) {
      this.dropBits(12);
      return true;
    }
    return false;
  }

  private packRowBuffer(count: number, totalRowBits: number): void {
    // Pack decoded changing elements into `this.rowBuf`. Trailing bits past `Columns` match standard
    // polarity (0 before BlackIs1 inversion, 1 after BlackIs1 inversion).
    if (this.blackIs1) {
      this.rowBuf.fill(0x00);
      for (let i = 1; i < count; i += 2) {
        setBitSpan(this.rowBuf, this.codingLine[i - 1], Math.min(this.codingLine[i], this.columns));
      }
      if (this.columns < totalRowBits) {
        setBitSpan(this.rowBuf, this.columns, totalRowBits);
      }
      return;
    }
    this.rowBuf.fill(0xff);
    for (let i = 1; i < count; i += 2) {
      clearBitSpan(this.rowBuf, this.codingLine[i - 1], Math.min(this.codingLine[i], this.columns));
    }
    if (this.columns < totalRowBits) {
      clearBitSpan(this.rowBuf, this.columns, totalRowBits);
    }
  }

  private advanceAfterRow(hitEol: boolean, reachedRowLimit: boolean): void {
    if (this.encodedByteAlign && !hitEol) {
      this.alignByte();
    }
    if (hitEol) {
      if (this.k < 0 && this.endOfBlock) {
        this.eof = true;
      } else if (this.k > 0 && !reachedRowLimit && this.hasBits()) {
        this.nextLine2D = this.readBits(1) === 0;
      }
      return;
    }
    if (reachedRowLimit) return;
    const gotEol = this.consumeInterRowEol();
    if (gotEol && this.k < 0 && !this.endOfLine) {
      // Group 4 carries no inter-row EOLs; this EOL begins EOFB, so the row just decoded is the last.
      this.eof = true;
    } else if (!this.hasBits()) {
      this.eof = true;
    } else if (this.k > 0) {
      this.nextLine2D = this.readBits(1) === 0;
    }
  }

  private decodeNextRow(): boolean {
    if (this.eof) return false;
    if (this.rows > 0 && this.rowsDecoded >= this.rows) {
      this.eof = true;
      return false;
    }

    const use2D = this.k < 0 || (this.k > 0 && this.nextLine2D);
    const result = use2D ? this.decode2DRow() : this.decode1DRow();
    if (!result.ok) {
      this.eof = true;
      return false;
    }

    let count = result.count;
    if (count === 0 || this.codingLine[count - 1] < this.columns) {
      this.codingLine[count++] = this.columns;
    }
    this.codingLine[count] = this.columns;
    this.codingLine[count + 1] = this.columns;

    const totalRowBits = this.rowBuf.length * 8;
    this.packRowBuffer(count, totalRowBits);

    // Swap coding and reference lines for the next 2D row.
    const prevRef = this.refLine;
    this.refLine = this.codingLine;
    this.codingLine = prevRef;
    this.refCount = count;

    this.rowsDecoded += 1;
    this.rowBytePos = 0;
    this.outputBits = totalRowBits;

    const reachedRowLimit = this.rows > 0 && this.rowsDecoded >= this.rows;
    this.advanceAfterRow(result.hitEol, reachedRowLimit);
    return true;
  }

  /** Returns the next packed raster byte (`0..255`), or `-1` once the stream or row count ends. */
  readNextChar(): number {
    if (this.outputBits === 0) {
      if (!this.decodeNextRow()) {
        return -1;
      }
    }
    const byte = this.rowBuf[this.rowBytePos++];
    this.outputBits -= 8;
    return byte;
  }
}
