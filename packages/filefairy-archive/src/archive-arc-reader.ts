/**
 * ARC archive reader: SEA ARC containers (29-byte and old 25-byte headers), CRC-16/ARC, RLE90, squeezed
 * Huffman trees, crunched and squashed LZW, and the repeating-XOR password scheme. The format layouts and the
 * bit-level codec rules are public descriptions of the SEA ARC format.
 *
 * The RLE90, squeezed, crunched and LZW handling is adapted from unarc-rs (https://github.com/mkrueger/unarc-rs,
 * commit 02e19cc3, version 0.8.1), Copyright (c) Mike Krüger, licensed under MIT OR Apache-2.0. This file uses
 * the MIT option:
 *
 * The MIT License (MIT)
 *
 * Copyright (c) Mike Krüger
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
import iconv from 'iconv-lite';
import {
  CorruptStreamError,
  DecompressionLimitError,
  UnsupportedArchiveMethodError,
  type ArchiveCollisionPolicy,
} from 'filefairy-internal';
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
import { matchArchiveGlob } from './archive-glob';

const MAGIC = 0x1a;
const NAME_BYTES = 13;
const NORMAL_HEADER_BYTES = 29;
const OLD_HEADER_BYTES = 25;
const ARCHIMEDES_EXTRA_BYTES = 12;
const MAX_PADDING_BYTES = 64;
const NAME_TERMINATOR_HIGH = 0xf0;

const METHOD_OLD_STORED = 1;
const METHOD_STORED = 2;
const METHOD_PACKED = 3;
const METHOD_SQUEEZED = 4;
const METHOD_CRUNCHED = 5;
const METHOD_CRUNCHED_PACKED = 6;
const METHOD_CRUNCHED_PACKED_FAST = 7;
const METHOD_CRUNCHED_LZW = 8;
const METHOD_SQUASHED = 9;
const METHOD_CRUSHED = 10;
const METHOD_DISTILLED = 11;
const METHOD_DIRECTORY = 0x1e;

const RLE_DLE = 0x90;
const STACK_LIMIT = 4095;
const CRUNCH_TABLE_SIZE = 4096;
const LZW_FIRST = 257;
const LZW_CLEAR = 256;
const LZW_GROUP_CODES = 8;
const LZW_INIT_BITS = 9;
const MAX_STRING_ITERATIONS = 4096;

const METHOD_NAMES = new Map<number, string>([
  [METHOD_PACKED, 'packed RLE90'],
  [METHOD_SQUEEZED, 'squeezed'],
  [METHOD_CRUNCHED, 'crunched'],
  [METHOD_CRUNCHED_PACKED, 'crunched packed'],
  [METHOD_CRUNCHED_PACKED_FAST, 'crunched packed (fast)'],
  [METHOD_CRUNCHED_LZW, 'crunched LZW'],
  [METHOD_SQUASHED, 'squashed'],
  [METHOD_CRUSHED, 'crushed'],
  [METHOD_DISTILLED, 'distilled'],
]);

function malformed(detail: string): CorruptStreamError {
  return new CorruptStreamError(`Invalid ARC archive: ${detail}`);
}

export interface ArcEntry {
  /** Name decoded from the 13-byte OEM field (CP437), truncated at NUL or a high-byte terminator. */
  name: string;
  /** Raw method byte, including the Archimedes 0x80 flag. */
  method: number;
  /** Compression method without the Archimedes flag. */
  compressionMethod: number;
  isArchimedes: boolean;
  isDirectory: boolean;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  dosDateTime: number;
  /** Byte offset of the stored data in the archive buffer. */
  dataStart: number;
  loadAddress?: number;
  execAddress?: number;
  fileAttributes?: number;
}

export interface ArcArchive {
  entries: ArcEntry[];
  /** ARC has no encryption flag; encrypted entries are only known once a password is supplied. */
  isEncrypted: boolean;
}

const CRC16_TABLE = /* @__PURE__ */ (() => {
  const table = new Uint16Array(256);
  for (let i = 0; i < table.length; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    table[i] = crc & 0xffff;
  }
  return table;
})();

function crc16Arc(data: Buffer): number {
  let crc = 0;
  for (let i = 0; i < data.length; i++) crc = (CRC16_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)) & 0xffff;
  return crc;
}

function decodeArcName(bytes: Buffer): string {
  let length = bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0 || bytes[i] >= NAME_TERMINATOR_HIGH) {
      length = i;
      break;
    }
  }
  const raw = bytes.subarray(0, length);
  let ascii = true;
  for (const byte of raw) {
    if (byte >= 0x80) {
      ascii = false;
      break;
    }
  }
  return ascii ? raw.toString('ascii') : iconv.decode(raw, 'cp437');
}

function findMagic(buffer: Buffer, from: number): number {
  const end = Math.min(buffer.length, from + MAX_PADDING_BYTES);
  for (let i = from; i < end; i++) if (buffer[i] === MAGIC) return i;
  return -1;
}

function isPrintableName(bytes: Buffer): boolean {
  for (let i = 0; i < NAME_BYTES; i++) {
    const byte = bytes[i];
    if (byte === 0 || byte >= NAME_TERMINATOR_HIGH) break;
    if (byte < 32) return false;
  }
  return bytes[0] !== 0;
}

/** True when the bytes before `end` are all zero: the optional padding an ARC file may carry ahead of its first header. */
function isZeroPadding(buffer: Buffer, end: number): boolean {
  for (let i = 0; i < end; i++) {
    if (buffer[i] !== 0) return false;
  }
  return true;
}

/** True when the buffer starts with a plausible ARC header (after optional zero padding). */
export function isArcArchive(buffer: Buffer): boolean {
  if (buffer.length < 2) return false;
  const magic = findMagic(buffer, 0);
  if (magic === -1) return false;
  // The end-of-archive marker (0x1a 0x00) alone must not claim a file that only happens to hold those two bytes in its head:
  // the first header follows zero padding only, so an RZ stream or another format whose bytes include 0x1a stays its own kind.
  if (!isZeroPadding(buffer, magic)) return false;
  if (magic >= buffer.length - 1) return false;
  const method = buffer[magic + 1];
  if (method === 0) return true;
  if (method === 0x1f || method === 0x80) return true;
  if (magic + NORMAL_HEADER_BYTES > buffer.length) return false;
  if (!isPrintableName(buffer.subarray(magic + 2, magic + 2 + NAME_BYTES))) return false;
  const codec = method & 0x7f;
  if (codec < 1 || (codec > METHOD_DISTILLED && codec !== METHOD_DIRECTORY && codec !== 0x7f)) return false;
  if (method === METHOD_OLD_STORED) {
    const size = buffer.readUInt32LE(magic + 15);
    const next = magic + OLD_HEADER_BYTES + size;
    if (next + 1 <= buffer.length && buffer[next] !== MAGIC) return false;
    return true;
  }
  let headerEnd = magic + NORMAL_HEADER_BYTES;
  if ((method & 0x80) !== 0) headerEnd += ARCHIMEDES_EXTRA_BYTES;
  if (magic + NORMAL_HEADER_BYTES > buffer.length) return false;
  if (headerEnd > buffer.length) return false;
  const compressed = buffer.readUInt32LE(magic + 15);
  const uncompressed = buffer.readUInt32LE(magic + 25);
  if (compressed > uncompressed) return false;
  const next = headerEnd + compressed;
  if (next + 1 <= buffer.length && buffer[next] !== MAGIC) return false;
  return true;
}

function parseEntry(
  buffer: Buffer,
  magic: number,
  limits: Pick<ArchiveExtractionLimits, 'MAX_FILES'>,
  count: number
): { entry: ArcEntry; next: number } {
  if (count >= limits.MAX_FILES) {
    throw new DecompressionLimitError(`Archive bomb detected: file count exceeds limit of ${limits.MAX_FILES}`);
  }
  const method = buffer[magic + 1];
  const headerStart = magic + 1;
  const minimum = method === METHOD_OLD_STORED ? OLD_HEADER_BYTES : NORMAL_HEADER_BYTES;
  if (magic + minimum > buffer.length) throw malformed('an entry header is cut short');
  const name = decodeArcName(buffer.subarray(magic + 2, magic + 2 + NAME_BYTES));
  const compressedSize = buffer.readUInt32LE(headerStart + 14);
  const date = buffer.readUInt16LE(headerStart + 18);
  const time = buffer.readUInt16LE(headerStart + 20);
  const crc = buffer.readUInt16LE(headerStart + 22);
  const dosDateTime = ((date << 16) | time) >>> 0;

  let uncompressedSize: number;
  let headerEnd: number;
  if (method === METHOD_OLD_STORED) {
    uncompressedSize = compressedSize;
    headerEnd = magic + OLD_HEADER_BYTES;
  } else {
    uncompressedSize = buffer.readUInt32LE(headerStart + 24);
    headerEnd = magic + NORMAL_HEADER_BYTES;
  }

  const isArchimedes = (method & 0x80) !== 0;
  let loadAddress: number | undefined;
  let execAddress: number | undefined;
  let fileAttributes: number | undefined;
  if (isArchimedes) {
    if (headerEnd + ARCHIMEDES_EXTRA_BYTES > buffer.length) throw malformed('an entry header is cut short');
    loadAddress = buffer.readUInt32LE(headerEnd);
    execAddress = buffer.readUInt32LE(headerEnd + 4);
    fileAttributes = buffer.readUInt32LE(headerEnd + 8);
    headerEnd += ARCHIMEDES_EXTRA_BYTES;
  }

  if (compressedSize > buffer.length - headerEnd) {
    throw malformed(`the data of '${name}' runs past the end of the archive`);
  }
  const compressionMethod = method & 0x7f;
  const isDirectory =
    method === METHOD_DIRECTORY ||
    (loadAddress !== undefined &&
      compressionMethod === METHOD_STORED &&
      (((loadAddress >>> 0) & 0xffffff00) >>> 0) === 0xfffddc00);
  return {
    entry: {
      name,
      method,
      compressionMethod,
      isArchimedes,
      isDirectory,
      crc,
      compressedSize,
      uncompressedSize,
      dosDateTime,
      dataStart: headerEnd,
      ...(loadAddress !== undefined ? { loadAddress } : {}),
      ...(execAddress !== undefined ? { execAddress } : {}),
      ...(fileAttributes !== undefined ? { fileAttributes } : {}),
    },
    next: headerEnd + compressedSize,
  };
}

/** Parses the archive structure and its entry headers. Names and sizes are judged by the caller. */
export function readArcArchive(
  buffer: Buffer,
  limits: Pick<ArchiveExtractionLimits, 'MAX_FILES'> = { MAX_FILES: 50_000 }
): ArcArchive {
  if (buffer.length < 2) throw malformed('not an ARC archive');
  const entries: ArcEntry[] = [];
  let at = 0;
  let sawEnd = false;
  for (let steps = 0; steps < limits.MAX_FILES + buffer.length + 1; steps++) {
    const magic = findMagic(buffer, at);
    if (magic === -1) {
      if (entries.length === 0) throw malformed('not an ARC archive');
      throw malformed('the end-of-archive marker is missing');
    }
    if (magic + 1 >= buffer.length) throw malformed('an entry header is cut short');
    const method = buffer[magic + 1];
    if (method === 0) {
      sawEnd = true;
      at = magic + 2;
      break;
    }
    if (method === 0x1f || method === 0x80) {
      at = magic + 2;
      continue;
    }
    const parsed = parseEntry(buffer, magic, limits, entries.length);
    entries.push(parsed.entry);
    at = parsed.next;
  }
  if (!sawEnd) {
    if (entries.length === 0) throw malformed('not an ARC archive');
    throw malformed('the end-of-archive marker is missing');
  }
  for (let i = at; i < buffer.length; i++) {
    if (buffer[i] !== 0) throw malformed('unexpected data after the end-of-archive marker');
  }
  return { entries, isEncrypted: false };
}

class BitReader {
  private bit = 0;

  constructor(private readonly data: Buffer) {}

  readBits(count: number): number | null {
    if (count <= 0 || count > 24) throw malformed('invalid bit width');
    if (this.bit + count > this.data.length * 8) return null;
    let value = 0;
    for (let i = 0; i < count; i++) {
      const pos = this.bit + i;
      value |= ((this.data[pos >>> 3] >>> (pos & 7)) & 1) << i;
    }
    this.bit += count;
    return value;
  }

  skipBits(count: number): void {
    this.bit += count;
  }

  get bitsLeft(): number {
    return Math.max(0, this.data.length * 8 - this.bit);
  }
}

class OutputBuffer {
  private buffer: Buffer;
  private length = 0;

  constructor(private readonly limit: number, private readonly name: string, private readonly declared: number, initial = 1024) {
    const capacity = Math.max(16, Math.min(initial, Math.max(limit, 16)));
    this.buffer = Buffer.allocUnsafe(capacity);
  }

  private ensure(extra: number): void {
    if (this.length + extra > this.limit) {
      throw malformed(`'${this.name}' decodes to more than the ${this.declared} bytes it declares`);
    }
    if (this.length + extra <= this.buffer.length) return;
    let capacity = this.buffer.length;
    while (capacity < this.length + extra) {
      capacity = Math.min(Math.max(capacity * 2, this.length + extra), Math.max(this.limit, this.length + extra));
    }
    const grown = Buffer.allocUnsafe(capacity);
    this.buffer.copy(grown, 0, 0, this.length);
    this.buffer = grown;
  }

  push(byte: number): void {
    this.ensure(1);
    this.buffer[this.length++] = byte & 0xff;
  }

  pushRepeat(byte: number, count: number): void {
    if (count <= 0) return;
    this.ensure(count);
    this.buffer.fill(byte & 0xff, this.length, this.length + count);
    this.length += count;
  }

  pushReversed(bytes: number[]): void {
    this.ensure(bytes.length);
    for (let i = bytes.length - 1; i >= 0; i--) this.buffer[this.length++] = bytes[i];
  }

  get size(): number {
    return this.length;
  }

  toBuffer(): Buffer {
    return Buffer.from(this.buffer.subarray(0, this.length));
  }
}

function decodeRle90(data: Buffer, declared: number, name: string): Buffer {
  const out = new OutputBuffer(declared, name, declared, data.length * 2 + 16);
  let previous = 0;
  let hasPrevious = false;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i];
    if (byte !== RLE_DLE) {
      out.push(byte);
      previous = byte;
      hasPrevious = true;
      continue;
    }
    if (i + 1 >= data.length) throw malformed(`'${name}' RLE data ends after an escape byte`);
    const count = data[++i];
    if (count === 0) {
      out.push(RLE_DLE);
      previous = RLE_DLE;
      hasPrevious = true;
    } else {
      if (!hasPrevious) throw malformed(`'${name}' RLE repeat has no preceding byte`);
      if (count > 1) out.pushRepeat(previous, count - 1);
    }
  }
  return out.toBuffer();
}

function decodeSqueezed(data: Buffer, declared: number, name: string): Buffer {
  if (data.length < 2) throw malformed(`'${name}' squeezed data has no tree header`);
  const numNodes = data.readUInt16LE(0);
  if (numNodes >= LZW_FIRST) throw malformed(`'${name}' squeezed tree has ${numNodes} nodes`);
  if (numNodes === 0) return Buffer.alloc(0);
  const tableEnd = 2 + numNodes * 4;
  if (tableEnd > data.length) throw malformed(`'${name}' squeezed tree is cut short`);
  const nodes = new Int16Array(numNodes * 2);
  for (let i = 0; i < numNodes * 2; i++) nodes[i] = data.readInt16LE(2 + i * 2);
  const reader = new BitReader(data.subarray(tableEnd));
  const intermediate = new OutputBuffer(Math.max(declared * 2 + 1024, 1024), name, declared, declared + 64);
  let node = 0;
  for (;;) {
    if (node >= numNodes) throw malformed(`'${name}' squeezed tree references node ${node}`);
    const bit = reader.readBits(1);
    if (bit === null) break;
    const next = nodes[node * 2 + bit];
    if (next < 0) {
      const symbol = -(next + 1);
      if (symbol === 0x100) break;
      if (symbol > 0xff) throw malformed(`'${name}' squeezed tree holds symbol ${symbol}`);
      intermediate.push(symbol);
      node = 0;
    } else {
      node = next;
    }
  }
  return decodeRle90(intermediate.toBuffer(), declared, name);
}

interface CrunchTable {
  used: Uint8Array;
  parent: Int16Array;
  byte: Uint8Array;
  next: Uint16Array;
}

function insertCrunchEntry(table: CrunchTable, parentCode: number, byte: number, fast: boolean): void {
  const sum = (parentCode + byte) & 0xffff;
  let index: number;
  if (fast) {
    index = Math.imul(sum, 15073) & 0xfff;
  } else {
    const mixed = (sum | 0x0800) & 0xffff;
    index = ((mixed * mixed) >>> 6) & 0xfff;
  }
  if (table.used[index] !== 0) {
    while (table.next[index] !== 0) index = table.next[index];
    let next = (index + 101) & 0xfff;
    while (table.used[next] !== 0) next = (next + 1) & 0xfff;
    table.next[index] = next;
    index = next;
  }
  table.used[index] = 1;
  table.next[index] = 0;
  table.parent[index] = parentCode;
  table.byte[index] = byte;
}

function decodeCrunch(data: Buffer, declared: number, name: string, fast: boolean, useRle: boolean): Buffer {
  const reader = new BitReader(data);
  const table: CrunchTable = {
    used: new Uint8Array(CRUNCH_TABLE_SIZE),
    parent: new Int16Array(CRUNCH_TABLE_SIZE),
    byte: new Uint8Array(CRUNCH_TABLE_SIZE),
    next: new Uint16Array(CRUNCH_TABLE_SIZE),
  };
  for (let i = 0; i < 256; i++) insertCrunchEntry(table, -1, i, fast);
  let freeCodes = CRUNCH_TABLE_SIZE - 256;
  const intermediateLimit = useRle ? declared * 2 + 1024 : declared;
  const out = new OutputBuffer(intermediateLimit, name, declared, declared + 64);
  const code = reader.readBits(12);
  if (code === null) throw malformed(`'${name}' crunched data is empty`);
  if (table.used[code] === 0) throw malformed(`'${name}' crunched data starts with an unused code`);
  let lastByte = table.byte[code];
  out.push(lastByte);
  let lastCode = code;
  const stack: number[] = [];
  for (;;) {
    const nextCode = reader.readBits(12);
    if (nextCode === null) break;
    let entry = nextCode;
    let special = false;
    if (table.used[entry] === 0) {
      special = true;
      entry = lastCode;
    }
    stack.length = 0;
    let guard = 0;
    while (entry !== -1) {
      stack.push(table.byte[entry]);
      if (stack.length > STACK_LIMIT) throw malformed(`'${name}' crunched string is too long`);
      const parent = table.parent[entry];
      if (parent === -1) break;
      if (parent < 0 || parent >= CRUNCH_TABLE_SIZE || ++guard > STACK_LIMIT) {
        throw malformed(`'${name}' crunched dictionary is corrupt`);
      }
      entry = parent;
    }
    const firstByte = stack[stack.length - 1];
    out.pushReversed(stack);
    if (special) out.push(lastByte);
    if (freeCodes !== 0) {
      insertCrunchEntry(table, lastCode, firstByte, fast);
      freeCodes--;
    }
    lastCode = nextCode;
    lastByte = firstByte;
  }
  return useRle ? decodeRle90(out.toBuffer(), declared, name) : out.toBuffer();
}

function decodeCompressLzw(data: Buffer, declared: number, outputLimit: number, name: string, maxBits: number): Buffer {
  const maxCodes = 1 << maxBits;
  if (data.length === 0) return Buffer.alloc(0);
  const prefix = new Uint16Array(maxCodes);
  const suffix = new Uint8Array(maxCodes);
  for (let i = 0; i < 256; i++) suffix[i] = i;
  const reader = new BitReader(data);
  const out = new OutputBuffer(outputLimit, name, declared, declared + 64);
  let nBits = LZW_INIT_BITS;
  let maxCode = (1 << nBits) - 1;
  let clearFlag = false;
  let groupCodes = 0;
  let freeEnt = LZW_FIRST;
  let oldCode = 0;
  let finChar = 0;
  const stack: number[] = [];

  const getCode = (): number | null => {
    if (clearFlag || freeEnt > maxCode) {
      if (groupCodes !== 0) {
        reader.skipBits((LZW_GROUP_CODES - groupCodes) * nBits);
        groupCodes = 0;
      }
      if (freeEnt > maxCode) {
        nBits++;
        if (nBits > maxBits) throw malformed(`'${name}' LZW code width exceeds ${maxBits} bits`);
        maxCode = nBits === maxBits ? maxCodes : (1 << nBits) - 1;
      }
      if (clearFlag) {
        clearFlag = false;
        nBits = LZW_INIT_BITS;
        maxCode = (1 << nBits) - 1;
      }
    }
    const code = reader.readBits(nBits);
    if (code === null) return null;
    groupCodes = (groupCodes + 1) % LZW_GROUP_CODES;
    return code;
  };

  let first = getCode();
  while (first === LZW_CLEAR) {
    prefix.fill(0);
    freeEnt = LZW_FIRST - 1;
    clearFlag = true;
    first = getCode();
  }
  if (first === null) return out.toBuffer();
  if (first >= 256) throw malformed(`'${name}' LZW stream starts with code ${first}`);
  oldCode = first;
  finChar = first;
  out.push(finChar);

  for (;;) {
    let code: number | null = getCode();
    while (code === LZW_CLEAR) {
      prefix.fill(0);
      freeEnt = LZW_FIRST - 1;
      clearFlag = true;
      code = getCode();
    }
    if (code === null) break;
    const incode = code;
    stack.length = 0;
    if (code >= freeEnt) {
      if (code > freeEnt) throw malformed(`'${name}' LZW stream uses undefined code ${code}`);
      stack.push(finChar);
      code = oldCode;
    }
    let guard = 0;
    while (code >= 256) {
      if (code >= maxCodes) throw malformed(`'${name}' LZW stream uses invalid code ${code}`);
      stack.push(suffix[code]);
      code = prefix[code];
      if (++guard > MAX_STRING_ITERATIONS) throw malformed(`'${name}' LZW dictionary is corrupt`);
    }
    finChar = suffix[code];
    stack.push(finChar);
    out.pushReversed(stack);
    code = freeEnt;
    if (code < maxCodes) {
      prefix[code] = oldCode;
      suffix[code] = finChar;
      freeEnt = code + 1;
    }
    oldCode = incode;
  }
  return out.toBuffer();
}

function xorDecrypt(data: Buffer, password: string): Buffer {
  const key = Buffer.from(password, 'utf8');
  if (key.length === 0) return data;
  const output = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) output[i] = data[i] ^ key[i % key.length];
  return output;
}

function assertDecodable(entry: ArcEntry): void {
  if (entry.isDirectory) return;
  const codec = entry.compressionMethod;
  if (codec >= 1 && codec <= METHOD_SQUASHED) return;
  if (codec === METHOD_DIRECTORY) return;
  const known = METHOD_NAMES.get(codec);
  const detail = known ? ` (${known})` : '';
  throw new UnsupportedArchiveMethodError(
    `ARC entry '${entry.name}' uses compression method ${codec}${detail}, which is not supported.`
  );
}

function listedEntryOf(entry: ArcEntry): ListedArchiveEntry {
  return {
    path: entry.name,
    isDirectory: entry.isDirectory,
    sizeBytes: entry.uncompressedSize,
    linkKind: null,
    isSpecial: false,
  };
}

function decodeEntry(buffer: Buffer, entry: ArcEntry, password: string | undefined): Buffer {
  assertDecodable(entry);
  const stored = buffer.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
  const data = password !== undefined && password.length > 0 ? xorDecrypt(stored, password) : stored;
  let output: Buffer;
  if (entry.compressionMethod === METHOD_OLD_STORED || entry.compressionMethod === METHOD_STORED) {
    if (data.length !== entry.uncompressedSize) {
      throw malformed(`'${entry.name}' stores ${data.length} bytes but declares ${entry.uncompressedSize}`);
    }
    output = Buffer.from(data);
  } else if (entry.compressionMethod === METHOD_PACKED) {
    output = decodeRle90(data, entry.uncompressedSize, entry.name);
  } else if (entry.compressionMethod === METHOD_SQUEEZED) {
    output = decodeSqueezed(data, entry.uncompressedSize, entry.name);
  } else if (entry.compressionMethod === METHOD_CRUNCHED) {
    output = decodeCrunch(data, entry.uncompressedSize, entry.name, false, false);
  } else if (entry.compressionMethod === METHOD_CRUNCHED_PACKED) {
    output = decodeCrunch(data, entry.uncompressedSize, entry.name, false, true);
  } else if (entry.compressionMethod === METHOD_CRUNCHED_PACKED_FAST) {
    output = decodeCrunch(data, entry.uncompressedSize, entry.name, true, true);
  } else if (entry.compressionMethod === METHOD_CRUNCHED_LZW) {
    if (data.length === 0 || data[0] !== 0x0c) throw malformed(`'${entry.name}' crunched LZW data lacks its 12-bit header`);
    const intermediate = decodeCompressLzw(
      data.subarray(1),
      entry.uncompressedSize,
      entry.uncompressedSize * 2 + 1024,
      entry.name,
      12
    );
    output = decodeRle90(intermediate, entry.uncompressedSize, entry.name);
  } else {
    output = decodeCompressLzw(data, entry.uncompressedSize, entry.uncompressedSize, entry.name, 13);
  }
  if (output.length !== entry.uncompressedSize) {
    throw malformed(`'${entry.name}' decodes to ${output.length} bytes but declares ${entry.uncompressedSize}`);
  }
  if (crc16Arc(output) !== entry.crc) {
    throw malformed(
      password !== undefined && password.length > 0
        ? `'${entry.name}' does not match its CRC-16 (wrong password or corrupt data)`
        : `'${entry.name}' does not match its CRC-16`
    );
  }
  return output;
}

function canonicalOutputName(entry: ArcEntry): string {
  const canonical = canonicalEntryPath(entry.name);
  if (canonical === null || canonical === '') {
    throw new UnsafeArchiveError('invalid-entry-name', 'Archive contains an entry with an empty name or one holding NUL or a line break.');
  }
  return canonical;
}

/** Decodes the selected regular files of an ARC archive, in archive order. */
export async function extractArcArchive(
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
  const archive = readArcArchive(buffer, limits);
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

  const selected: Array<{ entry: ArcEntry; filename: string }> = [];
  let declaredTotal = 0;
  for (let index = 0; index < archive.entries.length; index++) {
    const entry = archive.entries[index];
    const listed = listing[index];
    if (listed.isDirectory || entry.isDirectory) continue;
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
    files.push({ filename, buffer: decodeEntry(buffer, entry, options.password) });
  }
  return resolveArchiveEntryCollisions(files, options.collisionPolicy ?? 'rename');
}
