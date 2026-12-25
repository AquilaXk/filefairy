import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { readConfigVar } from '../config';
import { currentEnv } from '../config/env-parse';
import { FORMAT_REGISTRY } from '../registry';
import {
  ArchiveEncryptionUnavailableError,
  ConversionFailedError,
  ConversionOptions,
  ConversionResult,
  CorruptStreamError,
  DecompressionLimitError,
  PayloadLimitError,
  UnsupportedOptionError,
} from '../types';
import { read7zVarint, write7zVarint } from './archive-7z-varint';
export { read7zVarint, write7zVarint };
import {
  type ArchiveExtractionLimits,
  assertListedNamesSafe,
  exceedsArchiveRatio,
  listingBufferLimit,
  quotedEntryName,
} from './archive-extraction-safety';
import { compressBzip2Async } from './bzip2';
import { isWrapperSource, unpackWrapperSource } from './archive-wrapper-sources';
import { resolveArchiveCompressionLevel } from './archive-compression-level';
import { singleStreamPayload } from './archive-single-stream';
import { RAR4_FILE_FLAG_UNICODE, decodeRar4FileName, readRar4BlockHeader } from './archive-rar4-name';
import { extractRarWithSevenZipOr } from './archive-rar-seven-zip';
import {
  canonicalEntryPath,
  extractAceArchive,
  extractAlzArchive,
  extractArcArchive,
  extractClassicHfsArchive,
  isAceArchive,
  isAlzArchive,
  isArcArchive,
  isClassicHfsBuffer,
  matchArchiveGlob,
  readAceArchive,
  readAlzArchive,
  readArcArchive,
  readClassicHfsVolume,
} from 'filefairy-archive';
import { gzipInBlocks } from './deflate-blocks';
import { createZipBuffer, deflaterRunningAhead } from './zip-writer';
import { parseZstdFrameHeader, ZSTD_MAGIC_LE } from './zstd';
import { compressZstdNative, decompressZstdNative } from './zstd-native';
import { compressLzma, compressLzma2, type LzmaCompressOptions, type LzmaCompressResult } from './lzma-encoder';
import {
  isSplitArchive,
  parseSplitArchivePart,
  stitchMultiVolumeArchive,
  splitArchive,
  type SplitArchivePartInfo,
  type StitchedArchiveResult,
  createVirtualSpannedStream,
  stitchMultiVolumeToDisk,
  VirtualSpannedStream,
  MultiVolumeBufferOverflowError,
  MAX_STITCH_BUFFER_SIZE,
  validateAndSortSplitParts,
  validateMultiVolumeSequence,
  type VirtualSpannedPartSource,
  type VirtualSpannedStreamOptions,
  type SpannedArchiveMetadata,
} from './archive-split';
import { SandboxedBufferLimitError, rethrowSandboxUnavailable } from '../security/process-sandbox';
import { launchSandboxedBinary } from '../security/sandbox-launcher';
import { archivePasswordError, assertArchivePasswordSafe, unrarLinkRefusal } from './archive-password';
import { createEncryptedArchiveVia7zAsync } from './archive-encrypted';
import {
  compressWithZstdDict,
  decompressWithZstdDict,
  getPretrainedDictionary,
  DATA_DICTIONARY_JSON_CSV,
  OFFICE_XML_DICTIONARY,
  ZSTD_DICT_MAGIC,
  ZSTD_OFFICE_DICT_MAGIC,
  type ZstdDictOptions,
  ZstdDictionaryStreamCompressor,
  createZstdDictionaryTransformStream,
  type ZstdDictionaryStreamOptions,
} from './zstd-dict';
import { readSandboxOutput } from '../security/sandbox-output';
import {
  ARCHIVE_SECURITY_LIMITS,
  ZIP_PACKAGE_SOURCES,
  extractZipArchive,
  get7zBinaryPath,
  gunzipStreamingWithLimits,
  limitsOrDefault,
  resolveArchiveEntryCollisions,
  unreadableArchiveSource,
  zipEntriesWithFolders,
} from './archive-common';
import { createTarArchive, extractTarArchive } from './archive-tar';
import {
  compressXz,
  convertWithNative7z,
  create7zArchiveAsync,
  decompressXz,
  extract7zArchiveAsync,
  prepareEncryptedArchiveInput,
} from './archive-sevenzip';
import { repairZipArchive } from './archive-inspect';

export {
  ARCHIVE_SECURITY_LIMITS,
  SEVEN_ZIP_BINARY_CANDIDATES,
  SEVEN_ZIP_BINARY_NAMES,
  extractZipArchive,
  findSevenZipBinary,
  get7zBinaryPath,
  gunzipStreamingWithLimits,
  isZipBufferEncrypted,
  resolveArchiveEntryCollisions,
} from './archive-common';
export {
  TAR_DEFAULT_MTIME_SECONDS,
  buildTarEntryHeaders,
  createTarArchive,
  extractTarArchive,
  listTarEntries,
  readTarEntries,
  type TarEntry,
  type TarEntryHeaderSpec,
  type TarEntryType,
  type TarWriteInput,
  type TarWriteOptions,
} from './archive-tar';
export {
  compressXz,
  convertWithNative7z,
  create7zArchive,
  create7zArchiveAsync,
  decompressLzma,
  decompressLzma2,
  decompressXz,
  extract7zArchive,
  extract7zArchiveAsync,
  extractWithSpannedStream7z,
  listSevenZipEntries,
  packXz,
  packXzAsync,
  unpackXz,
} from './archive-sevenzip';
export { getZipBinaryPath, inspectArchive, repairZipArchive } from './archive-inspect';
export {
  matchArchiveGlob,
  canonicalEntryPath,
  compressLzma,
  compressLzma2,
  type LzmaCompressOptions,
  type LzmaCompressResult,
  isSplitArchive,
  parseSplitArchivePart,
  stitchMultiVolumeArchive,
  splitArchive,
  type SplitArchivePartInfo,
  type StitchedArchiveResult,
  createVirtualSpannedStream,
  stitchMultiVolumeToDisk,
  VirtualSpannedStream,
  MultiVolumeBufferOverflowError,
  MAX_STITCH_BUFFER_SIZE,
  validateAndSortSplitParts,
  validateMultiVolumeSequence,
  type VirtualSpannedPartSource,
  type VirtualSpannedStreamOptions,
  type SpannedArchiveMetadata,
  compressWithZstdDict,
  decompressWithZstdDict,
  getPretrainedDictionary,
  DATA_DICTIONARY_JSON_CSV,
  OFFICE_XML_DICTIONARY,
  ZSTD_DICT_MAGIC,
  ZSTD_OFFICE_DICT_MAGIC,
  type ZstdDictOptions,
  ZstdDictionaryStreamCompressor,
  createZstdDictionaryTransformStream,
  type ZstdDictionaryStreamOptions,
};


export async function createZipArchive(
  files: { filename: string; buffer: Buffer }[],
  options: ConversionOptions = {},
  archiveName = 'converted_files.zip'
): Promise<ConversionResult> {
  // Before the truthiness check below: a falsy non-string such as 0 must not silently skip encryption.
  assertArchivePasswordSafe(options.password);
  if (options.password) {
    const { p7z, collisionPolicy, resolvedFiles } = prepareEncryptedArchiveInput(files, options, 'zip');
    const encRes = await createEncryptedArchiveVia7zAsync(resolvedFiles, {
      p7z,
      archiveName,
      archiveType: 'zip',
      mimeType: 'application/zip',
      password: options.password,
      collisionPolicy,
      signal: options.signal,
    });
    if (encRes) return encRes;
    throw new ArchiveEncryptionUnavailableError('Failed to create encrypted ZIP archive.');
  }

  const resolvedFiles = resolveArchiveEntryCollisions(files, options.collisionPolicy || 'rename');
  if (resolvedFiles.length > ARCHIVE_SECURITY_LIMITS.MAX_FILES) {
    // The extractor refuses archives past this count, so the writer does not produce one.
    throw new PayloadLimitError(`ZIP archive would hold ${resolvedFiles.length} entries; the limit is ${ARCHIVE_SECURITY_LIMITS.MAX_FILES}.`);
  }
  const compressionLevel = resolveArchiveCompressionLevel(options.compressionLevel);
  const deflate = deflaterRunningAhead(resolvedFiles.map((file) => file.buffer), { parallelBlocks: true });
  const content = await createZipBuffer(zipEntriesWithFolders(resolvedFiles, compressionLevel), { deflate });

  return {
    buffer: content,
    mimeType: 'application/zip',
    filename: archiveName,
    size: content.length,
  };
}


/** The pre-trained dictionary a `zstdDict` option names; any other truthy value selects the JSON and CSV one. */
function zstdDictionaryOf(zstdDict: unknown): ReturnType<typeof getPretrainedDictionary> {
  return typeof zstdDict === 'string' && (zstdDict === 'office' || zstdDict === 'data') ? getPretrainedDictionary(zstdDict) : DATA_DICTIONARY_JSON_CSV;
}

/**
 * Decodes a .zst / .tar.zst payload. An explicit `zstdDict` option selects a pre-trained dictionary;
 * otherwise a frame that names one of the built-in dictionary ids is decoded with that dictionary. Any other stream is
 * decoded by libzstd (zstd-native.ts); the dictionary decoder stays in TypeScript.
 */
async function decodeZstdArchivePayload(payload: Buffer, zstdDict: unknown, signal: AbortSignal | undefined): Promise<Buffer> {
  if (zstdDict) return decompressWithZstdDict(payload, zstdDictionaryOf(zstdDict));
  if (payload.length >= ZSTD_MAGIC_LE.length + 1 && payload.subarray(0, ZSTD_MAGIC_LE.length).equals(ZSTD_MAGIC_LE)) {
    const { dictionaryId } = parseZstdFrameHeader(payload, 0);
    if (dictionaryId === ZSTD_DICT_MAGIC) return decompressWithZstdDict(payload, DATA_DICTIONARY_JSON_CSV);
    if (dictionaryId === ZSTD_OFFICE_DICT_MAGIC) return decompressWithZstdDict(payload, OFFICE_XML_DICTIONARY);
  }
  return decompressZstdNative(payload, { signal });
}

/** Longest one unrar extraction may run. */
const UNRAR_EXTRACT_TIMEOUT_MS = 30_000;
/** Memory cap (MiB) enforced on sandboxed unrar invocations. */
const UNRAR_MEMORY_LIMIT_MB = 512;
/** CPU time cap (seconds) enforced via RLIMIT_CPU on sandboxed unrar invocations. */
const UNRAR_CPU_SECONDS = Math.ceil(UNRAR_EXTRACT_TIMEOUT_MS / 1000);
/** Expected stdout size (bytes) for an unrar entry listing. */
const UNRAR_LISTING_EXPECTED_OUTPUT_BYTES = 4096;

/** unrar restores the Unix mode stored in the archive; the owner needs these bits to read and remove the result. */
const EXTRACTED_DIRECTORY_MODE = 0o700;
const EXTRACTED_FILE_MODE = 0o600;

/**
 * Gives the owner access to everything an extraction wrote (unrar restores stored Unix modes) and stops at maxEntries.
 */
function makeExtractedTreeAccessible(root: string, maxEntries = ARCHIVE_SECURITY_LIMITS.MAX_FILES): void {
  const pending = [root];
  let visited = 0;
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    fs.chmodSync(dir, EXTRACTED_DIRECTORY_MODE);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      visited += 1;
      if (visited > maxEntries) {
        throw new DecompressionLimitError(`Archive bomb detected: file count exceeds limit of ${maxEntries}`);
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) pending.push(fullPath);
      else if (entry.isFile()) fs.chmodSync(fullPath, EXTRACTED_FILE_MODE);
    }
  }
}


export function createRarArchive(
  files: { filename: string; buffer: Buffer }[],
  _options: ConversionOptions = {},
  _archiveName = 'converted_files.rar'
): ConversionResult {
  if (Array.isArray(files)) {
    throw new ConversionFailedError(
      "Target archive format 'rar' creation is not supported. RAR archive creation has been removed per D8; please use ZIP, 7z, or TAR."
    );
  }
  throw new ConversionFailedError(
    "Target archive format 'rar' creation is not supported. RAR archive creation has been removed per D8; please use ZIP, 7z, or TAR."
  );
}

let resolvedUnrarPath: string | null = null;
export function getUnrarBinaryPath(): string | null {
  if (currentEnv().UNRAR_PATH !== undefined) {
    const envPath = readConfigVar('UNRAR_PATH');
    // A value is authoritative, as P7ZIP_PATH is: a path that is no file means "no unrar", and the compressed RAR is read by 7-Zip.
    return envPath && fs.existsSync(envPath) ? envPath : null;
  }
  if (resolvedUnrarPath !== null) return resolvedUnrarPath || null;
  const fixedLocations = [
    '/usr/bin/unrar',
    '/usr/local/bin/unrar',
    '/opt/homebrew/bin/unrar',
    '/bin/unrar',
    '/usr/bin/rar',
  ];
  for (const loc of fixedLocations) {
    if (fs.existsSync(loc)) {
      resolvedUnrarPath = loc;
      return loc;
    }
  }
  const whichBins = ['/usr/bin/which', '/bin/which'];
  for (const whichBin of whichBins) {
    if (fs.existsSync(whichBin)) {
      try {
        const out = execFileSync(whichBin, ['unrar'], { stdio: 'pipe' }).toString().trim();
        if (out && fs.existsSync(out)) {
          resolvedUnrarPath = out;
          return out;
        }
      } catch { /* Environment or tool capability probe unavailable; fall back cleanly. */ }
    }
  }
  resolvedUnrarPath = '';
  return null;
}

function isRar4Signature(buf: Buffer): boolean {
  return buf[0] === 0x52 && buf[1] === 0x61 && buf[2] === 0x72 && buf[3] === 0x21 && buf[4] === 0x1a && buf[5] === 0x07 && buf[6] === 0x00;
}

function isRar5Signature(buf: Buffer): boolean {
  return buf[0] === 0x52 && buf[1] === 0x61 && buf[2] === 0x72 && buf[3] === 0x21 && buf[4] === 0x1a && buf[5] === 0x07 && buf[6] === 0x01 && buf[7] === 0x00;
}

function walkUnrarExtractedTree(
  extractDir: string,
  rarSize: number,
  entriesFilter: string[] | undefined,
  limits: ArchiveExtractionLimits
): { filename: string; buffer: Buffer }[] {
  const extracted: { filename: string; buffer: Buffer }[] = [];
  let totalUncompressedSize = 0;
  let filesOnDisk = 0;

  const walk = (dir: string, base: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const relPath = base ? `${base}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        throw new ConversionFailedError('Archive contains symbolic links, which are not permitted for security reasons');
      }
      if (entry.isDirectory()) {
        walk(fullPath, relPath);
        continue;
      }
      if (!entry.isFile()) continue;
      filesOnDisk += 1;
      if (filesOnDisk > limits.MAX_FILES) {
        throw new DecompressionLimitError(`Archive bomb detected: file count exceeds limit of ${limits.MAX_FILES}`);
      }
      totalUncompressedSize += fs.statSync(fullPath).size;
      if (totalUncompressedSize > limits.MAX_UNCOMPRESSED_SIZE) {
        throw new DecompressionLimitError(`Archive bomb detected: uncompressed size exceeds limit of ${limits.MAX_UNCOMPRESSED_SIZE} bytes (${Math.round(limits.MAX_UNCOMPRESSED_SIZE / (1024 * 1024))}MB)`);
      }
      if (exceedsArchiveRatio(totalUncompressedSize, rarSize, limits.MAX_RATIO)) {
        throw new DecompressionLimitError(`Archive bomb detected: compression ratio exceeds ${limits.MAX_RATIO}:1 limit`);
      }
      const sanitized = canonicalEntryPath(relPath);
      if (sanitized && matchArchiveGlob(sanitized, entriesFilter)) {
        extracted.push({ filename: sanitized, buffer: readSandboxOutput(fullPath) });
      }
    }
  };

  makeExtractedTreeAccessible(extractDir, limits.MAX_FILES);
  walk(extractDir, '');
  return extracted;
}

async function tryExtractRarWithUnrar(
  unrarBin: string,
  rarBuffer: Buffer,
  options: { password?: string; entries?: string[]; signal?: AbortSignal },
  limits: ArchiveExtractionLimits
): Promise<{ filename: string; buffer: Buffer }[] | null> {
  options.signal?.throwIfAborted();
  const tmpDir = os.tmpdir();
  const token = crypto.randomBytes(8).toString('hex');
  const tmpFile = path.join(tmpDir, `easyconvert_rar_${Date.now()}_${token}.rar`);
  const extractDir = path.join(tmpDir, `easyconvert_rar_out_${Date.now()}_${token}`);
  await fs.promises.writeFile(tmpFile, rarBuffer);
  await fs.promises.mkdir(extractDir, { recursive: true });

  try {
    const pwArgs = options.password ? ['-p'] : ['-p-'];
    const stdin = options.password ? Buffer.from(`${options.password}\n`, 'utf-8') : undefined;
    const runUnrar = async (args: string[], maxBuffer: number, expectedOutputBytes: number): Promise<Buffer> => {
      try {
        const result = await launchSandboxedBinary(unrarBin, args, {
          cwd: extractDir,
          workDir: extractDir,
          readDirs: [tmpFile],
          networkIsolated: true,
          timeoutMs: UNRAR_EXTRACT_TIMEOUT_MS,
          maxBuffer,
          memoryLimitMb: UNRAR_MEMORY_LIMIT_MB,
          maxFileSize: limits.MAX_UNCOMPRESSED_SIZE,
          rlimits: { cpuSeconds: UNRAR_CPU_SECONDS, coreBytes: 0 },
          stdin,
          signal: options.signal,
          expectedOutputBytes,
          autoStart: false,
        });
        return result.stdout;
      } catch (err) {
        if (options.signal?.aborted) throw err;
        rethrowSandboxUnavailable(err);
        if (err instanceof SandboxedBufferLimitError) {
          throw new DecompressionLimitError(
            `Archive bomb detected: uncompressed size exceeds limit of ${limits.MAX_UNCOMPRESSED_SIZE} bytes`
          );
        }
        throw archivePasswordError(err, { password: options.password, label: 'RAR archive', tool: 'unrar' }) ?? unrarLinkRefusal(err) ?? err;
      }
    };
    const listing = await runUnrar(['lb', ...pwArgs, tmpFile], listingBufferLimit(limits), UNRAR_LISTING_EXPECTED_OUTPUT_BYTES);
    assertListedNamesSafe(listing.toString('utf-8'), limits);
    await runUnrar(['x', '-idq', '-y', ...pwArgs, tmpFile, extractDir], limits.MAX_UNCOMPRESSED_SIZE, 0);
    return walkUnrarExtractedTree(extractDir, rarBuffer.length, options.entries, limits);
  } catch (err) {
    if (options.signal?.aborted) throw err;
    rethrowSandboxUnavailable(err);
    if (err instanceof ConversionFailedError) throw err;
    if (err instanceof Error && err.message.includes('Archive bomb detected')) throw err;
    return null;
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      if (fs.existsSync(extractDir)) {
        try { makeExtractedTreeAccessible(extractDir, limits.MAX_FILES); } catch { /* Best-effort permission normalization before archive cleanup. */ }
        fs.rmSync(extractDir, { recursive: true, force: true });
      }
    } catch { /* Best-effort temporary file/directory cleanup. */ }
  }
}

function extractStoredRar4(
  rarBuffer: Buffer,
  options: { password?: string; entries?: string[]; limits?: ArchiveExtractionLimits },
  limits: ArchiveExtractionLimits
): { filename: string; buffer: Buffer }[] {
  const files: { filename: string; buffer: Buffer }[] = [];
  let offset = 7;
  let totalUncompressedSize = 0;

  while (offset + 7 <= rarBuffer.length) {
    const block = readRar4BlockHeader(rarBuffer, offset);
    if (!block || block.headType === 0x7b) break;
    if (block.headType !== 0x74) {
      if (block.nextOffset <= offset) break;
      offset = block.nextOffset;
      continue;
    }

    if (files.length >= limits.MAX_FILES) {
      throw new DecompressionLimitError(`Archive bomb detected: file count exceeds limit of ${limits.MAX_FILES}`);
    }
    const { headFlags, headSize, packSize, unpSize, nameStart, nextOffset } = block;
    const fileCrc = rarBuffer.readUInt32LE(offset + 16);
    const method = rarBuffer[offset + 25];
    const nameSize = rarBuffer.readUInt16LE(offset + 26);

    if (unpSize > limits.MAX_UNCOMPRESSED_SIZE) {
      throw new DecompressionLimitError(
        `Archive bomb detected: uncompressed size exceeds limit of ${limits.MAX_UNCOMPRESSED_SIZE} bytes (${Math.round(limits.MAX_UNCOMPRESSED_SIZE / (1024 * 1024))}MB)`
      );
    }
    if (method !== 0x30) {
      return extractRarWithSevenZipOr(
        new ConversionFailedError(`Unsupported RAR compression method (0x${method.toString(16)}): unrar binary is required for compressed RAR archives`),
        get7zBinaryPath(),
        rarBuffer,
        options,
        limits
      );
    }

    if (nameStart + nameSize <= rarBuffer.length) {
      const filename = decodeRar4FileName(rarBuffer.subarray(nameStart, nameStart + nameSize), (headFlags & RAR4_FILE_FLAG_UNICODE) !== 0);
      const sanitizedName = canonicalEntryPath(filename);
      const dataOffset = offset + headSize;
      if (dataOffset + packSize > rarBuffer.length) {
        throw new CorruptStreamError('Corrupted RAR archive: truncated file data');
      }
      const fileView = rarBuffer.subarray(dataOffset, dataOffset + packSize);
      const computedCrc = zlib.crc32(fileView);
      if (computedCrc !== fileCrc) {
        throw new CorruptStreamError(`Corrupted RAR archive: CRC mismatch for ${quotedEntryName(filename)} (expected 0x${fileCrc.toString(16)}, got 0x${computedCrc.toString(16)})`);
      }
      totalUncompressedSize += fileView.length;
      if (totalUncompressedSize > limits.MAX_UNCOMPRESSED_SIZE) {
        throw new DecompressionLimitError(`Archive bomb detected: uncompressed size exceeds limit of ${limits.MAX_UNCOMPRESSED_SIZE} bytes (${Math.round(limits.MAX_UNCOMPRESSED_SIZE / (1024 * 1024))}MB)`);
      }
      if (exceedsArchiveRatio(totalUncompressedSize, rarBuffer.length, limits.MAX_RATIO)) {
        throw new DecompressionLimitError(`Archive bomb detected: compression ratio exceeds ${limits.MAX_RATIO}:1 limit`);
      }
      if (sanitizedName && matchArchiveGlob(sanitizedName, options.entries)) {
        files.push({ filename: sanitizedName, buffer: Buffer.from(fileView) });
      }
    }
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  return files;
}

export async function extractRarArchive(
  rarBuffer: Buffer,
  options: { password?: string; entries?: string[]; limits?: ArchiveExtractionLimits; signal?: AbortSignal } = {}
): Promise<{ filename: string; buffer: Buffer }[]> {
  options.signal?.throwIfAborted();
  const limits = limitsOrDefault(options.limits);
  if (!rarBuffer || rarBuffer.length < 14) {
    throw new CorruptStreamError('Invalid RAR archive: buffer too small');
  }
  const isRar4 = isRar4Signature(rarBuffer);
  const isRar5 = isRar5Signature(rarBuffer);
  if (!isRar4 && !isRar5) {
    throw new CorruptStreamError('Invalid RAR archive: signature mismatch');
  }

  assertArchivePasswordSafe(options.password);

  const unrarBin = getUnrarBinaryPath();
  if (unrarBin) {
    const extracted = await tryExtractRarWithUnrar(unrarBin, rarBuffer, options, limits);
    if (extracted !== null) return extracted;
  }

  if (isRar5) {
    return extractRarWithSevenZipOr(
      new ConversionFailedError('Unsupported RAR format: RAR5 compressed archives require unrar decompressor'),
      get7zBinaryPath(),
      rarBuffer,
      options,
      limits
    );
  }
  return extractStoredRar4(rarBuffer, options, limits);
}


function isTypedArchiveFailure(err: unknown): err is ConversionFailedError {
  return err instanceof ConversionFailedError && err.constructor !== ConversionFailedError;
}

/** A failure that is not the archive's to rename: one of its typed failures, or whatever stopped the job (its abort). */
function isPassThroughFailure(err: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || isTypedArchiveFailure(err);
}

const ARCHIVE_CONTAINER_FORMATS = new Set([
  'zip', 'alz', 'arc', 'ace', 'tar', 'gz', 'tgz', 'tar.gz', 'bz2', 'tar.bz2', 'tbz', 'tbz2',
  '7z', 'tar.7z', 'rar', 'zst', 'zstd', 'tar.zst', 'tzst', 'xz', 'txz', 'tar.xz',
  ...ZIP_PACKAGE_SOURCES, 'tar.bz',
]);

function isValidEmptyArchive(format: string, buffer: Buffer): boolean {
  if (format === 'zip') return buffer.length >= 22 && buffer[0] === 0x50 && buffer[1] === 0x4b;
  if (format === 'tar') return buffer.length >= 512 && buffer.subarray(0, 512).every((b) => b === 0);
  if (format === 'alz') {
    if (!isAlzArchive(buffer)) return false;
    try {
      return readAlzArchive(buffer).entries.length === 0;
    } catch {
      return false;
    }
  }
  if (format === 'arc') {
    if (!isArcArchive(buffer)) return false;
    try {
      return readArcArchive(buffer).entries.length === 0;
    } catch {
      return false;
    }
  }
  if (format === 'ace') {
    if (!isAceArchive(buffer)) return false;
    try {
      return readAceArchive(buffer).entries.length === 0;
    } catch {
      return false;
    }
  }
  if ((format === 'img' || format === 'dmg') && isClassicHfsBuffer(buffer)) {
    try {
      return readClassicHfsVolume(buffer).entries.length === 0;
    } catch {
      return false;
    }
  }
  return false;
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function assertDecompressedWithinLimits(uncompressedLength: number, compressedLength: number, includeRatioText = false): void {
  if (uncompressedLength > ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE) {
    throw new DecompressionLimitError(
      `Archive bomb detected: uncompressed size exceeds limit of ${ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE} bytes (500MB)`
    );
  }
  if (exceedsArchiveRatio(uncompressedLength, compressedLength, ARCHIVE_SECURITY_LIMITS.MAX_RATIO)) {
    const ratioNote = includeRatioText ? ` (${(uncompressedLength / compressedLength).toFixed(1)}:1)` : '';
    throw new DecompressionLimitError(
      `Archive bomb detected: compression ratio${ratioNote} exceeds ${ARCHIVE_SECURITY_LIMITS.MAX_RATIO}:1 limit`
    );
  }
}

function unpackTarOrSingleFile(uncompressed: Buffer, isTarFormat: boolean, baseName: string, options: ConversionOptions): { filename: string; buffer: Buffer }[] {
  if (isTarFormat || uncompressed.subarray(257, 262).toString('ascii') === 'ustar') {
    return extractTarArchive(uncompressed, options);
  }
  return [{ filename: baseName, buffer: uncompressed }];
}

async function extractCompressedStreamSource(
  src: string,
  effectiveBuffer: Buffer,
  effectiveFilename: string,
  baseName: string,
  options: ConversionOptions
): Promise<{ filename: string; buffer: Buffer }[] | null> {
  if (src === 'gz' || src === 'tgz' || src === 'tar.gz') {
    try {
      const uncompressed = await gunzipStreamingWithLimits(effectiveBuffer);
      return unpackTarOrSingleFile(uncompressed, src === 'tgz' || src === 'tar.gz', baseName, options);
    } catch (err) {
      if (isTypedArchiveFailure(err)) throw err;
      throw new ConversionFailedError(`Failed to decompress GZIP archive '${effectiveFilename}': ${errorMessageOf(err)}`);
    }
  }
  if (isWrapperSource(src)) {
    let label = src.toUpperCase();
    try {
      const unpacked = unpackWrapperSource(src, effectiveBuffer, ARCHIVE_SECURITY_LIMITS);
      label = unpacked.label;
      return unpacked.isTar ? extractTarArchive(unpacked.payload, options) : [{ filename: baseName, buffer: unpacked.payload }];
    } catch (err) {
      if (isTypedArchiveFailure(err)) throw err;
      throw new ConversionFailedError(`Failed to decompress ${label} archive '${effectiveFilename}': ${errorMessageOf(err)}`);
    }
  }
  if (src === 'zst' || src === 'zstd' || src === 'tar.zst' || src === 'tzst') {
    let uncompressed: Buffer;
    try {
      uncompressed = await decodeZstdArchivePayload(effectiveBuffer, options.zstdDict, options.signal);
    } catch (err) {
      if (err instanceof ConversionFailedError) throw err;
      throw new ConversionFailedError(`Failed to decompress zstd archive: ${errorMessageOf(err)}`);
    }
    assertDecompressedWithinLimits(uncompressed.length, effectiveBuffer.length, true);
    return unpackTarOrSingleFile(uncompressed, src === 'tar.zst' || src === 'tzst', baseName, options);
  }
  if (src === 'tar.xz' || src === 'txz' || src === 'xz') {
    try {
      const uncompressed = await decompressXz(effectiveBuffer, options);
      assertDecompressedWithinLimits(uncompressed.length, effectiveBuffer.length);
      return unpackTarOrSingleFile(uncompressed, src === 'tar.xz' || src === 'txz', baseName, options);
    } catch (err) {
      if (isPassThroughFailure(err, options.signal)) throw err;
      throw new ConversionFailedError(`Failed to decompress XZ archive '${effectiveFilename}': ${errorMessageOf(err)}`);
    }
  }
  return null;
}

async function extractCustomContainerSource(
  src: string,
  effectiveBuffer: Buffer,
  effectiveFilename: string,
  options: ConversionOptions
): Promise<{ filename: string; buffer: Buffer }[] | null> {
  const common = {
    password: options.password,
    entries: options.entries,
    collisionPolicy: options.collisionPolicy,
    signal: options.signal,
  };
  if (src === 'alz' || src === 'arc' || src === 'ace') {
    const label = src.toUpperCase();
    try {
      if (src === 'alz') return await extractAlzArchive(effectiveBuffer, common);
      if (src === 'arc') return await extractArcArchive(effectiveBuffer, common);
      return await extractAceArchive(effectiveBuffer, common);
    } catch (err) {
      if (isPassThroughFailure(err, options.signal)) throw err;
      throw new ConversionFailedError(`Failed to extract ${label} archive '${effectiveFilename}': ${errorMessageOf(err)}`);
    }
  }
  if ((src === 'img' || src === 'dmg') && isClassicHfsBuffer(effectiveBuffer)) {
    try {
      return extractClassicHfsArchive(effectiveBuffer, {
        entries: options.entries,
        collisionPolicy: options.collisionPolicy,
      }).files;
    } catch (err) {
      if (isTypedArchiveFailure(err)) throw err;
      throw new ConversionFailedError(`Failed to extract classic HFS disk image '${effectiveFilename}': ${errorMessageOf(err)}`);
    }
  }
  return null;
}

async function extractSourceArchiveEntries(
  src: string,
  effectiveBuffer: Buffer,
  effectiveFilename: string,
  baseName: string,
  options: ConversionOptions
): Promise<{ files: { filename: string; buffer: Buffer }[]; skippedLinks: string[] }> {
  let skippedLinks: string[] = [];

  if (src === 'zip' || ZIP_PACKAGE_SOURCES.has(src)) {
    try {
      const files = await extractZipArchive(effectiveBuffer, {
        ...options,
        onSkippedLinks: (names) => { skippedLinks = names; },
      });
      return { files, skippedLinks };
    } catch (err) {
      if (isTypedArchiveFailure(err)) throw err;
      throw new ConversionFailedError(`Failed to extract ZIP archive '${effectiveFilename}': ${errorMessageOf(err)}`);
    }
  }
  const customFiles = await extractCustomContainerSource(src, effectiveBuffer, effectiveFilename, options);
  if (customFiles !== null) return { files: customFiles, skippedLinks };
  if (src === 'tar') {
    try {
      return { files: extractTarArchive(effectiveBuffer, options), skippedLinks };
    } catch (err) {
      if (isTypedArchiveFailure(err)) throw err;
      throw new ConversionFailedError(`Failed to extract TAR archive '${effectiveFilename}': ${errorMessageOf(err)}`);
    }
  }
  if (src === 'rar') {
    try {
      let files = await extractRarArchive(effectiveBuffer, options);
      if (options.entries && options.entries.length > 0) {
        files = files.filter((f) => matchArchiveGlob(f.filename, options.entries));
      }
      return { files, skippedLinks };
    } catch (err: unknown) {
      if (isPassThroughFailure(err, options.signal)) throw err;
      throw new ConversionFailedError(`Failed to extract RAR archive '${effectiveFilename}': ${errorMessageOf(err)}`);
    }
  }
  if (src === '7z' || src === 'tar.7z') {
    try {
      const files = await extract7zArchiveAsync(effectiveBuffer, {
        ...options,
        onSkippedLinks: (names) => { skippedLinks = names; },
      });
      return { files, skippedLinks };
    } catch (err: unknown) {
      if (err instanceof ConversionFailedError) throw err;
      throw new ConversionFailedError(`Failed to extract 7z archive '${effectiveFilename}': ${errorMessageOf(err)}`);
    }
  }
  const streamFiles = await extractCompressedStreamSource(src, effectiveBuffer, effectiveFilename, baseName, options);
  return { files: streamFiles ?? [], skippedLinks };
}

async function compressZstdPayload(raw: Buffer, options: ConversionOptions): Promise<Buffer> {
  if (options.zstdDict) return compressWithZstdDict(raw, zstdDictionaryOf(options.zstdDict));
  return compressZstdNative(raw, { signal: options.signal });
}

async function encodeArchiveTarget(
  tgt: string,
  targetFormat: string,
  files: { filename: string; buffer: Buffer }[],
  options: ConversionOptions,
  baseName: string,
  effectiveFilename: string
): Promise<ConversionResult> {
  if (tgt === 'tar.gz' || tgt === 'tgz') {
    const tarResult = createTarArchive(files, options, `${baseName}.tar`);
    const gzipped = await gzipInBlocks(tarResult.buffer, resolveArchiveCompressionLevel(options.compressionLevel));
    return { buffer: gzipped, mimeType: 'application/gzip', filename: `${baseName}.${tgt}`, size: gzipped.length };
  }
  if (tgt === 'tar.bz2' || tgt === 'tbz2' || tgt === 'tbz') {
    const tarResult = createTarArchive(files, options, `${baseName}.tar`);
    const bz2Buffer = await compressBzip2Async(tarResult.buffer);
    return { buffer: bz2Buffer, mimeType: 'application/x-bzip-compressed-tar', filename: `${baseName}.${tgt}`, size: bz2Buffer.length };
  }
  if (tgt === 'bz2' || tgt === 'bz') {
    const { raw, filename, mimeType } = singleStreamPayload(files, options, { baseName, sourceFilename: effectiveFilename, target: tgt, streamMimeType: 'application/x-bzip2' }, createTarArchive);
    const bz2Buffer = await compressBzip2Async(raw);
    return { buffer: bz2Buffer, mimeType, filename, size: bz2Buffer.length };
  }
  if (tgt === '7z' || tgt === 'tar.7z') {
    return create7zArchiveAsync(files, options, `${baseName}.${tgt}`, { signal: options.signal });
  }
  if (tgt === 'rar') {
    throw new ConversionFailedError(
      "Target archive format 'rar' creation is not supported. RAR archive creation has been removed per D8; please use ZIP, 7z, or TAR."
    );
  }
  if (tgt === 'tar') {
    return createTarArchive(files, options, `${baseName}.tar`);
  }
  if (tgt === 'gz') {
    const { raw, filename, mimeType } = singleStreamPayload(files, options, { baseName, sourceFilename: effectiveFilename, target: tgt, streamMimeType: 'application/gzip' }, createTarArchive);
    const gzipped = await gzipInBlocks(raw, resolveArchiveCompressionLevel(options.compressionLevel));
    return { buffer: gzipped, mimeType, filename, size: gzipped.length };
  }
  if (tgt === 'tar.zst') {
    const tarResult = createTarArchive(files, options, `${baseName}.tar`);
    const zstdBuffer = await compressZstdPayload(tarResult.buffer, options);
    return { buffer: zstdBuffer, mimeType: 'application/x-zstd-compressed-tar', filename: `${baseName}.${tgt}`, size: zstdBuffer.length };
  }
  if (tgt === 'zst' || tgt === 'zstd') {
    const { raw, filename, mimeType } = singleStreamPayload(files, options, { baseName, sourceFilename: effectiveFilename, target: tgt, streamMimeType: 'application/zstd' }, createTarArchive);
    const zstdBuffer = await compressZstdPayload(raw, options);
    return { buffer: zstdBuffer, mimeType, filename, size: zstdBuffer.length };
  }
  if (tgt === 'tar.xz' || tgt === 'txz') {
    const tarResult = createTarArchive(files, options, `${baseName}.tar`);
    const xzBuffer = await compressXz(tarResult.buffer, options);
    return { buffer: xzBuffer, mimeType: 'application/x-xz-compressed-tar', filename: `${baseName}.${tgt}`, size: xzBuffer.length };
  }
  if (tgt === 'xz') {
    const { raw, filename, mimeType } = singleStreamPayload(files, options, { baseName, sourceFilename: effectiveFilename, target: tgt, streamMimeType: 'application/x-xz' }, createTarArchive);
    const xzBuffer = await compressXz(raw, options);
    return { buffer: xzBuffer, mimeType, filename, size: xzBuffer.length };
  }
  if (tgt === 'zip') {
    return createZipArchive(files, options, `${baseName}.zip`);
  }
  throw new ConversionFailedError(
    `Unsupported archive target format '${targetFormat}': foreign formats must not silently fall back to ZIP.`
  );
}

export async function convertArchive(
  inputBuffer: Buffer,
  sourceFormat: string,
  targetFormat: string,
  options: ConversionOptions = {},
  originalFilename: string
): Promise<ConversionResult> {
  let effectiveBuffer = inputBuffer;
  let effectiveSourceFormat = sourceFormat.toLowerCase();
  let effectiveFilename = originalFilename;

  const multiParts = options.archiveParts;
  if (multiParts && Array.isArray(multiParts) && multiParts.length > 0) {
    const stitched = stitchMultiVolumeArchive(multiParts);
    effectiveBuffer = stitched.buffer;
    effectiveFilename = stitched.baseFilename;
    effectiveSourceFormat = stitched.format || effectiveSourceFormat;
  } else if (isSplitArchive(originalFilename)) {
    const stitched = stitchMultiVolumeArchive([{ filename: originalFilename, buffer: inputBuffer }]);
    effectiveBuffer = stitched.buffer;
    effectiveFilename = stitched.baseFilename;
    effectiveSourceFormat = stitched.format || effectiveSourceFormat;
  }

  const baseName = effectiveFilename.replace(/\.[^/.]+$/, '');
  const src = effectiveSourceFormat;
  const tgt = targetFormat.toLowerCase();

  if (options.repair) {
    if (src !== 'zip' && tgt !== 'zip') {
      throw new UnsupportedOptionError('Archive repair mode is only supported for ZIP archives.');
    }
    const repairedBuffer = await repairZipArchive(effectiveBuffer, options);
    return { buffer: repairedBuffer, mimeType: 'application/zip', filename: `${baseName}.zip`, size: repairedBuffer.length };
  }

  assertArchivePasswordSafe(options.password);
  if (options.password && tgt !== 'zip' && tgt !== '7z') {
    throw new UnsupportedOptionError(`Target archive format '${tgt}' does not support password encryption.`);
  }

  if (options.useNative7z) {
    const native7zRes = convertWithNative7z(effectiveBuffer, src, tgt, options, effectiveFilename);
    if (native7zRes) {
      if (options.splitVolumeBytes && options.splitVolumeBytes > 0) {
        return { ...native7zRes, parts: splitArchive(native7zRes.buffer, native7zRes.filename, options.splitVolumeBytes) };
      }
      return native7zRes;
    }
  }

  let { files, skippedLinks } = await extractSourceArchiveEntries(src, effectiveBuffer, effectiveFilename, baseName, options);

  if (files.length === 0) {
    if (isValidEmptyArchive(src, effectiveBuffer)) {
      // Valid empty archive: retain files = [] so empty target archive is generated
    } else if (ARCHIVE_CONTAINER_FORMATS.has(src)) {
      throw new ConversionFailedError(
        `Failed to extract any files from source archive '${effectiveFilename}' (corrupt or invalid archive format)`
      );
    } else if (FORMAT_REGISTRY[src]?.category === 'archive') {
      throw unreadableArchiveSource(src);
    } else {
      files = [{ filename: effectiveFilename, buffer: effectiveBuffer }];
    }
  }

  const result = await encodeArchiveTarget(tgt, targetFormat, files, options, baseName, effectiveFilename);
  if (skippedLinks.length > 0) result.skippedLinks = skippedLinks;

  if (options.splitVolumeBytes && options.splitVolumeBytes > 0) {
    return { ...result, parts: splitArchive(result.buffer, result.filename, options.splitVolumeBytes) };
  }
  return result;
}

export async function convertToArchive(
  inputBuffer: Buffer,
  options: ConversionOptions = {},
  originalFilename: string
): Promise<ConversionResult> {
  const baseName = originalFilename.replace(/\.[^/.]+$/, '');
  return createZipArchive(
    [{ filename: originalFilename, buffer: inputBuffer }],
    options,
    `${baseName}.zip`
  );
}
