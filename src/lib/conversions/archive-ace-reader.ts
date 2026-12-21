/**
 * ACE archive reader: header parsing, multi-volume and password handling, and typed extraction on top of the ACE
 * decompression and Blowfish modules, written as a port of the BSD-2-Clause ACE archive reader whose licence notice
 * follows. The port adds the fail-closed checks, resource caps and typed errors of this repository; the header
 * layouts, volume linkage rules and CRC definitions follow the source.
 *
 * Redistribution and use in source and binary forms, with or without modification, are permitted provided that the
 * following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this list of conditions, and the following
 *    disclaimer.
 *
 * 2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions, and the
 *    following disclaimer in the documentation and/or other materials provided with the distribution.
 *
 * THIS SOFTWARE IS PROVIDED BY THE AUTHOR ``AS IS'' AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED
 * TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL
 * THE AUTHOR BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING,
 * BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
 * INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
 * (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
 * POSSIBILITY OF SUCH DAMAGE.
 *
 * Copyright (c) 2017-2026, Daniel Roethlisberger and contributors. All rights reserved.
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
import { matchArchiveGlob } from './archive-glob';
import { multiVolumeMessage } from './archive-refusal-reasons';
import { AceBlowfish } from './archive-ace-blowfish';
import {
  ACE_METHOD_BLOCKED,
  ACE_METHOD_LZ77,
  ACE_METHOD_STORED,
  AceDecompressor,
  decompressAceComment,
} from './archive-ace-codec';

/**
 * Reads an ACE (`.ace`) archive in process, failing closed. Each record starts with a 16-bit header CRC (the lower
 * half of ACE's inverted CRC-32) and a 16-bit body length, followed by the header type, flags and fields. A MAIN
 * header starts with `**ACE**` and may follow a self-extracting stub; FILE32/FILE64 headers carry the entry metadata
 * and are followed by their compressed bytes; recovery and unknown headers carry sizes this reader skips. Entry data
 * is stored (0), ACE 1.0 LZ77 (1) or ACE 2.0 blocked (2, adding DELTA, EXE, SOUND and PIC modes); encrypted entries
 * use ACE's Blowfish-CBC scheme. Solid archives share the LZ77 dictionary across entries, so selected entries are
 * decoded in archive order with their predecessors. Only a single volume can be uploaded: a volume number above zero
 * or a continuation flag is refused with a MissingVolumeError. Every entry's ACE CRC-32 and declared size must match
 * what it decodes to.
 */

const MAGIC = Buffer.from('**ACE**', 'latin1');
const SEARCH_WINDOW_BYTES = 524288;
const MAX_FILENAME_BYTES = 4096;
const HEADER_FIXED_BYTES = 4;
const HEADER_TYPE_AND_FLAGS_BYTES = 3;
const MAIN_FIXED_BYTES = 26;
const FILE_FIXED_BYTES = 20;
const FILE32_SIZE_BYTES = 8;
const FILE64_SIZE_BYTES = 16;
const RECOVERY_FIXED_BYTES = 15;
const RECOVERY64_FIXED_BYTES = 23;
const RECOVERY_TAIL_BYTES = 10;
const RECOVERY64B_TAIL_BYTES = 8;
const ATTR_DIRECTORY = 0x10;
const DIRECTORY_SUFFIX = /[\\/]$/;
const METHOD_NAMES = new Map<number, string>([
  [ACE_METHOD_STORED, 'stored'],
  [ACE_METHOD_LZ77, 'LZ77'],
  [ACE_METHOD_BLOCKED, 'blocked'],
]);

const TYPE_MAIN = 0;
const TYPE_FILE32 = 1;
const TYPE_RECOVERY32 = 2;
const TYPE_FILE64 = 3;
const TYPE_RECOVERY64A = 4;
const TYPE_RECOVERY64B = 5;

const FLAG_ADDSIZE = 1 << 0;
const FLAG_COMMENT = 1 << 1;
const FLAG_64BIT = 1 << 2;
const FLAG_NTSECURITY = 1 << 10;
const FLAG_MULTIVOLUME = 1 << 11;
const FLAG_ADVERT = 1 << 12;
const FLAG_CONTPREV = 1 << 12;
const FLAG_CONTNEXT = 1 << 13;
const FLAG_PASSWORD = 1 << 14;
const FLAG_SOLID = 1 << 15;

function malformed(detail: string): CorruptStreamError {
  return new CorruptStreamError(`Invalid ACE archive: ${detail}`);
}

/** ACE CRC-32 is the bitwise inverse of the standard CRC-32. */
function aceCrc32(data: Uint8Array): number {
  return (zlib.crc32(data) ^ 0xffffffff) >>> 0;
}

function aceCrc16(data: Uint8Array): number {
  return aceCrc32(data) & 0xffff;
}

export interface AceEntry {
  /** Decoded name as stored: UTF-8 when the bytes are valid UTF-8, else CP437. */
  name: string;
  attribute: number;
  dosDateTime: number;
  isEncrypted: boolean;
  isDirectory: boolean;
  method: number;
  quality: number;
  params: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  /** LZ77 dictionary size in bytes derived from the parameter nibble. */
  dictionarySize: number;
  /** Byte offset of the stored data in the archive buffer. */
  dataStart: number;
}

export interface AceArchive {
  entries: AceEntry[];
  isEncrypted: boolean;
  isSolid: boolean;
  volume: number;
}

interface MainHeader {
  flags: number;
  eversion: number;
  cversion: number;
  host: number;
  volume: number;
  datetime: number;
  comment: Buffer;
}

interface RawFileHeader {
  flags: number;
  compressedSize: number;
  uncompressedSize: number;
  dosDateTime: number;
  attribute: number;
  crc: number;
  method: number;
  quality: number;
  params: number;
  nameBytes: Buffer;
  comment: Buffer;
  dataStart: number;
}

interface HeaderRecord {
  type: number;
  flags: number;
  body: Buffer;
  dataStart: number;
}

interface ParseState {
  main: MainHeader | null;
  entries: AceEntry[];
  recoveryCount: number;
  hasContPrev: boolean;
  hasContNext: boolean;
}

function missingVolumeError(part: 'after' | 'before'): MissingVolumeError {
  const message = multiVolumeMessage([part === 'after' ? { splitAfter: true } : { splitBefore: true }]);
  return new MissingVolumeError('', message ?? 'Could not read the archive: a volume of the set is missing.');
}

function decodeAceName(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return iconv.decode(bytes, 'cp437');
  }
}

function readUint64(body: Buffer, at: number, what: string): number {
  const value = body.readBigUInt64LE(at);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw malformed(`${what} does not fit in the archive`);
  return Number(value);
}

function readHeaderRecord(buffer: Buffer, start: number): HeaderRecord {
  if (start + HEADER_FIXED_BYTES > buffer.length) throw malformed('truncated header');
  const expectedCrc = buffer.readUInt16LE(start);
  const size = buffer.readUInt16LE(start + 2);
  const bodyStart = start + HEADER_FIXED_BYTES;
  const bodyEnd = bodyStart + size;
  if (bodyEnd > buffer.length) throw malformed('truncated header');
  const body = buffer.subarray(bodyStart, bodyEnd);
  if (aceCrc16(body) !== expectedCrc) throw malformed('header CRC failed');
  if (body.length < HEADER_TYPE_AND_FLAGS_BYTES) throw malformed('truncated header');
  return {
    type: body[0],
    flags: body.readUInt16LE(1),
    body,
    dataStart: bodyEnd,
  };
}

function parseMainHeader(record: HeaderRecord, existing: MainHeader | null): MainHeader {
  if ((record.flags & FLAG_ADDSIZE) !== 0) throw malformed('main header has addsize > 0');
  if (existing !== null) throw malformed('multiple main headers');
  const { body, flags } = record;
  if (body.length < MAIN_FIXED_BYTES) throw malformed('truncated header');
  if (!body.subarray(3, 10).equals(MAGIC)) throw malformed('main header without magic');
  const eversion = body[10];
  const cversion = body[11];
  const host = body[12];
  const volume = body[13];
  const datetime = body.readUInt32LE(14);
  let at = MAIN_FIXED_BYTES;
  const advertSize = body[at];
  at += 1;
  if (advertSize > body.length - at) throw malformed('truncated header');
  at += advertSize;
  const hasAdvertFlag = (flags & FLAG_ADVERT) !== 0;
  if (hasAdvertFlag !== (advertSize > 0)) {
    throw malformed(hasAdvertFlag ? 'advert size is 0 but FLAG_ADVERT is set' : `advert size is ${advertSize} but FLAG_ADVERT is not set`);
  }
  let comment: Buffer = Buffer.alloc(0);
  if ((flags & FLAG_COMMENT) !== 0) {
    if (at + 2 > body.length) throw malformed('truncated header');
    const commentSize = body.readUInt16LE(at);
    at += 2;
    if (commentSize > body.length - at) throw malformed('truncated header');
    comment = decompressAceComment(body.subarray(at, at + commentSize));
  }
  return { flags, eversion, cversion, host, volume, datetime, comment };
}

function parseFileHeader(record: HeaderRecord): RawFileHeader {
  if ((record.flags & FLAG_ADDSIZE) === 0) throw malformed('file header with addsize == 0');
  const is64 = record.type === TYPE_FILE64;
  if ((record.flags & FLAG_64BIT) !== 0 && !is64) throw malformed('64 bit flag in 32 bit header');
  if ((record.flags & FLAG_64BIT) === 0 && is64) throw malformed('32 bit flag in 64 bit header');
  const { body } = record;
  let at = HEADER_TYPE_AND_FLAGS_BYTES;
  const sizeBytes = is64 ? FILE64_SIZE_BYTES : FILE32_SIZE_BYTES;
  if (at + sizeBytes > body.length) throw malformed('truncated header');
  let compressedSize: number;
  let uncompressedSize: number;
  if (is64) {
    compressedSize = readUint64(body, at, 'the packed size');
    uncompressedSize = readUint64(body, at + 8, 'the original size');
  } else {
    compressedSize = body.readUInt32LE(at);
    uncompressedSize = body.readUInt32LE(at + 4);
  }
  at += sizeBytes;
  if (at + FILE_FIXED_BYTES > body.length) throw malformed('truncated header');
  const dosDateTime = body.readUInt32LE(at);
  const attribute = body.readUInt32LE(at + 4);
  const crc = body.readUInt32LE(at + 8);
  const method = body[at + 12];
  const quality = body[at + 13];
  const params = body.readUInt16LE(at + 14);
  const filenameSize = body.readUInt16LE(at + 18);
  at += FILE_FIXED_BYTES;
  if (filenameSize === 0 || filenameSize > MAX_FILENAME_BYTES) throw malformed('invalid filename length');
  if (filenameSize > body.length - at) throw malformed('truncated header');
  const nameBytes = Buffer.from(body.subarray(at, at + filenameSize));
  at += filenameSize;
  let comment: Buffer = Buffer.alloc(0);
  if ((record.flags & FLAG_COMMENT) !== 0) {
    if (at + 2 > body.length) throw malformed('truncated header');
    const commentSize = body.readUInt16LE(at);
    at += 2;
    if (commentSize > body.length - at) throw malformed('truncated header');
    comment = decompressAceComment(body.subarray(at, at + commentSize));
  }
  if ((record.flags & FLAG_NTSECURITY) !== 0) {
    if (at + 2 > body.length) throw malformed('truncated header');
    const securitySize = body.readUInt16LE(at);
    at += 2;
    if (securitySize > body.length - at) throw malformed('truncated header');
  }
  return {
    flags: record.flags,
    compressedSize,
    uncompressedSize,
    dosDateTime,
    attribute,
    crc,
    method,
    quality,
    params,
    nameBytes,
    comment,
    dataStart: record.dataStart,
  };
}

function parseRecoveryHeader(record: HeaderRecord): number {
  if ((record.flags & FLAG_ADDSIZE) === 0) throw malformed('recovery header with addsize == 0');
  const is64 = record.type !== TYPE_RECOVERY32;
  if ((record.flags & FLAG_64BIT) !== 0 && !is64) throw malformed('64 bit flag in 32 bit header');
  if ((record.flags & FLAG_64BIT) === 0 && is64) throw malformed('32 bit flag in 64 bit header');
  const { body } = record;
  let at = HEADER_TYPE_AND_FLAGS_BYTES;
  const fixed = is64 ? RECOVERY64_FIXED_BYTES : RECOVERY_FIXED_BYTES;
  if (at + fixed > body.length) throw malformed('truncated header');
  const recoverySize = is64 ? readUint64(body, at, 'the recovery size') : body.readUInt32LE(at);
  at += fixed;
  const tail = record.type === TYPE_RECOVERY64B ? RECOVERY64B_TAIL_BYTES : RECOVERY_TAIL_BYTES;
  if (at + tail > body.length) throw malformed('truncated header');
  return recoverySize;
}

function parseUnknownExtraSize(record: HeaderRecord, bufferLength: number): number {
  const { body } = record;
  if ((record.flags & FLAG_ADDSIZE) === 0) return 0;
  const at = HEADER_TYPE_AND_FLAGS_BYTES;
  if ((record.flags & FLAG_64BIT) !== 0) {
    if (at + 8 > body.length) throw malformed('truncated header');
    const size = readUint64(body, at, 'the extra size');
    if (size > bufferLength - record.dataStart) throw malformed('extra data runs past the end of the archive');
    return size;
  }
  if (at + 4 > body.length) throw malformed('truncated header');
  const size = body.readUInt32LE(at);
  if (size > bufferLength - record.dataStart) throw malformed('extra data runs past the end of the archive');
  return size;
}

function entryOf(raw: RawFileHeader): AceEntry {
  const name = decodeAceName(raw.nameBytes);
  const bits = (raw.params & 0x0f) + 10;
  return {
    name,
    attribute: raw.attribute,
    dosDateTime: raw.dosDateTime,
    isEncrypted: (raw.flags & FLAG_PASSWORD) !== 0,
    isDirectory: (raw.attribute & ATTR_DIRECTORY) !== 0 || DIRECTORY_SUFFIX.test(name),
    method: raw.method,
    quality: raw.quality,
    params: raw.params,
    crc: raw.crc,
    compressedSize: raw.compressedSize,
    uncompressedSize: raw.uncompressedSize,
    dictionarySize: 2 ** bits,
    dataStart: raw.dataStart,
  };
}

function applyHeader(buffer: Buffer, record: HeaderRecord, state: ParseState, limits: Pick<ArchiveExtractionLimits, 'MAX_FILES'>): number {
  if (record.type === TYPE_MAIN) {
    state.main = parseMainHeader(record, state.main);
    return record.dataStart;
  }
  if (record.type === TYPE_FILE32 || record.type === TYPE_FILE64) {
    if (state.entries.length >= limits.MAX_FILES) {
      throw new DecompressionLimitError(`Archive bomb detected: file count exceeds limit of ${limits.MAX_FILES}`);
    }
    const raw = parseFileHeader(record);
    if (raw.compressedSize > buffer.length - record.dataStart) {
      throw malformed(`the data of '${decodeAceName(raw.nameBytes)}' runs past the end of the archive`);
    }
    state.entries.push(entryOf(raw));
    state.hasContPrev ||= (raw.flags & FLAG_CONTPREV) !== 0;
    state.hasContNext ||= (raw.flags & FLAG_CONTNEXT) !== 0;
    return record.dataStart + raw.compressedSize;
  }
  if (record.type === TYPE_RECOVERY32 || record.type === TYPE_RECOVERY64A || record.type === TYPE_RECOVERY64B) {
    const size = parseRecoveryHeader(record);
    if (size > buffer.length - record.dataStart) throw malformed('recovery data runs past the end of the archive');
    state.recoveryCount += 1;
    return record.dataStart + size;
  }
  const extra = parseUnknownExtraSize(record, buffer.length);
  return record.dataStart + extra;
}

function tryMainHeaderAt(buffer: Buffer, start: number): boolean {
  try {
    const record = readHeaderRecord(buffer, start);
    if (record.type !== TYPE_MAIN) return false;
    parseMainHeader(record, null);
    return true;
  } catch (error) {
    if (error instanceof CorruptStreamError) return false;
    throw error;
  }
}

function findMainHeaderOffset(buffer: Buffer): number | null {
  const window = buffer.length > SEARCH_WINDOW_BYTES ? buffer.subarray(0, SEARCH_WINDOW_BYTES) : buffer;
  let searchFrom = 0;
  while (searchFrom < window.length) {
    const magicAt = window.indexOf(MAGIC, searchFrom);
    if (magicAt < 0) return null;
    if (magicAt >= 7) {
      const start = magicAt - 7;
      if (tryMainHeaderAt(buffer, start)) return start;
    }
    searchFrom = magicAt + 1;
  }
  return null;
}

/** True when the buffer holds a MAIN header, at the start or after a self-extracting stub. */
export function isAceArchive(buffer: Buffer): boolean {
  return findMainHeaderOffset(buffer) !== null;
}

function assertSingleVolume(main: MainHeader, state: ParseState): void {
  if (main.volume > 0 || state.hasContPrev) throw missingVolumeError('before');
  if ((main.flags & FLAG_MULTIVOLUME) !== 0 || state.hasContNext) throw missingVolumeError('after');
}

/** Parses the archive structure and its file headers. Names and sizes are judged by the caller. */
export function readAceArchive(
  buffer: Buffer,
  limits: Pick<ArchiveExtractionLimits, 'MAX_FILES'> = { MAX_FILES: 50_000 }
): AceArchive {
  const start = findMainHeaderOffset(buffer);
  if (start === null) throw malformed('not an ACE archive');
  const state: ParseState = { main: null, entries: [], recoveryCount: 0, hasContPrev: false, hasContNext: false };
  let at = start;
  while (at < buffer.length) {
    const record = readHeaderRecord(buffer, at);
    at = applyHeader(buffer, record, state, limits);
  }
  if (state.main === null) throw malformed('no main header');
  assertSingleVolume(state.main, state);
  const isSolid = (state.main.flags & FLAG_SOLID) !== 0;
  const isEncrypted = state.entries.some((entry) => entry.isEncrypted);
  return { entries: state.entries, isEncrypted, isSolid, volume: state.main.volume };
}

function assertDecodable(entry: AceEntry): void {
  if (entry.method === ACE_METHOD_STORED || entry.method === ACE_METHOD_LZ77 || entry.method === ACE_METHOD_BLOCKED) return;
  const known = METHOD_NAMES.get(entry.method);
  throw new UnsupportedArchiveMethodError(
    `ACE entry '${entry.name}' uses compression method ${entry.method}${known ? ` (${known})` : ''}, which is not supported.`
  );
}

function listedEntryOf(entry: AceEntry): ListedArchiveEntry {
  return {
    path: entry.name,
    isDirectory: entry.isDirectory,
    sizeBytes: entry.uncompressedSize,
    linkKind: null,
    isSpecial: false,
  };
}

function passwordBuffer(password: string): Buffer {
  return Buffer.from(password, 'utf8');
}

function encryptedError(): InvalidArchivePasswordError {
  return new InvalidArchivePasswordError('Invalid password for encrypted ACE archive.');
}

function decryptEntryData(data: Buffer, password: string | undefined): Buffer {
  if (data.length % 8 !== 0) throw malformed('truncated ciphertext block');
  if (password === undefined) throw new ArchivePasswordRequiredError('ACE archive is password protected. A password is required to extract.');
  return new AceBlowfish(passwordBuffer(password)).decrypt(data);
}

function decompressEntry(
  decompressor: AceDecompressor,
  compressed: Buffer,
  entry: AceEntry,
  signal?: AbortSignal
): Buffer {
  try {
    const output = decompressor.decompress(entry.method, compressed, entry.uncompressedSize, entry.dictionarySize, signal);
    if (output.length !== entry.uncompressedSize) {
      throw malformed(`'${entry.name}' decodes to ${output.length} bytes but declares ${entry.uncompressedSize}`);
    }
    if (entry.uncompressedSize > 0 && aceCrc32(output) !== entry.crc) {
      throw malformed(`'${entry.name}' does not match its CRC-32`);
    }
    return output;
  } catch (error) {
    if (entry.isEncrypted && !signal?.aborted && error instanceof CorruptStreamError) throw encryptedError();
    throw error;
  }
}

function decodeEntry(
  buffer: Buffer,
  entry: AceEntry,
  password: string | undefined,
  signal: AbortSignal | undefined,
  decompressor: AceDecompressor
): Buffer {
  assertDecodable(entry);
  if (entry.uncompressedSize === 0) return Buffer.alloc(0);
  const stored = buffer.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
  const compressed = entry.isEncrypted ? decryptEntryData(stored, password) : stored;
  return decompressEntry(decompressor, compressed, entry, signal);
}

export interface AceReadOptions {
  limits: ArchiveExtractionLimits;
  password?: string;
  select?: (name: string) => boolean;
  collisionPolicy?: ArchiveCollisionPolicy;
}

function canonicalOutputName(entry: AceEntry): string {
  const canonical = canonicalEntryPath(entry.name);
  if (canonical === null || canonical === '') {
    throw new UnsafeArchiveError('invalid-entry-name', 'Archive contains an entry with an empty name or one holding NUL or a line break.');
  }
  return canonical;
}

function checkedListing(archive: AceArchive): ListedArchiveEntry[] {
  const listing = archive.entries.map((entry) => {
    const listed = listedEntryOf(entry);
    return listed.isDirectory ? listed : { ...listed, sizeBytes: 0 };
  });
  for (const listed of listing) assertSafeArchiveEntryName(listed.path);
  return listing;
}

function checkDeclaredBudget(total: number, archiveBytes: number, limits: ArchiveExtractionLimits): void {
  if (total > limits.MAX_UNCOMPRESSED_SIZE) {
    throw new DecompressionLimitError(
      `Archive bomb detected: uncompressed size exceeds limit of ${limits.MAX_UNCOMPRESSED_SIZE} bytes (${Math.round(limits.MAX_UNCOMPRESSED_SIZE / (1024 * 1024))}MB)`
    );
  }
  if (exceedsArchiveRatio(total, archiveBytes, limits.MAX_RATIO)) {
    throw new DecompressionLimitError(
      `Archive bomb detected: compression ratio (${(total / archiveBytes).toFixed(1)}:1) exceeds ${limits.MAX_RATIO}:1 limit`
    );
  }
}

function selectEntries(
  archive: AceArchive,
  listing: ListedArchiveEntry[],
  options: { entries?: string[]; limits: ArchiveExtractionLimits },
  archiveBytes: number
): Array<{ index: number; entry: AceEntry; filename: string }> {
  const selected: Array<{ index: number; entry: AceEntry; filename: string }> = [];
  let declaredTotal = 0;
  for (let index = 0; index < archive.entries.length; index++) {
    const entry = archive.entries[index];
    const listed = listing[index];
    if (listed.isDirectory) continue;
    const filename = canonicalOutputName(entry);
    if (options.entries && options.entries.length > 0 && !matchArchiveGlob(filename, options.entries)) continue;
    assertDecodable(entry);
    declaredTotal += entry.uncompressedSize;
    if (declaredTotal > options.limits.MAX_UNCOMPRESSED_SIZE) checkDeclaredBudget(declaredTotal, archiveBytes, options.limits);
    selected.push({ index, entry, filename });
  }
  if (exceedsArchiveRatio(declaredTotal, archiveBytes, options.limits.MAX_RATIO)) {
    checkDeclaredBudget(declaredTotal, archiveBytes, options.limits);
  }
  return selected;
}

function decodeSolidEntries(
  buffer: Buffer,
  archive: AceArchive,
  selected: ReadonlyArray<{ index: number; entry: AceEntry; filename: string }>,
  options: { password?: string; limits: ArchiveExtractionLimits; signal?: AbortSignal }
): { filename: string; buffer: Buffer }[] {
  const wanted = new Map(selected.map((item) => [item.index, item.filename]));
  const files: { filename: string; buffer: Buffer }[] = [];
  const decompressor = new AceDecompressor();
  let decodedTotal = 0;
  for (let index = 0; index < archive.entries.length; index++) {
    options.signal?.throwIfAborted();
    const entry = archive.entries[index];
    if (entry.isDirectory) continue;
    const filename = wanted.get(index);
    if (filename === undefined && entry.uncompressedSize === 0) continue;
    if (entry.uncompressedSize > options.limits.MAX_UNCOMPRESSED_SIZE - decodedTotal) {
      checkDeclaredBudget(decodedTotal + entry.uncompressedSize, buffer.length, options.limits);
    }
    if (filename !== undefined && entry.uncompressedSize === 0) {
      files.push({ filename, buffer: Buffer.alloc(0) });
      continue;
    }
    if (exceedsArchiveRatio(decodedTotal + entry.uncompressedSize, buffer.length, options.limits.MAX_RATIO)) {
      checkDeclaredBudget(decodedTotal + entry.uncompressedSize, buffer.length, options.limits);
    }
    const decoded = decodeEntry(buffer, entry, options.password, options.signal, decompressor);
    decodedTotal += decoded.length;
    if (filename !== undefined) files.push({ filename, buffer: decoded });
  }
  return files;
}

function decodeSelectedEntries(
  buffer: Buffer,
  selected: ReadonlyArray<{ entry: AceEntry; filename: string }>,
  options: { password?: string; signal?: AbortSignal }
): { filename: string; buffer: Buffer }[] {
  const files: { filename: string; buffer: Buffer }[] = [];
  for (const { entry, filename } of selected) {
    options.signal?.throwIfAborted();
    const data = decodeEntry(buffer, entry, options.password, options.signal, new AceDecompressor());
    files.push({ filename, buffer: data });
  }
  return files;
}

/** Decodes the selected regular files of an ACE archive, in archive order. */
export async function extractAceArchive(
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
  const archive = readAceArchive(buffer, limits);
  if (archive.isEncrypted && !options.password) {
    throw new ArchivePasswordRequiredError('ACE archive is password protected. A password is required to extract.');
  }
  const listing = checkedListing(archive);
  assertSafeArchiveListing(
    listing,
    buffer.length,
    { ...limits, MAX_UNCOMPRESSED_SIZE: Number.MAX_SAFE_INTEGER, MAX_RATIO: Number.POSITIVE_INFINITY },
    { skipLinks: true }
  );
  options.onSkippedLinks?.([]);
  const selected = selectEntries(archive, listing, { entries: options.entries, limits }, buffer.length);
  const files = archive.isSolid
    ? decodeSolidEntries(buffer, archive, selected, { password: options.password, limits, signal: options.signal })
    : decodeSelectedEntries(buffer, selected, { password: options.password, signal: options.signal });
  return resolveArchiveEntryCollisions(files, options.collisionPolicy ?? 'rename');
}
