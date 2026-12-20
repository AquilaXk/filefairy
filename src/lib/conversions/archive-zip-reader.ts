import path from 'node:path';
import zlib from 'node:zlib';
import {
  ArchivePasswordRequiredError,
  CorruptStreamError,
  DecompressionLimitError,
  UnsupportedArchiveMethodError,
} from '../types';
import { validateEntryPath } from './archive-entry-path';
import {
  exceedsArchiveRatio,
  assertSafeArchiveEntryName,
  assertSafeArchiveListing,
  UnsafeArchiveError,
  type ArchiveExtractionLimits,
  type ListedArchiveEntry,
} from './archive-extraction-safety';

/**
 * Reads a ZIP archive from its central directory (PKWARE APPNOTE 6.3.x) and fails closed. The central directory is
 * the one authority for names, sizes, methods and offsets; every local file header is then checked against it and
 * the entries' byte ranges are checked against each other, because the known ZIP attacks all rely on two readers
 * trusting different records:
 *
 *  - a name, method, flag or size that differs between the local header and the central directory;
 *  - several central records that share bytes (the "non-recursive" bomb), or data that runs into the next header;
 *  - a second end-of-central-directory record hidden in the comment, which makes two readers list different files;
 *  - ZIP64 fields that are saturated without an extra field, or that point outside the archive;
 *  - sizes that the data does not have (checked while inflating, with the output capped at the declared size).
 *
 * Names are validated, never repaired: a name that leaves the extraction root throws. Duplicate names are kept, each
 * with its own bytes, for the caller's collision policy. Symbolic links are refused or, on request, reported and
 * left out. Only stored (0) and deflated (8) entries are decoded; any other method is a 422, and an encrypted entry
 * asks for a password.
 */

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const ZIP64_END_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const DIGITAL_SIGNATURE_RECORD = 0x05054b50;
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;
const ZIP64_END_FIXED_BYTES = 56;
const ZIP64_LOCATOR_BYTES = 20;
const MAX_END_COMMENT_BYTES = 0xffff;
const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_UTF8 = 0x0800;
const FLAG_CENTRAL_ENCRYPTED = 0x2000;
/** Flag bits that change how the data is read; the local and central copies must agree on them. */
const FLAGS_THAT_MUST_AGREE = FLAG_ENCRYPTED | FLAG_DESCRIPTOR | FLAG_STRONG_ENCRYPTION | FLAG_UTF8;
const ENCRYPTION_FLAGS = FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION | FLAG_CENTRAL_ENCRYPTED;

const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const METHOD_AES = 99;

const EXTRA_ZIP64 = 0x0001;
const EXTRA_UNICODE_PATH = 0x7075;
const EXTRA_EXTENDED_TIMESTAMP = 0x5455;
const EXTENDED_TIMESTAMP_MTIME_FLAG = 0x01;
const EXTRA_HEADER_BYTES = 4;
const ZIP64_FIELD_BYTES = 8;

const UNIX_MODE_SHIFT = 16;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFDIR = 0o040000;
const DOS_DIRECTORY_ATTRIBUTE = 0x10;
const DIRECTORY_SUFFIX = '/';

const METHOD_NAMES = new Map<number, string>([
  [1, 'shrink'], [6, 'implode'], [9, 'deflate64'], [12, 'bzip2'], [14, 'LZMA'], [93, 'Zstandard'], [95, 'XZ'], [98, 'PPMd'],
]);

export interface ZipDirectoryEntry {
  /** Name bytes exactly as stored in the central directory. */
  rawName: Buffer;
  /** The name as text: UTF-8, or the Info-ZIP Unicode path field when it matches the stored name. */
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  /** Offset of the local file header in the buffer (the central directory's offset shifted by any prefix). */
  localOffset: number;
  externalAttributes: number;
  /** "Version made by": the creating system in the high byte decides whether `externalAttributes` holds a Unix mode. */
  madeBy: number;
  /** Modification time as MS-DOS date and time, local time with two-second resolution; 0 when the record has none. */
  dosDateTime: number;
  /** Modification time of the Info-ZIP extended timestamp field (seconds since the epoch), when the record has one. */
  unixMtime?: number;
  isEncrypted: boolean;
}

export interface ZipDirectory {
  entries: ZipDirectoryEntry[];
  /** Offset of the first byte of the central directory; no entry's bytes may reach it. */
  directoryStart: number;
}

function malformed(detail: string): CorruptStreamError {
  return new CorruptStreamError(`Invalid ZIP archive: ${detail}`);
}

function toSafeNumber(value: bigint, what: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw malformed(`${what} does not fit in the archive`);
  return Number(value);
}

/** A declared size past what a JavaScript number holds is far over any cap; it is kept as the largest safe integer so the cap check, not the parse, answers it. */
function clampedSize(value: bigint): number {
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
}

interface EndRecord {
  position: number;
  entryCount: number;
  directorySize: number;
  directoryOffset: number;
  usesZip64: boolean;
  /** Where the central directory must end: at the ZIP64 end record when there is one, else at the end record. */
  directoryEnd: number;
}

const END_SIGNATURE_BYTES = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

interface EndCandidate {
  position: number;
  /** First byte after the record and its comment. */
  end: number;
}

/**
 * Whether an end record could belong to a real archive: a ZIP64 locator precedes it, or the directory it describes
 * starts with a central directory record right before it (or is empty). Four bytes of compressed data that happen to
 * spell the signature fail this.
 */
function isPlausibleEndRecord(buf: Buffer, position: number): boolean {
  if (position >= ZIP64_LOCATOR_BYTES && buf.readUInt32LE(position - ZIP64_LOCATOR_BYTES) === ZIP64_LOCATOR_SIGNATURE) return true;
  const entries = buf.readUInt16LE(position + 10);
  const size = buf.readUInt32LE(position + 12);
  if (size === 0) return entries === 0;
  return entries > 0 && size <= position && buf.readUInt32LE(position - size) === CENTRAL_SIGNATURE;
}

/**
 * The one end-of-central-directory record of the archive. Readers disagree about which signature to trust when a
 * second archive sits in the first one's comment (`unzip` and Python take the last, 7-Zip the one the file ends
 * with), so an archive where a plausible end record lies inside another plausible end record's comment is refused,
 * whether or not the inner one ends the file. A plausible record before the directory it belongs to (a stored ZIP
 * inside an entry) is data and does not count.
 */
function findEndRecord(buf: Buffer): number {
  const windowStart = Math.max(0, buf.length - END_RECORD_BYTES - MAX_END_COMMENT_BYTES);
  const candidates: EndCandidate[] = [];
  let at = buf.lastIndexOf(END_SIGNATURE_BYTES, buf.length - END_RECORD_BYTES);
  while (at >= windowStart) {
    const end = at + END_RECORD_BYTES + buf.readUInt16LE(at + 20);
    if (end <= buf.length) candidates.push({ position: at, end });
    if (at === 0) break;
    at = buf.lastIndexOf(END_SIGNATURE_BYTES, at - 1);
  }
  if (candidates.length === 0) throw malformed('end of central directory record not found');
  candidates.reverse();
  const plausible = candidates.filter((candidate) => isPlausibleEndRecord(buf, candidate.position));
  const pool = plausible.length > 0 ? plausible : candidates;
  let reach = -1;
  for (const candidate of pool) {
    if (candidate.position < reach) throw malformed('more than one end of central directory record; the archive is ambiguous');
    reach = Math.max(reach, candidate.end);
  }
  const ending = pool.filter((candidate) => candidate.end === buf.length);
  return (ending.length > 0 ? ending[ending.length - 1] : pool[pool.length - 1]).position;
}

interface Zip64EndInfo {
  entryCount: number;
  directorySize: number;
  directoryOffset: number;
  directoryEnd: number;
  zip64Disks: number;
}

function readZip64EndRecord(
  buf: Buffer,
  locatorAt: number,
  entryCount: number,
  directorySize: number,
  directoryOffset: number
): Zip64EndInfo {
  const recordOffset = toSafeNumber(buf.readBigUInt64LE(locatorAt + 8), 'the ZIP64 end record offset');
  const totalDisks = buf.readUInt32LE(locatorAt + 16);
  if (buf.readUInt32LE(locatorAt + 4) !== 0 || totalDisks > 1) {
    throw new UnsupportedArchiveMethodError('Multi-disk ZIP archives are not supported.');
  }
  // The record sits right before its locator; an archive with a prefix shifts the recorded offset by the prefix size.
  let recordAt = -1;
  for (const candidate of [recordOffset, locatorAt - ZIP64_END_FIXED_BYTES]) {
    if (candidate < 0 || candidate + ZIP64_END_FIXED_BYTES > locatorAt) continue;
    if (buf.readUInt32LE(candidate) !== ZIP64_END_SIGNATURE) continue;
    const recordSize = toSafeNumber(buf.readBigUInt64LE(candidate + 4), 'the ZIP64 end record size');
    if (candidate + 12 + recordSize === locatorAt) {
      recordAt = candidate;
      break;
    }
  }
  if (recordAt < 0) throw malformed('the ZIP64 end record is missing or does not end at its locator');
  const zip64Disks = buf.readUInt32LE(recordAt + 16) | buf.readUInt32LE(recordAt + 20);
  const zip64Count = toSafeNumber(buf.readBigUInt64LE(recordAt + 32), 'the entry count');
  const zip64OnDisk = toSafeNumber(buf.readBigUInt64LE(recordAt + 24), 'the entry count');
  const zip64Size = toSafeNumber(buf.readBigUInt64LE(recordAt + 40), 'the central directory size');
  const zip64Offset = toSafeNumber(buf.readBigUInt64LE(recordAt + 48), 'the central directory offset');
  if (zip64OnDisk !== zip64Count) throw new UnsupportedArchiveMethodError('Multi-disk ZIP archives are not supported.');
  // A field the end record does not saturate must say the same as the ZIP64 record.
  if (entryCount !== MAX_U16 && entryCount !== zip64Count) throw malformed('the end records disagree on the entry count');
  if (directorySize !== MAX_U32 && directorySize !== zip64Size) throw malformed('the end records disagree on the central directory size');
  if (directoryOffset !== MAX_U32 && directoryOffset !== zip64Offset) throw malformed('the end records disagree on the central directory offset');
  return {
    entryCount: zip64Count,
    directorySize: zip64Size,
    directoryOffset: zip64Offset,
    directoryEnd: recordAt,
    zip64Disks,
  };
}

function readEndRecord(buf: Buffer): EndRecord {
  if (buf.length < END_RECORD_BYTES) throw malformed('the file is too small to be a ZIP archive');
  const position = findEndRecord(buf);
  const disk = buf.readUInt16LE(position + 4);
  const directoryDisk = buf.readUInt16LE(position + 6);
  let entryCount = buf.readUInt16LE(position + 10);
  const entriesOnDisk = buf.readUInt16LE(position + 8);
  let directorySize = buf.readUInt32LE(position + 12);
  let directoryOffset = buf.readUInt32LE(position + 16);
  const saturated = entryCount === MAX_U16 || entriesOnDisk === MAX_U16 || directorySize === MAX_U32 || directoryOffset === MAX_U32 || disk === MAX_U16 || directoryDisk === MAX_U16;
  let directoryEnd = position;

  const locatorAt = position - ZIP64_LOCATOR_BYTES;
  const hasLocator = locatorAt >= 0 && buf.readUInt32LE(locatorAt) === ZIP64_LOCATOR_SIGNATURE;
  if (saturated && !hasLocator) throw malformed('the end record is saturated but no ZIP64 end record locator precedes it');
  let zip64Disks = 0;
  if (hasLocator) {
    const zip64 = readZip64EndRecord(buf, locatorAt, entryCount, directorySize, directoryOffset);
    entryCount = zip64.entryCount;
    directorySize = zip64.directorySize;
    directoryOffset = zip64.directoryOffset;
    directoryEnd = zip64.directoryEnd;
    zip64Disks = zip64.zip64Disks;
  } else if (entryCount !== entriesOnDisk) {
    throw new UnsupportedArchiveMethodError('Multi-disk ZIP archives are not supported.');
  }
  if (!hasLocator && (disk | directoryDisk) !== 0) throw new UnsupportedArchiveMethodError('Multi-disk ZIP archives are not supported.');
  if (hasLocator && (zip64Disks !== 0 || (disk !== 0 && disk !== MAX_U16) || (directoryDisk !== 0 && directoryDisk !== MAX_U16))) {
    throw new UnsupportedArchiveMethodError('Multi-disk ZIP archives are not supported.');
  }
  return { position, entryCount, directorySize, directoryOffset, usesZip64: hasLocator, directoryEnd };
}

interface ExtraField {
  id: number;
  start: number;
  end: number;
}

/** The extra fields of `buf[start, end)`, or null when the chain does not parse (a field overruns the block). */
function parseExtraFields(buf: Buffer, start: number, end: number): ExtraField[] | null {
  const fields: ExtraField[] = [];
  let pos = start;
  while (pos < end) {
    if (pos + EXTRA_HEADER_BYTES > end) return null;
    const size = buf.readUInt16LE(pos + 2);
    const bodyStart = pos + EXTRA_HEADER_BYTES;
    if (bodyStart + size > end) return null;
    fields.push({ id: buf.readUInt16LE(pos), start: bodyStart, end: bodyStart + size });
    pos = bodyStart + size;
  }
  return fields;
}

function zip64Field(fields: ExtraField[] | null, what: string): ExtraField {
  const matches = (fields ?? []).filter((field) => field.id === EXTRA_ZIP64);
  if (matches.length !== 1) throw malformed(`${what} is saturated but the ZIP64 extra field is ${matches.length === 0 ? 'missing' : 'repeated'}`);
  return matches[0];
}

/** The Info-ZIP Unicode path (0x7075) when its checksum matches the stored name bytes, else null. */
function unicodePathOf(buf: Buffer, fields: ExtraField[] | null, rawName: Buffer): string | null {
  const field = (fields ?? []).find((candidate) => candidate.id === EXTRA_UNICODE_PATH);
  if (!field || field.end - field.start < 5 || buf[field.start] !== 1) return null;
  if (buf.readUInt32LE(field.start + 1) !== zlib.crc32(rawName)) return null;
  return buf.toString('utf8', field.start + 5, field.end);
}

/** The modification time (seconds) of the extended timestamp field (0x5455) when it carries one. */
function extendedMtimeOf(buf: Buffer, fields: ExtraField[] | null): number | undefined {
  const field = (fields ?? []).find((candidate) => candidate.id === EXTRA_EXTENDED_TIMESTAMP);
  if (!field || field.end - field.start < 5 || (buf[field.start] & EXTENDED_TIMESTAMP_MTIME_FLAG) === 0) return undefined;
  return buf.readUInt32LE(field.start + 1);
}

function parseCentralEntry(buf: Buffer, at: number, directoryEnd: number): { entry: ZipDirectoryEntry; next: number; storedOffset: number } {
  if (at + CENTRAL_HEADER_BYTES > directoryEnd || buf.readUInt32LE(at) !== CENTRAL_SIGNATURE) {
    throw malformed('a central directory record is missing or damaged');
  }
  const madeBy = buf.readUInt16LE(at + 4);
  const flags = buf.readUInt16LE(at + 8);
  const method = buf.readUInt16LE(at + 10);
  const dosDateTime = ((buf.readUInt16LE(at + 14) << 16) | buf.readUInt16LE(at + 12)) >>> 0;
  const crc = buf.readUInt32LE(at + 16);
  let compressedSize = buf.readUInt32LE(at + 20);
  let uncompressedSize = buf.readUInt32LE(at + 24);
  const nameLength = buf.readUInt16LE(at + 28);
  const extraLength = buf.readUInt16LE(at + 30);
  const commentLength = buf.readUInt16LE(at + 32);
  let diskStart = buf.readUInt16LE(at + 34);
  const externalAttributes = buf.readUInt32LE(at + 38);
  let storedOffset = buf.readUInt32LE(at + 42);
  const nameStart = at + CENTRAL_HEADER_BYTES;
  const extraStart = nameStart + nameLength;
  const next = extraStart + extraLength + commentLength;
  if (next > directoryEnd) throw malformed('a central directory record runs past the directory');

  const fields = parseExtraFields(buf, extraStart, extraStart + extraLength);
  const needsZip64 = uncompressedSize === MAX_U32 || compressedSize === MAX_U32 || storedOffset === MAX_U32 || diskStart === MAX_U16;
  if (needsZip64) {
    const field = zip64Field(fields, 'a size or offset');
    let cursor = field.start;
    const take = (what: string): bigint => {
      if (cursor + ZIP64_FIELD_BYTES > field.end) throw malformed(`the ZIP64 extra field is too short for the ${what}`);
      const value = buf.readBigUInt64LE(cursor);
      cursor += ZIP64_FIELD_BYTES;
      return value;
    };
    if (uncompressedSize === MAX_U32) {
      const big = take('uncompressed size');
      uncompressedSize = clampedSize(big);
    }
    if (compressedSize === MAX_U32) compressedSize = toSafeNumber(take('compressed size'), 'the compressed size');
    if (storedOffset === MAX_U32) storedOffset = toSafeNumber(take('local header offset'), 'the local header offset');
    if (diskStart === MAX_U16) diskStart = Number(take('disk number') & 0xffffffffn);
  }
  if (diskStart !== 0) throw new UnsupportedArchiveMethodError('Multi-disk ZIP archives are not supported.');

  const rawName = Buffer.from(buf.subarray(nameStart, extraStart));
  let name = buf.toString('utf8', nameStart, extraStart);
  if ((flags & FLAG_UTF8) === 0) name = unicodePathOf(buf, fields, rawName) ?? name;
  const entry: ZipDirectoryEntry = {
    rawName,
    name,
    flags,
    method,
    crc,
    compressedSize,
    uncompressedSize,
    localOffset: storedOffset,
    externalAttributes,
    madeBy,
    dosDateTime,
    unixMtime: extendedMtimeOf(buf, fields),
    isEncrypted: (flags & ENCRYPTION_FLAGS) !== 0 || method === METHOD_AES,
  };
  return { entry, next, storedOffset };
}

/**
 * The number of entries the end records of a ZIP file declare, read from the end records alone (ZIP64 included), so that a caller can
 * refuse a file before any reader builds an object for each entry.
 * @throws UnsafeArchiveError or UnsupportedArchiveMethodError when the end records are missing, ambiguous or inconsistent.
 */
export function readZipEntryCount(buf: Buffer): number {
  return readEndRecord(buf).entryCount;
}

/** Parses the end records and the central directory. Structure only: names and sizes are judged by the caller. */
export function readZipDirectory(buf: Buffer, limits: Pick<ArchiveExtractionLimits, 'MAX_FILES'>): ZipDirectory {
  const end = readEndRecord(buf);
  if (end.entryCount > limits.MAX_FILES) {
    throw new DecompressionLimitError(`Archive bomb detected: file count (${end.entryCount}) exceeds limit of ${limits.MAX_FILES}`);
  }
  if (end.directorySize > end.directoryEnd || end.entryCount * CENTRAL_HEADER_BYTES > end.directorySize) {
    throw malformed('the central directory does not fit the archive');
  }
  // The directory ends where the end records begin, so a prefix (a self-extractor stub) shows as a positive shift.
  const directoryStart = end.directoryEnd - end.directorySize;
  const shift = directoryStart - end.directoryOffset;
  if (shift < 0) throw malformed('the central directory offset lies beyond the directory');

  const entries: ZipDirectoryEntry[] = [];
  let at = directoryStart;
  for (let index = 0; index < end.entryCount; index++) {
    const parsed = parseCentralEntry(buf, at, end.directoryEnd);
    parsed.entry.localOffset = parsed.storedOffset + shift;
    entries.push(parsed.entry);
    at = parsed.next;
  }
  const rest = end.directoryEnd - at;
  if (rest !== 0 && (rest < 4 || buf.readUInt32LE(at) !== DIGITAL_SIGNATURE_RECORD)) {
    throw malformed('the central directory holds more data than the end record counts');
  }
  return { entries, directoryStart };
}

interface EntryData {
  start: number;
  end: number;
}

/** Checks the entry's local header against its central record and returns the byte range of its data. */
function locateEntryData(buf: Buffer, entry: ZipDirectoryEntry, directoryStart: number): EntryData & { headerStart: number } {
  const at = entry.localOffset;
  if (at + LOCAL_HEADER_BYTES > directoryStart || buf.readUInt32LE(at) !== LOCAL_SIGNATURE) {
    throw malformed(`the local header of '${entry.name}' is missing where the central directory places it`);
  }
  const flags = buf.readUInt16LE(at + 6);
  const method = buf.readUInt16LE(at + 8);
  const nameLength = buf.readUInt16LE(at + 26);
  const extraLength = buf.readUInt16LE(at + 28);
  const nameStart = at + LOCAL_HEADER_BYTES;
  const dataStart = nameStart + nameLength + extraLength;
  if (dataStart > directoryStart) throw malformed(`the local header of '${entry.name}' runs into the central directory`);
  if (nameLength !== entry.rawName.length || !buf.subarray(nameStart, nameStart + nameLength).equals(entry.rawName)) {
    throw malformed(`the local header of '${entry.name}' names a different file than the central directory`);
  }
  if (method !== entry.method) throw malformed(`the local header of '${entry.name}' uses a different compression method than the central directory`);
  if (((flags ^ entry.flags) & FLAGS_THAT_MUST_AGREE) !== 0) {
    throw malformed(`the local header of '${entry.name}' sets different flags than the central directory`);
  }
  if ((entry.flags & FLAG_DESCRIPTOR) === 0) {
    let localCompressed = buf.readUInt32LE(at + 18);
    let localUncompressed = buf.readUInt32LE(at + 22);
    if (localCompressed === MAX_U32 || localUncompressed === MAX_U32) {
      const fields = parseExtraFields(buf, nameStart + nameLength, dataStart);
      const field = zip64Field(fields, 'a local header size');
      let cursor = field.start;
      if (localUncompressed === MAX_U32 && cursor + ZIP64_FIELD_BYTES <= field.end) {
        localUncompressed = clampedSize(buf.readBigUInt64LE(cursor));
        cursor += ZIP64_FIELD_BYTES;
      }
      if (localCompressed === MAX_U32 && cursor + ZIP64_FIELD_BYTES <= field.end) {
        localCompressed = toSafeNumber(buf.readBigUInt64LE(cursor), 'the compressed size');
      }
    }
    if (buf.readUInt32LE(at + 14) !== entry.crc || localCompressed !== entry.compressedSize || localUncompressed !== entry.uncompressedSize) {
      throw malformed(`the local header of '${entry.name}' records a different checksum or size than the central directory`);
    }
  }
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > directoryStart) throw malformed(`the data of '${entry.name}' runs past the end of the archive's entries`);
  return { headerStart: at, start: dataStart, end: dataEnd };
}

/** Rejects ranges that share bytes, which is how one small payload is made to expand many times. */
function assertNoOverlap(ranges: Array<{ headerStart: number; end: number }>): void {
  const sorted = [...ranges].sort((a, b) => a.headerStart - b.headerStart);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].headerStart < sorted[i - 1].end) {
      throw malformed('entries overlap each other; the archive reuses bytes for more than one entry');
    }
  }
}

function listedEntryOf(entry: ZipDirectoryEntry): ListedArchiveEntry {
  const mode = (entry.externalAttributes >>> UNIX_MODE_SHIFT) & S_IFMT;
  const markedDirectory = (entry.externalAttributes & DOS_DIRECTORY_ATTRIBUTE) !== 0 || mode === S_IFDIR;
  return {
    path: entry.name,
    isDirectory: entry.name.endsWith(DIRECTORY_SUFFIX) || markedDirectory,
    sizeBytes: entry.uncompressedSize,
    linkKind: mode === S_IFLNK ? 'symlink' : null,
    // ZIP stores file data for every entry; a pipe or device mode bit (zip(1) records one for stdin) does not change what the entry is.
    isSpecial: false,
  };
}

/** Separator and dot normalisation of an accepted name: `\` becomes `/`, empty and `.` segments go. */
export function canonicalName(name: string): string {
  const kept: string[] = [];
  for (const segment of name.split(/[\\/]/)) {
    if (segment !== '' && segment !== '.') kept.push(segment);
  }
  return kept.join('/');
}

/** The largest output buffer a decode is asked to allocate in one piece, whatever size the record claims. */
const INFLATE_CHUNK_MAX_BYTES = 16 * 1024 * 1024;
const INFLATE_CHUNK_MIN_BYTES = 64 * 1024;

/**
 * Size of the buffer a decode is given: the length the container states for its output, so that output comes back as one
 * piece and not as 16 KiB chunks joined at the end (1.0 ms instead of 2.8 ms for 0.9 MB). The statement is untrusted, so
 * it only sizes a buffer; the output bound is `maxOutputLength`.
 */
export function inflateChunkHint(statedBytes: number): number {
  return Math.min(Math.max(statedBytes + 1, INFLATE_CHUNK_MIN_BYTES), INFLATE_CHUNK_MAX_BYTES);
}

async function inflateLargeDeflate(data: Buffer, entry: ZipDirectoryEntry, cap: number): Promise<Buffer> {
  const target = Buffer.allocUnsafe(entry.uncompressedSize);
  let written = 0;
  return new Promise<Buffer>((resolve, reject) => {
    const inflater = zlib.createInflateRaw({ maxOutputLength: cap, chunkSize: INFLATE_CHUNK_MAX_BYTES });
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      reject(err);
    };
    inflater.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (written + chunk.length > entry.uncompressedSize) {
        fail(malformed(`'${entry.name}' decodes to more than the ${entry.uncompressedSize} bytes it declares`));
        return;
      }
      chunk.copy(target, written);
      written += chunk.length;
    });
    inflater.on('error', (error: Error) => {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
        fail(malformed(`'${entry.name}' decodes to more than the ${entry.uncompressedSize} bytes it declares`));
      } else {
        fail(malformed(`'${entry.name}' is not a valid deflate stream: ${error.message}`));
      }
    });
    inflater.on('end', () => {
      if (settled) return;
      if (written !== entry.uncompressedSize) {
        fail(malformed(`'${entry.name}' decodes to ${written} bytes but declares ${entry.uncompressedSize}`));
        return;
      }
      settled = true;
      resolve(target);
    });
    inflater.end(data);
  });
}

async function inflateEntry(data: Buffer, entry: ZipDirectoryEntry): Promise<Buffer> {
  if (entry.method === METHOD_STORED) {
    if (data.length !== entry.uncompressedSize) {
      throw malformed(`'${entry.name}' is stored but its compressed size ${data.length} differs from its uncompressed size ${entry.uncompressedSize}`);
    }
    return Buffer.from(data);
  }
  const cap = Math.max(entry.uncompressedSize, 1);
  if (entry.uncompressedSize > INFLATE_CHUNK_MAX_BYTES) {
    return inflateLargeDeflate(data, entry, cap);
  }
  const output = await new Promise<Buffer>((resolve, reject) => {
    zlib.inflateRaw(data, { maxOutputLength: cap, chunkSize: inflateChunkHint(entry.uncompressedSize) }, (error, result) => {
      if (!error) {
        resolve(result);
        return;
      }
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
        reject(malformed(`'${entry.name}' decodes to more than the ${entry.uncompressedSize} bytes it declares`));
        return;
      }
      reject(malformed(`'${entry.name}' is not a valid deflate stream: ${error.message}`));
    });
  });
  if (output.length !== entry.uncompressedSize) {
    throw malformed(`'${entry.name}' decodes to ${output.length} bytes but declares ${entry.uncompressedSize}`);
  }
  return output;
}

function assertDecodable(entry: ZipDirectoryEntry): void {
  if (entry.method === METHOD_STORED || entry.method === METHOD_DEFLATE) return;
  const known = METHOD_NAMES.get(entry.method);
  throw new UnsupportedArchiveMethodError(
    `ZIP entry '${entry.name}' uses compression method ${entry.method}${known ? ` (${known})` : ''}, which is not supported.`
  );
}

export interface ZipReadOptions {
  limits: ArchiveExtractionLimits;
  /** Which entries to return, by name; the rest are still checked but never inflated. */
  select?: (name: string) => boolean;
  /** Leave link entries out and report them through `onSkippedLinks` instead of refusing the archive. */
  skipLinks?: boolean;
  onSkippedLinks?: (names: string[]) => void;
}

export function zipDirectoryHasEncryptedEntry(directory: ZipDirectory): boolean {
  return directory.entries.some((entry) => entry.isEncrypted);
}

/** One entry of a ZIP archive as read: its place in the tree, its bytes, and the mode and time the creator recorded. */
export interface ZipArchiveEntry {
  /** Canonical path: separators unified, empty and `.` segments dropped, no trailing slash. */
  filename: string;
  isDirectory: boolean;
  /** The entry's bytes; empty for a directory. */
  buffer: Buffer;
  /** Permission bits (rwx) when a Unix system created the entry, else undefined. */
  mode?: number;
  /** Modification time in milliseconds since the epoch, when the record has a valid one. */
  mtimeMs?: number;
}

const HOST_UNIX = 3;
const HOST_OSX = 19;
const HOST_SHIFT = 8;
const PERMISSION_MASK = 0o777;
const DOS_DAY_MASK = 0x1f;
const DOS_MONTH_MASK = 0x0f;
const DOS_MONTH_SHIFT = 5;
const DOS_YEAR_SHIFT = 9;
const DOS_YEAR_BASE = 1980;
const DOS_TIME_BITS = 16;
const DOS_SECOND_MASK = 0x1f;
const DOS_MINUTE_MASK = 0x3f;
const DOS_MINUTE_SHIFT = 5;
const DOS_HOUR_SHIFT = 11;
const MILLISECONDS_PER_SECOND = 1000;

/** The rwx bits a Unix-made entry records, or undefined for an entry made elsewhere or one without a mode. */
function unixPermissionsOf(entry: ZipDirectoryEntry): number | undefined {
  const host = entry.madeBy >>> HOST_SHIFT;
  if (host !== HOST_UNIX && host !== HOST_OSX) return undefined;
  const mode = entry.externalAttributes >>> UNIX_MODE_SHIFT;
  return (mode & S_IFMT) === 0 ? undefined : mode & PERMISSION_MASK;
}

/** Local time of an MS-DOS date and time (how 7-Zip and Info-ZIP read it), or undefined when the date is not a calendar date. */
export function dosDateTimeMs(dosDateTime: number): number | undefined {
  const date = dosDateTime >>> DOS_TIME_BITS;
  const time = dosDateTime & 0xffff;
  const month = (date >>> DOS_MONTH_SHIFT) & DOS_MONTH_MASK;
  const day = date & DOS_DAY_MASK;
  if (month < 1 || month > 12 || day < 1) return undefined;
  const year = DOS_YEAR_BASE + (date >>> DOS_YEAR_SHIFT);
  const moment = new Date(year, month - 1, day, time >>> DOS_HOUR_SHIFT, (time >>> DOS_MINUTE_SHIFT) & DOS_MINUTE_MASK, (time & DOS_SECOND_MASK) * 2);
  return Number.isNaN(moment.getTime()) ? undefined : moment.getTime();
}

function modifiedMsOf(entry: ZipDirectoryEntry): number | undefined {
  if (entry.unixMtime !== undefined) return entry.unixMtime * MILLISECONDS_PER_SECOND;
  return dosDateTimeMs(entry.dosDateTime);
}

/** Pre-validated ZIP central directory listing and non-overlapping local entry ranges. */
export interface ValidatedZipArchive {
  listing: ListedArchiveEntry[];
  ranges: Array<EntryData & { headerStart: number }>;
  skippedLinks: string[];
}

/** Validates entry names, listing bounds, local headers, and non-overlapping byte ranges once per archive. */
export function validateZipArchive(
  buf: Buffer,
  directory: ZipDirectory,
  options: Pick<ZipReadOptions, 'limits' | 'skipLinks'>
): ValidatedZipArchive {
  const { limits } = options;
  const entries = directory.entries;
  if (zipDirectoryHasEncryptedEntry(directory)) {
    throw new ArchivePasswordRequiredError('ZIP archive is password protected. A password is required to extract.');
  }

  // Names, links and counts of every entry. The byte caps follow below for the selected entries only, against the real
  // limits, so the listing is not given file sizes (a directory keeps its size: it must declare none).
  const listing = entries.map((entry) => {
    const listed = listedEntryOf(entry);
    return listed.isDirectory ? listed : { ...listed, sizeBytes: 0 };
  });
  for (const listed of listing) assertSafeArchiveEntryName(listed.path);
  let skippedLinks: string[];
  try {
    skippedLinks = assertSafeArchiveListing(
      listing,
      buf.length,
      { ...limits, MAX_UNCOMPRESSED_SIZE: Number.MAX_SAFE_INTEGER, MAX_RATIO: Number.POSITIVE_INFINITY },
      { skipLinks: options.skipLinks }
    ).skippedLinks;
  } catch (error) {
    // The listing counts the directories an entry implies, so a deep path can pass the entry count and still fail it here.
    if (error instanceof UnsafeArchiveError && error.reason === 'entry-count') throw new DecompressionLimitError(error.message);
    throw error;
  }

  const ranges = entries.map((entry) => locateEntryData(buf, entry, directory.directoryStart));
  assertNoOverlap(ranges);
  return { listing, ranges, skippedLinks };
}

/** Inflates and CRC-checks one entry from a previously validated ZIP archive without re-scanning other headers. */
export async function readValidatedZipEntry(
  buf: Buffer,
  directory: ZipDirectory,
  validated: ValidatedZipArchive,
  index: number,
  limits: Pick<ArchiveExtractionLimits, 'MAX_UNCOMPRESSED_SIZE' | 'MAX_RATIO'>
): Promise<ZipArchiveEntry> {
  const entry = directory.entries[index];
  const listed = validated.listing[index];
  const filename = canonicalName(entry.name);
  if (filename === '') throw new UnsafeArchiveError('invalid-entry-name', 'Archive contains an entry with an empty name or one holding NUL or a line break.');
  if (listed.isDirectory) {
    return { filename, isDirectory: true, buffer: Buffer.alloc(0), mode: unixPermissionsOf(entry), mtimeMs: modifiedMsOf(entry) };
  }
  assertDecodable(entry);
  if (entry.uncompressedSize > limits.MAX_UNCOMPRESSED_SIZE) {
    throw new DecompressionLimitError(
      `Archive bomb detected: uncompressed size exceeds limit of ${limits.MAX_UNCOMPRESSED_SIZE} bytes (${Math.round(limits.MAX_UNCOMPRESSED_SIZE / (1024 * 1024))}MB)`
    );
  }
  if (exceedsArchiveRatio(entry.uncompressedSize, buf.length, limits.MAX_RATIO)) {
    throw new DecompressionLimitError(
      `Archive bomb detected: compression ratio (${(entry.uncompressedSize / buf.length).toFixed(1)}:1) exceeds ${limits.MAX_RATIO}:1 limit`
    );
  }
  const range = validated.ranges[index];
  const bytes = await inflateEntry(buf.subarray(range.start, range.end), entry);
  if (zlib.crc32(bytes) !== entry.crc) throw malformed(`'${entry.name}' does not match its CRC-32`);
  return { filename, isDirectory: false, buffer: bytes, mode: unixPermissionsOf(entry), mtimeMs: modifiedMsOf(entry) };
}

interface SelectedZipEntry {
  entry: ZipDirectoryEntry;
  data: EntryData;
  filename: string;
  isDirectory: boolean;
}

function selectValidatedZipEntries(
  buf: Buffer,
  directory: ZipDirectory,
  options: ZipReadOptions & { includeDirectories?: boolean }
): SelectedZipEntry[] {
  const { limits } = options;
  const entries = directory.entries;
  const validated = validateZipArchive(buf, directory, options);
  options.onSkippedLinks?.(validated.skippedLinks);

  const selected: SelectedZipEntry[] = [];
  let declaredTotal = 0;
  entries.forEach((entry, index) => {
    const listed = validated.listing[index];
    if (listed.linkKind !== null) return;
    if (listed.isDirectory && !options.includeDirectories) return;
    const filename = canonicalName(entry.name);
    if (filename === '') throw new UnsafeArchiveError('invalid-entry-name', 'Archive contains an entry with an empty name or one holding NUL or a line break.');
    if (options.select && !options.select(filename)) return;
    if (!listed.isDirectory) {
      assertDecodable(entry);
      declaredTotal += entry.uncompressedSize;
    }
    if (declaredTotal > limits.MAX_UNCOMPRESSED_SIZE) {
      throw new DecompressionLimitError(
        `Archive bomb detected: uncompressed size exceeds limit of ${limits.MAX_UNCOMPRESSED_SIZE} bytes (${Math.round(limits.MAX_UNCOMPRESSED_SIZE / (1024 * 1024))}MB)`
      );
    }
    selected.push({ entry, data: validated.ranges[index], filename, isDirectory: listed.isDirectory });
  });
  if (exceedsArchiveRatio(declaredTotal, buf.length, limits.MAX_RATIO)) {
    throw new DecompressionLimitError(
      `Archive bomb detected: compression ratio (${(declaredTotal / buf.length).toFixed(1)}:1) exceeds ${limits.MAX_RATIO}:1 limit`
    );
  }
  return selected;
}

/**
 * The entries of a ZIP archive in central directory order, duplicates included, directories only when asked for. The
 * checks are those of {@link readZipFiles}: this is its body, and it returns the same files in the same order.
 */
export async function readZipEntries(
  buf: Buffer,
  directory: ZipDirectory,
  options: ZipReadOptions & { includeDirectories?: boolean }
): Promise<ZipArchiveEntry[]> {
  const selected = selectValidatedZipEntries(buf, directory, options);
  const files: ZipArchiveEntry[] = [];
  for (const { entry, data, filename, isDirectory } of selected) {
    if (isDirectory) {
      files.push({ filename, isDirectory, buffer: Buffer.alloc(0), mode: unixPermissionsOf(entry), mtimeMs: modifiedMsOf(entry) });
      continue;
    }
    const bytes = await inflateEntry(buf.subarray(data.start, data.end), entry);
    if (zlib.crc32(bytes) !== entry.crc) throw malformed(`'${entry.name}' does not match its CRC-32`);
    files.push({ filename, isDirectory, buffer: bytes, mode: unixPermissionsOf(entry), mtimeMs: modifiedMsOf(entry) });
  }
  return files;
}

/**
 * Validates every entry in `directory` up front, optionally resolves filename collisions on metadata before inflating,
 * and delivers each regular file one at a time to `onFile` so peak memory stays bounded to one entry at a time.
 */
export async function forEachZipFile(
  buf: Buffer,
  directory: ZipDirectory,
  options: ZipReadOptions & {
    signal?: AbortSignal;
    resolveOrder?: <T extends { filename: string }>(items: T[]) => T[];
  },
  onFile: (file: { filename: string; buffer: Buffer }) => Promise<void> | void
): Promise<void> {
  const selected = selectValidatedZipEntries(buf, directory, options);
  const resolved = options.resolveOrder ? options.resolveOrder(selected) : selected;
  for (const { entry, data, filename } of resolved) {
    options.signal?.throwIfAborted();
    const bytes = await inflateEntry(buf.subarray(data.start, data.end), entry);
    if (zlib.crc32(bytes) !== entry.crc) throw malformed(`'${entry.name}' does not match its CRC-32`);
    await onFile({ filename, buffer: bytes });
  }
}

/**
 * The regular files of a ZIP archive in central directory order, duplicates included. Throws a UnsafeArchiveError
 * for a traversing or absolute name or a link, a CorruptStreamError (400) when the records disagree or the data does
 * not match them, a DecompressionLimitError (413) past the entry, byte or ratio caps, and an
 * UnsupportedArchiveMethodError (422) for a method that is not decoded.
 */
export async function readZipFiles(
  buf: Buffer,
  directory: ZipDirectory,
  options: ZipReadOptions
): Promise<{ filename: string; buffer: Buffer }[]> {
  const entries = await readZipEntries(buf, directory, options);
  return entries.map(({ filename, buffer }) => ({ filename, buffer }));
}

const PK_ANY_HEADER_MAGIC = Buffer.from([0x50, 0x4b]);

export async function trySalvageZipLocalHeader(
  zipBuffer: Buffer,
  pos: number,
  trialState: { count: number },
  maxTrials: number,
  salvageDeflate: (data: Buffer, entryName: string) => Promise<Buffer | null>
): Promise<{ entry: { filename: string; buffer: Buffer }; nextPos: number } | null> {
  try {
    const compMethod = zipBuffer.readUInt16LE(pos + 8);
    const compSize = zipBuffer.readUInt32LE(pos + 18);
    const uncompSize = zipBuffer.readUInt32LE(pos + 22);
    const nameLen = zipBuffer.readUInt16LE(pos + 26);
    const extraLen = zipBuffer.readUInt16LE(pos + 28);
    const dataStart = pos + LOCAL_HEADER_BYTES + nameLen + extraLen;
    if (pos + LOCAL_HEADER_BYTES + nameLen > zipBuffer.length || dataStart > zipBuffer.length) return null;

    const rawName = zipBuffer.toString('utf-8', pos + LOCAL_HEADER_BYTES, pos + LOCAL_HEADER_BYTES + nameLen);
    const { path: validated, error } = validateEntryPath(rawName);
    let cleanName: string | null = null;
    if (error === null) cleanName = validated || path.basename(rawName);
    else if (error.reason !== 'invalid-entry-name') throw error;
    if (!cleanName) return null;

    let rawChunk: Buffer;
    if (compSize > 0 && dataStart + compSize <= zipBuffer.length) {
      rawChunk = zipBuffer.subarray(dataStart, dataStart + compSize);
    } else {
      const nextPk = zipBuffer.indexOf(PK_ANY_HEADER_MAGIC, dataStart);
      rawChunk = zipBuffer.subarray(dataStart, nextPk !== -1 ? nextPk : zipBuffer.length);
    }
    if (rawChunk.length === 0) return null;

    let uncompressed: Buffer | null = null;
    if (compMethod === 0) uncompressed = Buffer.from(rawChunk);
    else if (compMethod === 8) {
      if (trialState.count >= maxTrials) return null;
      trialState.count++;
      uncompressed = await salvageDeflate(rawChunk, cleanName);
    }
    if (!uncompressed || (uncompSize !== 0 && uncompressed.length !== uncompSize && compSize !== 0)) return null;
    return {
      entry: { filename: cleanName, buffer: uncompressed },
      nextPos: dataStart + (compSize > 0 ? compSize : rawChunk.length),
    };
  } catch (err) {
    if (err instanceof DecompressionLimitError || err instanceof UnsafeArchiveError) throw err;
    return null;
  }
}

/** Reads standard or Zip64 EOCD entry count, central directory size, offset, and end boundary. */
export function readZipCentralDirectoryLocation(
  buffer: Buffer,
  eocdOffset: number
): { declaredEntries: number; cdSize: number; cdOffset: number; directoryEnd: number } {
  const declaredEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (eocdOffset < 20 || buffer.readUInt32LE(eocdOffset - 20) !== 0x07064b50) {
    return { declaredEntries, cdSize, cdOffset, directoryEnd: eocdOffset };
  }

  const locatorAt = eocdOffset - 20;
  const zip64EocdOffset = Number(buffer.readBigUInt64LE(locatorAt + 8));
  let recordAt = -1;
  for (const candidate of [zip64EocdOffset, locatorAt - 56]) {
    if (candidate < 0 || candidate + 56 > locatorAt) continue;
    if (buffer.readUInt32LE(candidate) === 0x06064b50) {
      recordAt = candidate;
      break;
    }
  }
  if (recordAt < 0) {
    return { declaredEntries, cdSize, cdOffset, directoryEnd: eocdOffset };
  }

  return {
    declaredEntries: Number(buffer.readBigUInt64LE(recordAt + 32)),
    cdSize: Number(buffer.readBigUInt64LE(recordAt + 40)),
    cdOffset: Number(buffer.readBigUInt64LE(recordAt + 48)),
    directoryEnd: recordAt,
  };
}
