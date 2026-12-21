/**
 * ALZ archive reader: container parsing, ZipCrypto decryption, stored/raw DEFLATE decoding and ALZ-framed bzip2
 * block reassembly, written as a port of the ALZ extractor released under the MIT License below. The port adds the
 * fail-closed checks, resource caps and typed errors of this repository; the format layouts, ZipCrypto check and
 * bzip2 block boundary search follow the source.
 *
 * The MIT License (MIT)
 *
 * Copyright (c) 2026 Sungjoon Moon
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the
 * "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish,
 * distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to
 * the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
 * MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
 * CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
 * SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
import zlib from 'node:zlib';
import iconv from 'iconv-lite';
import {
  ArchivePasswordRequiredError,
  CorruptStreamError,
  DecompressionLimitError,
  InvalidArchivePasswordError,
  MissingVolumeError,
  UnsupportedArchiveMethodError,
  type ArchiveCollisionPolicy,
} from '../conversion-errors';
import {
  UnsafeArchiveError,
  assertSafeArchiveEntryName,
  assertSafeArchiveListing,
  exceedsArchiveRatio,
  type ArchiveExtractionLimits,
  type ListedArchiveEntry,
} from './archive-extraction-policy';
import { resolveArchiveEntryCollisions } from './archive-entry-collisions';
import { canonicalEntryPath } from './archive-entry-path';
import { assertArchivePasswordSafe } from './archive-password-validation';
import { decodeBzip2BlockProbe } from './bzip2-decode';
import { matchArchiveGlob } from './archive-glob';
import { multiVolumeMessage } from './archive-refusal-reasons';

/**
 * Reads an ALZ (`.alz`) archive in process, failing closed. The container is a sequence of records:
 *
 *  - an `ALZ\x01` file header (signature plus a four-byte field whose upper half is the volume index);
 *  - local file headers (`BLZ\x01`), each followed by its stored bytes and, when encrypted, a 12-byte ZIP check header;
 *  - `CLZ\x01` + 8 bytes, `CLZ\x02` at the end, or `CLZ\x03` when another volume follows;
 *  - an optional `ELZ\x01` comment section before the end record.
 *
 * A local header's file descriptor byte carries the size-field width (bits 4-7: 0, 1, 2, 4 or 8 bytes), an
 * encryption flag (bit 0) and a data-descriptor flag (bit 3). When the width is zero the entry is stored with
 * no checksum or sizes. Entry data is stored (0), ALZ-framed bzip2 (1) or raw DEFLATE (2). Names are UTF-8 when
 * valid and CP949 (EUC-KR with its extension rows) otherwise. Traditional ZIP encryption (ZipCrypto) uses the
 * CP949 bytes of the password, as ALZ writers are Korean Windows programs.
 *
 * Only the first volume of a split set can be uploaded (`.alz` plus `.a00`, `.a01`, ...): a split marker, or a
 * file header naming a later volume, is refused with a MissingVolumeError instead of returning partial data.
 * Every entry's stored CRC-32 and declared size must match what it decodes to.
 */

const SIG_ALZ_HEADER = 0x015a4c41;
const SIG_LOCAL_HEADER = 0x015a4c42;
const SIG_CENTRAL_DIRECTORY = 0x015a4c43;
const SIG_END_OF_CENTRAL_DIR = 0x025a4c43;
const SIG_COMMENT = 0x015a4c45;
const SIG_SPLIT_MARKER = 0x035a4c43;

const FILE_HEADER_BYTES = 8;
const LOCAL_FIXED_BYTES = 9;
const CENTRAL_DIRECTORY_BYTES = 8;
const MAX_FILENAME_BYTES = 4096;
const ENC_HEADER_BYTES = 12;
const DOS_SIZE_WIDTH_SHIFT = 4;
const DESC_ENCRYPTED = 0x01;
const DESC_DATA_DESCR = 0x08;
const ATTR_DIRECTORY = 0x10;
const METHOD_STORE = 0;
const METHOD_BZIP2 = 1;
const METHOD_DEFLATE = 2;
const METHOD_NAMES = new Map<number, string>([
  [1, 'ALZ bzip2'],
  [2, 'deflate'],
]);
const COMMON_TAIL_BYTES = 16;
const COMMENT_SIZE_OFFSET = 4;
const MAX_VOLUME_FIELD_HIGH_MASK = 0xffff0000;
const DIRECTORY_SUFFIX = /[\\/]$/;

function malformed(detail: string): CorruptStreamError {
  return new CorruptStreamError(`Invalid ALZ archive: ${detail}`);
}

export interface AlzEntry {
  /** Decoded name as stored: UTF-8 when the bytes are valid UTF-8, else CP949. */
  name: string;
  attribute: number;
  dosDateTime: number;
  descriptor: number;
  isEncrypted: boolean;
  isDirectory: boolean;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  /** Byte offset of the stored data in the archive buffer. */
  dataStart: number;
  /** The 12-byte ZipCrypto check header, present on encrypted entries. */
  encCheck?: Buffer;
}

export interface AlzArchive {
  entries: AlzEntry[];
  isEncrypted: boolean;
}

/** True when the buffer starts with the ALZ file-header signature. */
export function isAlzArchive(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.readUInt32LE(0) === SIG_ALZ_HEADER;
}

function missingVolumeError(part: 'after' | 'before'): MissingVolumeError {
  const message = multiVolumeMessage([part === 'after' ? { splitAfter: true } : { splitBefore: true }]);
  return new MissingVolumeError('', message ?? 'Could not read the archive: a volume of the set is missing.');
}

function decodeAlzName(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return iconv.decode(bytes, 'cp949');
  }
}

function readSize(buffer: Buffer, at: number, width: number, what: string): { value: number; next: number } {
  const end = at + width;
  if (end > buffer.length) throw malformed(`the ${what} is cut short`);
  let value: bigint;
  if (width === 8) {
    value = buffer.readBigUInt64LE(at);
  } else if (width === 4) {
    value = BigInt(buffer.readUInt32LE(at));
  } else if (width === 2) {
    value = BigInt(buffer.readUInt16LE(at));
  } else {
    value = BigInt(buffer[at]);
  }
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw malformed(`the ${what} does not fit in the archive`);
  return { value: Number(value), next: end };
}

function sizeFieldWidth(descriptor: number): number {
  switch (descriptor & 0xf0) {
    case 0x00:
      return 0;
    case 0x10:
      return 1;
    case 0x20:
      return 2;
    case 0x40:
      return 4;
    case 0x80:
      return 8;
    default:
      throw malformed(`invalid size-field width 0x${(descriptor & 0xf0).toString(16)}`);
  }
}

function parseLocalHeader(buffer: Buffer, start: number, limits: Pick<ArchiveExtractionLimits, 'MAX_FILES'>, count: number): { entry: AlzEntry; next: number } {
  if (count >= limits.MAX_FILES) {
    throw new DecompressionLimitError(`Archive bomb detected: file count exceeds limit of ${limits.MAX_FILES}`);
  }
  let at = start;
  if (at + LOCAL_FIXED_BYTES > buffer.length) throw malformed('a local file header is cut short');
  const nameLength = buffer.readUInt16LE(at);
  const attribute = buffer[at + 2];
  const dosDateTime = buffer.readUInt32LE(at + 3);
  const descriptor = buffer[at + 7];
  at += LOCAL_FIXED_BYTES;

  const isEncrypted = (descriptor & DESC_ENCRYPTED) !== 0;
  const width = sizeFieldWidth(descriptor);

  let method = METHOD_STORE;
  let crc = 0;
  let compressedSize = 0;
  let uncompressedSize = 0;
  if (width > 0) {
    if (at + 2 + 4 > buffer.length) throw malformed('a local file header is cut short');
    method = buffer[at];
    at += 2;
    crc = buffer.readUInt32LE(at);
    at += 4;
    const compressed = readSize(buffer, at, width, 'compressed size');
    at = compressed.next;
    compressedSize = compressed.value;
    const uncompressed = readSize(buffer, at, width, 'uncompressed size');
    at = uncompressed.next;
    uncompressedSize = uncompressed.value;
  }
  if (nameLength === 0 || nameLength > MAX_FILENAME_BYTES) throw malformed('invalid filename length');
  if (at + nameLength > buffer.length) throw malformed('a local file header name is cut short');
  const name = decodeAlzName(buffer.subarray(at, at + nameLength));
  at += nameLength;

  let encCheck: Buffer | undefined;
  if (isEncrypted) {
    if (at + ENC_HEADER_BYTES > buffer.length) throw malformed('an encryption check header is cut short');
    encCheck = Buffer.from(buffer.subarray(at, at + ENC_HEADER_BYTES));
    at += ENC_HEADER_BYTES;
  }
  const dataStart = at;
  if (compressedSize > buffer.length - dataStart) {
    throw malformed(`the data of '${name}' runs past the end of the archive`);
  }
  const isDirectory = (attribute & ATTR_DIRECTORY) !== 0 || DIRECTORY_SUFFIX.test(name);
  return {
    entry: {
      name,
      attribute,
      dosDateTime,
      descriptor,
      isEncrypted,
      isDirectory,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      dataStart,
      ...(encCheck !== undefined ? { encCheck } : {}),
    },
    next: dataStart + compressedSize,
  };
}

/** Parses the archive structure and its local-file headers. Names and sizes are judged by the caller. */
export function readAlzArchive(
  buffer: Buffer,
  limits: Pick<ArchiveExtractionLimits, 'MAX_FILES'> = { MAX_FILES: 50_000 }
): AlzArchive {
  if (buffer.length < FILE_HEADER_BYTES || buffer.readUInt32LE(0) !== SIG_ALZ_HEADER) {
    throw malformed('not an ALZ archive');
  }
  const volumeField = buffer.readUInt32LE(4);
  if ((volumeField & MAX_VOLUME_FIELD_HIGH_MASK) !== 0) throw missingVolumeError('before');
  if (buffer.length >= 4 && buffer.readUInt32LE(buffer.length - 4) === SIG_SPLIT_MARKER) {
    throw missingVolumeError('after');
  }

  const commentSectionSize =
    buffer.length >= COMMON_TAIL_BYTES ? buffer.readUInt32LE(buffer.length - COMMON_TAIL_BYTES + COMMENT_SIZE_OFFSET) : 0;

  const entries: AlzEntry[] = [];
  let isEncrypted = false;
  let seenEnd = false;
  let at = FILE_HEADER_BYTES;
  while (at < buffer.length) {
    if (at + 4 > buffer.length) throw malformed('the archive ends inside a record header');
    const sig = buffer.readUInt32LE(at);
    at += 4;
    if (sig === SIG_ALZ_HEADER) {
      if (at + 4 > buffer.length) throw malformed('the file header is cut short');
      at += 4;
      continue;
    }
    if (sig === SIG_LOCAL_HEADER) {
      const parsed = parseLocalHeader(buffer, at, limits, entries.length);
      entries.push(parsed.entry);
      if (parsed.entry.isEncrypted) isEncrypted = true;
      at = parsed.next;
      continue;
    }
    if (sig === SIG_CENTRAL_DIRECTORY) {
      if (at + CENTRAL_DIRECTORY_BYTES > buffer.length) throw malformed('the central directory trailer is cut short');
      at += CENTRAL_DIRECTORY_BYTES;
      continue;
    }
    if (sig === SIG_END_OF_CENTRAL_DIR) {
      seenEnd = true;
      break;
    }
    if (sig === SIG_COMMENT) {
      if (commentSectionSize < 4 || commentSectionSize > buffer.length - (at - 4)) {
        throw malformed('the comment section size is out of range');
      }
      at += commentSectionSize - 4;
      continue;
    }
    if (sig === SIG_SPLIT_MARKER) throw missingVolumeError('after');
    throw malformed(`unknown record signature 0x${sig.toString(16)}`);
  }
  if (!seenEnd) throw malformed('the end-of-archive record is missing');
  if (at !== buffer.length) throw malformed('unexpected data after the end-of-archive record');
  return { entries, isEncrypted };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < table.length; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    table[i] = crc >>> 0;
  }
  return table;
})();

function crc32Byte(crc: number, byte: number): number {
  return (CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)) >>> 0;
}

class ZipCrypto {
  private key0 = 0x12345678;
  private key1 = 0x23456789;
  private key2 = 0x34567890;

  constructor(password: Buffer) {
    for (const byte of password) this.updateKeys(byte);
  }

  private updateKeys(byte: number): void {
    this.key0 = crc32Byte(this.key0, byte);
    this.key1 = (Math.imul((this.key1 + (this.key0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    this.key2 = crc32Byte(this.key2, (this.key1 >>> 24) & 0xff);
  }

  private decryptByte(): number {
    const temp = (this.key2 | 2) & 0xffff;
    return (Math.imul(temp, temp ^ 1) >>> 8) & 0xff;
  }

  decrypt(data: Buffer): Buffer {
    const output = Buffer.allocUnsafe(data.length);
    for (let i = 0; i < data.length; i++) {
      const plain = data[i] ^ this.decryptByte();
      this.updateKeys(plain);
      output[i] = plain;
    }
    return output;
  }
}

function passwordBytes(password: string): Buffer {
  return iconv.encode(password, 'cp949');
}

function decryptEntry(buffer: Buffer, entry: AlzEntry, password: string): Buffer {
  const encCheck = entry.encCheck;
  if (encCheck === undefined) throw malformed(`'${entry.name}' is marked encrypted but has no encryption header`);
  const check = new ZipCrypto(passwordBytes(password));
  const header = check.decrypt(encCheck);
  const last = header[ENC_HEADER_BYTES - 1];
  const expected =
    (entry.descriptor & DESC_DATA_DESCR) !== 0
      ? (entry.dosDateTime >>> 8) & 0xff
      : (entry.crc >>> 24) & 0xff;
  if (last !== expected) throw new InvalidArchivePasswordError('Invalid password for encrypted ALZ archive.');
  const cipher = new ZipCrypto(passwordBytes(password));
  cipher.decrypt(encCheck);
  const stored = buffer.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
  return cipher.decrypt(stored);
}

function inflateDeflateAlz(data: Buffer, name: string, declared: number): Promise<Buffer> {
  const cap = Math.max(declared, 1);
  const INFLATE_CHUNK_MAX_BYTES = 16 * 1024 * 1024;
  const INFLATE_CHUNK_MIN_BYTES = 64 * 1024;
  if (declared <= INFLATE_CHUNK_MAX_BYTES) {
    return new Promise<Buffer>((resolve, reject) => {
      const hint = Math.min(Math.max(declared + 1, INFLATE_CHUNK_MIN_BYTES), INFLATE_CHUNK_MAX_BYTES);
      zlib.inflateRaw(data, { maxOutputLength: cap, chunkSize: hint }, (error, result) => {
        if (error === null) {
          resolve(result);
          return;
        }
        if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
          reject(malformed(`'${name}' decodes to more than the ${declared} bytes it declares`));
          return;
        }
        reject(malformed(`'${name}' is not a valid deflate stream: ${error.message}`));
      });
    });
  }
  return new Promise<Buffer>((resolve, reject) => {
    const target = Buffer.allocUnsafe(declared);
    let written = 0;
    const inflater = zlib.createInflateRaw({ maxOutputLength: cap, chunkSize: INFLATE_CHUNK_MAX_BYTES });
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      reject(error);
    };
    inflater.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (written + chunk.length > declared) {
        fail(malformed(`'${name}' decodes to more than the ${declared} bytes it declares`));
        return;
      }
      chunk.copy(target, written);
      written += chunk.length;
    });
    inflater.on('error', (error: Error) => {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
        fail(malformed(`'${name}' decodes to more than the ${declared} bytes it declares`));
      } else {
        fail(malformed(`'${name}' is not a valid deflate stream: ${error.message}`));
      }
    });
    inflater.on('end', () => {
      if (settled) return;
      if (written !== declared) {
        fail(malformed(`'${name}' decodes to ${written} bytes but declares ${declared}`));
        return;
      }
      settled = true;
      resolve(target);
    });
    inflater.end(data);
  });
}

const ALZ_BLOCK_MAGIC = 0x444c5a01;
const ALZ_EOS_MAGIC = 0x444c5a02;
const BZ_STREAM_HEADER = Buffer.from('BZh9', 'latin1');
const BZ_BLOCK_MAGIC = [0x31, 0x41, 0x59, 0x26, 0x53, 0x59];
const BZ_EOS_MAGIC = [0x17, 0x72, 0x45, 0x38, 0x50, 0x90];
const BZ_FAKE_CRC_BITS = 32;
const MAX_CANDIDATES_PER_BLOCK = 4096;
const MAX_BZIP2_COMPRESSED_BYTES = 256 * 1024 * 1024;
const BREAK_EVEN_PROBES = 32;

function bitAt(data: Buffer, bit: number): number {
  return (data[bit >>> 3] >>> (7 - (bit & 7))) & 1;
}

function peek32Bits(data: Buffer, bit: number): number | null {
  if (bit + 32 > data.length * 8) return null;
  let value = 0;
  for (let i = 0; i < 32; i++) value = ((value << 1) | bitAt(data, bit + i)) >>> 0;
  return value;
}

function nextMarkerBit(data: Buffer, from: number): number | null {
  const totalBits = data.length * 8;
  if (totalBits < 32) return null;
  if (from > totalBits - 32) return null;
  let window = peek32Bits(data, from);
  if (window === null) return null;
  if (window === ALZ_BLOCK_MAGIC || window === ALZ_EOS_MAGIC) return from;
  for (let start = from + 1; start <= totalBits - 32; start++) {
    window = ((window << 1) | bitAt(data, start + 31)) >>> 0;
    if (window === ALZ_BLOCK_MAGIC || window === ALZ_EOS_MAGIC) return start;
  }
  return null;
}

function buildBlockProbe(data: Buffer, startBit: number, endBit: number): Buffer {
  const bytes: number[] = [];
  let current = 0;
  let bits = 0;
  const writeBit = (bit: number): void => {
    current = (current << 1) | bit;
    bits++;
    if (bits === 8) {
      bytes.push(current);
      current = 0;
      bits = 0;
    }
  };
  const writeByte = (byte: number): void => {
    for (let i = 7; i >= 0; i--) writeBit((byte >>> i) & 1);
  };
  for (const byte of BZ_STREAM_HEADER) writeByte(byte);
  for (const byte of BZ_BLOCK_MAGIC) writeByte(byte);
  for (let i = 0; i < BZ_FAKE_CRC_BITS; i++) writeBit(0);
  writeBit(0);
  for (let bit = startBit; bit < endBit; bit++) writeBit(bitAt(data, bit));
  for (const byte of BZ_EOS_MAGIC) writeByte(byte);
  for (let i = 0; i < BZ_FAKE_CRC_BITS; i++) writeBit(0);
  if (bits > 0) bytes.push(current << (8 - bits));
  return Buffer.from(bytes);
}

function decodeAlzBzip2(data: Buffer, declared: number, name: string, signal?: AbortSignal): Buffer {
  if (data.length > MAX_BZIP2_COMPRESSED_BYTES) {
    throw malformed(`'${name}' bzip2 data exceeds the compressed-size limit`);
  }
  const totalBits = data.length * 8;
  const probeBudget = Math.max(data.length * BREAK_EVEN_PROBES, 1 << 20);
  let probeBytes = 0;
  let producedTotal = 0;
  const blocks: Buffer[] = [];
  let bit = 0;
  for (;;) {
    signal?.throwIfAborted();
    const marker = peek32Bits(data, bit);
    if (marker === null) {
      throw malformed(`'${name}' bzip2 stream ends without an end marker`);
    }
    bit += 32;
    if (marker === ALZ_EOS_MAGIC) break;
    if (marker !== ALZ_BLOCK_MAGIC) {
      throw malformed(`'${name}' bzip2 stream has an unrecognized block marker`);
    }
    const blockStart = bit;
    let searchFrom = blockStart;
    let attempts = 0;
    let decoded: Buffer | null = null;
    let blockEnd = totalBits;
    for (;;) {
      signal?.throwIfAborted();
      attempts++;
      if (attempts > MAX_CANDIDATES_PER_BLOCK) {
        throw malformed(`'${name}' bzip2 block boundary was not found`);
      }
      const candidate = nextMarkerBit(data, searchFrom) ?? totalBits;
      probeBytes += Math.floor((candidate - blockStart) / 8);
      if (probeBytes > probeBudget) {
        throw malformed(`'${name}' bzip2 block boundary search exceeded the work budget`);
      }
      let probe: Buffer;
      try {
        probe = decodeBzip2BlockProbe(buildBlockProbe(data, blockStart, candidate), declared - producedTotal);
      } catch (error) {
        if (error instanceof DecompressionLimitError) {
          throw malformed(`'${name}' decodes to more than the ${declared} bytes it declares`);
        }
        probe = Buffer.alloc(0);
      }
      if (probe.length > 0) {
        decoded = probe;
        blockEnd = candidate;
        break;
      }
      if (candidate >= totalBits) throw malformed(`'${name}' bzip2 block could not be decoded`);
      searchFrom = candidate + 1;
    }
    producedTotal += decoded.length;
    if (producedTotal > declared) {
      throw malformed(`'${name}' decodes to more than the ${declared} bytes it declares`);
    }
    blocks.push(decoded);
    bit = blockEnd;
  }
  return blocks.length === 1 ? blocks[0] : Buffer.concat(blocks, producedTotal);
}

function assertDecodable(entry: AlzEntry): void {
  if (entry.method === METHOD_STORE || entry.method === METHOD_BZIP2 || entry.method === METHOD_DEFLATE) return;
  const known = METHOD_NAMES.get(entry.method);
  throw new UnsupportedArchiveMethodError(
    `ALZ entry '${entry.name}' uses compression method ${entry.method}${known ? ` (${known})` : ''}, which is not supported.`
  );
}

function listedEntryOf(entry: AlzEntry): ListedArchiveEntry {
  return {
    path: entry.name,
    isDirectory: entry.isDirectory,
    sizeBytes: entry.uncompressedSize,
    linkKind: null,
    isSpecial: false,
  };
}

async function decodeEntry(
  buffer: Buffer,
  entry: AlzEntry,
  password: string | undefined,
  signal?: AbortSignal
): Promise<Buffer> {
  assertDecodable(entry);
  const data = entry.isEncrypted && password !== undefined
    ? decryptEntry(buffer, entry, password)
    : buffer.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
  let output: Buffer;
  if (entry.method === METHOD_STORE) {
    if (data.length !== entry.uncompressedSize) {
      throw malformed(`'${entry.name}' stores ${data.length} bytes but declares ${entry.uncompressedSize}`);
    }
    output = data;
  } else if (entry.method === METHOD_DEFLATE) {
    output = entry.uncompressedSize === 0 && data.length === 0
      ? Buffer.alloc(0)
      : await inflateDeflateAlz(data, entry.name, entry.uncompressedSize);
    if (output.length !== entry.uncompressedSize) {
      throw malformed(`'${entry.name}' decodes to ${output.length} bytes but declares ${entry.uncompressedSize}`);
    }
  } else {
    output = decodeAlzBzip2(data, entry.uncompressedSize, entry.name, signal);
    if (output.length !== entry.uncompressedSize) {
      throw malformed(`'${entry.name}' decodes to ${output.length} bytes but declares ${entry.uncompressedSize}`);
    }
  }
  if (zlib.crc32(output) !== entry.crc) {
    throw malformed(`'${entry.name}' does not match its CRC-32`);
  }
  return output;
}

export interface AlzReadOptions {
  limits: ArchiveExtractionLimits;
  password?: string;
  select?: (name: string) => boolean;
  collisionPolicy?: ArchiveCollisionPolicy;
}

function canonicalOutputName(entry: AlzEntry): string {
  const canonical = canonicalEntryPath(entry.name);
  if (canonical === null || canonical === '') {
    throw new UnsafeArchiveError('invalid-entry-name', 'Archive contains an entry with an empty name or one holding NUL or a line break.');
  }
  return canonical;
}

/** Decodes the selected regular files of an ALZ archive, in archive order. */
export async function extractAlzArchive(
  buffer: Buffer,
  options: {
    password?: string;
    entries?: string[];
    collisionPolicy?: ArchiveCollisionPolicy;
    limits?: ArchiveExtractionLimits;
    onSkippedLinks?: (names: string[]) => void;
    signal?: AbortSignal;
  } = {}
): Promise<{ filename: string; buffer: Buffer }[]> {
  options.signal?.throwIfAborted();
  assertArchivePasswordSafe(options.password);
  const limits = options.limits ?? { MAX_FILES: 50_000, MAX_UNCOMPRESSED_SIZE: 500 * 1024 * 1024, MAX_RATIO: 100 };
  const archive = readAlzArchive(buffer, limits);
  if (archive.isEncrypted && !options.password) {
    throw new ArchivePasswordRequiredError('ALZ archive is password protected. A password is required to extract.');
  }
  const listing = archive.entries.map((entry) => {
    const listed = listedEntryOf(entry);
    return listed.isDirectory ? listed : { ...listed, sizeBytes: 0 };
  });
  for (const listed of listing) assertSafeArchiveEntryName(listed.path);
  assertSafeArchiveListing(
    listing,
    buffer.length,
    { ...limits, MAX_UNCOMPRESSED_SIZE: Number.MAX_SAFE_INTEGER, MAX_RATIO: Number.POSITIVE_INFINITY },
    { skipLinks: true }
  );
  options.onSkippedLinks?.([]);

  const selected: Array<{ entry: AlzEntry; filename: string }> = [];
  let declaredTotal = 0;
  for (let index = 0; index < archive.entries.length; index++) {
    const entry = archive.entries[index];
    const listed = listing[index];
    if (listed.isDirectory) continue;
    const filename = canonicalOutputName(entry);
    if (options.entries && options.entries.length > 0 && !matchArchiveGlob(filename, options.entries)) continue;
    assertDecodable(entry);
    declaredTotal += entry.uncompressedSize;
    if (declaredTotal > limits.MAX_UNCOMPRESSED_SIZE) {
      throw new DecompressionLimitError(
        `Archive bomb detected: uncompressed size exceeds limit of ${limits.MAX_UNCOMPRESSED_SIZE} bytes (${Math.round(limits.MAX_UNCOMPRESSED_SIZE / (1024 * 1024))}MB)`
      );
    }
    selected.push({ entry, filename });
  }
  if (exceedsArchiveRatio(declaredTotal, buffer.length, limits.MAX_RATIO)) {
    throw new DecompressionLimitError(
      `Archive bomb detected: compression ratio (${(declaredTotal / buffer.length).toFixed(1)}:1) exceeds ${limits.MAX_RATIO}:1 limit`
    );
  }

  const files: { filename: string; buffer: Buffer }[] = [];
  for (const { entry, filename } of selected) {
    options.signal?.throwIfAborted();
    const data = await decodeEntry(buffer, entry, options.password, options.signal);
    files.push({ filename, buffer: data });
  }
  return resolveArchiveEntryCollisions(files, options.collisionPolicy ?? 'rename');
}
