import os from 'node:os';
import zlib from 'node:zlib';
import { inflateChunkHint } from './archive-zip-reader';

/**
 * Raw deflate of one buffer in blocks that are compressed at the same time (the scheme of pigz): each block after the first
 * starts with the last 32 KiB of the data before it as a preset dictionary, so matches reach across the cuts, and each
 * block but the last ends with a sync flush (an empty stored block), which leaves the stream on a byte boundary so the
 * pieces join as plain bytes into one valid deflate stream (RFC 1951). The checksum of the whole is taken by the caller
 * over the whole buffer, so no CRC-32 combination is needed.
 *
 * The layout depends on the length alone (blocks of {@link DEFLATE_BLOCK_BYTES}), never on the number of cores, so the
 * same input gives the same bytes on every machine. The pieces are compressed by the thread pool, one task each.
 */

/** Size of a block. Smaller blocks add a flush (about 5 bytes) and a fresh set of Huffman tables each. */
export const DEFLATE_BLOCK_BYTES = 256 * 1024;
const DICTIONARY_BYTES = 32 * 1024;

/**
 * The zlib level that carries a product `compressionLevel` (0 to 9). The levels the product offered were 7-Zip's: its
 * deflate at levels 1 to 4 is the fast parser and from level 5 the optimal parser, whose output (321 978 bytes on the
 * benchmark input) zlib reaches at its level 8 (322 913) and level 9 does not improve on at that size. Levels 1 to 4 are
 * zlib's own, whose sizes match 7-Zip's fast parser, and 7 to 9 take zlib's strongest level.
 */
const ZLIB_LEVEL_OF_PRODUCT_LEVEL: readonly number[] = [0, 1, 2, 3, 4, 8, 8, 9, 9, 9];

export function zlibLevelFor(productLevel: number): number {
  return ZLIB_LEVEL_OF_PRODUCT_LEVEL[productLevel];
}

function deflatePiece(piece: Uint8Array, level: number, dictionary: Uint8Array | undefined, last: boolean): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    zlib.deflateRaw(
      piece,
      {
        level,
        chunkSize: inflateChunkHint(piece.length),
        dictionary,
        finishFlush: last ? zlib.constants.Z_FINISH : zlib.constants.Z_SYNC_FLUSH,
      },
      (error, result) => {
        if (error) reject(error);
        else resolve(result);
      }
    );
  });
}

/**
 * Raw deflate stream of `data` at a zlib level (0 to 9), in blocks of `blockBytes`; a buffer of at most one block is
 * compressed in one piece. In-flight `DeflateRaw` state count is bounded by `os.availableParallelism()` (matching
 * `madler/pigz` worker-pool bounding and `bzip2.ts`), preserving exact block order and byte-identical output.
 */
export async function deflateRawInBlocks(
  data: Uint8Array,
  level: number,
  blockBytes = DEFLATE_BLOCK_BYTES,
  signal?: AbortSignal
): Promise<Buffer> {
  signal?.throwIfAborted();
  const pieces = Math.max(1, Math.ceil(data.length / blockBytes));
  if (pieces === 1) return deflatePiece(data, level, undefined, true);
  const results = new Array<Buffer>(pieces);
  const concurrency = Math.max(1, Math.min(pieces, os.availableParallelism()));
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    for (;;) {
      signal?.throwIfAborted();
      const index = nextIndex++;
      if (index >= pieces) return;
      const start = index * blockBytes;
      const end = Math.min(data.length, start + blockBytes);
      const dictionary = index === 0 ? undefined : data.subarray(Math.max(0, start - DICTIONARY_BYTES), start);
      try {
        results[index] = await deflatePiece(data.subarray(start, end), level, dictionary, index === pieces - 1);
      } catch (err) {
        nextIndex = pieces;
        throw err;
      }
    }
  };
  const workers: Promise<void>[] = [];
  for (let w = 0; w < concurrency; w++) workers.push(runWorker());
  await Promise.all(workers);
  signal?.throwIfAborted();
  return Buffer.concat(results);
}

const ZLIB_HEADER_BEST = Uint8Array.of(0x78, 0xda);
const ZLIB_HEADER_DEFAULT = Uint8Array.of(0x78, 0x9c);
const ZLIB_HEADER_FASTEST = Uint8Array.of(0x78, 0x01);
const ZLIB_HEADER_BYTES = 2;
const ADLER_BYTES = 4;
const ADLER_BASE = 65521;
/** Largest byte count before 32-bit unsigned `s2` can overflow (`255 * n * (n + 1) / 2 + (n + 1) * (ADLER_BASE - 1) <= 0xffffffff`, Mark Adler's zlib `adler32.c`, Zlib licence). */
const ADLER_NMAX = 5552;

/** Adler-32 of two consecutive runs from the sums of each (the combination zlib uses; `length2` is the second run's length). */
export function combineAdler32(adler1: number, adler2: number, length2: number): number {
  const remainder = length2 % ADLER_BASE;
  let sum1 = adler1 & 0xffff;
  let sum2 = (remainder * sum1) % ADLER_BASE;
  sum1 += (adler2 & 0xffff) + ADLER_BASE - 1;
  sum2 += ((adler1 >>> 16) & 0xffff) + ((adler2 >>> 16) & 0xffff) + ADLER_BASE - remainder;
  if (sum1 >= ADLER_BASE) sum1 -= ADLER_BASE;
  if (sum1 >= ADLER_BASE) sum1 -= ADLER_BASE;
  if (sum2 >= ADLER_BASE * 2) sum2 -= ADLER_BASE * 2;
  if (sum2 >= ADLER_BASE) sum2 -= ADLER_BASE;
  return ((sum2 << 16) | sum1) >>> 0;
}

/**
 * Pure word-unrolled Adler-32 of `bytes[from..to)` continued from `adler` (RFC 1950 §8.2; `NMAX = 5552` 16-way loop
 * after Mark Adler's zlib `adler32.c`), computing the checksum directly in registers with zero stored-deflate buffer
 * allocations.
 */
export function adler32(bytes: Uint8Array, adler = 1, from = 0, to = bytes.length): number {
  let s1 = adler & 0xffff;
  let s2 = adler >>> 16;
  let pos = from;
  let remaining = to - from;
  while (remaining > 0) {
    let block = remaining < ADLER_NMAX ? remaining : ADLER_NMAX;
    remaining -= block;
    while (block >= 16) {
      s1 += bytes[pos]; s2 += s1;
      s1 += bytes[pos + 1]; s2 += s1;
      s1 += bytes[pos + 2]; s2 += s1;
      s1 += bytes[pos + 3]; s2 += s1;
      s1 += bytes[pos + 4]; s2 += s1;
      s1 += bytes[pos + 5]; s2 += s1;
      s1 += bytes[pos + 6]; s2 += s1;
      s1 += bytes[pos + 7]; s2 += s1;
      s1 += bytes[pos + 8]; s2 += s1;
      s1 += bytes[pos + 9]; s2 += s1;
      s1 += bytes[pos + 10]; s2 += s1;
      s1 += bytes[pos + 11]; s2 += s1;
      s1 += bytes[pos + 12]; s2 += s1;
      s1 += bytes[pos + 13]; s2 += s1;
      s1 += bytes[pos + 14]; s2 += s1;
      s1 += bytes[pos + 15]; s2 += s1;
      pos += 16;
      block -= 16;
    }
    while (block > 0) {
      s1 += bytes[pos++];
      s2 += s1;
      block -= 1;
    }
    s1 %= ADLER_BASE;
    s2 %= ADLER_BASE;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function zlibHeader(level: number): Uint8Array {
  if (level >= 9) return ZLIB_HEADER_BEST;
  return level < 2 ? ZLIB_HEADER_FASTEST : ZLIB_HEADER_DEFAULT;
}

/** The zlib stream (RFC 1950) around the raw deflate stream of `data`: the header zlib writes for `level` (a stream of another encoder is framed as the level it is closest to) and the Adler-32 of `data`. */
export function zlibFrame(deflated: Uint8Array, data: Uint8Array, level: number): Buffer {
  const header = zlibHeader(level);
  const out = Buffer.allocUnsafe(ZLIB_HEADER_BYTES + deflated.length + ADLER_BYTES);
  out[0] = header[0];
  out[1] = header[1];
  out.set(deflated, ZLIB_HEADER_BYTES);
  out.writeUInt32BE(adler32(data), ZLIB_HEADER_BYTES + deflated.length);
  return out;
}

/** One zlib stream of `data` at a zlib level (0 to 9), its deflate stream written in parallel blocks ({@link deflateRawInBlocks}) when `data` is longer than one block. */
export async function zlibInBlocks(
  data: Uint8Array,
  level: number,
  blockBytes = DEFLATE_BLOCK_BYTES,
  signal?: AbortSignal
): Promise<Buffer> {
  return zlibFrame(await deflateRawInBlocks(data, level, blockBytes, signal), data, level);
}

/** Raw deflate stream of `data` at a product level (the mapping of {@link zlibLevelFor}). */
export async function deflateRawBlocks(data: Uint8Array, productLevel: number, signal?: AbortSignal): Promise<Buffer> {
  return deflateRawInBlocks(data, zlibLevelFor(productLevel), DEFLATE_BLOCK_BYTES, signal);
}

// ---------------------------------------------------------------------------
// gzip member (RFC 1952)
// ---------------------------------------------------------------------------

/** A buffer of at most this many bytes is gzipped on the calling thread: a pool round trip costs more than the work. */
const GZIP_SYNC_MAX_BYTES = 64 * 1024;
const GZIP_HEADER_BYTES = 10;
const GZIP_TRAILER_BYTES = 8;
const GZIP_METHOD_DEFLATE = 8;
const GZIP_XFL_BEST = 2;
const GZIP_XFL_FASTEST = 4;
const GZIP_OS_UNIX = 3;
const UINT32_MODULUS = 0x100000000;

/** The header of a gzip member without a name or a time, as zlib writes it (the extra-flags byte names level 9 and the fastest levels). */
function gzipHeader(level: number): Buffer {
  const header = Buffer.alloc(GZIP_HEADER_BYTES);
  header[0] = 0x1f;
  header[1] = 0x8b;
  header[2] = GZIP_METHOD_DEFLATE;
  if (level === 9) header[8] = GZIP_XFL_BEST;
  else if (level < 2) header[8] = GZIP_XFL_FASTEST;
  header[9] = GZIP_OS_UNIX;
  return header;
}

/**
 * One gzip member of `data` at a zlib level, deflated in parallel blocks ({@link deflateRawInBlocks}) when it is large; the
 * CRC-32 is zlib's, taken once over the whole. A buffer of up to 64 KiB is `zlib.gzipSync`'s output, byte for byte.
 */
export async function gzipInBlocks(data: Uint8Array, level: number, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  if (data.length <= GZIP_SYNC_MAX_BYTES) return zlib.gzipSync(data, { level });
  const deflated = await deflateRawInBlocks(data, level, DEFLATE_BLOCK_BYTES, signal);
  const trailer = Buffer.alloc(GZIP_TRAILER_BYTES);
  trailer.writeUInt32LE(zlib.crc32(data), 0);
  trailer.writeUInt32LE(data.length % UINT32_MODULUS, 4);
  return Buffer.concat([gzipHeader(level), deflated, trailer]);
}
