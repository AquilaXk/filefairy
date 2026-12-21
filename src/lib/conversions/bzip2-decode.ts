/**
 * Pure TypeScript synchronous bzip2 decompressor.
 * Zero external dependencies, in-memory, bounded-resource and fail-closed on malformed input.
 */

import { CorruptStreamError, DecompressionLimitError } from '../conversion-errors';
import { computeBzBlockCrc } from './bzip2-crc';

const BZ_BLOCK_UNIT = 100_000;
const BZ_MIN_LEVEL = 1;
const BZ_MAX_LEVEL = 9;
const BZ_RLE1_MIN_RUN = 4;
const BZ_RLE1_RUN_BYTES = 5;
const BZ_GROUP_SIZE = 50;
const BZ_MIN_TREES = 2;
const BZ_MAX_TREES = 6;
const BZ_MAX_SELECTORS = 18_002;
const BZ_DECODE_MAX_CODE_LEN = 20;
const BZ_MAX_ALPHA_SIZE = 258;
const BZ_RUNA = 0;
const BZ_RUNB = 1;
const BZ_PEEK_BITS = 20;
const BZ_ORIG_PTR_BITS = 24;
const BZ_CRC_ROTATE_SHIFT = 31;
const WORD_BITS = 32;
const BZ_BYTE_MASK = 0xff;

const BZ_BLOCK_MAGIC = [0x31, 0x41, 0x59, 0x26, 0x53, 0x59];
const BZ_END_MAGIC = [0x17, 0x72, 0x45, 0x38, 0x50, 0x90];
const BZ_SIGNATURE = [0x42, 0x5a, 0x68]; // 'B' 'Z' 'h'
const BZ_DIGIT_ZERO = 0x30;

/** Default cap on decoded output (matches the archive layer's uncompressed-size limit). */
export const BZIP2_DEFAULT_MAX_OUTPUT_BYTES = 500 * 1024 * 1024;

const OUTPUT_INITIAL_CAPACITY = 64 * 1024;
const OUTPUT_INITIAL_CAPACITY_MAX = 32 * 1024 * 1024;
const OUTPUT_EXPECTED_EXPANSION = 4;
const BZ_ALPHABET = 256;
const BZ_MAP_GROUPS = 16;
const BZ_CODE_START_BITS = 5;
const BZ_TREE_COUNT_BITS = 3;
const BZ_SELECTOR_COUNT_BITS = 15;
const BZ_HEADER_MIN_BYTES = 4;
const BIT_BUFFER_REFILL_THRESHOLD = 23;
const BYTE_BITS = 8;
const HALF_WORD_BITS = 16;
const HALF_WORD_MULTIPLIER = 65_536;

const BZ_FAST_BITS = 10;
const BZ_FAST_SIZE = 1 << BZ_FAST_BITS;

function bzError(message: string): CorruptStreamError {
  return new CorruptStreamError(`Invalid bzip2 data: ${message}`);
}

function combineCrc(combined: number, blockCrc: number): number {
  return (((combined << 1) | (combined >>> BZ_CRC_ROTATE_SHIFT)) ^ blockCrc) >>> 0;
}

class BitReader {
  private bitBuf = 0;
  private bitCnt = 0;
  private pos = 0;
  /** Number of zero bits appended past the end of the data (never legitimately consumable). */
  private padBits = 0;

  constructor(private readonly data: Uint8Array, start: number) {
    this.pos = start;
  }

  private fill(): void {
    const d = this.data;
    const len = d.length;
    if (this.bitCnt <= BYTE_BITS && this.pos + 3 <= len) {
      const p = this.pos;
      this.bitBuf = ((this.bitBuf << 24) | (d[p] << 16) | (d[p + 1] << 8) | d[p + 2]) >>> 0;
      this.pos = p + 3;
      this.bitCnt += 24;
      return;
    }
    if (this.bitCnt <= HALF_WORD_BITS && this.pos + 2 <= len) {
      const p = this.pos;
      this.bitBuf = ((this.bitBuf << 16) | (d[p] << 8) | d[p + 1]) >>> 0;
      this.pos = p + 2;
      this.bitCnt += 16;
      return;
    }
    while (this.bitCnt <= BIT_BUFFER_REFILL_THRESHOLD) {
      let byte = 0;
      if (this.pos < len) {
        byte = d[this.pos++];
      } else {
        this.padBits += BYTE_BITS;
      }
      this.bitBuf = ((this.bitBuf << BYTE_BITS) | byte) >>> 0;
      this.bitCnt += BYTE_BITS;
    }
  }

  /** Returns the next `n` (<= 24) bits without consuming them; bits past the end read as zero. */
  peek(n: number): number {
    if (n === 0) return 0;
    if (this.bitCnt < n) this.fill();
    return this.bitBuf >>> (this.bitCnt - n);
  }

  consume(n: number): void {
    if (n > 0) {
      this.bitCnt -= n;
      this.bitBuf = this.bitCnt === 0 ? 0 : (this.bitBuf & (0xffffffff >>> (WORD_BITS - this.bitCnt))) >>> 0;
    }
    if (this.padBits > this.bitCnt) {
      throw bzError('unexpected end of data (truncated stream)');
    }
  }

  /** Reads `n` (<= 24) bits. */
  readBits(n: number): number {
    const v = this.peek(n);
    this.consume(n);
    return v;
  }

  readBit(): number {
    return this.readBits(1);
  }

  read32(): number {
    const hi = this.readBits(HALF_WORD_BITS);
    const lo = this.readBits(HALF_WORD_BITS);
    return hi * HALF_WORD_MULTIPLIER + lo;
  }

  /** Drops bits up to the next byte boundary of the underlying data. */
  alignToByte(): void {
    const realBits = this.bitCnt - this.padBits;
    this.consume(realBits % BYTE_BITS);
  }

  /** Whole unread bytes of real data left (only meaningful after alignToByte). */
  bytesRemaining(): number {
    return ((this.bitCnt - this.padBits) >> 3) + (this.data.length - this.pos);
  }
}

interface HuffmanDecodeTable {
  minLen: number;
  maxLen: number;
  alphaSize: number;
  limit: Int32Array;
  base: Int32Array;
  perm: Uint16Array;
  fast: Uint16Array;
}

function buildDecodeTable(lengths: Uint8Array, alphaSize: number): HuffmanDecodeTable {
  let minLen = BZ_DECODE_MAX_CODE_LEN;
  let maxLen = 1;
  for (let i = 0; i < alphaSize; i++) {
    if (lengths[i] > maxLen) maxLen = lengths[i];
    if (lengths[i] < minLen) minLen = lengths[i];
  }
  const limit = new Int32Array(BZ_DECODE_MAX_CODE_LEN + 2);
  const base = new Int32Array(BZ_DECODE_MAX_CODE_LEN + 2);
  const perm = new Uint16Array(BZ_MAX_ALPHA_SIZE);
  const fast = new Uint16Array(BZ_FAST_SIZE);
  const count = new Int32Array(BZ_DECODE_MAX_CODE_LEN + 2);
  for (let i = 0; i < alphaSize; i++) count[lengths[i]]++;

  let permPos = 0;
  for (let len = minLen; len <= maxLen; len++) {
    for (let i = 0; i < alphaSize; i++) {
      if (lengths[i] === len) perm[permPos++] = i;
    }
  }
  let code = 0;
  let firstIndex = 0;
  for (let len = minLen; len <= maxLen; len++) {
    const cnt = count[len];
    base[len] = code - firstIndex; // symbol index = code - base
    if (len <= BZ_FAST_BITS && cnt > 0) {
      const shift = BZ_FAST_BITS - len;
      const span = 1 << shift;
      for (let i = 0; i < cnt; i++) {
        const sym = perm[firstIndex + i];
        const entry = (len << 9) | sym;
        const start = (code + i) << shift;
        if (start < BZ_FAST_SIZE) {
          fast.fill(entry, start, Math.min(BZ_FAST_SIZE, start + span));
        }
      }
    }
    code += cnt;
    firstIndex += cnt;
    limit[len] = code - 1;
    code <<= 1;
  }
  return { minLen, maxLen, alphaSize, limit, base, perm, fast };
}

class OutputSink {
  buffer: Buffer;
  length = 0;

  constructor(readonly maxBytes: number, expectedBytes: number) {
    this.buffer = Buffer.alloc(Math.min(Math.max(expectedBytes, OUTPUT_INITIAL_CAPACITY), maxBytes));
  }

  /** Grows capacity so `needed` total bytes fit; fails closed past the output limit. */
  ensure(needed: number): void {
    if (needed > this.maxBytes) {
      throw new DecompressionLimitError(`Invalid bzip2 data: decompressed size exceeds the limit of ${this.maxBytes} bytes`);
    }
    if (needed <= this.buffer.length) return;
    const grown = Math.min(Math.max(this.buffer.length * 2, needed), this.maxBytes);
    const next = Buffer.alloc(grown);
    this.buffer.copy(next, 0, 0, this.length);
    this.buffer = next;
  }

  result(): Buffer {
    return this.buffer.subarray(0, this.length);
  }
}

function decodeSymbol(reader: BitReader, table: HuffmanDecodeTable): number {
  const window = reader.peek(BZ_PEEK_BITS);
  const fastEntry = table.fast[window >>> (BZ_PEEK_BITS - BZ_FAST_BITS)];
  if (fastEntry !== 0) {
    reader.consume(fastEntry >>> 9);
    return fastEntry & 0x1ff;
  }
  let len = table.minLen;
  let code = window >>> (BZ_PEEK_BITS - len);
  while (code > table.limit[len]) {
    len++;
    if (len > table.maxLen) throw bzError('invalid Huffman code');
    code = window >>> (BZ_PEEK_BITS - len);
  }
  const index = code - table.base[len];
  if (index < 0 || index >= table.alphaSize) throw bzError('invalid Huffman code');
  reader.consume(len);
  return table.perm[index];
}

function readCodeLengths(reader: BitReader, alphaSize: number): Uint8Array {
  const lengths = new Uint8Array(alphaSize);
  let cur = reader.readBits(BZ_CODE_START_BITS);
  for (let i = 0; i < alphaSize; i++) {
    for (;;) {
      if (cur < 1 || cur > BZ_DECODE_MAX_CODE_LEN) throw bzError('code length out of range');
      if (reader.readBit() === 0) break;
      cur += reader.readBit() === 0 ? 1 : -1;
    }
    lengths[i] = cur;
  }
  return lengths;
}

function readByteMap(reader: BitReader): number[] {
  const used16: number[] = [];
  for (let i = 0; i < BZ_MAP_GROUPS; i++) used16.push(reader.readBit());
  const seqToUnseq: number[] = [];
  for (let i = 0; i < BZ_MAP_GROUPS; i++) {
    if (!used16[i]) continue;
    for (let j = 0; j < BZ_MAP_GROUPS; j++) {
      if (reader.readBit()) seqToUnseq.push(i * BZ_MAP_GROUPS + j);
    }
  }
  if (seqToUnseq.length === 0) throw bzError('block uses no symbols');
  return seqToUnseq;
}

function readSelectors(reader: BitReader, numTrees: number): Uint8Array {
  const numSelectors = reader.readBits(BZ_SELECTOR_COUNT_BITS);
  if (numSelectors < 1) throw bzError('block has no selectors');
  const stored = Math.min(numSelectors, BZ_MAX_SELECTORS);
  const selectors = new Uint8Array(stored);
  const order = new Uint8Array(numTrees);
  for (let t = 0; t < numTrees; t++) order[t] = t;
  for (let i = 0; i < numSelectors; i++) {
    let j = 0;
    while (reader.readBit() === 1) {
      j++;
      if (j >= numTrees) throw bzError('selector index out of range');
    }
    const tree = order[j];
    if (j > 0) {
      order.copyWithin(1, 0, j);
      order[0] = tree;
    }
    if (i < stored) selectors[i] = tree;
  }
  return selectors;
}

/**
 * Decodes one block into `sink`, returning nothing; verifies the block CRC and returns it via
 * the caller. `tt` is a reusable work array that holds `room` symbols, at most the stream's declared block size.
 * A block that fills `room` without reaching the declared size would write more than the output limit allows.
 */
function decodeBlock(reader: BitReader, tt: Uint32Array, declaredBlock: number, sink: OutputSink): number {
  const maxBlock = Math.min(declaredBlock, tt.length);
  const overflow = (): Error =>
    maxBlock < declaredBlock
      ? new DecompressionLimitError(`Invalid bzip2 data: decompressed size exceeds the limit of ${sink.maxBytes} bytes`)
      : bzError('block exceeds the declared block size');
  const storedCrc = reader.read32();
  if (reader.readBit() !== 0) {
    throw bzError('randomised blocks are not supported');
  }
  const origPtr = reader.readBits(BZ_ORIG_PTR_BITS);
  const seqToUnseq = readByteMap(reader);
  const numSymbols = seqToUnseq.length;
  const alphaSize = numSymbols + 2;
  const eob = numSymbols + 1;

  const numTrees = reader.readBits(BZ_TREE_COUNT_BITS);
  if (numTrees < BZ_MIN_TREES || numTrees > BZ_MAX_TREES) {
    throw bzError(`invalid tree count ${numTrees}`);
  }
  const selectors = readSelectors(reader, numTrees);
  const tables: HuffmanDecodeTable[] = [];
  for (let t = 0; t < numTrees; t++) {
    tables.push(buildDecodeTable(readCodeLengths(reader, alphaSize), alphaSize));
  }

  // Huffman + MTF + zero-run decode into tt (low 8 bits hold the BWT last column).
  const mtf = new Uint8Array(BZ_ALPHABET);
  for (let i = 0; i < numSymbols; i++) mtf[i] = i;
  const byteCounts = new Int32Array(BZ_ALPHABET);
  let nblock = 0;
  let groupNo = -1;
  let groupLeft = 0;
  let table = tables[0];
  let runLength = 0;
  let runWeight = 1;

  const flushRun = (): void => {
    if (runLength === 0) return;
    const byte = seqToUnseq[mtf[0]];
    tt.fill(byte, nblock, nblock + runLength);
    byteCounts[byte] += runLength;
    nblock += runLength;
    runLength = 0;
    runWeight = 1;
  };

  for (;;) {
    if (groupLeft === 0) {
      groupNo++;
      if (groupNo >= selectors.length) throw bzError('ran out of selectors');
      table = tables[selectors[groupNo]];
      groupLeft = BZ_GROUP_SIZE;
    }
    groupLeft--;
    const sym = decodeSymbol(reader, table);

    if (sym === BZ_RUNA || sym === BZ_RUNB) {
      runLength += runWeight * (sym + 1);
      runWeight *= 2;
      if (runLength > maxBlock - nblock) throw overflow();
      continue;
    }
    flushRun();
    if (sym === eob) break;

    if (nblock >= maxBlock) throw overflow();
    const idx = sym - 1;
    const moved = mtf[idx];
    mtf.copyWithin(1, 0, idx);
    mtf[0] = moved;
    const byte = seqToUnseq[moved];
    tt[nblock++] = byte;
    byteCounts[byte]++;
  }

  if (nblock === 0) throw bzError('empty block');
  if (origPtr >= nblock) throw bzError('origPtr outside the block');

  // Inverse BWT: pack the forward pointer into the upper 24 bits.
  const cumulative = new Int32Array(BZ_ALPHABET);
  let sum = 0;
  for (let i = 0; i < BZ_ALPHABET; i++) {
    cumulative[i] = sum;
    sum += byteCounts[i];
  }
  for (let i = 0; i < nblock; i++) {
    const byte = tt[i] & BZ_BYTE_MASK;
    tt[cumulative[byte]++] |= i << BYTE_BITS;
  }

  // Walk the permutation and undo the initial RLE1 stage while emitting output.
  const outStart = sink.length;
  let out = sink.buffer;
  let outPos = outStart;
  let tPos = tt[origPtr] >>> BYTE_BITS;
  let prev = -1;
  let runCount = 0;
  for (let i = 0; i < nblock; i++) {
    const entry = tt[tPos];
    const ch = entry & BZ_BYTE_MASK;
    tPos = entry >>> BYTE_BITS;
    if (runCount === BZ_RLE1_MIN_RUN) {
      if (ch > 0) {
        sink.length = outPos;
        sink.ensure(outPos + ch);
        out = sink.buffer;
        out.fill(prev, outPos, outPos + ch);
        outPos += ch;
      }
      runCount = 0;
      prev = -1;
      continue;
    }
    if (ch === prev) {
      runCount++;
    } else {
      prev = ch;
      runCount = 1;
    }
    if (outPos >= out.length) {
      sink.length = outPos;
      sink.ensure(outPos + 1);
      out = sink.buffer;
    }
    out[outPos++] = ch;
  }
  sink.length = outPos;

  const actualCrc = computeBzBlockCrc(out.subarray(outStart, outPos));
  if (actualCrc !== storedCrc) {
    throw bzError(`block CRC mismatch (expected 0x${storedCrc.toString(16)}, got 0x${actualCrc.toString(16)})`);
  }
  return actualCrc;
}

function matchesMagic(bytes: ArrayLike<number>, expected: number[]): boolean {
  if (bytes.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (bytes[i] !== expected[i]) return false;
  }
  return true;
}

/**
 * The most symbols a block can hold and still decode to no more than `maxOutputBytes`: the first stage of the format writes a
 * run of 4 to 255 equal bytes as 5 symbols, so a block of n symbols decodes to at least 4n/5 bytes.
 */
function symbolsForOutput(maxOutputBytes: number): number {
  return Math.floor((maxOutputBytes * BZ_RLE1_RUN_BYTES) / BZ_RLE1_MIN_RUN) + BZ_RLE1_RUN_BYTES;
}

/** The block work array of a file: made when its first block is read, and grown only for a stream that declares a larger block size. */
interface BlockWork {
  tt: Uint32Array | null;
}

function decodeStream(reader: BitReader, sink: OutputSink, work: BlockWork): void {
  const sig: number[] = [];
  for (let i = 0; i < BZ_SIGNATURE.length; i++) sig.push(reader.readBits(BYTE_BITS));
  if (!matchesMagic(sig, BZ_SIGNATURE)) throw bzError('missing BZh signature');
  const level = reader.readBits(BYTE_BITS) - BZ_DIGIT_ZERO;
  if (level < BZ_MIN_LEVEL || level > BZ_MAX_LEVEL) throw bzError('invalid block size digit');
  const maxBlock = level * BZ_BLOCK_UNIT;

  let combined = 0;
  const magic = new Uint8Array(BZ_BLOCK_MAGIC.length);
  for (;;) {
    for (let i = 0; i < BZ_BLOCK_MAGIC.length; i++) magic[i] = reader.readBits(BYTE_BITS);
    if (matchesMagic(magic, BZ_END_MAGIC)) {
      const storedCombined = reader.read32();
      if (storedCombined !== combined) {
        throw bzError(
          `stream CRC mismatch (expected 0x${storedCombined.toString(16)}, got 0x${combined.toString(16)})`
        );
      }
      return;
    }
    if (!matchesMagic(magic, BZ_BLOCK_MAGIC)) throw bzError('invalid block header');
    // Not made per stream: a file of a few thousand empty-looking streams would zero a work array each (3.6 MB at level 9).
    const room = Math.min(maxBlock, symbolsForOutput(sink.maxBytes));
    if (work.tt === null || work.tt.length < room) work.tt = new Uint32Array(room);
    combined = combineCrc(combined, decodeBlock(reader, work.tt, maxBlock, sink));
  }
}

function isZeroPadding(input: Buffer, from: number): boolean {
  for (let i = from; i < input.length; i += 1) {
    if (input[i] !== 0) return false;
  }
  return true;
}

/**
 * Decompresses a standard bzip2 buffer (one or more concatenated streams). Zero bytes after the
 * last stream are accepted as padding.
 *
 * Fails closed with a `CorruptStreamError` (or a `DecompressionLimitError` past the output cap) on any structural violation, CRC mismatch, trailing
 * garbage, or when the decoded output would exceed `maxOutputBytes`.
 */
export function decompressBzip2(input: Buffer, maxOutputBytes = BZIP2_DEFAULT_MAX_OUTPUT_BYTES): Buffer {
  if (input.length < BZ_HEADER_MIN_BYTES) {
    throw bzError('input too short');
  }
  const reader = new BitReader(input, 0);
  const sink = new OutputSink(
    maxOutputBytes,
    Math.min(input.length * OUTPUT_EXPECTED_EXPANSION, OUTPUT_INITIAL_CAPACITY_MAX)
  );
  const work: BlockWork = { tt: null };
  for (;;) {
    decodeStream(reader, sink, work);
    reader.alignToByte();
    if (reader.bytesRemaining() === 0) break;
    // Block-device and tape writers pad files with zero bytes; that padding carries no data.
    if (isZeroPadding(input, input.length - reader.bytesRemaining())) break;
    if (reader.peek(BYTE_BITS) !== BZ_SIGNATURE[0]) {
      throw bzError('trailing garbage after end of stream');
    }
  }
  return sink.result();
}

/**
 * Decodes the first block of a standard bzip2 stream and returns the bytes it produced, even when the block's CRC does
 * not match: a caller that probes a block layout of another container supplies a fake CRC. A stream whose block cannot
 * be completed returns no bytes. Output past `maxOutputBytes` still throws a DecompressionLimitError.
 */
export function decodeBzip2BlockProbe(input: Buffer, maxOutputBytes: number): Buffer {
  if (input.length < BZ_HEADER_MIN_BYTES) return Buffer.alloc(0);
  try {
    const reader = new BitReader(input, 0);
    const sig: number[] = [];
    for (let i = 0; i < BZ_SIGNATURE.length; i++) sig.push(reader.readBits(BYTE_BITS));
    if (!matchesMagic(sig, BZ_SIGNATURE)) return Buffer.alloc(0);
    const level = reader.readBits(BYTE_BITS) - BZ_DIGIT_ZERO;
    if (level < BZ_MIN_LEVEL || level > BZ_MAX_LEVEL) return Buffer.alloc(0);
    const maxBlock = level * BZ_BLOCK_UNIT;
    const magic: number[] = [];
    for (let i = 0; i < BZ_BLOCK_MAGIC.length; i++) magic.push(reader.readBits(BYTE_BITS));
    if (!matchesMagic(magic, BZ_BLOCK_MAGIC)) return Buffer.alloc(0);
    const sink = new OutputSink(
      maxOutputBytes,
      Math.min(input.length * OUTPUT_EXPECTED_EXPANSION, OUTPUT_INITIAL_CAPACITY_MAX)
    );
    const room = Math.min(maxBlock, symbolsForOutput(sink.maxBytes));
    const tt = new Uint32Array(room);
    try {
      decodeBlock(reader, tt, maxBlock, sink);
    } catch (error) {
      if (error instanceof DecompressionLimitError) throw error;
    }
    return sink.result();
  } catch (error) {
    if (error instanceof DecompressionLimitError) throw error;
    return Buffer.alloc(0);
  }
}
