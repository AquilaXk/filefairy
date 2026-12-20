import { PARQUET_MAX_DECODED_VALUE_BYTES, ParquetFormatError } from './parquet-format';
import { ColumnValue } from './parquet-logical';
import { decodeRleHybrid } from './parquet-rle';

/**
 * Additional Parquet value and level decoders (Encodings.md):
 *  - DELTA_BINARY_PACKED (5) for INT32 and INT64 columns and length streams
 *  - DELTA_LENGTH_BYTE_ARRAY (6) for BYTE_ARRAY columns
 *  - DELTA_BYTE_ARRAY (7) for prefix-compressed BYTE_ARRAY and FIXED_LEN_BYTE_ARRAY columns
 *  - BYTE_STREAM_SPLIT (9) for fixed-width physical types (FLOAT, DOUBLE, INT32, INT64, FIXED_LEN_BYTE_ARRAY)
 *  - RLE (3) for BOOLEAN data pages
 *  - BIT_PACKED (4) for legacy v1 definition/repetition levels
 */

const BITS_PER_BYTE = 8;
const BYTE_ARRAY_LENGTH_PREFIX_BYTES = 4;
const MAX_VARINT_BYTES = 10;
const VARINT_DATA_BITS = 7n;
const VARINT_DATA_MASK = 0x7fn;
const VARINT_CONTINUE_BIT = 0x80;
const DELTA_BLOCK_MULTIPLE = 128;
const DELTA_MINIBLOCK_MULTIPLE = 32;

let lastVarintNext = 0;

/**
 * Fast SMI ULEB128 reader for 32-bit Parquet delta headers (0..4 bytes -> zero BigInt, zero object allocation).
 * Falls back to 64-bit `readUleb128` for 5+ byte encodings so oversized/overflow validation stays identical.
 */
function readUleb32(page: Buffer, start: number, column: string): number {
  const len = page.length;
  if (start >= len) {
    throw new ParquetFormatError(`Corrupted Parquet file: truncated varint in column '${column}'`);
  }
  const b0 = page[start];
  if ((b0 & VARINT_CONTINUE_BIT) === 0) {
    lastVarintNext = start + 1;
    return b0;
  }
  if (start + 1 >= len) {
    throw new ParquetFormatError(`Corrupted Parquet file: truncated varint in column '${column}'`);
  }
  const b1 = page[start + 1];
  if ((b1 & VARINT_CONTINUE_BIT) === 0) {
    lastVarintNext = start + 2;
    return (b0 & 0x7f) | (b1 << 7);
  }
  if (start + 2 >= len) {
    throw new ParquetFormatError(`Corrupted Parquet file: truncated varint in column '${column}'`);
  }
  const b2 = page[start + 2];
  if ((b2 & VARINT_CONTINUE_BIT) === 0) {
    lastVarintNext = start + 3;
    return (b0 & 0x7f) | ((b1 & 0x7f) << 7) | (b2 << 14);
  }
  if (start + 3 >= len) {
    throw new ParquetFormatError(`Corrupted Parquet file: truncated varint in column '${column}'`);
  }
  const b3 = page[start + 3];
  if ((b3 & VARINT_CONTINUE_BIT) === 0) {
    lastVarintNext = start + 4;
    return (b0 & 0x7f) | ((b1 & 0x7f) << 7) | ((b2 & 0x7f) << 14) | (b3 << 21);
  }
  if (start + 4 < len) {
    const b4 = page[start + 4];
    if ((b4 & VARINT_CONTINUE_BIT) === 0 && (b4 & 0xf0) === 0) {
      lastVarintNext = start + 5;
      return (((b0 & 0x7f) | ((b1 & 0x7f) << 7) | ((b2 & 0x7f) << 14) | ((b3 & 0x7f) << 21) | (b4 << 28)) >>> 0);
    }
  }
  const wide = readUleb128(page, start, column);
  lastVarintNext = wide.next;
  return Number(wide.value);
}

/** Fast 32-bit ZigZag varint reader returning a signed int32 with `lastVarintNext` set to the next offset. */
function readZigzag32(page: Buffer, start: number, column: string): number {
  const u = readUleb32(page, start, column);
  if (u <= 0xffff_ffff) {
    return (u >>> 1) ^ -(u & 1);
  }
  const wide = readZigzagLeb128(page, start, column);
  lastVarintNext = wide.next;
  return Number(BigInt.asIntN(32, wide.value)) | 0;
}

function readUleb128(page: Buffer, start: number, column: string): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  let pos = start;
  for (let i = 0; i < MAX_VARINT_BYTES; i++) {
    if (pos >= page.length) {
      throw new ParquetFormatError(`Corrupted Parquet file: truncated varint in column '${column}'`);
    }
    const byte = page[pos++];
    if (i === MAX_VARINT_BYTES - 1 && (byte & 0xfe) !== 0) {
      throw new ParquetFormatError(`Corrupted Parquet file: varint overflow in column '${column}'`);
    }
    result |= (BigInt(byte) & VARINT_DATA_MASK) << shift;
    if ((byte & VARINT_CONTINUE_BIT) === 0) {
      return { value: BigInt.asUintN(64, result), next: pos };
    }
    shift += VARINT_DATA_BITS;
  }
  throw new ParquetFormatError(`Corrupted Parquet file: varint exceeds ${MAX_VARINT_BYTES} bytes in column '${column}'`);
}

function readZigzagLeb128(page: Buffer, start: number, column: string): { value: bigint; next: number } {
  const { value: u, next } = readUleb128(page, start, column);
  return { value: (u >> 1n) ^ -(u & 1n), next };
}

interface DeltaMiniBlock32Context {
  page: Buffer;
  pos: number;
  bw: number;
  take: number;
  minDelta: bigint;
  current: bigint;
  bitWidthLimit: 32 | 64;
  values: BigInt64Array;
  outIdx: number;
}

interface DeltaMiniBlockInt32Context {
  page: Buffer;
  pos: number;
  bw: number;
  take: number;
  minDelta32: number;
  cur32: number;
  values: Int32Array;
  outIdx: number;
}

/**
 * Unpacks one 32-bit DELTA_BINARY_PACKED miniblock directly into an `Int32Array` using a 32-bit shift accumulator
 * with zero per-value BigInt boxing.
 */
function unpackDeltaMiniBlockInt32(ctx: DeltaMiniBlockInt32Context): number {
  const { page, pos, bw, take, minDelta32, cur32, values, outIdx } = ctx;
  let current = cur32 | 0;
  if (bw === 0) {
    for (let i = 0; i < take; i++) {
      current = (current + minDelta32) | 0;
      values[outIdx + i] = current;
    }
    return current;
  }
  const mask = -1 >>> (32 - bw);
  let bytePos = pos;
  let acc = 0;
  let accBits = 0;
  for (let i = 0; i < take; i++) {
    while (accBits < bw && accBits <= 24) {
      acc = (acc | (page[bytePos++] << accBits)) >>> 0;
      accBits += BITS_PER_BYTE;
    }
    let delta: number;
    if (accBits >= bw) {
      delta = (acc & mask) >>> 0;
      acc = bw === 32 ? 0 : acc >>> bw;
      accBits -= bw;
    } else {
      const need = bw - accBits;
      const nextByte = page[bytePos++];
      delta = ((acc | (nextByte << accBits)) & mask) >>> 0;
      acc = nextByte >>> need;
      accBits = BITS_PER_BYTE - need;
    }
    current = (current + minDelta32 + delta) | 0;
    values[outIdx + i] = current;
  }
  return current;
}

function unpackDeltaMiniBlock32(ctx: DeltaMiniBlock32Context): bigint {
  const { page, pos, bw, take, minDelta, bitWidthLimit, values, outIdx } = ctx;
  let { current } = ctx;
  if (bitWidthLimit === 32) {
    let cur32 = Number(current) | 0;
    const minDelta32 = Number(minDelta) | 0;
    if (bw === 0) {
      for (let i = 0; i < take; i++) {
        cur32 = (cur32 + minDelta32) | 0;
        values[outIdx + i] = BigInt(cur32);
      }
      return BigInt(cur32);
    }
    const mask = -1 >>> (32 - bw);
    let bytePos = pos;
    let acc = 0;
    let accBits = 0;
    for (let i = 0; i < take; i++) {
      while (accBits < bw && accBits <= 24) {
        acc = (acc | (page[bytePos++] << accBits)) >>> 0;
        accBits += BITS_PER_BYTE;
      }
      let delta: number;
      if (accBits >= bw) {
        delta = (acc & mask) >>> 0;
        acc = bw === 32 ? 0 : acc >>> bw;
        accBits -= bw;
      } else {
        const need = bw - accBits;
        const nextByte = page[bytePos++];
        delta = ((acc | (nextByte << accBits)) & mask) >>> 0;
        acc = nextByte >>> need;
        accBits = BITS_PER_BYTE - need;
      }
      cur32 = (cur32 + minDelta32 + delta) | 0;
      values[outIdx + i] = BigInt(cur32);
    }
    return BigInt(cur32);
  }

  if (bw === 0) {
    for (let i = 0; i < take; i++) {
      current = BigInt.asIntN(bitWidthLimit, current + minDelta);
      values[outIdx + i] = current;
    }
    return current;
  }

  const mask = -1 >>> (32 - bw);
  let bytePos = pos;
  let acc = 0;
  let accBits = 0;
  for (let i = 0; i < take; i++) {
    while (accBits < bw && accBits <= 24) {
      acc = (acc | (page[bytePos++] << accBits)) >>> 0;
      accBits += BITS_PER_BYTE;
    }
    let delta: number;
    if (accBits >= bw) {
      delta = (acc & mask) >>> 0;
      acc = bw === 32 ? 0 : acc >>> bw;
      accBits -= bw;
    } else {
      const need = bw - accBits;
      const nextByte = page[bytePos++];
      delta = ((acc | (nextByte << accBits)) & mask) >>> 0;
      acc = nextByte >>> need;
      accBits = BITS_PER_BYTE - need;
    }
    current = BigInt.asIntN(bitWidthLimit, current + minDelta + BigInt(delta));
    values[outIdx + i] = current;
  }
  return current;
}

/**
 * Decodes a 32-bit DELTA_BINARY_PACKED stream directly into an `Int32Array` without per-value BigInt boxing.
 */
export function decodeDeltaBinaryPacked32(
  page: Buffer,
  start: number,
  count: number,
  column: string
): { values: Int32Array; end: number } {
  if (count === 0 && start === page.length) {
    return { values: new Int32Array(0), end: start };
  }
  const blockSize = readUleb32(page, start, column);
  const miniBlocks = readUleb32(page, lastVarintNext, column);
  const totalValues = readUleb32(page, lastVarintNext, column);
  const firstValue = readZigzag32(page, lastVarintNext, column);
  if (
    !Number.isSafeInteger(blockSize) ||
    blockSize < DELTA_BLOCK_MULTIPLE ||
    blockSize % DELTA_BLOCK_MULTIPLE !== 0 ||
    !Number.isSafeInteger(miniBlocks) ||
    miniBlocks < 1 ||
    blockSize % miniBlocks !== 0
  ) {
    throw new ParquetFormatError(`Corrupted Parquet file: invalid delta block header in column '${column}'`);
  }
  const valuesPerMiniBlock = blockSize / miniBlocks;
  if (valuesPerMiniBlock % DELTA_MINIBLOCK_MULTIPLE !== 0) {
    throw new ParquetFormatError(`Corrupted Parquet file: invalid delta miniblock size in column '${column}'`);
  }
  if (totalValues !== count) {
    throw new ParquetFormatError(
      `Corrupted Parquet file: delta stream declares ${totalValues} values for ${count} values in column '${column}'`
    );
  }

  let pos = lastVarintNext;
  if (count === 0) {
    return { values: new Int32Array(0), end: pos };
  }

  const values = new Int32Array(count);
  let current = firstValue | 0;
  values[0] = current;
  let outIdx = 1;

  while (outIdx < count) {
    const minDelta = readZigzag32(page, pos, column);
    pos = lastVarintNext;

    if (pos + miniBlocks > page.length) {
      throw new ParquetFormatError(`Corrupted Parquet file: truncated delta miniblock bitwidths in column '${column}'`);
    }
    const bitWidths = page.subarray(pos, pos + miniBlocks);
    pos += miniBlocks;

    for (let m = 0; m < miniBlocks && outIdx < count; m++) {
      const bw = bitWidths[m];
      if (bw > 32) {
        throw new ParquetFormatError(
          `Corrupted Parquet file: delta bit width ${bw} exceeds 32 in column '${column}'`
        );
      }
      const miniBlockBytes = (valuesPerMiniBlock / BITS_PER_BYTE) * bw;
      if (pos + miniBlockBytes > page.length) {
        throw new ParquetFormatError(`Corrupted Parquet file: truncated delta miniblock data in column '${column}'`);
      }
      const take = Math.min(valuesPerMiniBlock, count - outIdx);
      current = unpackDeltaMiniBlockInt32({ page, pos, bw, take, minDelta32: minDelta, cur32: current, values, outIdx });
      outIdx += take;
      pos += miniBlockBytes;
    }
  }

  return { values, end: pos };
}

/**
 * Decodes a DELTA_BINARY_PACKED stream of `count` integers (32-bit or 64-bit two's-complement wrapping).
 */
export function decodeDeltaBinaryPacked(
  page: Buffer,
  start: number,
  count: number,
  bitWidthLimit: 32 | 64,
  column: string
): { values: BigInt64Array; end: number } {
  if (count === 0 && start === page.length) {
    return { values: new BigInt64Array(0), end: start };
  }
  const blockSizeVar = readUleb128(page, start, column);
  const miniBlocksVar = readUleb128(page, blockSizeVar.next, column);
  const totalValuesVar = readUleb128(page, miniBlocksVar.next, column);
  const firstValueVar = readZigzagLeb128(page, totalValuesVar.next, column);

  const blockSize = Number(blockSizeVar.value);
  const miniBlocks = Number(miniBlocksVar.value);
  const totalValues = Number(totalValuesVar.value);
  if (
    !Number.isSafeInteger(blockSize) ||
    blockSize < DELTA_BLOCK_MULTIPLE ||
    blockSize % DELTA_BLOCK_MULTIPLE !== 0 ||
    !Number.isSafeInteger(miniBlocks) ||
    miniBlocks < 1 ||
    blockSize % miniBlocks !== 0
  ) {
    throw new ParquetFormatError(`Corrupted Parquet file: invalid delta block header in column '${column}'`);
  }
  const valuesPerMiniBlock = blockSize / miniBlocks;
  if (valuesPerMiniBlock % DELTA_MINIBLOCK_MULTIPLE !== 0) {
    throw new ParquetFormatError(`Corrupted Parquet file: invalid delta miniblock size in column '${column}'`);
  }
  if (totalValues !== count) {
    throw new ParquetFormatError(
      `Corrupted Parquet file: delta stream declares ${totalValues} values for ${count} values in column '${column}'`
    );
  }

  let pos = firstValueVar.next;
  if (count === 0) {
    return { values: new BigInt64Array(0), end: pos };
  }

  const values = new BigInt64Array(count);
  let current = BigInt.asIntN(bitWidthLimit, firstValueVar.value);
  values[0] = current;
  let outIdx = 1;

  while (outIdx < count) {
    const minDeltaVar = readZigzagLeb128(page, pos, column);
    pos = minDeltaVar.next;
    const minDelta = BigInt.asIntN(bitWidthLimit, minDeltaVar.value);

    if (pos + miniBlocks > page.length) {
      throw new ParquetFormatError(`Corrupted Parquet file: truncated delta miniblock bitwidths in column '${column}'`);
    }
    const bitWidths = page.subarray(pos, pos + miniBlocks);
    pos += miniBlocks;

    for (let m = 0; m < miniBlocks && outIdx < count; m++) {
      const bw = bitWidths[m];
      if (bw > bitWidthLimit) {
        throw new ParquetFormatError(
          `Corrupted Parquet file: delta bit width ${bw} exceeds ${bitWidthLimit} in column '${column}'`
        );
      }
      const miniBlockBytes = (valuesPerMiniBlock / BITS_PER_BYTE) * bw;
      if (pos + miniBlockBytes > page.length) {
        throw new ParquetFormatError(`Corrupted Parquet file: truncated delta miniblock data in column '${column}'`);
      }
      const take = Math.min(valuesPerMiniBlock, count - outIdx);
      if (bw <= 32) {
        current = unpackDeltaMiniBlock32({ page, pos, bw, take, minDelta, current, bitWidthLimit, values, outIdx });
        outIdx += take;
      } else {
        const hiBits = bw - 32;
        const hiMask = -1 >>> (32 - hiBits);
        let bytePos = pos;
        let acc = 0;
        let accBits = 0;
        for (let i = 0; i < take; i++) {
          // Read low 32 bits via shift accumulator.
          while (accBits < 32 && accBits <= 24) {
            acc = (acc | (page[bytePos++] << accBits)) >>> 0;
            accBits += BITS_PER_BYTE;
          }
          let lo: number;
          if (accBits >= 32) {
            lo = acc >>> 0;
            acc = 0;
            accBits = 0;
          } else {
            const need = 32 - accBits;
            const nextByte = page[bytePos++];
            lo = (acc | (nextByte << accBits)) >>> 0;
            acc = nextByte >>> need;
            accBits = BITS_PER_BYTE - need;
          }
          // Read high (bw - 32) bits via shift accumulator.
          while (accBits < hiBits && accBits <= 24) {
            acc = (acc | (page[bytePos++] << accBits)) >>> 0;
            accBits += BITS_PER_BYTE;
          }
          let hi: number;
          if (accBits >= hiBits) {
            hi = (acc & hiMask) >>> 0;
            acc = hiBits === 32 ? 0 : acc >>> hiBits;
            accBits -= hiBits;
          } else {
            const need = hiBits - accBits;
            const nextByte = page[bytePos++];
            hi = ((acc | (nextByte << accBits)) & hiMask) >>> 0;
            acc = nextByte >>> need;
            accBits = BITS_PER_BYTE - need;
          }
          const delta = (BigInt(hi) << 32n) | BigInt(lo);
          current = BigInt.asIntN(bitWidthLimit, current + minDelta + delta);
          values[outIdx++] = current;
        }
      }
      pos += miniBlockBytes;
    }
  }

  return { values, end: pos };
}

/**
 * Decodes DELTA_LENGTH_BYTE_ARRAY values: a DELTA_BINARY_PACKED length stream followed by concatenated bytes.
 */
export function decodeDeltaLengthByteArray(
  page: Buffer,
  start: number,
  count: number,
  column: string,
  maxBytes: number
): { slices: Buffer[]; end: number; totalBytes: number } {
  if (count === 0 && start === page.length) {
    return { slices: [], end: start, totalBytes: 0 };
  }
  const lengths = decodeDeltaBinaryPacked32(page, start, count, column);
  let pos = lengths.end;
  const slices = new Array<Buffer>(count);
  let totalBytes = 0;
  for (let i = 0; i < count; i++) {
    const len = lengths.values[i];
    if (len < 0 || pos + len > page.length) {
      throw new ParquetFormatError(
        `Corrupted Parquet file: invalid delta byte array length ${len} in column '${column}'`
      );
    }
    totalBytes += len;
    if (totalBytes > maxBytes) {
      throw new ParquetFormatError(
        `Corrupted Parquet file: decoded values exceed the limit of ${PARQUET_MAX_DECODED_VALUE_BYTES} bytes`
      );
    }
    slices[i] = page.subarray(pos, pos + len);
    pos += len;
  }
  return { slices, end: pos, totalBytes };
}

/**
 * Decodes DELTA_BYTE_ARRAY (incremental / prefix-compressed strings or fixed-length byte arrays):
 * a DELTA_BINARY_PACKED stream of prefix lengths followed by a DELTA_LENGTH_BYTE_ARRAY stream of suffixes.
 */
export function decodeDeltaByteArray(
  page: Buffer,
  start: number,
  count: number,
  column: string,
  maxBytes: number,
  expectedFixedWidth: number
): { slices: Buffer[]; end: number; totalBytes: number } {
  if (count === 0 && start === page.length) {
    return { slices: [], end: start, totalBytes: 0 };
  }
  const prefixes = decodeDeltaBinaryPacked32(page, start, count, column);
  const suffixes = decodeDeltaLengthByteArray(page, prefixes.end, count, column, maxBytes);
  const slices = new Array<Buffer>(count);
  let prev: Buffer = Buffer.alloc(0);
  let totalBytes = 0;
  for (let i = 0; i < count; i++) {
    const prefixLen = prefixes.values[i];
    const suffix = suffixes.slices[i];
    const suffixLen = suffix.length;
    if (prefixLen < 0 || prefixLen > prev.length) {
      throw new ParquetFormatError(
        `Corrupted Parquet file: delta byte array prefix length ${prefixLen} exceeds previous length ${prev.length} in column '${column}'`
      );
    }
    const len = prefixLen + suffixLen;
    if (expectedFixedWidth > 0 && len !== expectedFixedWidth) {
      throw new ParquetFormatError(
        `Corrupted Parquet file: delta byte array length ${len} does not match fixed width ${expectedFixedWidth} in column '${column}'`
      );
    }
    totalBytes += len;
    if (totalBytes > maxBytes) {
      throw new ParquetFormatError(
        `Corrupted Parquet file: decoded values exceed the limit of ${PARQUET_MAX_DECODED_VALUE_BYTES} bytes`
      );
    }
    let current: Buffer;
    if (prefixLen === 0) {
      current = suffix;
    } else if (suffixLen === 0) {
      current = prev.subarray(0, prefixLen);
    } else {
      current = Buffer.allocUnsafe(len);
      prev.copy(current, 0, 0, prefixLen);
      suffix.copy(current, prefixLen, 0, suffixLen);
    }
    slices[i] = current;
    prev = current;
  }
  return { slices, end: suffixes.end, totalBytes };
}

/**
 * Reassembles `count` fixed-width values of `width` bytes from BYTE_STREAM_SPLIT into PLAIN byte order.
 */
export function decodeByteStreamSplit(
  page: Buffer,
  start: number,
  count: number,
  width: number,
  column: string
): { buffer: Buffer; end: number } {
  if (width <= 0) {
    throw new ParquetFormatError(`Corrupted Parquet file: BYTE_STREAM_SPLIT requires a fixed-width type in column '${column}'`);
  }
  const total = count * width;
  if (start + total > page.length) {
    throw new ParquetFormatError(`Corrupted Parquet file: truncated BYTE_STREAM_SPLIT data in column '${column}'`);
  }
  const out = Buffer.allocUnsafe(total);
  for (let b = 0; b < width; b++) {
    const streamOffset = start + b * count;
    for (let i = 0; i < count; i++) {
      out[i * width + b] = page[streamOffset + i];
    }
  }
  return { buffer: out, end: start + total };
}

/**
 * Decodes BOOLEAN values encoded with RLE/bit-packing hybrid (`<4-byte length><rle-stream>`).
 */
export function decodeBooleanRle(
  page: Buffer,
  start: number,
  count: number,
  column: string
): { values: ColumnValue[]; end: number } {
  if (count === 0) return { values: [], end: start };
  if (start + BYTE_ARRAY_LENGTH_PREFIX_BYTES > page.length) {
    throw new ParquetFormatError(`Corrupted Parquet file: truncated RLE boolean length in column '${column}'`);
  }
  const byteLength = page.readUInt32LE(start);
  const streamStart = start + BYTE_ARRAY_LENGTH_PREFIX_BYTES;
  const streamEnd = streamStart + byteLength;
  if (streamEnd > page.length) {
    throw new ParquetFormatError(`Corrupted Parquet file: RLE boolean stream exceeds page bounds in column '${column}'`);
  }
  const raw = new Uint8Array(count);
  decodeRleHybrid(page, streamStart, streamEnd, 1, count, raw);
  const values = new Array<ColumnValue>(count);
  for (let i = 0; i < count; i++) values[i] = raw[i] === 1;
  return { values, end: streamEnd };
}

/**
 * Decodes deprecated BIT_PACKED levels (MSB-first within each byte, no length prefix).
 */
export function decodeBitPackedLevels(
  page: Buffer,
  start: number,
  bitWidth: number,
  count: number,
  out: Uint8Array,
  column: string
): number {
  const byteLength = Math.ceil((count * bitWidth) / BITS_PER_BYTE);
  if (start + byteLength > page.length) {
    throw new ParquetFormatError(`Corrupted Parquet file: truncated BIT_PACKED levels in column '${column}'`);
  }
  if (bitWidth === 0) {
    out.fill(0, 0, count);
    return start;
  }
  if (bitWidth === 8) {
    out.set(page.subarray(start, start + count), 0);
    return start + byteLength;
  }
  if (bitWidth === 1) {
    let i = 0;
    let p = start;
    const fullEnd = count - (count & 7);
    while (i < fullEnd) {
      const b = page[p++];
      out[i] = (b >>> 7) & 1;
      out[i + 1] = (b >>> 6) & 1;
      out[i + 2] = (b >>> 5) & 1;
      out[i + 3] = (b >>> 4) & 1;
      out[i + 4] = (b >>> 3) & 1;
      out[i + 5] = (b >>> 2) & 1;
      out[i + 6] = (b >>> 1) & 1;
      out[i + 7] = b & 1;
      i += 8;
    }
    if (i < count) {
      const b = page[p];
      for (let shift = 7; i < count; i++, shift--) {
        out[i] = (b >>> shift) & 1;
      }
    }
    return start + byteLength;
  }
  if (bitWidth === 2) {
    let i = 0;
    let p = start;
    const fullEnd = count - (count & 3);
    while (i < fullEnd) {
      const b = page[p++];
      out[i] = (b >>> 6) & 3;
      out[i + 1] = (b >>> 4) & 3;
      out[i + 2] = (b >>> 2) & 3;
      out[i + 3] = b & 3;
      i += 4;
    }
    if (i < count) {
      const b = page[p];
      for (let shift = 6; i < count; i++, shift -= 2) {
        out[i] = (b >>> shift) & 3;
      }
    }
    return start + byteLength;
  }
  if (bitWidth === 4) {
    let i = 0;
    let p = start;
    const fullEnd = count & ~1;
    while (i < fullEnd) {
      const b = page[p++];
      out[i] = b >>> 4;
      out[i + 1] = b & 0x0f;
      i += 2;
    }
    if (i < count) {
      out[i] = page[p] >>> 4;
    }
    return start + byteLength;
  }
  // General MSB-first bit-width unpacker using a 32-bit bit accumulator (avoids per-bit inner loop).
  const mask = (1 << bitWidth) - 1;
  let acc = 0;
  let bitsInAcc = 0;
  let p = start;
  const end = start + byteLength;
  for (let i = 0; i < count; i++) {
    while (bitsInAcc < bitWidth && p < end) {
      acc = (acc << 8) | page[p++];
      bitsInAcc += 8;
    }
    bitsInAcc -= bitWidth;
    out[i] = (acc >>> bitsInAcc) & mask;
  }
  return end;
}
