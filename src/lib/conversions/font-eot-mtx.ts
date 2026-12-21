/**
 * MicroType Express (MTX) font decompressor, implemented cleanroom from the W3C Member Submission
 * "MicroType Express (MTX) Font Format" (5 March 2008, https://www.w3.org/Submission/MTX/).
 *
 * Decodes the 10-byte MTX header, decompresses the three LZCOMP streams (Adaptive Huffman + LZ77
 * with preloaded dictionary and optional Run-Length unpacking), and reconstructs the standard SFNT
 * tables from Compact Table Format (CTF): `cvt `, `hdmx`, `VDMX`, `glyf`, rebuilt `loca`, and
 * recomputed table checksums and `head.checkSumAdjustment`.
 *
 * All untrusted sizes, copy distances, glyph counts, point counts, and expansion ratios are strictly
 * bounded and fail closed with ConversionFailedError.
 */
import { ConversionFailedError } from '../types';

const MTX_HEADER_BYTES = 10;
const MTX_MIN_VERSION = 1;
const MTX_MAX_VERSION = 3;
/** Upper bound on any single decompressed LZCOMP stream (64 MiB). */
const MAX_STREAM_BYTES = 64 * 1024 * 1024;
/** Upper bound on total reconstructed SFNT size (64 MiB). */
const MAX_SFNT_BYTES = 64 * 1024 * 1024;
const MAX_TABLES = 256;
const MAX_GLYPHS = 65_535;
const MAX_POINTS_PER_GLYPH = 65_535;
const MAX_CONTOURS_PER_GLYPH = 4096;
const MAX_PUSH_COUNT = 65_535;
const MAX_HDMX_RECORDS = 512;
const MAX_VDMX_GROUPS = 512;
const MAX_VDMX_ENTRIES_PER_GROUP = 4096;
const MAX_MAGNITUDE_ONES = 4096;

const PRELOAD_SIZE = 2 * 32 * 96 + 4 * 256; // 7168
const LEN_WIDTH = 3;
const BIT_RANGE = LEN_WIDTH - 1; // 2
const DIST_WIDTH = 3;
const DIST_MIN = 1;
const LEN_MIN = 2;
const MAX_2BYTE_DIST = 512;

const SFNT_HEADER_BYTES = 12;
const SFNT_DIR_ENTRY_BYTES = 16;
const HEAD_CHECK_SUM_MAGIC = 0xb1b0afba;

const U255_WORD_CODE = 253;
const U255_ONE_MORE_BYTE_2 = 254;
const U255_ONE_MORE_BYTE_1 = 255;
const S255_FLIP_SIGN = 250;
const HOP3_CODE = 251;
const HOP4_CODE = 252;

const CVT_WORD_CODE = 238;
const CVT_NEG0 = 239;
const CVT_NEG8 = 247;
const CVT_POS1 = 248;
const CVT_POS8 = 255;

const FLAG_ON_CURVE = 0x01;
const FLAG_X_SHORT = 0x02;
const FLAG_Y_SHORT = 0x04;
const FLAG_X_SAME_OR_POS = 0x10;
const FLAG_Y_SAME_OR_POS = 0x20;

const COMP_ARG_WORDS = 0x0001;
const COMP_HAVE_SCALE = 0x0008;
const COMP_MORE = 0x0020;
const COMP_HAVE_XY_SCALE = 0x0040;
const COMP_HAVE_2X2 = 0x0080;
const COMP_HAVE_INSTR = 0x0100;

function mtxError(detail: string): ConversionFailedError {
  return new ConversionFailedError(`Invalid MicroType Express (MTX) EOT font: ${detail}`);
}

function readU24BE(buf: Uint8Array, at: number): number {
  return (buf[at] << 16) | (buf[at + 1] << 8) | buf[at + 2];
}

function bitsUsed(x: number): number {
  if (x <= 0) return 1;
  return 32 - Math.clz32(x >>> 0);
}

// ============================================================================
// Bit Reader (MSB-first, W3C MTX Appendix C BITIO)
// ============================================================================

class MtxBitReader {
  private index = 0;
  private bitCount = 0;
  private bitBuf = 0;

  constructor(private readonly data: Uint8Array) {}

  readBit(): number {
    if (this.bitCount === 0) {
      if (this.index >= this.data.length) throw mtxError('unexpected end of LZCOMP bit stream.');
      this.bitBuf = this.data[this.index++];
      this.bitCount = 8;
    }
    this.bitCount -= 1;
    this.bitBuf <<= 1;
    return (this.bitBuf & 0x100) !== 0 ? 1 : 0;
  }

  readBits(n: number): number {
    let val = 0;
    for (let i = 0; i < n; i++) {
      val = (val << 1) | this.readBit();
    }
    return val;
  }
}

// ============================================================================
// Adaptive Huffman Decoder (W3C MTX Appendix C AHUFF)
// ============================================================================

class AdaptiveHuffman {
  private readonly up: Int16Array;
  private readonly left: Int16Array;
  private readonly right: Int16Array;
  private readonly code: Int16Array;
  private readonly weight: Int32Array;
  private readonly symbolIndex: Int16Array;
  private readonly range: number;

  constructor(private readonly bio: MtxBitReader, rangeIn: number) {
    this.range = rangeIn;
    const size = 2 * rangeIn;
    this.up = new Int16Array(size);
    this.left = new Int16Array(size);
    this.right = new Int16Array(size);
    this.code = new Int16Array(size);
    this.weight = new Int32Array(size);
    this.symbolIndex = new Int16Array(rangeIn);

    for (let i = 2; i < size; i++) {
      this.up[i] = i >> 1;
      this.weight[i] = 1;
    }
    for (let i = 1; i < rangeIn; i++) {
      this.left[i] = 2 * i;
      this.right[i] = 2 * i + 1;
    }
    for (let i = 0; i < rangeIn; i++) {
      this.code[i] = -1;
      this.code[rangeIn + i] = i;
      this.left[rangeIn + i] = -1;
      this.right[rangeIn + i] = -1;
      this.symbolIndex[i] = rangeIn + i;
    }
    this.initWeight(1);

    let bitCount2 = 0;
    if (rangeIn > 256 && rangeIn < 512) {
      bitCount2 = bitsUsed(rangeIn - 256 - 1) + 1;
    }
    if (bitCount2 !== 0) {
      this.updateWeight(this.symbolIndex[256]);
      this.updateWeight(this.symbolIndex[257]);
      for (let i = 0; i < 12; i++) this.updateWeight(this.symbolIndex[rangeIn - 3]);
      for (let i = 0; i < 6; i++) this.updateWeight(this.symbolIndex[rangeIn - 2]);
    } else {
      for (let j = 0; j < 2; j++) {
        for (let i = 0; i < rangeIn; i++) this.updateWeight(this.symbolIndex[i]);
      }
    }
  }

  private initWeight(a: number): number {
    if (this.code[a] < 0) {
      this.weight[a] = this.initWeight(this.left[a]) + this.initWeight(this.right[a]);
    }
    return this.weight[a];
  }

  private swapNodes(a: number, b: number): void {
    const upa = this.up[a];
    const upb = this.up[b];
    const la = this.left[a];
    const ra = this.right[a];
    const ca = this.code[a];
    const wa = this.weight[a];

    this.left[a] = this.left[b];
    this.right[a] = this.right[b];
    this.code[a] = this.code[b];
    this.weight[a] = this.weight[b];
    this.up[a] = upa;

    this.left[b] = la;
    this.right[b] = ra;
    this.code[b] = ca;
    this.weight[b] = wa;
    this.up[b] = upb;

    if (this.code[a] < 0) {
      this.up[this.left[a]] = a;
      this.up[this.right[a]] = a;
    } else {
      this.symbolIndex[this.code[a]] = a;
    }
    if (this.code[b] < 0) {
      this.up[this.left[b]] = b;
      this.up[this.right[b]] = b;
    } else {
      this.symbolIndex[this.code[b]] = b;
    }
  }

  private updateWeight(a: number): void {
    while (a !== 1) {
      const weightA = this.weight[a];
      let b = a - 1;
      if (this.weight[b] === weightA) {
        do {
          b -= 1;
        } while (b > 0 && this.weight[b] === weightA);
        b += 1;
        if (b > 1 && b !== a) {
          this.swapNodes(a, b);
          a = b;
        }
      }
      this.weight[a] = weightA + 1;
      a = this.up[a];
    }
    this.weight[1] += 1;
  }

  readSymbol(): number {
    let a = 1;
    let sym = -1;
    let steps = 0;
    const maxSteps = this.range * 2;
    do {
      if (++steps > maxSteps) throw mtxError('corrupt Adaptive Huffman tree traversal.');
      a = this.bio.readBit() ? this.right[a] : this.left[a];
      if (a <= 0 || a >= this.code.length) throw mtxError('invalid Adaptive Huffman node index.');
      sym = this.code[a];
    } while (sym < 0);
    this.updateWeight(a);
    return sym;
  }
}

// ============================================================================
// LZCOMP Decompressor (W3C MTX Section 3.3 & Appendix C)
// ============================================================================

const PRELOAD_DICT = (() => {
  const dict = new Uint8Array(PRELOAD_SIZE);
  let i = 0;
  for (let k = 0; k < 32; k++) {
    for (let j = 0; j < 96; j++) {
      dict[i++] = k;
      dict[i++] = j;
    }
  }
  for (let j = 0; j < 256; j++) {
    dict[i++] = j;
    dict[i++] = j;
    dict[i++] = j;
    dict[i++] = j;
  }
  return dict;
})();

class RunLengthUnpacker {
  private state = 100; // 100=initial, 0=normal, 1=seenEscape, 2=needByte
  private escape = 0;
  private count = 0;
  private buf: Uint8Array;
  private len = 0;

  constructor(initialCapacity: number) {
    this.buf = new Uint8Array(Math.max(256, initialCapacity));
  }

  private ensure(extra: number): void {
    const needed = this.len + extra;
    if (needed > MAX_STREAM_BYTES) throw mtxError(`run-length output exceeds ${MAX_STREAM_BYTES}-byte limit.`);
    if (needed <= this.buf.length) return;
    let nextCap = this.buf.length;
    while (nextCap < needed) nextCap = Math.min(MAX_STREAM_BYTES, nextCap + (nextCap >> 1) + 256);
    const grown = new Uint8Array(nextCap);
    grown.set(this.buf.subarray(0, this.len));
    this.buf = grown;
  }

  push(value: number): void {
    if (this.state === 0) {
      if (value === this.escape) {
        this.state = 1;
      } else {
        this.ensure(1);
        this.buf[this.len++] = value;
      }
    } else if (this.state === 1) {
      if (value === 0) {
        this.ensure(1);
        this.buf[this.len++] = this.escape;
        this.state = 0;
      } else {
        this.count = value;
        this.state = 2;
      }
    } else if (this.state === 2) {
      this.ensure(this.count);
      this.buf.fill(value, this.len, this.len + this.count);
      this.len += this.count;
      this.state = 0;
    } else {
      this.escape = value;
      this.state = 0;
    }
  }

  finish(): Uint8Array {
    if (this.state !== 0 && this.state !== 100) {
      throw mtxError('truncated LZCOMP run-length escape sequence.');
    }
    return this.buf.subarray(0, this.len);
  }
}

function computeDistRanges(outLen: number): number {
  let numDistRanges = 1;
  let distMax = DIST_MIN + (1 << (DIST_WIDTH * numDistRanges)) - 1;
  while (distMax < outLen) {
    numDistRanges += 1;
    if (numDistRanges > 10) throw mtxError('LZCOMP distance range overflow.');
    distMax = DIST_MIN + (1 << (DIST_WIDTH * numDistRanges)) - 1;
  }
  return numDistRanges;
}

function decodeLzLength(sym: number, numDistRanges: number, lenDecoder: AdaptiveHuffman): { length: number; distRanges: number } {
  const base = sym - 256;
  const distRanges = Math.floor(base / (1 << LEN_WIDTH)) + 1;
  if (distRanges < 1 || distRanges > numDistRanges) {
    throw mtxError(`invalid LZCOMP distance range count ${distRanges}.`);
  }
  const mask = 1 << BIT_RANGE;
  let bits = base % (1 << LEN_WIDTH);
  let value = 0;
  let loops = 0;
  while (true) {
    const done = (bits & mask) === 0;
    value = (value << BIT_RANGE) | (bits & ~mask);
    if (value > MAX_STREAM_BYTES) throw mtxError('LZCOMP match length overflow.');
    if (done) break;
    if (++loops > 16) throw mtxError('LZCOMP match length encoding too long.');
    bits = lenDecoder.readSymbol();
  }
  return { length: value + LEN_MIN, distRanges };
}

function decodeLzDistance(distRanges: number, distDecoder: AdaptiveHuffman): number {
  let value = 0;
  for (let i = 0; i < distRanges; i++) {
    value = (value << DIST_WIDTH) | distDecoder.readSymbol();
  }
  return value + DIST_MIN;
}

interface LzHistory {
  buf: Uint8Array;
  ringSize: number;
  sizeLimited: boolean;
  dst: number;
  pos: number;
  emit: (val: number) => void;
}

function writeLzByte(state: LzHistory, val: number): void {
  state.buf[state.dst] = val;
  state.dst = state.sizeLimited ? (state.dst + 1) % state.ringSize : state.dst + 1;
  state.pos += 1;
  state.emit(val);
}

function copyLzDup(state: LzHistory, back: number): void {
  let src = state.dst - back;
  if (state.sizeLimited && src < 0) src += state.ringSize;
  if (src < 0 || src >= state.ringSize) throw mtxError('LZCOMP DUP back-reference out of bounds.');
  writeLzByte(state, state.buf[src]);
}

function copyLzMatch(state: LzHistory, distance: number, length: number): void {
  const start = state.dst - distance - length + 1;
  if (state.sizeLimited) {
    const available = Math.min(PRELOAD_SIZE + state.pos, state.ringSize);
    if (distance + length - 1 > available) throw mtxError('LZCOMP circular copy distance exceeds available history.');
    for (let j = 0; j < length; j++) {
      let src = start + j;
      while (src < 0) src += state.ringSize;
      if (src >= state.ringSize) src %= state.ringSize;
      writeLzByte(state, state.buf[src]);
    }
    return;
  }
  if (start < 0 || start + length > state.dst) throw mtxError('LZCOMP copy back-reference out of bounds.');
  for (let j = 0; j < length; j++) {
    writeLzByte(state, state.buf[start + j]);
  }
}

function decompressLzcomp(dataIn: Uint8Array, version: number, copyLimitIn: number): Uint8Array {
  if (dataIn.length === 0) return new Uint8Array(0);
  const bio = new MtxBitReader(dataIn);
  const usingRunLength = version === 1 ? false : bio.readBit() !== 0;
  const distDecoder = new AdaptiveHuffman(bio, 1 << DIST_WIDTH);
  const lenDecoder = new AdaptiveHuffman(bio, 1 << LEN_WIDTH);
  const outLen = bio.readBits(24);
  if (outLen > MAX_STREAM_BYTES) {
    throw mtxError(`LZCOMP stream declares ${outLen} bytes, exceeding ${MAX_STREAM_BYTES}-byte limit.`);
  }
  if (outLen === 0) return new Uint8Array(0);

  const numDistRanges = computeDistRanges(outLen);
  const dup2 = 256 + (1 << LEN_WIDTH) * numDistRanges;
  const dup4 = dup2 + 1;
  const dup6 = dup4 + 1;
  const maxCopyDistance = Math.max(copyLimitIn, PRELOAD_SIZE + 64);
  const maxOutSize = outLen + PRELOAD_SIZE;
  const sizeLimited = maxCopyDistance < maxOutSize;
  const ringSize = sizeLimited ? maxCopyDistance : maxOutSize;
  if (ringSize > MAX_STREAM_BYTES + PRELOAD_SIZE) {
    throw mtxError(`LZCOMP history buffer exceeds limit (${ringSize} bytes).`);
  }

  const symDecoder = new AdaptiveHuffman(bio, dup6 + 1);
  const buf = new Uint8Array(ringSize);
  buf.set(PRELOAD_DICT, 0);

  const rl = usingRunLength ? new RunLengthUnpacker(outLen) : null;
  const rawOut = usingRunLength ? null : new Uint8Array(outLen);
  let outIndex = 0;
  const state: LzHistory = {
    buf,
    ringSize,
    sizeLimited,
    dst: PRELOAD_SIZE,
    pos: 0,
    emit: (val: number) => {
      if (rl !== null) rl.push(val);
      else rawOut![outIndex++] = val;
    },
  };

  while (state.pos < outLen) {
    const sym = symDecoder.readSymbol();
    if (sym < 256) {
      writeLzByte(state, sym);
    } else if (sym === dup2) {
      copyLzDup(state, 2);
    } else if (sym === dup4) {
      copyLzDup(state, 4);
    } else if (sym === dup6) {
      copyLzDup(state, 6);
    } else {
      const { length: baseLen, distRanges } = decodeLzLength(sym, numDistRanges, lenDecoder);
      const distance = decodeLzDistance(distRanges, distDecoder);
      const length = distance >= MAX_2BYTE_DIST ? baseLen + 1 : baseLen;
      if (state.pos + length > outLen) throw mtxError('LZCOMP match overflows declared stream length.');
      copyLzMatch(state, distance, length);
    }
  }

  return rl !== null ? rl.finish() : rawOut!;
}

// ============================================================================
// CTF Stream Readers & Table Decoders (W3C MTX Sections 5, 6, 7)
// ============================================================================

class ByteCursor {
  at = 0;
  readonly view: DataView;

  constructor(readonly data: Uint8Array, private readonly label: string) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  get remaining(): number {
    return this.data.length - this.at;
  }

  need(n: number): void {
    if (n < 0 || this.at + n > this.data.length) throw mtxError(`truncated ${this.label}.`);
  }

  u8(): number {
    this.need(1);
    return this.data[this.at++];
  }

  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.at, false);
    this.at += 2;
    return v;
  }

  i16(): number {
    this.need(2);
    const v = this.view.getInt16(this.at, false);
    this.at += 2;
    return v;
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.at, false);
    this.at += 4;
    return v;
  }

  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.at, false);
    this.at += 4;
    return v;
  }

  bytes(n: number): Uint8Array {
    this.need(n);
    const slice = this.data.subarray(this.at, this.at + n);
    this.at += n;
    return slice;
  }

  read255UShort(): number {
    const code = this.u8();
    if (code === U255_WORD_CODE) return this.u16();
    if (code === U255_ONE_MORE_BYTE_1) return this.u8() + U255_WORD_CODE;
    if (code === U255_ONE_MORE_BYTE_2) return this.u8() + U255_WORD_CODE * 2;
    return code;
  }

  read255Short(): number {
    let code = this.u8();
    if (code === U255_WORD_CODE) return this.i16();
    let sign = 1;
    if (code === S255_FLIP_SIGN) {
      sign = -1;
      code = this.u8();
    }
    let val: number;
    if (code === U255_ONE_MORE_BYTE_1) val = this.u8() + S255_FLIP_SIGN;
    else if (code === U255_ONE_MORE_BYTE_2) val = this.u8() + S255_FLIP_SIGN * 2;
    else val = code;
    return val * sign;
  }
}

class GrowableWriter {
  buf: Uint8Array;
  len = 0;

  constructor(initial = 4096) {
    this.buf = new Uint8Array(initial);
  }

  private ensure(extra: number): void {
    const needed = this.len + extra;
    if (needed > MAX_SFNT_BYTES) throw mtxError(`reconstructed SFNT exceeds ${MAX_SFNT_BYTES}-byte limit.`);
    if (needed <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < needed) cap = Math.min(MAX_SFNT_BYTES, cap * 2);
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.len++] = v & 0xff;
  }

  u16(v: number): void {
    this.ensure(2);
    this.buf[this.len++] = (v >>> 8) & 0xff;
    this.buf[this.len++] = v & 0xff;
  }

  i16(v: number): void {
    this.u16(v & 0xffff);
  }

  u32(v: number): void {
    this.ensure(4);
    this.buf[this.len++] = (v >>> 24) & 0xff;
    this.buf[this.len++] = (v >>> 16) & 0xff;
    this.buf[this.len++] = (v >>> 8) & 0xff;
    this.buf[this.len++] = v & 0xff;
  }

  bytes(src: Uint8Array): void {
    this.ensure(src.length);
    this.buf.set(src, this.len);
    this.len += src.length;
  }

  align(multiple: number): void {
    const rem = this.len % multiple;
    if (rem === 0) return;
    const pad = multiple - rem;
    this.ensure(pad);
    this.buf.fill(0, this.len, this.len + pad);
    this.len += pad;
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.len);
  }
}

/** LSB-first magnitude-dependent bit reader (W3C MTX Section 5.3). */
class MagnitudeReader {
  byteAt: number;
  bitAt = 0;

  constructor(private readonly data: Uint8Array, startOffset: number) {
    this.byteAt = startOffset;
  }

  private readBit(): number {
    if (this.byteAt >= this.data.length) throw mtxError('truncated magnitude-encoded bit stream.');
    const bit = (this.data[this.byteAt] >>> this.bitAt) & 1;
    this.bitAt += 1;
    if (this.bitAt === 8) {
      this.bitAt = 0;
      this.byteAt += 1;
    }
    return bit;
  }

  readValue(): number {
    let ones = 0;
    while (this.readBit() === 1) {
      ones += 1;
      if (ones > MAX_MAGNITUDE_ONES) throw mtxError('magnitude-encoded value exceeds limit.');
    }
    if (ones === 0) return 0;
    const signBit = this.readBit();
    return signBit === 0 ? ones : -ones;
  }

  nextByteOffset(): number {
    return this.bitAt === 0 ? this.byteAt : this.byteAt + 1;
  }
}

/** Reconstructs the `cvt ` table from CTF delta encoding (W3C MTX Section 5.2). */
function unpackCvt(raw: Uint8Array): Uint8Array {
  if (raw.length < 2) throw mtxError('truncated CTF cvt table.');
  const cur = new ByteCursor(raw, 'CTF cvt table');
  const numEntries = cur.u16();
  const out = new Uint8Array(numEntries * 2);
  const view = new DataView(out.buffer);
  let last = 0;
  for (let i = 0; i < numEntries; i++) {
    const code = cur.u8();
    let delta: number;
    if (code < CVT_WORD_CODE) {
      delta = code;
    } else if (code >= CVT_POS1 && code <= CVT_POS8) {
      const index = code - CVT_POS1 + 1;
      delta = cur.u8() + index * CVT_WORD_CODE;
    } else if (code >= CVT_NEG0 && code <= CVT_NEG8) {
      const index = code - CVT_NEG0;
      delta = -(cur.u8() + index * CVT_WORD_CODE);
    } else {
      delta = cur.i16();
    }
    last = ((last + delta) << 16) >> 16;
    view.setInt16(i * 2, last, false);
  }
  return out;
}

/** Reads advance widths from `hmtx` for `hdmx` prediction. */
function readAdvanceWidths(hmtx: Uint8Array, numHMetrics: number, numGlyphs: number): Uint16Array {
  const widths = new Uint16Array(numGlyphs);
  if (numHMetrics === 0 || hmtx.length < numHMetrics * 4) {
    throw mtxError('hmtx table too short for hdmx reconstruction.');
  }
  const view = new DataView(hmtx.buffer, hmtx.byteOffset, hmtx.byteLength);
  let lastAw = 0;
  for (let i = 0; i < numGlyphs; i++) {
    if (i < numHMetrics) {
      lastAw = view.getUint16(i * 4, false);
    }
    widths[i] = lastAw;
  }
  return widths;
}

/** Reconstructs the `hdmx` table (W3C MTX Section 5.4). */
function unpackHdmx(
  raw: Uint8Array,
  numGlyphs: number,
  unitsPerEm: number,
  hmtx: Uint8Array | undefined,
  numHMetrics: number
): Uint8Array {
  if (raw.length < 8) throw mtxError('truncated CTF hdmx table.');
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = view.getUint16(0, false);
  // Version >= 0x8000 signals uncompressed storage with version = 0xFFFF - realVersion.
  if (version >= 0x8000) {
    const copy = new Uint8Array(raw);
    new DataView(copy.buffer).setUint16(0, 0xffff - version, false);
    return copy;
  }
  if (!hmtx || unitsPerEm === 0) throw mtxError('hdmx decompression requires valid hmtx and head.unitsPerEm.');
  const cur = new ByteCursor(raw, 'CTF hdmx table');
  cur.u16(); // version
  const numRecords = cur.u16();
  const sizeDeviceRecord = cur.i32();
  if (numRecords > MAX_HDMX_RECORDS || sizeDeviceRecord < 2 + numGlyphs || sizeDeviceRecord > MAX_GLYPHS + 16) {
    throw mtxError(`invalid hdmx header (numRecords=${numRecords}, sizeDeviceRecord=${sizeDeviceRecord}).`);
  }
  const ppems: number[] = [];
  const maxWidths: number[] = [];
  for (let i = 0; i < numRecords; i++) {
    ppems.push(cur.u8());
    maxWidths.push(cur.u8());
  }
  const advanceWidths = readAdvanceWidths(hmtx, numHMetrics, numGlyphs);
  const mag = new MagnitudeReader(raw, cur.at);
  const out = new GrowableWriter(8 + numRecords * sizeDeviceRecord);
  out.u16(version);
  out.u16(numRecords);
  out.u32(sizeDeviceRecord >>> 0);
  for (let r = 0; r < numRecords; r++) {
    const ppem = ppems[r];
    out.u8(ppem);
    out.u8(maxWidths[r]);
    for (let g = 0; g < numGlyphs; g++) {
      const scaled = Math.trunc((64 * ppem * advanceWidths[g] + Math.trunc(unitsPerEm / 2)) / unitsPerEm);
      const predicted = Math.trunc((scaled + 32) / 64);
      const surprise = mag.readValue();
      out.u8((predicted + surprise) & 0xff);
    }
    const pad = sizeDeviceRecord - (2 + numGlyphs);
    for (let p = 0; p < pad; p++) out.u8(0);
  }
  return out.finish();
}

/** Reconstructs the `VDMX` table (W3C MTX Section 5.5). */
function unpackVdmx(raw: Uint8Array): Uint8Array {
  if (raw.length < 6) throw mtxError('truncated CTF VDMX table.');
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = view.getUint16(0, false);
  if (version >= 0x8000) {
    const copy = new Uint8Array(raw);
    new DataView(copy.buffer).setUint16(0, 0xffff - version, false);
    return copy;
  }
  const cur = new ByteCursor(raw, 'CTF VDMX table');
  cur.u16(); // version
  const numRecs = cur.u16();
  const numRatios = cur.u16();
  if (numRecs > MAX_VDMX_GROUPS || numRatios > MAX_VDMX_GROUPS) {
    throw mtxError(`VDMX table exceeds group limit (numRecs=${numRecs}, numRatios=${numRatios}).`);
  }
  const ratios = cur.bytes(numRatios * 4);
  const origOffsets: number[] = [];
  for (let i = 0; i < numRatios; i++) origOffsets.push(cur.u16());

  const headerSize = 6 + numRatios * 4 + numRatios * 2;
  const uniqueOrigOffsets = [...new Set(origOffsets)].sort((a, b) => a - b);
  if (uniqueOrigOffsets.length > numRecs) {
    throw mtxError(`VDMX ratio table references ${uniqueOrigOffsets.length} distinct groups, exceeding numRecs (${numRecs}).`);
  }
  const offsetToGroupIdx = new Map<number, number>();
  uniqueOrigOffsets.forEach((off, idx) => offsetToGroupIdx.set(off, idx));

  const groupBuffers: Uint8Array[] = [];
  const startAt = uniqueOrigOffsets.length > 0 ? uniqueOrigOffsets[0] : headerSize;
  if (startAt < headerSize || startAt > raw.length) throw mtxError('invalid CTF VDMX group offset.');
  let pos = startAt;
  if (numRecs > MAX_VDMX_GROUPS) throw mtxError('VDMX group count exceeds limit.');

  for (let g = 0; g < numRecs; g++) {
    if (pos + 6 > raw.length) throw mtxError('truncated CTF VDMX group header.');
    const gView = new DataView(raw.buffer, raw.byteOffset + pos, 6);
    const recs = gView.getUint16(0, false);
    const yMaxMult = gView.getInt16(2, false);
    const yMinMult = gView.getInt16(4, false);
    if (recs > MAX_VDMX_ENTRIES_PER_GROUP) throw mtxError(`VDMX group entry count exceeds limit (${recs}).`);
    pos += 6;
    const mag = new MagnitudeReader(raw, pos);
    const gOut = new GrowableWriter(4 + recs * 6);
    let startsz = 0;
    let endsz = 0;
    let predictedPpem = 8;
    const entries: Array<[number, number, number]> = [];
    for (let j = 0; j < recs; j++) {
      const ppemErr = mag.readValue();
      const yMaxErr = mag.readValue();
      const yMinErr = mag.readValue();
      const ppem = ppemErr + predictedPpem;
      const predMax = Math.trunc((ppem * yMaxMult + 1024) / 2048);
      const predMin = -Math.trunc((ppem * yMinMult + 1024) / 2048);
      entries.push([ppem & 0xffff, (predMax + yMaxErr) | 0, (predMin + yMinErr) | 0]);
      if (j === 0) startsz = ppem & 0xff;
      endsz = ppem & 0xff;
      predictedPpem = ppem + 1;
    }
    pos = mag.nextByteOffset();
    gOut.u16(recs);
    gOut.u8(startsz);
    gOut.u8(endsz);
    for (const [ppem, yMax, yMin] of entries) {
      gOut.u16(ppem);
      gOut.i16(yMax);
      gOut.i16(yMin);
    }
    groupBuffers.push(gOut.finish());
  }

  const newGroupOffsets: number[] = [];
  let runningOff = headerSize;
  for (const gb of groupBuffers) {
    if (runningOff > 0xffff) throw mtxError('reconstructed VDMX table exceeds 16-bit group offset limit.');
    newGroupOffsets.push(runningOff);
    runningOff += gb.length;
  }

  const out = new GrowableWriter(runningOff);
  out.u16(version);
  out.u16(numRecs);
  out.u16(numRatios);
  out.bytes(ratios);
  for (const oldOff of origOffsets) {
    const idx = offsetToGroupIdx.get(oldOff) ?? 0;
    out.u16(newGroupOffsets[idx] ?? headerSize);
  }
  for (const gb of groupBuffers) out.bytes(gb);
  return out.finish();
}

/** Decodes `pushCount` signed 16-bit values from Stream 2 (with Hop3/Hop4 expansion) and encodes TrueType PUSH instructions. */
function decodePushInstructions(pushCur: ByteCursor, pushCount: number): Uint8Array {
  if (pushCount === 0) return new Uint8Array(0);
  if (pushCount > MAX_PUSH_COUNT) throw mtxError(`glyph pushCount exceeds limit (${pushCount}).`);
  const values = new Int16Array(pushCount);
  let i = 0;
  while (i < pushCount) {
    pushCur.need(1);
    const code = pushCur.data[pushCur.at];
    if (code === HOP3_CODE) {
      if (i < 2 || i + 3 > pushCount) throw mtxError('invalid Hop3Code in glyph push stream.');
      const a = values[i - 2];
      pushCur.at += 1;
      values[i++] = a;
      values[i++] = pushCur.read255Short();
      values[i++] = a;
    } else if (code === HOP4_CODE) {
      if (i < 2 || i + 5 > pushCount) throw mtxError('invalid Hop4Code in glyph push stream.');
      const a = values[i - 2];
      pushCur.at += 1;
      values[i++] = a;
      values[i++] = pushCur.read255Short();
      values[i++] = a;
      values[i++] = pushCur.read255Short();
      values[i++] = a;
    } else {
      values[i++] = pushCur.read255Short();
    }
  }

  const out = new GrowableWriter(pushCount * 2 + 8);
  let at = 0;
  while (at < pushCount) {
    const isByte = values[at] >= 0 && values[at] <= 255;
    let run = 1;
    while (at + run < pushCount && run < 255) {
      const nextIsByte = values[at + run] >= 0 && values[at + run] <= 255;
      if (nextIsByte !== isByte) break;
      run += 1;
    }
    if (isByte) {
      if (run <= 8) {
        out.u8(0xb0 + (run - 1)); // PUSHB[0..7]
      } else {
        out.u8(0x40); // NPUSHB
        out.u8(run);
      }
      for (let k = 0; k < run; k++) out.u8(values[at + k]);
    } else {
      if (run <= 8) {
        out.u8(0xb8 + (run - 1)); // PUSHW[0..7]
      } else {
        out.u8(0x41); // NPUSHW
        out.u8(run);
      }
      for (let k = 0; k < run; k++) out.i16(values[at + k]);
    }
    at += run;
  }
  return out.finish();
}

/** Decodes one MTX/WOFF2 coordinate triplet (W3C MTX Section 5.11). */
function decodeTriplet(cur: ByteCursor, flagByte: number): { dx: number; dy: number; onCurve: boolean } {
  const onCurve = (flagByte & 0x80) === 0;
  const kind = flagByte & 0x7f;
  let dx = 0;
  let dy = 0;
  if (kind < 10) {
    const b = cur.u8();
    dy = ((kind & 14) << 7) + b;
    if ((kind & 1) === 0) dy = -dy;
  } else if (kind < 20) {
    const b = cur.u8();
    dx = (((kind - 10) & 14) << 7) + b;
    if ((kind & 1) === 0) dx = -dx;
  } else if (kind < 84) {
    const b = cur.u8();
    const base = kind - 20;
    dx = 1 + (base & 0x30) + (b >>> 4);
    dy = 1 + ((base & 0x0c) << 2) + (b & 0x0f);
    if ((kind & 1) === 0) dx = -dx;
    if ((kind & 2) === 0) dy = -dy;
  } else if (kind < 120) {
    const b0 = cur.u8();
    const b1 = cur.u8();
    const base = kind - 84;
    dx = 1 + (Math.floor(base / 12) << 8) + b0;
    dy = 1 + (((base % 12) >> 2) << 8) + b1;
    if ((kind & 1) === 0) dx = -dx;
    if ((kind & 2) === 0) dy = -dy;
  } else if (kind < 124) {
    const b0 = cur.u8();
    const b1 = cur.u8();
    const b2 = cur.u8();
    dx = (b0 << 4) | (b1 >>> 4);
    dy = ((b1 & 0x0f) << 8) | b2;
    if ((kind & 1) === 0) dx = -dx;
    if ((kind & 2) === 0) dy = -dy;
  } else {
    dx = cur.u16();
    dy = cur.u16();
    if ((kind & 1) === 0) dx = -dx;
    if ((kind & 2) === 0) dy = -dy;
  }
  return { dx, dy, onCurve };
}

function writeGlyphInstructions(
  out: GrowableWriter,
  glyfCur: ByteCursor,
  pushCur: ByteCursor,
  codeCur: ByteCursor,
  label: string
): void {
  const pushCount = glyfCur.read255UShort();
  const codeSize = glyfCur.read255UShort();
  const pushBytes = decodePushInstructions(pushCur, pushCount);
  const codeBytes = codeCur.bytes(codeSize);
  const totalInstr = pushBytes.length + codeBytes.length;
  if (totalInstr > 0xffff) throw mtxError(`${label} instruction length overflow.`);
  out.u16(totalInstr);
  out.bytes(pushBytes);
  out.bytes(codeBytes);
}

function componentExtraBytes(flags: number): number {
  let extra = (flags & COMP_ARG_WORDS) !== 0 ? 4 : 2;
  if ((flags & COMP_HAVE_SCALE) !== 0) extra += 2;
  else if ((flags & COMP_HAVE_XY_SCALE) !== 0) extra += 4;
  else if ((flags & COMP_HAVE_2X2) !== 0) extra += 8;
  return extra;
}

function unpackCompositeGlyph(
  out: GrowableWriter,
  glyfCur: ByteCursor,
  pushCur: ByteCursor,
  codeCur: ByteCursor,
  glyphIndex: number
): void {
  out.i16(-1);
  for (let i = 0; i < 4; i++) out.i16(glyfCur.i16());
  let haveInstr = false;
  let more = true;
  let compCount = 0;
  while (more) {
    if (++compCount > MAX_GLYPHS) throw mtxError(`composite glyph ${glyphIndex} component count overflow.`);
    const flags = glyfCur.u16();
    out.u16(flags);
    out.u16(glyfCur.u16());
    out.bytes(glyfCur.bytes(componentExtraBytes(flags)));
    if ((flags & COMP_HAVE_INSTR) !== 0) haveInstr = true;
    more = (flags & COMP_MORE) !== 0;
  }
  if (haveInstr) writeGlyphInstructions(out, glyfCur, pushCur, codeCur, `composite glyph ${glyphIndex}`);
  out.align(4);
}

function sfntPointFlag(dx: number, dy: number, onCurve: boolean): number {
  let f = onCurve ? FLAG_ON_CURVE : 0;
  if (dx === 0) f |= FLAG_X_SAME_OR_POS;
  else if (dx >= -255 && dx <= 255) f |= FLAG_X_SHORT | (dx > 0 ? FLAG_X_SAME_OR_POS : 0);
  if (dy === 0) f |= FLAG_Y_SAME_OR_POS;
  else if (dy >= -255 && dy <= 255) f |= FLAG_Y_SHORT | (dy > 0 ? FLAG_Y_SAME_OR_POS : 0);
  return f;
}

function writeCoordinateDeltas(out: GrowableWriter, deltas: Int32Array): void {
  for (let p = 0; p < deltas.length; p++) {
    const d = deltas[p];
    if (d === 0) continue;
    if (d >= -255 && d <= 255) out.u8(Math.abs(d));
    else out.i16(d);
  }
}

function unpackSimpleGlyph(
  out: GrowableWriter,
  glyfCur: ByteCursor,
  pushCur: ByteCursor,
  codeCur: ByteCursor,
  initialContours: number,
  glyphIndex: number
): void {
  let numContours = initialContours;
  let explicitBox: [number, number, number, number] | null = null;
  if (numContours === 0x7fff) {
    numContours = glyfCur.i16();
    explicitBox = [glyfCur.i16(), glyfCur.i16(), glyfCur.i16(), glyfCur.i16()];
  }
  if (numContours < 0 || numContours > MAX_CONTOURS_PER_GLYPH) {
    throw mtxError(`simple glyph ${glyphIndex} has invalid contour count ${numContours}.`);
  }

  const endPts = new Uint16Array(numContours);
  let lastEnd = 0;
  for (let c = 0; c < numContours; c++) {
    const val = glyfCur.read255UShort();
    lastEnd = c === 0 ? val : lastEnd + val;
    if (lastEnd >= MAX_POINTS_PER_GLYPH) throw mtxError(`simple glyph ${glyphIndex} point count exceeds limit.`);
    endPts[c] = lastEnd;
  }
  const numPoints = numContours > 0 ? endPts[numContours - 1] + 1 : 0;
  const rawFlags = glyfCur.bytes(numPoints);

  const dxs = new Int32Array(numPoints);
  const dys = new Int32Array(numPoints);
  const sfntFlags = new Uint8Array(numPoints);
  let x = 0;
  let y = 0;
  let minX = 32767;
  let minY = 32767;
  let maxX = -32768;
  let maxY = -32768;

  for (let p = 0; p < numPoints; p++) {
    const { dx, dy, onCurve } = decodeTriplet(glyfCur, rawFlags[p]);
    if (dx < -32768 || dx > 32767 || dy < -32768 || dy > 32767) {
      throw mtxError(`simple glyph ${glyphIndex} coordinate delta out of 16-bit signed range.`);
    }
    dxs[p] = dx;
    dys[p] = dy;
    x += dx;
    y += dy;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    sfntFlags[p] = sfntPointFlag(dx, dy, onCurve);
  }

  const [bx0, by0, bx1, by1] = explicitBox ?? (numPoints > 0 ? [minX, minY, maxX, maxY] : [0, 0, 0, 0]);
  out.i16(numContours);
  out.i16(bx0);
  out.i16(by0);
  out.i16(bx1);
  out.i16(by1);
  for (let c = 0; c < numContours; c++) out.u16(endPts[c]);
  writeGlyphInstructions(out, glyfCur, pushCur, codeCur, `simple glyph ${glyphIndex}`);
  out.bytes(sfntFlags);
  writeCoordinateDeltas(out, dxs);
  writeCoordinateDeltas(out, dys);
  out.align(4);
}

function buildLocaTable(offsets: Uint32Array, glyfLength: number, numGlyphs: number): { loca: Uint8Array; indexToLocFormat: number } {
  const useShort = glyfLength <= 0x1fffe && offsets.every((o) => (o & 1) === 0);
  const loca = new Uint8Array(useShort ? (numGlyphs + 1) * 2 : (numGlyphs + 1) * 4);
  const locaView = new DataView(loca.buffer);
  if (useShort) {
    for (let i = 0; i <= numGlyphs; i++) locaView.setUint16(i * 2, offsets[i] >>> 1, false);
  } else {
    for (let i = 0; i <= numGlyphs; i++) locaView.setUint32(i * 4, offsets[i], false);
  }
  return { loca, indexToLocFormat: useShort ? 0 : 1 };
}

/** Reconstructs standard SFNT `glyf` and `loca` tables from CTF Stream 1 `glyf`, Stream 2 push data, and Stream 3 instructions. */
function unpackGlyfAndLoca(
  ctfGlyf: Uint8Array,
  pushStream: Uint8Array,
  codeStream: Uint8Array,
  numGlyphs: number
): { glyf: Uint8Array; loca: Uint8Array; indexToLocFormat: number } {
  if (numGlyphs > MAX_GLYPHS) throw mtxError(`glyph count ${numGlyphs} exceeds ${MAX_GLYPHS}.`);
  const glyfCur = new ByteCursor(ctfGlyf, 'CTF glyf table');
  const pushCur = new ByteCursor(pushStream, 'MTX push stream');
  const codeCur = new ByteCursor(codeStream, 'MTX instruction stream');
  const out = new GrowableWriter(Math.max(4096, ctfGlyf.length * 2));
  const offsets = new Uint32Array(numGlyphs + 1);

  for (let g = 0; g < numGlyphs; g++) {
    offsets[g] = out.len;
    const numContours = glyfCur.i16();
    if (numContours === 0) continue;
    if (numContours < 0) unpackCompositeGlyph(out, glyfCur, pushCur, codeCur, g);
    else unpackSimpleGlyph(out, glyfCur, pushCur, codeCur, numContours, g);
  }
  offsets[numGlyphs] = out.len;

  const glyf = out.finish();
  const { loca, indexToLocFormat } = buildLocaTable(offsets, glyf.length, numGlyphs);
  return { glyf, loca, indexToLocFormat };
}

// ============================================================================
// SFNT Reassembly
// ============================================================================

function sfntTableChecksum(data: Uint8Array): number {
  let sum = 0;
  const fullWords = data.length & ~3;
  for (let i = 0; i < fullWords; i += 4) {
    sum = (sum + (((data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3]) >>> 0)) >>> 0;
  }
  if (fullWords < data.length) {
    let tail = 0;
    for (let i = 0; i < data.length - fullWords; i++) {
      tail |= data[fullWords + i] << (24 - i * 8);
    }
    sum = (sum + (tail >>> 0)) >>> 0;
  }
  return sum >>> 0;
}

function compareAsciiTags(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function rebuildSfnt(sfntVersion: number, tables: Map<string, Uint8Array>): Buffer {
  const tags = [...tables.keys()].sort(compareAsciiTags);
  const numTables = tags.length;
  let maxPow2 = 1;
  let entrySelector = 0;
  while (maxPow2 * 2 <= numTables) {
    maxPow2 *= 2;
    entrySelector += 1;
  }
  const searchRange = maxPow2 * 16;
  const rangeShift = numTables * 16 - searchRange;

  const dirSize = SFNT_HEADER_BYTES + numTables * SFNT_DIR_ENTRY_BYTES;
  let totalSize = dirSize;
  for (const tag of tags) {
    const len = tables.get(tag)!.length;
    totalSize += (len + 3) & ~3;
  }
  if (totalSize > MAX_SFNT_BYTES) throw mtxError(`reconstructed font size ${totalSize} exceeds ${MAX_SFNT_BYTES}-byte limit.`);

  const out = Buffer.alloc(totalSize);
  out.writeUInt32BE(sfntVersion >>> 0, 0);
  out.writeUInt16BE(numTables, 4);
  out.writeUInt16BE(searchRange, 6);
  out.writeUInt16BE(entrySelector, 8);
  out.writeUInt16BE(rangeShift, 10);

  let dataAt = dirSize;
  let headOffset = -1;
  for (let i = 0; i < numTables; i++) {
    const tag = tags[i];
    const data = tables.get(tag)!;
    const recAt = SFNT_HEADER_BYTES + i * SFNT_DIR_ENTRY_BYTES;
    if (tag === 'head') {
      headOffset = dataAt;
      if (data.length >= 12) {
        data[8] = 0;
        data[9] = 0;
        data[10] = 0;
        data[11] = 0;
      }
    }
    out.write(tag, recAt, 4, 'latin1');
    out.writeUInt32BE(sfntTableChecksum(data), recAt + 4);
    out.writeUInt32BE(dataAt, recAt + 8);
    out.writeUInt32BE(data.length, recAt + 12);
    out.set(data, dataAt);
    dataAt += (data.length + 3) & ~3;
  }

  if (headOffset >= 0 && headOffset + 12 <= out.length) {
    const wholeChecksum = sfntTableChecksum(out);
    const adjustment = (HEAD_CHECK_SUM_MAGIC - wholeChecksum) >>> 0;
    out.writeUInt32BE(adjustment, headOffset + 8);
  }
  return out;
}

function readCtfDirectory(stream1: Uint8Array): { sfntVersion: number; rawTables: Map<string, Uint8Array> } {
  if (stream1.length < SFNT_HEADER_BYTES) {
    throw mtxError('decompressed CTF stream 1 is shorter than an SFNT header.');
  }
  const cur1 = new ByteCursor(stream1, 'CTF SFNT header');
  const sfntVersion = cur1.u32();
  const numTables = cur1.u16();
  cur1.u16(); // searchRange
  cur1.u16(); // entrySelector
  cur1.u16(); // rangeShift

  if (numTables === 0 || numTables > MAX_TABLES) {
    throw mtxError(`invalid CTF table count ${numTables}.`);
  }
  if (SFNT_HEADER_BYTES + numTables * SFNT_DIR_ENTRY_BYTES > stream1.length) {
    throw mtxError('CTF table directory exceeds stream 1 bounds.');
  }

  const rawTables = new Map<string, Uint8Array>();
  for (let i = 0; i < numTables; i++) {
    const tagBytes = cur1.bytes(4);
    const tag = String.fromCharCode(tagBytes[0], tagBytes[1], tagBytes[2], tagBytes[3]);
    cur1.u32(); // checkSum
    const offset = cur1.u32();
    const length = cur1.u32();
    if (tag === 'loca' && offset === 0 && length === 0) {
      rawTables.set(tag, new Uint8Array(0));
      continue;
    }
    if (offset + length > stream1.length) {
      throw mtxError(`CTF table '${tag}' extends past stream 1 bounds.`);
    }
    rawTables.set(tag, new Uint8Array(stream1.subarray(offset, offset + length)));
  }
  return { sfntVersion, rawTables };
}

function readU16At(table: Uint8Array | undefined, offset: number): number {
  if (!table || table.length < offset + 2) return 0;
  return new DataView(table.buffer, table.byteOffset, table.byteLength).getUint16(offset, false);
}

function unpackCtfTables(rawTables: Map<string, Uint8Array>, stream2: Uint8Array, stream3: Uint8Array): Map<string, Uint8Array> {
  const head = rawTables.get('head');
  const maxp = rawTables.get('maxp');
  const hhea = rawTables.get('hhea');
  const hmtx = rawTables.get('hmtx');
  const unitsPerEm = readU16At(head, 18);
  const numGlyphs = readU16At(maxp, 4);
  const numHMetrics = readU16At(hhea, 34);

  const rebuilt = new Map<string, Uint8Array>();
  for (const [tag, data] of rawTables) {
    if (tag === 'loca' || tag === 'glyf') continue;
    if (tag === 'cvt ') rebuilt.set(tag, unpackCvt(data));
    else if (tag === 'hdmx') rebuilt.set(tag, unpackHdmx(data, numGlyphs, unitsPerEm, hmtx, numHMetrics));
    else if (tag === 'VDMX') rebuilt.set(tag, unpackVdmx(data));
    else rebuilt.set(tag, data);
  }

  const ctfGlyf = rawTables.get('glyf');
  if (ctfGlyf !== undefined) {
    if (!maxp || maxp.length < 6) throw mtxError('CTF glyf table requires a valid maxp table.');
    const { glyf, loca, indexToLocFormat } = unpackGlyfAndLoca(ctfGlyf, stream2, stream3, numGlyphs);
    rebuilt.set('glyf', glyf);
    rebuilt.set('loca', loca);
    if (head && head.length >= 52) {
      const headCopy = new Uint8Array(head);
      new DataView(headCopy.buffer).setInt16(50, indexToLocFormat, false);
      rebuilt.set('head', headCopy);
    }
  }
  return rebuilt;
}

/**
 * Decompresses a MicroType Express (MTX) payload (from an EOT file with `TTEMBED_TTCOMPRESSED` set)
 * into a standard OpenType / TrueType SFNT buffer.
 */
export function decompressMtx(mtxBytes: Buffer): Buffer {
  if (mtxBytes.length < MTX_HEADER_BYTES) {
    throw mtxError('payload is shorter than the 10-byte MTX header.');
  }
  const version = mtxBytes[0];
  if (version < MTX_MIN_VERSION || version > MTX_MAX_VERSION) {
    throw mtxError(`unsupported MTX version ${version}.`);
  }
  const copyLimit = readU24BE(mtxBytes, 1);
  const offset2 = readU24BE(mtxBytes, 4);
  const offset3 = readU24BE(mtxBytes, 7);

  if (offset2 < MTX_HEADER_BYTES || offset3 < offset2 || offset3 > mtxBytes.length) {
    throw mtxError(`invalid MTX stream offsets (offset2=${offset2}, offset3=${offset3}, size=${mtxBytes.length}).`);
  }

  const stream1 = decompressLzcomp(mtxBytes.subarray(MTX_HEADER_BYTES, offset2), version, copyLimit);
  const stream2 = decompressLzcomp(mtxBytes.subarray(offset2, offset3), version, copyLimit);
  const stream3 = decompressLzcomp(mtxBytes.subarray(offset3), version, copyLimit);
  const { sfntVersion, rawTables } = readCtfDirectory(stream1);
  const rebuilt = unpackCtfTables(rawTables, stream2, stream3);
  return rebuildSfnt(sfntVersion, rebuilt);
}
