import { ConversionFailedError } from '../types';
import { ZSTD_FSE_ACCURACY_LOG_MIN as ZSTD_FSE_MIN_LOG } from './zstd-tables';

/**
 * Finite State Entropy (FSE) primitives for RFC 8878 section 4.1: 32-bit little-endian bit readers,
 * table description reading, and decode table construction.
 */

const BITS_PER_BYTE = 8;
const BITS_PER_FIELD_CHUNK = 24;
const FIELD_CHUNK_RADIX = 2 ** BITS_PER_FIELD_CHUNK;
const NCOUNT_ACCURACY_LOG_BITS = 4;
const NCOUNT_LONG_ZERO_RUN = 24;
const NCOUNT_SHORT_ZERO_RUN = 3;
const NCOUNT_LONG_ZERO_FLAG = 0xffff;
const NCOUNT_LONG_ZERO_FLAG_BITS = 16;
const NCOUNT_SHORT_ZERO_FLAG_BITS = 2;

export function zstdFail(message: string): never {
  throw new ConversionFailedError(message);
}

export function highBit32(value: number): number {
  return 31 - Math.clz32(value);
}

// ---------------------------------------------------------------------------
// Bit streams
// ---------------------------------------------------------------------------

/**
 * Backward bit reader for streams that end with a stop bit (RFC 8878 section 4.1.1).
 * `bitsLeft` may become negative when a caller over-reads; missing bits read as zero.
 */
export class ReverseBitReader {
  public bitsLeft: number;
  private readonly buf: Uint8Array;
  private readonly view: DataView;
  private readonly start: number;
  private readonly end: number;

  constructor(buf: Uint8Array, start: number, end: number) {
    if (end <= start) zstdFail('Malformed Zstandard bitstream: empty stream.');
    const last = buf[end - 1];
    if (last === 0) zstdFail('Malformed Zstandard bitstream: missing end mark.');
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.start = start;
    this.end = end;
    this.bitsLeft = (end - 1 - start) * BITS_PER_BYTE + highBit32(last);
  }

  private byteAt(index: number): number {
    const abs = this.start + index;
    if (abs < this.start || abs >= this.end) return 0;
    return this.buf[abs];
  }

  /** Value of bits [pos, pos + n) with n <= 24, bits below zero reading as zero. */
  private field(pos: number, n: number): number {
    const byteIdx = pos >> 3;
    const shift = pos & 7;
    const fast = this.start + byteIdx;
    if (pos >= 0 && fast + 3 < this.end) {
      return (this.view.getUint32(fast, true) >>> shift) & ((1 << n) - 1);
    }
    const b0 = this.byteAt(byteIdx);
    const b1 = this.byteAt(byteIdx + 1);
    const b2 = this.byteAt(byteIdx + 2);
    const b3 = this.byteAt(byteIdx + 3);
    const word = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
    return (word >>> shift) & ((1 << n) - 1);
  }

  private wideField(pos: number, n: number): number {
    if (n <= BITS_PER_FIELD_CHUNK) return this.field(pos, n);
    const lo = this.field(pos, BITS_PER_FIELD_CHUNK);
    const hi = this.field(pos + BITS_PER_FIELD_CHUNK, n - BITS_PER_FIELD_CHUNK);
    return hi * FIELD_CHUNK_RADIX + lo;
  }

  /** Reads and consumes n (<= 32) bits. */
  public read(n: number): number {
    if (n === 0) return 0;
    this.bitsLeft -= n;
    return this.wideField(this.bitsLeft, n);
  }

  /** Reads n (<= 24) bits without consuming them. */
  public peek(n: number): number {
    return this.field(this.bitsLeft - n, n);
  }

  public consume(n: number): void {
    this.bitsLeft -= n;
  }

  public get overflowed(): boolean {
    return this.bitsLeft < 0;
  }
}

/** Forward LSB-first bit reader used for FSE table descriptions. */
export class ForwardBitReader {
  public bitPos = 0;
  private readonly buf: Uint8Array;
  private readonly view: DataView;
  private readonly start: number;
  private readonly end: number;
  private readonly totalBits: number;

  constructor(buf: Uint8Array, start: number, end: number) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.start = start;
    this.end = end;
    this.totalBits = (end - start) * BITS_PER_BYTE;
  }

  private peekAt(pos: number, n: number): number {
    if (pos >= this.totalBits || pos < 0) return 0;
    const byteIdx = pos >> 3;
    const shift = pos & 7;
    const abs = this.start + byteIdx;
    if (abs + 3 < this.end) {
      return (this.view.getUint32(abs, true) >>> shift) & ((1 << n) - 1);
    }
    const buf = this.buf;
    let word = buf[abs];
    if (abs + 1 < this.end) word |= buf[abs + 1] << 8;
    if (abs + 2 < this.end) word |= buf[abs + 2] << 16;
    return ((word >>> 0) >>> shift) & ((1 << n) - 1);
  }

  public peek(n: number): number {
    if (n === 0) return 0;
    if (n > BITS_PER_FIELD_CHUNK) {
      const lo = this.peekAt(this.bitPos, BITS_PER_FIELD_CHUNK);
      const hi = this.peekAt(this.bitPos + BITS_PER_FIELD_CHUNK, n - BITS_PER_FIELD_CHUNK);
      return hi * FIELD_CHUNK_RADIX + lo;
    }
    return this.peekAt(this.bitPos, n);
  }

  public skip(n: number): void {
    this.bitPos += n;
  }

  public read(n: number): number {
    const value = this.peek(n);
    this.bitPos += n;
    return value;
  }

  public get overrun(): boolean {
    return this.bitPos > this.totalBits;
  }

  public get bytesConsumed(): number {
    return (this.bitPos + 7) >> 3;
  }
}

// ---------------------------------------------------------------------------
// Decode tables
// ---------------------------------------------------------------------------

export interface FseDecodeTable {
  accuracyLog: number;
  symbol: Uint8Array;
  nbBits: Uint8Array;
  base: Uint16Array;
}

export interface FseNormalizedTable {
  accuracyLog: number;
  counts: Int16Array;
  maxSymbol: number;
}

/** Spreads symbols over the state table (RFC 8878 section 4.1.1). */
function spreadSymbols(counts: ArrayLike<number>, maxSymbol: number, accuracyLog: number): Uint8Array {
  const size = 1 << accuracyLog;
  const tableSymbol = new Uint8Array(size);
  let highThreshold = size - 1;
  for (let s = 0; s <= maxSymbol; s++) {
    if (counts[s] === -1) tableSymbol[highThreshold--] = s;
  }
  const step = (size >> 1) + (size >> 3) + 3;
  const mask = size - 1;
  let position = 0;
  for (let s = 0; s <= maxSymbol; s++) {
    for (let i = 0; i < counts[s]; i++) {
      tableSymbol[position] = s;
      position = (position + step) & mask;
      while (position > highThreshold) position = (position + step) & mask;
    }
  }
  if (position !== 0) zstdFail('Malformed Zstandard FSE table: symbol spreading did not close.');
  return tableSymbol;
}

export function buildFseDecodeTable(counts: ArrayLike<number>, maxSymbol: number, accuracyLog: number): FseDecodeTable {
  const size = 1 << accuracyLog;
  const tableSymbol = spreadSymbols(counts, maxSymbol, accuracyLog);
  const symbolNext = new Uint16Array(maxSymbol + 1);
  for (let s = 0; s <= maxSymbol; s++) {
    symbolNext[s] = counts[s] === -1 ? 1 : counts[s];
  }
  const nbBits = new Uint8Array(size);
  const base = new Uint16Array(size);
  for (let u = 0; u < size; u++) {
    const s = tableSymbol[u];
    const next = symbolNext[s]++;
    const bits = accuracyLog - highBit32(next);
    nbBits[u] = bits;
    base[u] = (next << bits) - size;
  }
  return { accuracyLog, symbol: tableSymbol, nbBits, base };
}

/** Reads an FSE table description (RFC 8878 section 4.1.1). */
export function readFseNormalizedTable(
  buf: Uint8Array,
  start: number,
  end: number,
  maxSymbol: number,
  maxAccuracyLog: number
): { table: FseNormalizedTable; bytesRead: number } {
  const reader = new ForwardBitReader(buf, start, end);
  const accuracyLog = reader.read(NCOUNT_ACCURACY_LOG_BITS) + ZSTD_FSE_MIN_LOG;
  if (accuracyLog > maxAccuracyLog) {
    zstdFail(`Malformed Zstandard FSE table: accuracy log ${accuracyLog} exceeds ${maxAccuracyLog}.`);
  }
  const counts = new Int16Array(maxSymbol + 1);
  let remaining = (1 << accuracyLog) + 1;
  let threshold = 1 << accuracyLog;
  let nbBits = accuracyLog + 1;
  let symbol = 0;
  let previousIsZero = false;
  while (remaining > 1 && symbol <= maxSymbol) {
    if (previousIsZero) {
      let zeroEnd = symbol;
      while (reader.peek(NCOUNT_LONG_ZERO_FLAG_BITS) === NCOUNT_LONG_ZERO_FLAG) {
        zeroEnd += NCOUNT_LONG_ZERO_RUN;
        reader.skip(NCOUNT_LONG_ZERO_FLAG_BITS);
        if (reader.overrun) zstdFail('Malformed Zstandard FSE table: truncated.');
      }
      while (reader.peek(NCOUNT_SHORT_ZERO_FLAG_BITS) === 3) {
        zeroEnd += NCOUNT_SHORT_ZERO_RUN;
        reader.skip(NCOUNT_SHORT_ZERO_FLAG_BITS);
        if (reader.overrun) zstdFail('Malformed Zstandard FSE table: truncated.');
      }
      zeroEnd += reader.read(NCOUNT_SHORT_ZERO_FLAG_BITS);
      if (zeroEnd > maxSymbol) zstdFail('Malformed Zstandard FSE table: symbol out of range.');
      while (symbol < zeroEnd) counts[symbol++] = 0;
    }
    const max = 2 * threshold - 1 - remaining;
    let count = reader.peek(nbBits - 1);
    if (count < max) {
      reader.skip(nbBits - 1);
    } else {
      count = reader.peek(nbBits);
      if (count >= threshold) count -= max;
      reader.skip(nbBits);
    }
    count--;
    remaining -= count < 0 ? -count : count;
    counts[symbol++] = count;
    previousIsZero = count === 0;
    if (remaining < 1) zstdFail('Malformed Zstandard FSE table: probabilities exceed table size.');
    while (remaining < threshold) {
      nbBits--;
      threshold >>= 1;
    }
    if (reader.overrun) zstdFail('Malformed Zstandard FSE table: truncated.');
  }
  if (remaining !== 1) zstdFail('Malformed Zstandard FSE table: probabilities do not fill the table.');
  if (reader.overrun) zstdFail('Malformed Zstandard FSE table: truncated.');
  return {
    table: { accuracyLog, counts, maxSymbol: symbol - 1 },
    bytesRead: reader.bytesConsumed,
  };
}
