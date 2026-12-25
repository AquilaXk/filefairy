import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { readConfigVar } from '../config';
import { currentEnv } from '../config/env-parse';
import { recordEngineOutput } from '../engine-output';
import {
  ArchiveEncryptedHeaderError,
  ArchiveEntryMetadata,
  ArchiveInspectResponse,
  ConversionFailedError,
  ConversionOptions,
  CorruptStreamError,
  DecompressionLimitError,
  MissingVolumeError,
} from '../types';
import {
  UnsafeArchiveError,
  assertListingResourceCaps,
  inspectedKindOf,
  listingBufferLimit,
  parse7zTechnicalListing,
  stripSevenZipPasswordPrompt,
  summarizeInspectionSafety,
  unpackedBytesCap,
  unpackedBytesCapError,
} from './archive-extraction-safety';
import { decompressBzip2Async } from './bzip2';
import { bzip2ListingFailure } from './archive-wrapper-sources';
import { inspectLzSource, isRarArchive, isSevenZipArchive, isZipArchive, sniffLzSource, type InspectionBody } from './archive-inspection-sources';
import { InflateBudget, inflateRawSalvage } from './bounded-inflate';
import { RAR4_FILE_FLAG_UNICODE, decodeRar4FileName, readRar4BlockHeader } from './archive-rar4-name';
import { createZipBuffer, ZIP_DEFAULT_LEVEL } from './zip-writer';
import { readZipCentralDirectoryLocation, trySalvageZipLocalHeader } from './archive-zip-reader';
import {
  isAceArchive,
  isAlzArchive,
  isArcArchive,
  isClassicHfsBuffer,
  readAceArchive,
  readAlzArchive,
  readArcArchive,
  readClassicHfsVolume,
  safeCanonicalArchivePath,
} from 'filefairy-archive';
import { ZSTD_MAGIC_LE } from './zstd';
import { decompressZstdNative } from './zstd-native';
import { SandboxedBufferLimitError, rethrowSandboxUnavailable } from '../security/process-sandbox';
import { launchSandboxedBinary } from '../security/sandbox-launcher';
import { SEVEN_ZIP_LISTING_TIMEOUT_MS, archiveFailureStderr, isArchivePasswordError, isArchivePasswordFailure, sevenZipReadPasswordInput } from './archive-password';
import { readSandboxOutputIfPresent } from '../security/sandbox-output';
import { ARCHIVE_SECURITY_LIMITS, ZIP_PACKAGE_SOURCES, assertArchiveFileCount, extractZipArchive, get7zBinaryPath, gunzipStreamingWithLimits, unreadableArchiveSource, zipEntriesWithFolders } from './archive-common';
import { multiVolumeMessage, nextVolumeName, nextVolumeNameFromHeader } from './archive-refusal-reasons';
import { readTarEntries } from './archive-tar';
import { extract7zArchiveAsync } from './archive-sevenzip';

let resolvedZipPath: string | null = null;
export function getZipBinaryPath(): string | null {
  if (currentEnv().ZIP_PATH !== undefined) {
    const envOverride = readConfigVar('ZIP_PATH');
    if (envOverride && path.isAbsolute(envOverride) && fs.existsSync(envOverride)) {
      return envOverride;
    }
    return null;
  }
  if (resolvedZipPath !== null) return resolvedZipPath || null;
  const fixedLocations = [
    '/usr/bin/zip',
    '/usr/local/bin/zip',
    '/opt/homebrew/bin/zip',
    '/bin/zip',
  ];
  for (const loc of fixedLocations) {
    if (fs.existsSync(loc)) {
      resolvedZipPath = loc;
      return loc;
    }
  }
  return null;
}

/** Longest one `zip -FF` repair invocation may run. */
const ZIP_REPAIR_TIMEOUT_MS = 60_000;
/** Stdout/stderr buffer cap for quiet `zip -FF -q` repair output. */
const ZIP_REPAIR_MAX_BUFFER_BYTES = 1024 * 1024;
/** Memory cap (MiB) enforced on sandboxed `zip -FF` repair runs. */
const ZIP_REPAIR_MEMORY_LIMIT_MB = 512;
/** CPU time cap (seconds) enforced via RLIMIT_CPU on sandboxed `zip -FF` repair runs. */
const ZIP_REPAIR_CPU_SECONDS = Math.ceil(ZIP_REPAIR_TIMEOUT_MS / 1000);

/**
 * Repairs a damaged or truncated ZIP archive.
 * First attempts sandboxed `zip -FF <in> --out <out> -q -y`.
 * Falls back to pure TypeScript Local File Header scanner that salvages all valid entries
 * and rebuilds an intact Central Directory structure.
 */
async function tryRepairZipWithCli(zipBin: string, zipBuffer: Buffer, signal?: AbortSignal): Promise<Buffer | null> {
  signal?.throwIfAborted();
  const workDir = path.join(os.tmpdir(), `easyconvert_zip_repair_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`);
  await fs.promises.mkdir(workDir, { recursive: true });
  try {
    const inPath = path.join(workDir, 'corrupt.zip');
    const outPath = path.join(workDir, 'repaired.zip');
    await fs.promises.writeFile(inPath, zipBuffer);

    try {
      await launchSandboxedBinary(zipBin, [inPath, '-FF', '--out', outPath, '-q'], {
        cwd: workDir,
        workDir,
        networkIsolated: true,
        timeoutMs: ZIP_REPAIR_TIMEOUT_MS,
        maxBuffer: ZIP_REPAIR_MAX_BUFFER_BYTES,
        memoryLimitMb: ZIP_REPAIR_MEMORY_LIMIT_MB,
        maxFileSize: ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE,
        rlimits: { cpuSeconds: ZIP_REPAIR_CPU_SECONDS, coreBytes: 0 },
        stdin: Buffer.from('y\ny\ny\ny\n'),
        signal,
        expectedOutputBytes: 0,
        autoStart: false,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      rethrowSandboxUnavailable(err);
      return null;
    }
    const repaired = readSandboxOutputIfPresent(outPath);
    if (repaired === null || repaired.length <= 22) return null;
    try {
      return (await extractZipArchive(repaired)).length > 0 ? repaired : null;
    } catch {
      return null;
    }
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* Best-effort temporary file/directory cleanup. */ }
  }
}

export async function repairZipArchive(
  zipBuffer: Buffer,
  options: ConversionOptions = {}
): Promise<Buffer> {
  options.signal?.throwIfAborted();
  const zipBin = getZipBinaryPath();
  if (zipBin) {
    const cliRepaired = await tryRepairZipWithCli(zipBin, zipBuffer, options.signal);
    if (cliRepaired) return cliRepaired;
  }
  options.signal?.throwIfAborted();

  // Pure TypeScript ZIP recovery:
  // Scans for Local File Header magic bytes (0x04034b50 / PK\x03\x04),
  // salvages recoverable uncompressed or deflated streams, and rebuilds Central Directory.
  const salvagedFiles: { filename: string; buffer: Buffer }[] = [];
  // The salvaged entries share the limits extraction applies: the size cap and the ratio to the damaged archive.
  const salvageBudget = new InflateBudget(unpackedBytesCap(zipBuffer.length, ARCHIVE_SECURITY_LIMITS));
  const MAX_REPAIR_INFLATE_TRIALS = 64;
  const trialState = { count: 0 };
  const salvageDeflate = async (data: Buffer, entryName: string): Promise<Buffer | null> => {
    const salvage = await inflateRawSalvage(data, {
      label: `ZIP entry '${entryName}'`,
      budget: salvageBudget,
      maxOutputLength: salvageBudget.limit,
    });
    return salvage.endedCleanly || salvage.data.length > 0 ? salvage.data : null;
  };
  let pos = 0;
  while (pos + 30 <= zipBuffer.length) {
    const nextPos = zipBuffer.indexOf(PK_LOCAL_HEADER_MAGIC, pos);
    if (nextPos === -1 || nextPos + 30 > zipBuffer.length) break;
    pos = nextPos;
    const step = await trySalvageZipLocalHeader(zipBuffer, pos, trialState, MAX_REPAIR_INFLATE_TRIALS, salvageDeflate);
    if (step) {
      assertArchiveFileCount(salvagedFiles.length, ARCHIVE_SECURITY_LIMITS.MAX_FILES);
      salvagedFiles.push(step.entry);
      pos = step.nextPos;
    } else {
      pos += 4;
    }
  }

  if (salvagedFiles.length === 0) {
    throw new ConversionFailedError('ZIP archive repair failed: no recoverable file records found in buffer.');
  }

  return await createZipBuffer(zipEntriesWithFolders(salvagedFiles, ZIP_DEFAULT_LEVEL));
}

const PK_LOCAL_HEADER_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_TYPE = 0o120000;
const ZIP_UNIX_HOST = 3;
const ZIP_EXTERNAL_ATTR_MODE_SHIFT = 16;
const ZIP_VERSION_MADE_BY_HOST_SHIFT = 8;

const MAX_ZIP_COMPRESSION_METHOD = 99;

function findZipEocdOffset(buffer: Buffer): number {
  const maxScan = Math.min(buffer.length, 65535 + 22);
  const startScan = buffer.length - maxScan;
  for (let i = buffer.length - 22; i >= startScan; i--) {
    if (
      buffer[i] === 0x50 &&
      buffer[i + 1] === 0x4b &&
      buffer[i + 2] === 0x05 &&
      buffer[i + 3] === 0x06 &&
      i + 22 + buffer.readUInt16LE(i + 20) === buffer.length
    ) {
      return i;
    }
  }
  return -1;
}

function isZipCentralDirHeader(buffer: Buffer, pos: number): boolean {
  return (
    pos >= 0 &&
    pos + 46 <= buffer.length &&
    buffer[pos] === 0x50 &&
    buffer[pos + 1] === 0x4b &&
    buffer[pos + 2] === 0x01 &&
    buffer[pos + 3] === 0x02
  );
}

function readZip64ExtraSizes(
  buffer: Buffer,
  extraStart: number,
  extraEnd: number,
  uncompSize: number,
  compSize: number
): { uncompSize: number; compSize: number } {
  let extraPos = extraStart;
  while (extraPos + 4 <= extraEnd) {
    const headerId = buffer.readUInt16LE(extraPos);
    const dataSize = buffer.readUInt16LE(extraPos + 2);
    if (headerId === 0x0001 && extraPos + 4 + dataSize <= extraEnd) {
      let offsetInZip64 = extraPos + 4;
      const limit = extraPos + 4 + dataSize;
      if (uncompSize === 0xffffffff && offsetInZip64 + 8 <= limit) {
        uncompSize = Number(buffer.readBigUInt64LE(offsetInZip64));
        offsetInZip64 += 8;
      }
      if (compSize === 0xffffffff && offsetInZip64 + 8 <= limit) {
        compSize = Number(buffer.readBigUInt64LE(offsetInZip64));
      }
      break;
    }
    extraPos += 4 + dataSize;
  }
  return { uncompSize, compSize };
}

function decodeDosDateTimeIso(modTime: number, modDate: number): string {
  const year = ((modDate >> 9) & 0x7f) + 1980;
  const month = Math.max(0, Math.min(11, ((modDate >> 5) & 0x0f) - 1));
  const day = Math.max(1, Math.min(31, modDate & 0x1f));
  const hour = Math.min(23, (modTime >> 11) & 0x1f);
  const min = Math.min(59, (modTime >> 5) & 0x3f);
  const sec = Math.min(59, (modTime & 0x1f) * 2);
  return new Date(Date.UTC(year, month, day, hour, min, sec)).toISOString();
}

function inspectZipCentralDirectory(buffer: Buffer, eocdOffset: number): { entries: ArchiveEntryMetadata[]; isEncrypted: boolean } {
  const { declaredEntries, cdSize, cdOffset, directoryEnd } = readZipCentralDirectoryLocation(buffer, eocdOffset);
  if (declaredEntries > ARCHIVE_SECURITY_LIMITS.MAX_FILES) {
    assertArchiveFileCount(ARCHIVE_SECURITY_LIMITS.MAX_FILES, ARCHIVE_SECURITY_LIMITS.MAX_FILES);
  }
  if (cdSize > directoryEnd || (declaredEntries === 0 && cdSize > 0)) {
    throw new ConversionFailedError('Invalid ZIP archive: central directory bounds in EOCD are inconsistent.');
  }

  const entries: ArchiveEntryMetadata[] = [];
  let isEncryptedArchive = false;
  // Standard ZIP places central directory at cdOffset; SFX ZIP shifts it by prefix length to directoryEnd - cdSize.
  const shiftedStart = directoryEnd - cdSize;
  let pos = cdOffset;
  if (!isZipCentralDirHeader(buffer, pos) && cdSize > 0 && shiftedStart >= cdOffset && isZipCentralDirHeader(buffer, shiftedStart)) {
    pos = shiftedStart;
  }
  while (isZipCentralDirHeader(buffer, pos)) {
    assertArchiveFileCount(entries.length, ARCHIVE_SECURITY_LIMITS.MAX_FILES);
    const isEncrypted = (buffer.readUInt16LE(pos + 8) & 1) !== 0;
    if (isEncrypted) isEncryptedArchive = true;

    const modifiedAt = decodeDosDateTimeIso(buffer.readUInt16LE(pos + 12), buffer.readUInt16LE(pos + 14));
    const crc32Str = buffer.readUInt32LE(pos + 16).toString(16).padStart(8, '0');
    let compSize = buffer.readUInt32LE(pos + 20);
    let uncompSize = buffer.readUInt32LE(pos + 24);
    const fnLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);

    const nameStart = pos + 46;
    const nameEnd = nameStart + fnLen;
    const rawName = nameEnd <= buffer.length ? buffer.toString('utf-8', nameStart, nameEnd) : 'unknown';

    if (extraLen > 0 && nameEnd + extraLen <= buffer.length) {
      ({ uncompSize, compSize } = readZip64ExtraSizes(buffer, nameEnd, nameEnd + extraLen, uncompSize, compSize));
    }

    const externalAttributes = buffer.readUInt32LE(pos + 38);
    const isDirectory = rawName.endsWith('/') || (externalAttributes & 0x10) !== 0;
    const madeByHost = buffer.readUInt16LE(pos + 4) >>> ZIP_VERSION_MADE_BY_HOST_SHIFT;
    const unixFileType = (externalAttributes >>> ZIP_EXTERNAL_ATTR_MODE_SHIFT) & UNIX_FILE_TYPE_MASK;
    const isSymlink = madeByHost === ZIP_UNIX_HOST && unixFileType === UNIX_SYMLINK_TYPE;

    entries.push({
      name: rawName,
      uncompressedSize: uncompSize,
      compressedSize: compSize,
      isEncrypted,
      isDirectory,
      modifiedAt,
      crc32: crc32Str,
      ...(isSymlink ? { kind: 'symlink' as const } : {}),
    });

    pos += 46 + fnLen + extraLen + commentLen;
  }
  if (declaredEntries > 0 && entries.length === 0) {
    throw new ConversionFailedError('Invalid ZIP archive: central directory entries declared in EOCD could not be read.');
  }
  return { entries, isEncrypted: isEncryptedArchive };
}

function inspectZipLocalHeaders(buffer: Buffer): { entries: ArchiveEntryMetadata[]; isEncrypted: boolean } {
  const entries: ArchiveEntryMetadata[] = [];
  let isEncryptedArchive = false;
  let pos = 0;
  while (pos + 30 <= buffer.length) {
    const nextPos = buffer.indexOf(PK_LOCAL_HEADER_MAGIC, pos);
    if (nextPos === -1 || nextPos + 30 > buffer.length) break;
    pos = nextPos;
    const compMethod = buffer.readUInt16LE(pos + 8);
    const nameLen = buffer.readUInt16LE(pos + 26);
    const extraLen = buffer.readUInt16LE(pos + 28);
    if (nameLen === 0 || compMethod > MAX_ZIP_COMPRESSION_METHOD || pos + 30 + nameLen + extraLen > buffer.length) {
      pos += 4;
      continue;
    }
    assertArchiveFileCount(entries.length, ARCHIVE_SECURITY_LIMITS.MAX_FILES);
    const isEncrypted = (buffer.readUInt16LE(pos + 6) & 1) !== 0;
    if (isEncrypted) isEncryptedArchive = true;
    const crc = buffer.readUInt32LE(pos + 14);
    const compSize = buffer.readUInt32LE(pos + 18);
    const uncompSize = buffer.readUInt32LE(pos + 22);
    const name = buffer.toString('utf-8', pos + 30, pos + 30 + nameLen);
    entries.push({
      name,
      uncompressedSize: uncompSize,
      compressedSize: compSize,
      isEncrypted,
      isDirectory: name.endsWith('/'),
      crc32: crc.toString(16).padStart(8, '0'),
    });
    pos += Math.max(4, 30 + nameLen + extraLen + compSize);
  }
  return { entries, isEncrypted: isEncryptedArchive };
}

function inspectZipBuffer(buffer: Buffer): InspectionBody {
  if (buffer.length < 22) {
    throw new ConversionFailedError('Invalid ZIP archive: buffer too small');
  }

  const eocdOffset = findZipEocdOffset(buffer);
  const { entries, isEncrypted } =
    eocdOffset !== -1 ? inspectZipCentralDirectory(buffer, eocdOffset) : inspectZipLocalHeaders(buffer);
  if (eocdOffset === -1 && entries.length === 0) {
    throw new ConversionFailedError('Invalid ZIP archive: no End of Central Directory or local file headers found.');
  }

  let totalUncompressedBytes = 0;
  let totalCompressedBytes = 0;
  for (const e of entries) {
    totalUncompressedBytes += e.uncompressedSize;
    totalCompressedBytes += e.compressedSize || 0;
  }

  return {
    format: 'zip',
    totalEntries: entries.length,
    totalUncompressedBytes,
    totalCompressedBytes,
    isEncrypted,
    entries,
  };
}

function dosDateTimeToIso(dosDateTime: number): string | undefined {
  const year = 1980 + ((dosDateTime >>> 25) & 0x7f);
  const month = (dosDateTime >>> 21) & 0x0f;
  const day = (dosDateTime >>> 16) & 0x1f;
  const hour = (dosDateTime >>> 11) & 0x1f;
  const minute = (dosDateTime >>> 5) & 0x3f;
  const second = (dosDateTime & 0x1f) * 2;
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function inspectAlzBuffer(buffer: Buffer): InspectionBody {
  const archive = readAlzArchive(buffer, { MAX_FILES: ARCHIVE_SECURITY_LIMITS.MAX_FILES });
  const entries: ArchiveEntryMetadata[] = archive.entries.map((entry) => ({
    name: entry.name,
    uncompressedSize: entry.uncompressedSize,
    compressedSize: entry.compressedSize,
    isEncrypted: entry.isEncrypted,
    isDirectory: entry.isDirectory,
    modifiedAt: dosDateTimeToIso(entry.dosDateTime),
    crc32: entry.crc.toString(16).padStart(8, '0'),
  }));
  let totalUncompressedBytes = 0;
  let totalCompressedBytes = 0;
  for (const entry of entries) {
    totalUncompressedBytes += entry.uncompressedSize;
    totalCompressedBytes += entry.compressedSize ?? 0;
  }
  return {
    format: 'alz',
    totalEntries: entries.length,
    totalUncompressedBytes,
    totalCompressedBytes,
    isEncrypted: archive.isEncrypted,
    entries,
  };
}

function inspectArcBuffer(buffer: Buffer): InspectionBody {
  const archive = readArcArchive(buffer, { MAX_FILES: ARCHIVE_SECURITY_LIMITS.MAX_FILES });
  const entries: ArchiveEntryMetadata[] = archive.entries.map((entry) => ({
    name: entry.name,
    uncompressedSize: entry.uncompressedSize,
    compressedSize: entry.compressedSize,
    isEncrypted: false,
    isDirectory: entry.isDirectory,
    modifiedAt: dosDateTimeToIso(entry.dosDateTime),
    crc32: entry.crc.toString(16).padStart(4, '0'),
  }));
  let totalUncompressedBytes = 0;
  let totalCompressedBytes = 0;
  for (const entry of entries) {
    totalUncompressedBytes += entry.uncompressedSize;
    totalCompressedBytes += entry.compressedSize ?? 0;
  }
  return {
    format: 'arc',
    totalEntries: entries.length,
    totalUncompressedBytes,
    totalCompressedBytes,
    isEncrypted: archive.isEncrypted,
    entries,
  };
}

function inspectAceBuffer(buffer: Buffer): InspectionBody {
  const archive = readAceArchive(buffer, { MAX_FILES: ARCHIVE_SECURITY_LIMITS.MAX_FILES });
  const entries: ArchiveEntryMetadata[] = archive.entries.map((entry) => ({
    name: entry.name,
    uncompressedSize: entry.uncompressedSize,
    compressedSize: entry.compressedSize,
    isEncrypted: entry.isEncrypted,
    isDirectory: entry.isDirectory,
    modifiedAt: dosDateTimeToIso(entry.dosDateTime),
    crc32: entry.crc.toString(16).padStart(8, '0'),
  }));
  let totalUncompressedBytes = 0;
  let totalCompressedBytes = 0;
  for (const entry of entries) {
    totalUncompressedBytes += entry.uncompressedSize;
    totalCompressedBytes += entry.compressedSize ?? 0;
  }
  return {
    format: 'ace',
    totalEntries: entries.length,
    totalUncompressedBytes,
    totalCompressedBytes,
    isEncrypted: archive.isEncrypted,
    entries,
  };
}

function inspectTarBuffer(buffer: Buffer, format = 'tar'): InspectionBody {
  if (buffer.length < 512) {
    throw new ConversionFailedError('Invalid TAR archive: buffer too small');
  }
  const entries: ArchiveEntryMetadata[] = [];
  let totalUncompressedBytes = 0;

  // readTarEntries applies pax/GNU long names, verifies checksums and enforces the bomb limits. An unsafe name is reported as stored.
  for (const entry of readTarEntries(buffer, { reportUnsafeNames: true })) {
    const isDirectory = entry.type === 'directory';
    const isFile = entry.type === 'file';
    const size = isFile ? entry.buffer.length : 0;
    entries.push({
      name: entry.filename,
      uncompressedSize: size,
      compressedSize: size,
      isEncrypted: false,
      isDirectory,
      modifiedAt: entry.mtime > 0 ? new Date(entry.mtime * 1000).toISOString() : undefined,
      crc32: isFile ? zlib.crc32(entry.buffer).toString(16).padStart(8, '0') : undefined,
    });
    totalUncompressedBytes += size;
  }

  return {
    format,
    totalEntries: entries.length,
    totalUncompressedBytes,
    totalCompressedBytes: totalUncompressedBytes,
    isEncrypted: false,
    entries,
  };
}

const MISSING_VOLUME_OUTPUT_PATTERN = /^ERROR\s*[=:]\s*Missing volume\s*:\s*(.+)$/m;
const RAR4_MAIN_FLAG_VOLUME = 0x0001;
const RAR4_FILE_FLAG_SPLIT_BEFORE = 0x0001;
const RAR4_FILE_FLAG_SPLIT_AFTER = 0x0002;
const RAR4_END_FLAG_NEXT_VOLUME = 0x0001;
const RAR5_HEADER_TYPE_MAIN = 1;
const RAR5_HFL_EXTRA = 0x0001;
const RAR5_HFL_DATA = 0x0002;
const RAR5_AFL_VOLUME = 0x0001;
const RAR5_AFL_VOLNUMBER = 0x0002;
const RAR5_VINT_MAX_BYTES = 10;

function readRar5Vint(buffer: Buffer, offset: number): { value: number; nextOffset: number } | null {
  let value = 0;
  let shift = 0;
  const limit = Math.min(buffer.length, offset + RAR5_VINT_MAX_BYTES);
  for (let i = offset; i < limit; i++) {
    const byte = buffer[i];
    if (shift < 49) value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value, nextOffset: i + 1 };
    shift += 7;
  }
  return null;
}

/** Whether a RAR 4.x or RAR 5.x main archive header declares a multi-volume set, and whether it is a later volume. */
function rarHeaderVolumeKind(buffer: Buffer): 'first-or-unspecified' | 'later' | null {
  if (isRar4Buffer(buffer) && buffer.length >= 14 && buffer[9] === 0x73) {
    return (buffer.readUInt16LE(10) & RAR4_MAIN_FLAG_VOLUME) !== 0 ? 'first-or-unspecified' : null;
  }
  if (!isRar5Buffer(buffer) || buffer.length < 16) return null;
  const headerSize = readRar5Vint(buffer, 12);
  if (!headerSize) return null;
  const headerType = readRar5Vint(buffer, headerSize.nextOffset);
  if (!headerType || headerType.value !== RAR5_HEADER_TYPE_MAIN) return null;
  const headerFlags = readRar5Vint(buffer, headerType.nextOffset);
  if (!headerFlags) return null;
  let pos = headerFlags.nextOffset;
  if ((headerFlags.value & RAR5_HFL_EXTRA) !== 0) {
    const extra = readRar5Vint(buffer, pos);
    if (!extra) return null;
    pos = extra.nextOffset;
  }
  if ((headerFlags.value & RAR5_HFL_DATA) !== 0) {
    const data = readRar5Vint(buffer, pos);
    if (!data) return null;
    pos = data.nextOffset;
  }
  const archiveFlags = readRar5Vint(buffer, pos);
  if (!archiveFlags || (archiveFlags.value & RAR5_AFL_VOLUME) === 0) return null;
  return (archiveFlags.value & RAR5_AFL_VOLNUMBER) !== 0 ? 'later' : 'first-or-unspecified';
}

function missingVolumeErrorFromListing(
  listed: ReadonlyArray<{ splitAfter?: boolean; splitBefore?: boolean }>,
  nextVolume: () => string | null
): MissingVolumeError | null {
  let cached: string | null | undefined;
  const resolveNext = (): string | null => {
    if (cached === undefined) cached = nextVolume();
    return cached;
  };
  const message = multiVolumeMessage(listed, resolveNext);
  if (message === null) return null;
  return new MissingVolumeError(cached ?? '', message);
}

function missingVolumeErrorFrom7zFailure(
  err: unknown,
  buffer: Buffer,
  archivePath: string,
  filename: string | undefined
): MissingVolumeError | null {
  const printed = (err as { stdout?: unknown } | null)?.stdout;
  const stdoutText = typeof printed === 'string' || Buffer.isBuffer(printed) ? printed.toString() : '';
  let parsedEntries = 0;
  if (stdoutText.length > 0) {
    try {
      const listed = parse7zTechnicalListing(stripSevenZipPasswordPrompt(stdoutText));
      parsedEntries = listed.length;
      const fromListing = missingVolumeErrorFromListing(listed, () => nextVolumeName(archivePath, filename));
      if (fromListing !== null) return fromListing;
    } catch {
      // Malformed or non-entry stdout falls through to explicit Missing volume matching.
    }
  }
  const stderrText = archiveFailureStderr(err);
  const hasMissingVolumeLine = MISSING_VOLUME_OUTPUT_PATTERN.test(stderrText) || MISSING_VOLUME_OUTPUT_PATTERN.test(stdoutText);
  if (hasMissingVolumeLine) {
    // 7-Zip sees only our scratch basename `archive.<ext>`, so derive the user-facing next name strictly from `filename`.
    return missingVolumeErrorFromListing([{ splitAfter: true }], () => nextVolumeName(archivePath, filename));
  }
  if (parsedEntries > 0 && stderrText.trim() === '') {
    // `-ba` suppresses the archive header block where 7-Zip prints `ERROR = Missing volume`; a multi-volume RAR
    // whose entries happen not to straddle the volume boundary still exits non-zero with a clean listing and empty stderr.
    const volumeKind = rarHeaderVolumeKind(buffer);
    if (volumeKind !== null) {
      const marker = volumeKind === 'later' ? { splitBefore: true } : { splitAfter: true };
      return missingVolumeErrorFromListing([marker], () => nextVolumeNameFromHeader(buffer, filename));
    }
  }
  return null;
}

function parse7zListingEntries(
  listingText: string,
  archivePath: string
): { entries: ArchiveEntryMetadata[]; isEncrypted: boolean } {
  const entries: ArchiveEntryMetadata[] = [];
  const blocks = listingText.split(/\r?\n\r?\n/);
  let isEncrypted = false;

  for (const block of blocks) {
    if (!block.includes('Path = ') || block.includes('Listing archive:')) continue;
    const record: Record<string, string> = {};
    for (const line of block.split(/\r?\n/)) {
      const eq = line.indexOf(' = ');
      if (eq !== -1) {
        record[line.slice(0, eq).trim()] = line.slice(eq + 3).trim();
      }
    }
    if (!record.Path || record.Path === archivePath) continue;

    const uncompSize = record.Size ? parseInt(record.Size, 10) : 0;
    const compSize = record['Packed Size'] ? parseInt(record['Packed Size'], 10) : undefined;
    const isEnc = record.Encrypted === '+';
    if (isEnc) isEncrypted = true;
    const isDir = record.Folder === '+' || (record.Attributes && record.Attributes.includes('D')) || record.Path.endsWith('/');
    const modTime = record.Modified || undefined;
    const crcHex = record.CRC || undefined;

    // The name stays verbatim so a traversal or absolute path is visible to the caller; it is flagged, not followed.
    entries.push({
      name: record.Path,
      uncompressedSize: uncompSize,
      compressedSize: compSize,
      isEncrypted: isEnc,
      isDirectory: Boolean(isDir),
      modifiedAt: modTime,
      crc32: crcHex ? crcHex.toLowerCase() : undefined,
    });
  }

  return { entries, isEncrypted };
}

async function inspectArchiveVia7zCli(
  buffer: Buffer,
  format: '7z' | 'rar',
  p7z: string,
  password?: string,
  signal?: AbortSignal,
  filename?: string
): Promise<InspectionBody> {
  const tmpDir = os.tmpdir();
  const token = crypto.randomBytes(8).toString('hex');
  const workDir = path.join(tmpDir, `easyconvert_${format}_inspect_${Date.now()}_${token}`);
  fs.mkdirSync(workDir, { recursive: true });
  try {
    const archivePath = path.join(workDir, `archive.${format}`);
    await fs.promises.writeFile(archivePath, buffer);

    // A password is answered on stdin (never in argv); without one, 7-Zip's prompt reads an empty answer.
    // The run is asynchronous: a listing may take seconds, and the web process serves other requests meanwhile.
    let stdoutStr = '';
    try {
      const out = await launchSandboxedBinary(p7z, ['l', '-slt', '-ba', archivePath], {
        cwd: workDir, workDir, networkIsolated: true,
        timeoutMs: SEVEN_ZIP_LISTING_TIMEOUT_MS,
        stdin: sevenZipReadPasswordInput(password),
        maxBuffer: listingBufferLimit(ARCHIVE_SECURITY_LIMITS),
        signal, expectedOutputBytes: 4096, autoStart: false,
      });
      stdoutStr = out.stdout.toString('utf-8');
    } catch (err: unknown) {
      if (signal?.aborted) throw err;
      const errCode = (err as { code?: unknown } | null)?.code;
      if (err instanceof SandboxedBufferLimitError || errCode === 'ENOBUFS') {
        throw new UnsafeArchiveError('entry-count', `Archive bomb detected: file count exceeds limit of ${ARCHIVE_SECURITY_LIMITS.MAX_FILES}`);
      }
      // Only 7-Zip's own stderr lines decide: stdout carries the prompt and entry names on every listing.
      if (isArchivePasswordFailure(archiveFailureStderr(err))) {
        throw new ArchiveEncryptedHeaderError('Archive header is encrypted and requires a password to inspect entries.');
      }
      const missingVolume = missingVolumeErrorFrom7zFailure(err, buffer, archivePath, filename);
      if (missingVolume !== null) throw missingVolume;
      const errMsg = err instanceof Error ? err.message : String(err);
      recordEngineOutput('7-Zip', 'inspect', archiveFailureStderr(err) || errMsg);
      throw new ConversionFailedError(`Failed to inspect ${format} archive.`);
    }

    // Inspection writes nothing and reports unsafe entries rather than refusing them. Only the resource caps,
    // which protect this service from an unbounded listing, still refuse.
    const listingText = stripSevenZipPasswordPrompt(stdoutStr);
    const listed = parse7zTechnicalListing(listingText);
    const missingVolume = missingVolumeErrorFromListing(listed, () => nextVolumeName(archivePath, filename));
    if (missingVolume !== null) throw missingVolume;
    assertListingResourceCaps(listed, buffer.length, ARCHIVE_SECURITY_LIMITS);

    const { entries, isEncrypted: isArchiveEncrypted } = parse7zListingEntries(listingText, archivePath);

    // Both parsers read the same blocks, so they agree entry for entry; anything else is a listing we cannot trust.
    if (listed.length !== entries.length) {
      throw new UnsafeArchiveError('malformed-listing', 'Archive listing could not be matched entry for entry.');
    }
    listed.forEach((item, index) => {
      const kind = inspectedKindOf(item);
      if (kind !== undefined) entries[index].kind = kind;
    });

    let totalUncompressedBytes = 0;
    let totalCompressedBytes = 0;
    for (const e of entries) {
      totalUncompressedBytes += e.uncompressedSize;
      totalCompressedBytes += e.compressedSize || 0;
    }

    return {
      format,
      totalEntries: entries.length,
      totalUncompressedBytes,
      totalCompressedBytes,
      isEncrypted: isArchiveEncrypted,
      entries,
    };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* Best-effort temporary file/directory cleanup. */ }
  }
}

async function inspect7zBuffer(buffer: Buffer, password?: string, signal?: AbortSignal, filename?: string): Promise<InspectionBody> {
  if (!isSevenZipArchive(buffer)) {
    throw new ConversionFailedError('Invalid 7z archive: signature mismatch.');
  }
  const p7z = get7zBinaryPath();
  if (p7z) {
    return await inspectArchiveVia7zCli(buffer, '7z', p7z, password, signal, filename);
  }

  // Pure TS fallback for 7z inspection. With a password the in-process AES coder opens an encrypted header itself.
  if (buffer.length >= 32 && !password) {
    const nextHeaderOffset = Number(buffer.readBigUInt64LE(12));
    const nextHeaderSize = Number(buffer.readBigUInt64LE(20));
    const nhStart = 32 + nextHeaderOffset;
    if (nhStart + nextHeaderSize <= buffer.length) {
      const nh = buffer.subarray(nhStart, nhStart + nextHeaderSize);
      if (nh.length > 0 && nh[0] === 0x17) {
        for (let i = 0; i < nh.length - 4; i++) {
          if (nh[i] === 0x06 && nh[i + 1] === 0xf1 && nh[i + 2] === 0x07 && nh[i + 3] === 0x01) {
            throw new ArchiveEncryptedHeaderError('Archive header is encrypted and requires a password to inspect entries.');
          }
        }
      }
    }
  }

  const rawExtracted = await extract7zArchiveAsync(buffer, { password });
  const entries: ArchiveEntryMetadata[] = rawExtracted.map((f) => ({
    name: f.filename,
    uncompressedSize: f.buffer.length,
    compressedSize: f.buffer.length,
    isEncrypted: false,
    isDirectory: false,
    crc32: zlib.crc32(f.buffer).toString(16).padStart(8, '0'),
  }));

  const totalUncompressedBytes = entries.reduce((acc, e) => acc + e.uncompressedSize, 0);
  return {
    format: '7z',
    totalEntries: entries.length,
    totalUncompressedBytes,
    totalCompressedBytes: totalUncompressedBytes,
    isEncrypted: false,
    entries,
  };
}

const RAR4_MARKER_BYTES = 7;
const RAR4_MAIN_HEADER_MIN_BYTES = 13;
const RAR4_MIN_BLOCK_TYPE = 0x72;
const RAR4_MAX_BLOCK_TYPE = 0x7b;

function isRar4Buffer(buffer: Buffer): boolean {
  return buffer.length >= RAR4_MARKER_BYTES && isRarArchive(buffer) && buffer[6] === 0x00;
}

function isRar5Buffer(buffer: Buffer): boolean {
  return buffer.length >= 8 && isRarArchive(buffer) && buffer[6] === 0x01 && buffer[7] === 0x00;
}

function readRar4MainHeaderEnd(buffer: Buffer): number {
  if (buffer.length < 14) {
    throw new ConversionFailedError('Invalid RAR archive: buffer too small');
  }
  if (isRar5Buffer(buffer)) {
    throw new ConversionFailedError('Unsupported RAR format: RAR5 inspection requires 7-Zip.');
  }
  if (!isRar4Buffer(buffer)) {
    throw new ConversionFailedError('Invalid RAR archive: signature mismatch.');
  }
  const offset = RAR4_MARKER_BYTES;
  const headType = buffer[offset + 2];
  const headFlags = buffer.readUInt16LE(offset + 3);
  const headSize = buffer.readUInt16LE(offset + 5);
  if (headType !== 0x73 || headSize < RAR4_MAIN_HEADER_MIN_BYTES || offset + headSize > buffer.length) {
    throw new ConversionFailedError('Invalid RAR archive: missing or truncated main archive header.');
  }
  if ((headFlags & 0x0080) !== 0) {
    throw new ArchiveEncryptedHeaderError('Archive header is encrypted and requires a password to inspect entries.');
  }
  return offset + headSize;
}

async function inspectRarBuffer(buffer: Buffer, password?: string, signal?: AbortSignal, filename?: string): Promise<InspectionBody> {
  if (!isRarArchive(buffer)) {
    throw new ConversionFailedError('Invalid RAR archive: signature mismatch.');
  }

  // Fast byte-level inspection for RAR header encryption (MHD_PASSWORD flag)
  if (buffer.length >= 14 && isRar4Buffer(buffer)) {
    const headType = buffer[9];
    const headFlags = buffer.readUInt16LE(10);
    if (headType === 0x73 && (headFlags & 0x0080) !== 0 && !password) {
      throw new ArchiveEncryptedHeaderError(
        'Archive header is encrypted and requires a password to inspect entries.'
      );
    }
  }

  const p7z = get7zBinaryPath();
  if (p7z) {
    return await inspectArchiveVia7zCli(buffer, 'rar', p7z, password, signal, filename);
  }

  // Pure TS fallback for RAR4 inspection
  let offset = readRar4MainHeaderEnd(buffer);
  const entries: ArchiveEntryMetadata[] = [];
  const splitFlags: Array<{ splitAfter?: boolean; splitBefore?: boolean }> = [];
  let isArchiveEncrypted = false;
  let sawEndArc = false;
  let hasNextVolumeEnd = false;

  while (offset + 7 <= buffer.length) {
    const block = readRar4BlockHeader(buffer, offset);
    if (!block) {
      if (entries.length === 0) {
        throw new ConversionFailedError('Invalid RAR archive: malformed or truncated block header.');
      }
      break;
    }
    if (block.headType < RAR4_MIN_BLOCK_TYPE || block.headType > RAR4_MAX_BLOCK_TYPE) {
      if (entries.length === 0) {
        throw new ConversionFailedError('Invalid RAR archive: unrecognized block type.');
      }
      break;
    }
    if (block.headType === 0x7b) {
      sawEndArc = true;
      if ((block.headFlags & RAR4_END_FLAG_NEXT_VOLUME) !== 0) {
        hasNextVolumeEnd = true;
      }
      break;
    }

    if (block.headType === 0x74) {
      if (entries.length >= ARCHIVE_SECURITY_LIMITS.MAX_FILES) {
        throw new DecompressionLimitError(
          `Archive bomb detected: file count exceeds limit of ${ARCHIVE_SECURITY_LIMITS.MAX_FILES}`
        );
      }
      const { headFlags, packSize, unpSize, nameStart, nextOffset } = block;
      splitFlags.push({
        splitBefore: (headFlags & RAR4_FILE_FLAG_SPLIT_BEFORE) !== 0,
        splitAfter: (headFlags & RAR4_FILE_FLAG_SPLIT_AFTER) !== 0,
      });
      const fileCrc = buffer.readUInt32LE(offset + 16);
      const nameSize = buffer.readUInt16LE(offset + 26);
      const isEnc = (headFlags & 0x0004) !== 0;
      if (isEnc) isArchiveEncrypted = true;

      const rawName = nameStart + nameSize <= buffer.length
        ? decodeRar4FileName(buffer.subarray(nameStart, nameStart + nameSize), (headFlags & RAR4_FILE_FLAG_UNICODE) !== 0)
        : 'unknown';

      entries.push({
        name: safeCanonicalArchivePath(rawName) || rawName,
        uncompressedSize: unpSize,
        compressedSize: packSize,
        isEncrypted: isEnc,
        isDirectory: rawName.endsWith('/'),
        crc32: fileCrc.toString(16).padStart(8, '0'),
      });

      if (nextOffset <= offset) break;
      offset = nextOffset;
    } else {
      if (block.nextOffset <= offset) break;
      offset = block.nextOffset;
    }
  }

  const missingVolume =
    missingVolumeErrorFromListing(splitFlags, () => nextVolumeNameFromHeader(buffer, filename)) ??
    (hasNextVolumeEnd && rarHeaderVolumeKind(buffer) !== null
      ? missingVolumeErrorFromListing([{ splitAfter: true }], () => nextVolumeNameFromHeader(buffer, filename))
      : null);
  if (missingVolume !== null) throw missingVolume;

  if (entries.length === 0 && !sawEndArc) {
    throw new ConversionFailedError('Invalid RAR archive: missing end-of-archive header.');
  }

  const totalUncompressedBytes = entries.reduce((acc, e) => acc + e.uncompressedSize, 0);
  const totalCompressedBytes = entries.reduce((acc, e) => acc + (e.compressedSize || 0), 0);

  return {
    format: 'rar',
    totalEntries: entries.length,
    totalUncompressedBytes,
    totalCompressedBytes,
    isEncrypted: isArchiveEncrypted,
    entries,
  };
}


/**
 * Describes an archive without extracting it. Unsafe entries are reported, not refused: links, absolute or
 * traversing names and duplicated paths come back as per-entry flags with `extractable: false` and the
 * reasons. Only resource caps (entry count, declared size, ratio) still reject, in the 7z/RAR listing.
 */
export async function inspectArchive(
  archiveBuffer: Buffer,
  options: { filename?: string; password?: string; signal?: AbortSignal } = {}
): Promise<ArchiveInspectResponse> {
  const body = await inspectArchiveEntries(archiveBuffer, options);
  const safety = summarizeInspectionSafety(body.entries);
  const entries = body.entries.map((entry, index) => {
    const flag = safety.flags[index];
    return {
      ...entry,
      ...(flag.kind !== undefined ? { kind: flag.kind } : {}),
      ...(flag.unsafePath ? { unsafePath: true } : {}),
      ...(flag.duplicate ? { duplicate: true } : {}),
    };
  });
  return { ...body, entries, extractable: safety.extractable, unextractableReasons: safety.unextractableReasons };
}

async function inspectCompressedTarArchive(
  archiveBuffer: Buffer,
  signal?: AbortSignal
): Promise<InspectionBody | null> {
  if (archiveBuffer.length >= 2 && archiveBuffer[0] === 0x1f && archiveBuffer[1] === 0x8b) {
    try {
      const decompressed = await gunzipStreamingWithLimits(archiveBuffer);
      return inspectTarBuffer(decompressed, 'tar.gz');
    } catch (err) {
      if (err instanceof DecompressionLimitError) throw err;
      throw new ConversionFailedError('Failed to decompress gzip archive.');
    }
  }
  if (archiveBuffer.length >= 3 && archiveBuffer[0] === 0x42 && archiveBuffer[1] === 0x5a && archiveBuffer[2] === 0x68) {
    try {
      const decompressed = await decompressBzip2Async(archiveBuffer, unpackedBytesCap(archiveBuffer.length, ARCHIVE_SECURITY_LIMITS), { signal });
      return inspectTarBuffer(decompressed, 'tar.bz2');
    } catch (err) {
      throw bzip2ListingFailure(err, archiveBuffer.length, ARCHIVE_SECURITY_LIMITS);
    }
  }
  if (archiveBuffer.length >= 4 && archiveBuffer.subarray(0, 4).equals(ZSTD_MAGIC_LE)) {
    try {
      const decompressed = await decompressZstdNative(archiveBuffer);
      return inspectTarBuffer(decompressed, 'tar.zst');
    } catch (err) {
      // Typed decoder errors (bomb guard, malformed frame) already say what went wrong.
      if (err instanceof ConversionFailedError) throw err;
      throw new ConversionFailedError('Failed to decompress zstd archive.');
    }
  }
  return null;
}

async function inspectArchiveEntries(
  archiveBuffer: Buffer,
  options: { filename?: string; password?: string; signal?: AbortSignal } = {}
): Promise<InspectionBody> {
  if (!archiveBuffer || archiveBuffer.length === 0) {
    throw new ConversionFailedError('Archive buffer is empty.');
  }

  if (isZipArchive(archiveBuffer)) return inspectZipBuffer(archiveBuffer);
  if (isAlzArchive(archiveBuffer)) return inspectAlzBuffer(archiveBuffer);
  if (isArcArchive(archiveBuffer)) return inspectArcBuffer(archiveBuffer);
  if (isAceArchive(archiveBuffer)) return inspectAceBuffer(archiveBuffer);
  if (isClassicHfsBuffer(archiveBuffer)) {
    const volume = readClassicHfsVolume(archiveBuffer, ARCHIVE_SECURITY_LIMITS);
    const entries: ArchiveEntryMetadata[] = volume.entries.map((e) => ({
      name: e.name,
      uncompressedSize: e.size,
      compressedSize: e.size,
      isDirectory: false,
      isEncrypted: false,
      modifiedAt: e.mtimeMs > 0 ? new Date(e.mtimeMs).toISOString() : undefined,
    }));
    const totalUncompressedBytes = entries.reduce((sum, e) => sum + e.uncompressedSize, 0);
    const format = options.filename?.toLowerCase().endsWith('.dmg') ? 'dmg' : 'img';
    return {
      format,
      totalEntries: entries.length,
      totalUncompressedBytes,
      totalCompressedBytes: archiveBuffer.length,
      isEncrypted: false,
      entries,
    };
  }
  if (isSevenZipArchive(archiveBuffer)) return await inspect7zBuffer(archiveBuffer, options.password, options.signal, options.filename);
  if (isRarArchive(archiveBuffer)) return await inspectRarBuffer(archiveBuffer, options.password, options.signal, options.filename);

  const compressedTar = await inspectCompressedTarArchive(archiveBuffer, options.signal);
  if (compressedTar !== null) return compressedTar;

  // 5. lzip, lzop and RZ, which 7-Zip does not open: a tar is listed by its members, any other payload is the one file it holds
  const lzSource = sniffLzSource(archiveBuffer);
  if (lzSource !== null) return inspectLzSource(archiveBuffer, lzSource, options.filename, ARCHIVE_SECURITY_LIMITS, inspectTarBuffer);

  // 6. TAR
  if (archiveBuffer.length >= 512) {
    const magic = archiveBuffer.toString('ascii', 257, 262);
    if (magic.startsWith('ustar') || options.filename?.endsWith('.tar')) {
      return inspectTarBuffer(archiveBuffer, 'tar');
    }
  }

  const hint = options.filename ? path.extname(options.filename).toLowerCase() : '';
  if (hint === '.zip') return inspectZipBuffer(archiveBuffer);
  if (hint === '.alz') return inspectAlzBuffer(archiveBuffer);
  if (hint === '.arc') return inspectArcBuffer(archiveBuffer);
  if (hint === '.ace') return inspectAceBuffer(archiveBuffer);
  if (hint === '.7z') return await inspect7zBuffer(archiveBuffer, options.password, options.signal, options.filename);
  if (hint === '.rar') return await inspectRarBuffer(archiveBuffer, options.password, options.signal, options.filename);
  if (hint === '.tar') return inspectTarBuffer(archiveBuffer, 'tar');

  throw new ConversionFailedError('Unsupported or unrecognized archive format for inspection.');
}

/**
 * A failure that already names what is wrong with the archive (a limit, an unsupported method, a password, a collision,
 * a malformed stream, an unsafe entry). It keeps its class, and with it the HTTP status the routes derive from it;
 * only an untyped error is wrapped with the file name.
 */
