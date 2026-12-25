import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  ArchiveCollisionPolicy,
  ArchiveEncryptionUnavailableError,
  ArchiveEntryCollisionError,
  ConversionFailedError,
  ConversionOptions,
  ConversionResult,
  CorruptStreamError,
  EngineUnavailableError,
  PayloadLimitError,
  UnsupportedOptionError,
} from '../types';
import { stageTimeoutMs } from './job-time';
import { write7zVarint } from './archive-7z-varint';
import {
  type ArchiveExtractionLimits,
  NativeRenameUnsupportedError,
  UnreadableArchiveError,
  UnsafeArchiveError,
  cleanupDirectoryTree,
  extractArchiveContained,
  extractArchiveContainedSync,
  hasTarMagic,
  parse7zTechnicalListing,
  quotedEntryName,
  sanitizeLeafFilename,
  stripSevenZipPasswordPrompt,
} from './archive-extraction-safety';
import { withExtractionNotes } from './archive-alternate-streams';
import { resolveArchiveCompressionLevel } from './archive-compression-level';
import { canonicalEntryPath, matchArchiveGlob, safeCanonicalArchivePath } from 'filefairy-archive';
import { decodeLzma, decodeLzma2 } from './lzma-decoder';
import { packXzStream, unpackXzStream } from './xz-format';
import { AesKeyCache, AesKeyMissingError, aesKeyRequestOf } from './archive-sevenzip-aes';
import { createSevenZipFolderDecoder } from './archive-sevenzip-coders';
import {
  classifySevenZipAttributes,
  collectSevenZipAesProperties,
  listSevenZipArchive,
  readSevenZipArchive,
  type SevenZipEntry,
  type SevenZipListing,
  type SevenZipReadLimits,
} from './sevenzip-reader';
import { compressLzma, compressLzma2, compressLzma2Async, compressLzmaAsync } from './lzma-encoder';
import { availableCpus } from '../workers/available-cpus';
import { CPU_POOL_MIN_BYTES, CPU_POOL_TASK_TIMEOUT_MS, getCpuPool } from '../workers/cpu-pool';
import { withCpuThreadBudget } from '../workers/cpu-thread-budget';
import { stitchMultiVolumeToDisk, validateAndSortSplitParts, type VirtualSpannedPartSource } from './archive-split';
import { resolveSandboxedCommand, rethrowSandboxUnavailable, execFileSyncConfined, getSanitizedEnvironment } from '../security/process-sandbox';
import { compressWithNativeXz, decompressWithNativeXz } from './xz-native';
import {
  MAX_ENCRYPTION_LISTING_BYTES,
  SEVEN_ZIP_ASK_PASSWORD_SWITCH,
  assertArchivePasswordSafe,
  assertEncryptedArchiveInputWithinLimits,
  assertZipPasswordSupported,
  execFileSyncWithPasswordStdin,
  sevenZipCreatePasswordInput,
  walkArchiveTreePaths,
} from './archive-password';
import { launchSandboxedBinary } from '../security/sandbox-launcher';
import { assertCreatedArchiveEncrypted, createEncryptedArchiveVia7z, createEncryptedArchiveVia7zAsync, resolveEncryptedStagingEntries } from './archive-encrypted';
import { readSandboxOutputAsync, readSandboxOutputIfPresent } from '../security/sandbox-output';
import { ARCHIVE_SECURITY_LIMITS, get7zBinaryPath, limitsOrDefault, resolveArchiveEntryCollisions } from './archive-common';

// ============================================================================
// Pure TypeScript LZMA & LZMA2 Decompression Engine (see lzma-decoder.ts)
// ============================================================================

export function decompressLzma(
  input: Buffer | Uint8Array,
  props: Buffer | Uint8Array,
  unpackSize: number
): Buffer {
  if (unpackSize === 0) {
    return Buffer.alloc(0);
  }
  const out = decodeLzma(input, props, unpackSize, ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE);
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

/** Decodes an LZMA2 stream; `unpackSize` is the size the container states, which the stream must produce. */
export function decompressLzma2(
  input: Buffer | Uint8Array,
  _props: Buffer | Uint8Array,
  unpackSize: number
): Buffer {
  const out = decodeLzma2(input, ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE, unpackSize);
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}


/**
 * Pure TypeScript .xz packager (The .xz File Format 1.1.0; see xz-format.ts).
 */
export function packXz(uncompressed: Buffer, options: ConversionOptions = {}): Buffer {
  return packXzStream(uncompressed, compressLzma2(uncompressed, { level: resolveArchiveCompressionLevel(options.compressionLevel) }));
}

/** `packXz` with the LZMA2 stream built on a pool thread, so a large input does not hold the event loop. */
export async function packXzAsync(
  uncompressed: Buffer,
  options: ConversionOptions = {},
  runtime: { signal?: AbortSignal } = {}
): Promise<Buffer> {
  return packXzStream(
    uncompressed,
    await compressLzma2Async(uncompressed, { level: resolveArchiveCompressionLevel(options.compressionLevel), signal: runtime.signal })
  );
}

/**
 * Pure TypeScript .xz unpacker: any number of blocks and streams, branch and Delta filters in front of LZMA2, every check verified.
 */
export function unpackXz(buf: Buffer): Buffer {
  return unpackXzStream(buf, ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE);
}

/**
 * Compresses to .xz. The native `xz` does the work as a sandboxed child process when it is installed; when it cannot,
 * the pure encoder runs on a pool thread, which keeps the event loop free either way. A host that cannot confine the
 * child refuses the request (SandboxUnavailableError) before any spawn instead of choosing another engine, and a run
 * past the stage limit is a CpuTaskTimeoutError. Any other native failure falls back to the pure encoder, which writes
 * a stream of its own; it never returns a placeholder.
 */
export async function compressXz(inputBuffer: Buffer, options: ConversionOptions = {}): Promise<Buffer> {
  const level = resolveArchiveCompressionLevel(options.compressionLevel);
  const native = await compressWithNativeXz(level, inputBuffer, options, ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE);
  return native ?? packXzAsync(inputBuffer, options, { signal: options.signal });
}

/**
 * Decodes an .xz file. The native `xz` does the work as a sandboxed child process and refuses a stream it ran on with
 * a typed error (see `decompressWithNativeXz`); the in-process reader decodes only when the native binary is missing
 * or cannot judge the stream.
 */
export async function decompressXz(inputBuffer: Buffer, options: ConversionOptions = {}): Promise<Buffer> {
  if (inputBuffer.length < 32) {
    throw new CorruptStreamError('Invalid XZ archive: buffer too small');
  }
  const native = await decompressWithNativeXz(inputBuffer, options, ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE);
  return native ?? unpackXz(inputBuffer);
}

/** Names 7-Zip gives the intermediate tar when it unpacks a compressed tarball. */
const INTERMEDIATE_TAR_NAMES = new Set(['input.tar', 'input']);

const NATIVE_7Z_SUPPORTED_EXTRACT = new Set([
  'zip', '7z', 'rar', 'tar', 'gz', 'gzip', 'tgz', 'tar.gz',
  'bz2', 'bzip2', 'tbz2', 'tar.bz2', 'xz', 'txz', 'tar.xz',
]);

const NATIVE_7Z_SUPPORTED_TARGETS = new Set([
  '7z', 'zip', 'tar', 'tar.gz', 'tgz', 'tar.bz2', 'tbz2', 'tbz', 'tar.xz', 'txz',
]);

const COMPRESSED_TAR_SOURCES = new Set(['tgz', 'tbz2', 'tbz', 'txz']);

const NATIVE_7Z_TAR_WRAPPER_TYPES: Readonly<Record<string, string>> = {
  'tar.gz': 'gzip',
  tgz: 'gzip',
  'tar.bz2': 'bzip2',
  tbz2: 'bzip2',
  tbz: 'bzip2',
  'tar.xz': 'xz',
  txz: 'xz',
};

const NATIVE_7Z_MIME_TYPES: Readonly<Record<string, string>> = {
  zip: 'application/zip',
  '7z': 'application/x-7z-compressed',
  tar: 'application/x-tar',
  'tar.gz': 'application/gzip',
  tgz: 'application/gzip',
  'tar.bz2': 'application/x-bzip-compressed-tar',
  tbz2: 'application/x-bzip-compressed-tar',
  tbz: 'application/x-bzip-compressed-tar',
  'tar.xz': 'application/x-xz-compressed-tar',
  txz: 'application/x-xz-compressed-tar',
};

function native7zInputExtension(src: string): string {
  if (src.startsWith('tar.')) return src;
  if (src.includes('.')) return src.split('.').pop()!;
  return src;
}

function isZstdRoute(sourceFormat: string, targetFormat: string, options: ConversionOptions): boolean {
  return Boolean(
    options.zstdDict ||
      sourceFormat.includes('zst') ||
      sourceFormat.includes('zstd') ||
      targetFormat.includes('zst') ||
      targetFormat.includes('zstd')
  );
}

interface Native7zExtractionResult {
  extractDir: string;
  entryCount: number;
  skippedLinks: string[];
  alternateStreams: number;
}

function extractInputForNative7z(
  p7zBin: string,
  workDir: string,
  inputBuffer: Buffer,
  src: string,
  options: ConversionOptions,
  originalFilename: string
): Native7zExtractionResult {
  const inputPath = path.join(workDir, `input.${native7zInputExtension(src)}`);
  fs.writeFileSync(inputPath, inputBuffer);

  let extractDir = path.join(workDir, 'extracted');
  fs.mkdirSync(extractDir, { recursive: true });

  if (!NATIVE_7Z_SUPPORTED_EXTRACT.has(src)) {
    const destPath = path.join(extractDir, sanitizeLeafFilename(originalFilename || `file.${src}`));
    fs.writeFileSync(destPath, inputBuffer);
    return { extractDir, entryCount: 1, skippedLinks: [], alternateStreams: 0 };
  }

  const outerRequest = {
    p7zBin,
    archivePath: inputPath,
    extractDir,
    cwd: workDir,
    timeoutMs: 60000,
    maxBuffer: ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE,
    limits: ARCHIVE_SECURITY_LIMITS,
    label: `${src.toUpperCase()} archive`,
    archiveName: originalFilename,
    password: options.password,
    skipLinks: options.skipLinks,
    collisionPolicy: options.collisionPolicy,
  };
  let tree = extractArchiveContainedSync(outerRequest);
  let skippedLinks = tree.skippedLinks;
  const alternateStreams = tree.alternateStreams;

  if (src.startsWith('tar.') || COMPRESSED_TAR_SOURCES.has(src)) {
    const intermediate =
      tree.files.length === 1 && (INTERMEDIATE_TAR_NAMES.has(tree.files[0].relPath) || hasTarMagic(tree.files[0].absPath))
        ? tree.files[0]
        : null;
    if (intermediate) {
      const tarDir = path.join(workDir, 'extracted-tar');
      fs.mkdirSync(tarDir, { recursive: true });
      tree = extractArchiveContainedSync({
        ...outerRequest,
        archivePath: intermediate.absPath,
        extractDir: tarDir,
        password: undefined,
        ratioBaseBytes: inputBuffer.length,
      });
      skippedLinks = [...skippedLinks, ...tree.skippedLinks];
      extractDir = tarDir;
    }
  }
  return { extractDir, entryCount: tree.entryCount, skippedLinks, alternateStreams };
}

function packTargetWithNative7z(
  p7zBin: string,
  workDir: string,
  extractDir: string,
  outputPath: string,
  tgt: string,
  options: ConversionOptions
): boolean {
  const tarWrapperType = NATIVE_7Z_TAR_WRAPPER_TYPES[tgt];
  if (tarWrapperType) {
    const tarPath = path.join(workDir, 'archive.tar');
    const rTar = resolveSandboxedCommand(p7zBin, ['a', '-y', '-ttar', tarPath, '.'], { networkIsolated: true, workDir });
    execFileSyncConfined(rTar.binary, rTar.args, { cwd: extractDir, env: getSanitizedEnvironment({}, true, workDir), timeout: 60000 });
    const rWrap = resolveSandboxedCommand(p7zBin, ['a', '-y', `-t${tarWrapperType}`, outputPath, tarPath], { networkIsolated: true, workDir });
    execFileSyncConfined(rWrap.binary, rWrap.args, { cwd: workDir, env: getSanitizedEnvironment({}, true, workDir), timeout: 60000 });
    return true;
  }

  if (tgt !== '7z' && tgt !== 'zip' && tgt !== 'tar') return false;

  const isEncryptedTarget = Boolean(options.password) && (tgt === 'zip' || tgt === '7z');
  if (isEncryptedTarget) {
    assertEncryptedArchiveInputWithinLimits(walkArchiveTreePaths(extractDir));
  }
  const pwCreateArgs: string[] = [];
  if (options.password) {
    if (tgt === '7z') pwCreateArgs.push('-mhe=on', SEVEN_ZIP_ASK_PASSWORD_SWITCH);
    else if (tgt === 'zip') pwCreateArgs.push('-mem=AES256', SEVEN_ZIP_ASK_PASSWORD_SWITCH);
  }
  const pwCreateInput = isEncryptedTarget ? sevenZipCreatePasswordInput(options.password!) : undefined;
  const rCreate = resolveSandboxedCommand(p7zBin, ['a', '-y', `-t${tgt}`, ...pwCreateArgs, outputPath, '.'], { networkIsolated: true, workDir });
  const createOptions = { cwd: extractDir, env: getSanitizedEnvironment({}, true, workDir), timeout: 60000 };
  if (pwCreateInput) {
    execFileSyncWithPasswordStdin(rCreate.binary, rCreate.args, { ...createOptions, input: pwCreateInput });
  } else {
    execFileSyncConfined(rCreate.binary, rCreate.args, createOptions);
  }
  if (isEncryptedTarget) {
    assertCreatedArchiveEncrypted(p7zBin, outputPath, tgt, workDir);
  }
  return true;
}

export function convertWithNative7z(
  inputBuffer: Buffer,
  sourceFormat: string,
  targetFormat: string,
  options: ConversionOptions = {},
  originalFilename = 'file'
): ConversionResult | null {
  const tgt = targetFormat.toLowerCase();
  assertArchivePasswordSafe(options.password);

  if (options.password && tgt !== 'zip' && tgt !== '7z') {
    throw new UnsupportedOptionError(`Target archive format '${tgt}' does not support password encryption.`);
  }
  if (tgt === 'zip') assertZipPasswordSupported(options.password);

  const p7zBin = get7zBinaryPath();
  if (!p7zBin) {
    if (options.password) {
      throw new ArchiveEncryptionUnavailableError(
        'Archive encryption is unavailable: native 7z binary is required for encrypted archives.'
      );
    }
    return null;
  }

  if (isZstdRoute(sourceFormat, targetFormat, options) || !NATIVE_7Z_SUPPORTED_TARGETS.has(tgt)) {
    return null;
  }

  const src = sourceFormat.toLowerCase().trim();
  const baseName = originalFilename ? originalFilename.replace(/\.[^/.]+$/, '') : 'converted';
  const workDir = path.join(os.tmpdir(), `easyconvert_7z_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    const { extractDir, entryCount, skippedLinks, alternateStreams } = extractInputForNative7z(
      p7zBin, workDir, inputBuffer, src, options, originalFilename
    );
    if (entryCount === 0) return null;

    const outputPath = path.join(workDir, `output.${tgt}`);
    if (!packTargetWithNative7z(p7zBin, workDir, extractDir, outputPath, tgt, options)) return null;

    const outputBuffer = readSandboxOutputIfPresent(outputPath);
    if (outputBuffer === null) return null;

    const mime = NATIVE_7Z_MIME_TYPES[tgt] ?? 'application/octet-stream';
    const converted: ConversionResult = { buffer: outputBuffer, mimeType: mime, filename: `${baseName}.${tgt}`, size: outputBuffer.length };
    return withExtractionNotes(converted, { skippedLinks, alternateStreams });
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (err instanceof ConversionFailedError && !(err instanceof UnreadableArchiveError) && !(err instanceof EngineUnavailableError)) {
      throw err;
    }
    return null;
  } finally {
    cleanupDirectoryTree(workDir);
  }
}

/**
 * Extracts a multi-volume split archive with the 7-Zip CLI through the contained pipeline.
 * The parts are spooled to one seekable temporary file in O(1) memory (`stitchMultiVolumeToDisk`) so the
 * archive can be listed and vetted before anything is extracted; a zero-disk stdin stream cannot be listed first.
 * Unsafe, oversized or unreadable archives throw a typed error.
 */
export async function extractWithSpannedStream7z(
  parts: Array<string | VirtualSpannedPartSource | { filename: string; buffer: Buffer }>,
  extractDir: string,
  options: {
    timeoutMs?: number;
    maxBuffer?: number;
    password?: string;
    /** Leave link entries out of the extraction and report them instead of rejecting the archive. */
    skipLinks?: boolean;
    collisionPolicy?: ArchiveCollisionPolicy;
    signal?: AbortSignal;
  } = {}
): Promise<{
  extractedFiles: string[];
  totalBytes: number;
  baseFilename: string;
  /** Number of files and directories extracted. */
  entryCount: number;
  skippedLinks: string[];
  alternateStreams: number;
}> {
  const p7zBin = get7zBinaryPath();
  if (!p7zBin) {
    throw new EngineUnavailableError('7-Zip', 'binary (7z/7za/7zr) not found on system');
  }

  const { sortedParts, metadata } = validateAndSortSplitParts(parts);
  const resolvedExtractDir = path.resolve(extractDir);
  if (!fs.existsSync(resolvedExtractDir)) {
    fs.mkdirSync(resolvedExtractDir, { recursive: true });
  }

  const typeSwitch = SPANNED_ARCHIVE_TYPE_SWITCHES[metadata.format];
  const uniqueSuffix = crypto.randomBytes(6).toString('hex');
  const tempDiskFile = path.join(os.tmpdir(), `spanned_stitch_${Date.now()}_${uniqueSuffix}`);
  try {
    await stitchMultiVolumeToDisk(sortedParts, tempDiskFile);
    const tree = await extractArchiveContained({
      p7zBin,
      archivePath: tempDiskFile,
      extractDir: resolvedExtractDir,
      cwd: resolvedExtractDir,
      timeoutMs: stageTimeoutMs(options, 60000),
      maxBuffer: options.maxBuffer ?? ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE,
      limits: ARCHIVE_SECURITY_LIMITS,
      label: 'archive',
      password: options.password,
      typeFlag: typeSwitch,
      skipLinks: options.skipLinks,
      collisionPolicy: options.collisionPolicy,
      signal: options.signal,
    });
    return {
      extractedFiles: tree.files.map((file) => file.relPath),
      totalBytes: tree.totalBytes,
      baseFilename: metadata.baseFilename,
      entryCount: tree.entryCount,
      skippedLinks: tree.skippedLinks,
      alternateStreams: tree.alternateStreams,
    };
  } finally {
    try {
      if (fs.existsSync(tempDiskFile)) {
        fs.unlinkSync(tempDiskFile);
      }
    } catch { /* Best-effort temporary file/directory cleanup. */ }
  }
}

/** 7z `-t` switches for the container types a multi-volume part list can resolve to. */
const SPANNED_ARCHIVE_TYPE_SWITCHES: Record<string, string | undefined> = {
  tar: '-ttar',
  zip: '-tzip',
  '7z': '-t7z',
  rar: '-trar',
};

// ============================================================================
// 7z Archive Creation with Authentic Compression
// ============================================================================

type SevenZipCoderType = 'lzma' | 'lzma2' | 'deflate' | 'copy';

/** What the archive writer needs to know before any stream is compressed: the streams, their sizes and checksums. */
interface SevenZipPlan {
  files: { filename: string; buffer: Buffer }[];
  coderType: SevenZipCoderType;
  compressionLevel: number;
  isSolid: boolean;
  /** One buffer per pack stream: the concatenation of all files when solid, otherwise one per file. */
  inputs: Buffer[];
  unpackSizes: number[];
  crcs: number[];
  solidCrc: number;
  totalUnpackSize: number;
  totalInputBytes: number;
}

interface SevenZipPackedStream {
  buffer: Buffer;
  props: Buffer;
}

/** Normalizes encrypted staging paths, checks MAX_FILES, and requires native 7z before staging plaintext. */
export function prepareEncryptedArchiveInput(
  files: { filename: string; buffer: Buffer }[],
  options: ConversionOptions,
  format: 'zip' | '7z'
): { p7z: string; collisionPolicy: ArchiveCollisionPolicy; resolvedFiles: { filename: string; buffer: Buffer }[] } {
  const collisionPolicy = options.collisionPolicy || 'rename';
  const resolvedFiles = resolveEncryptedStagingEntries(files, collisionPolicy);
  if (resolvedFiles.length > ARCHIVE_SECURITY_LIMITS.MAX_FILES) {
    throw new PayloadLimitError(`${format === 'zip' ? 'ZIP' : '7z'} archive would hold ${resolvedFiles.length} entries; the limit is ${ARCHIVE_SECURITY_LIMITS.MAX_FILES}.`);
  }
  const p7z = get7zBinaryPath();
  if (!p7z) {
    throw new ArchiveEncryptionUnavailableError(
      `Archive encryption is unavailable: native 7z binary is required for encrypted ${format} archives.`
    );
  }
  return { p7z, collisionPolicy, resolvedFiles };
}

/** The checks and the plan shared by the synchronous and the pool-backed writers; the encrypted path is complete here. */
function prepare7zArchive(
  files: { filename: string; buffer: Buffer }[],
  options: ConversionOptions,
  archiveName: string
): { encrypted: ConversionResult } | { plan: SevenZipPlan } {
  assertArchivePasswordSafe(options.password);
  if (options.password) {
    const { p7z, collisionPolicy, resolvedFiles } = prepareEncryptedArchiveInput(files, options, '7z');
    const encRes = createEncryptedArchiveVia7z(resolvedFiles, {
      p7z, archiveName, archiveType: '7z', mimeType: 'application/x-7z-compressed',
      password: options.password, collisionPolicy,
    });
    if (encRes) return { encrypted: encRes };
    throw new ArchiveEncryptionUnavailableError('Failed to create encrypted 7z archive.');
  }
  files = resolveArchiveEntryCollisions(files, options.collisionPolicy || 'rename');

  const compressionLevel = resolveArchiveCompressionLevel(options.compressionLevel);
  const isCompressed = compressionLevel > 0;

  let coderType: SevenZipCoderType;
  if (options.archiveCoder) {
    coderType = options.archiveCoder;
  } else if (!isCompressed) {
    coderType = 'copy';
  } else {
    coderType = 'lzma2';
  }

  const isSolid = Boolean(options.solid && files.length > 1);
  const unpackSizes: number[] = [];
  const crcs: number[] = [];
  let totalInputBytes = 0;
  for (const f of files) {
    unpackSizes.push(f.buffer.length);
    crcs.push(zlib.crc32(f.buffer));
    totalInputBytes += f.buffer.length;
  }

  let inputs: Buffer[];
  let solidCrc = 0;
  let totalUnpackSize = 0;
  if (isSolid) {
    const solidBuffer = Buffer.concat(files.map(f => f.buffer));
    totalUnpackSize = solidBuffer.length;
    solidCrc = zlib.crc32(solidBuffer);
    inputs = [solidBuffer];
  } else {
    inputs = files.map(f => f.buffer);
  }
  return {
    plan: { files, coderType, compressionLevel, isSolid, inputs, unpackSizes, crcs, solidCrc, totalUnpackSize, totalInputBytes },
  };
}

function pack7zStream(plan: SevenZipPlan, input: Buffer): SevenZipPackedStream {
  if (plan.coderType === 'lzma2') {
    const res = compressLzma2(input, { level: plan.compressionLevel });
    return { buffer: res.buffer, props: res.props };
  }
  if (plan.coderType === 'lzma') {
    const res = compressLzma(input, { level: plan.compressionLevel });
    return { buffer: res.buffer, props: res.props };
  }
  if (plan.coderType === 'deflate') {
    return { buffer: zlib.deflateRawSync(input, { level: plan.compressionLevel }), props: Buffer.alloc(0) };
  }
  return { buffer: input, props: Buffer.alloc(0) };
}

const deflateRawAsync = promisify(zlib.deflateRaw);

async function pack7zStreamAsync(plan: SevenZipPlan, input: Buffer, signal: AbortSignal | undefined): Promise<SevenZipPackedStream> {
  if (plan.coderType === 'lzma2') {
    const res = await compressLzma2Async(input, { level: plan.compressionLevel, signal });
    return { buffer: res.buffer, props: res.props };
  }
  if (plan.coderType === 'lzma') {
    const res = await compressLzmaAsync(input, { level: plan.compressionLevel, signal });
    return { buffer: res.buffer, props: res.props };
  }
  if (plan.coderType === 'deflate') {
    return { buffer: await deflateRawAsync(input, { level: plan.compressionLevel }), props: Buffer.alloc(0) };
  }
  return { buffer: input, props: Buffer.alloc(0) };
}

export function create7zArchive(
  files: { filename: string; buffer: Buffer }[],
  options: ConversionOptions = {},
  archiveName = 'converted_files.7z'
): ConversionResult {
  const prepared = prepare7zArchive(files, options, archiveName);
  if ('encrypted' in prepared) return prepared.encrypted;
  const { plan } = prepared;
  return assemble7zArchive(plan, plan.inputs.map((input) => pack7zStream(plan, input)), archiveName);
}

/** Input at or above this size goes to 7-Zip itself when it is installed: its encoder is faster than the pure one. */
const SEVEN_ZIP_NATIVE_MIN_BYTES = CPU_POOL_MIN_BYTES;

/**
 * Runs `7z a -t7z -m0=lzma2` over the staged files and returns the archive, or null when 7-Zip could not be run (the
 * caller then uses the pure writer). What 7-Zip wrote is checked before it is returned: `7z t` must pass and the
 * listing must name exactly the requested entries with their sizes; a mismatch throws.
 */
async function createNative7zArchive(plan: SevenZipPlan, p7z: string, signal: AbortSignal | undefined): Promise<Buffer | null> {
  const stagedNames = plan.files.map((f) => safeCanonicalArchivePath(f.filename));
  // A name the staging area would rewrite cannot be reproduced by 7-Zip; the pure writer stores names as given.
  if (stagedNames.some((name, i) => name !== plan.files[i].filename)) return null;
  const workDir = path.join(os.tmpdir(), `easyconvert_7z_native_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`);
  const stagingDir = path.join(workDir, 'staging');
  await fs.promises.mkdir(stagingDir, { recursive: true });
  try {
    for (const [i, f] of plan.files.entries()) {
      const dest = path.join(stagingDir, stagedNames[i]!);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.writeFile(dest, f.buffer);
    }
    const outPath = path.join(workDir, 'native.7z');
    const run = (args: string[], cwd: string) =>
      launchSandboxedBinary(p7z, args, {
        cwd, workDir,
        timeoutMs: CPU_POOL_TASK_TIMEOUT_MS,
        maxBuffer: MAX_ENCRYPTION_LISTING_BYTES,
        networkIsolated: true, signal, expectedOutputBytes: 0, autoStart: false,
      });
    try {
      // Timestamps would record when the staging files were written.
      const baseArgs = ['a', '-y', '-bd', '-t7z', '-m0=lzma2', `-mx=${plan.compressionLevel}`, plan.isSolid ? '-ms=on' : '-ms=off'];
      await withCpuThreadBudget(Math.max(1, Math.min(4, availableCpus())), (t) =>
        run([...baseArgs, `-mmt=${t}`, '-mtm=off', '-mtc=off', '-mta=off', outPath, '.'], stagingDir)
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      return null;
    }
    await run(['t', '-y', outPath], workDir);
    const listing = parse7zTechnicalListing(
      stripSevenZipPasswordPrompt((await run(['l', '-slt', '-ba', outPath], workDir)).stdout.toString('utf-8'))
    );
    const expected = new Map(plan.files.map((f) => [f.filename, f.buffer.length]));
    // 7-Zip also stores the directories that hold the files; any other entry is a surprise.
    const parents = new Set(plan.files.flatMap((f) => f.filename.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
    const fileEntries = listing.filter((e) => !e.isDirectory);
    const matches =
      fileEntries.length === expected.size &&
      fileEntries.every((e) => expected.get(e.path) === e.sizeBytes) &&
      listing.every((e) => !e.isDirectory || parents.has(e.path));
    if (!matches) {
      throw new ConversionFailedError('Native 7z archive creation produced an archive whose entries differ from the requested files.');
    }
    return await readSandboxOutputAsync(outPath);
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * `create7zArchive` that keeps the event loop free. With 7-Zip installed, input of SEVEN_ZIP_NATIVE_MIN_BYTES or more
 * with an LZMA2 coder is compressed by `7z a -t7z -m0=lzma2` in the sandbox (the result is tested with `7z t` and its
 * listing checked); otherwise the pure LZMA, LZMA2 and Deflate streams are built on pool threads. Both give an archive
 * the reference extractor reads. Encrypted archives run through `createEncryptedArchiveVia7zAsync` off the event loop.
 */
export async function create7zArchiveAsync(
  files: { filename: string; buffer: Buffer }[],
  options: ConversionOptions = {},
  archiveName = 'converted_files.7z',
  runtime: { signal?: AbortSignal } = {}
): Promise<ConversionResult> {
  assertArchivePasswordSafe(options.password);
  if (options.password) {
    const { p7z, collisionPolicy, resolvedFiles } = prepareEncryptedArchiveInput(files, options, '7z');
    const encRes = await createEncryptedArchiveVia7zAsync(resolvedFiles, {
      p7z,
      archiveName,
      archiveType: '7z',
      mimeType: 'application/x-7z-compressed',
      password: options.password, collisionPolicy, signal: runtime.signal ?? options.signal,
    });
    if (encRes) return encRes;
    throw new ArchiveEncryptionUnavailableError('Failed to create encrypted 7z archive.');
  }
  const prepared = prepare7zArchive(files, options, archiveName);
  if ('encrypted' in prepared) return prepared.encrypted;
  const { plan } = prepared;
  const p7z = plan.coderType === 'lzma2' ? get7zBinaryPath() : null;
  if (p7z && plan.totalInputBytes >= SEVEN_ZIP_NATIVE_MIN_BYTES) {
    const native = await createNative7zArchive(plan, p7z, runtime.signal);
    if (native) {
      return { buffer: native, mimeType: 'application/x-7z-compressed', filename: archiveName, size: native.length };
    }
  }
  const lanes = Math.max(2, getCpuPool().threadLimit * 2);
  const packed: SevenZipPackedStream[] = new Array(plan.inputs.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < plan.inputs.length) {
      const at = next++;
      packed[at] = await pack7zStreamAsync(plan, plan.inputs[at], runtime.signal);
    }
  };
  await Promise.all(Array.from({ length: Math.min(lanes, plan.inputs.length) }, () => lane()));
  return assemble7zArchive(plan, packed, archiveName);
}

function assemble7zArchive(plan: SevenZipPlan, packed: SevenZipPackedStream[], archiveName: string): ConversionResult {
  const { files, coderType, isSolid, unpackSizes, crcs, solidCrc, totalUnpackSize } = plan;
  const packBuffers = packed.map((p) => p.buffer);
  const packSizes = packed.map((p) => p.buffer.length);
  const fileProps = packed.map((p) => p.props);

  const packData = Buffer.concat(packBuffers);

  // Build NextHeader
  const nh: number[] = [];
  nh.push(0x01); // kHeader
  nh.push(0x04); // kMainStreamsInfo

  if (isSolid) {
    // kPackInfo
    nh.push(0x06); // kPackInfo
    nh.push(0x00); // packPos = 0
    write7zVarint(nh, 1); // numPackStreams = 1
    nh.push(0x09); // kSize
    write7zVarint(nh, packSizes[0]);
    nh.push(0x00); // kEnd (PackInfo)

    // kUnpackInfo
    nh.push(0x07); // kUnpackInfo
    nh.push(0x0b); // kFolder
    write7zVarint(nh, 1); // numFolders = 1
    nh.push(0x00); // external = 0
    nh.push(0x01); // numCoders = 1
    if (coderType === 'lzma2') {
      nh.push(0x21, 0x21, 0x01, 0x14);
    } else if (coderType === 'lzma') {
      const p = fileProps[0] && fileProps[0].length === 5 ? fileProps[0] : Buffer.from([0x5d, 0x00, 0x00, 0x01, 0x00]);
      nh.push(0x23, 0x03, 0x01, 0x01, 0x05, ...p);
    } else if (coderType === 'deflate') {
      nh.push(0x03, 0x04, 0x01, 0x08);
    } else {
      nh.push(0x01, 0x00);
    }

    nh.push(0x0c); // kCodersUnpackSize
    write7zVarint(nh, totalUnpackSize);

    nh.push(0x0a); // kCRC
    nh.push(0x01); // allAreDefined = 1
    nh.push(solidCrc & 0xff, (solidCrc >>> 8) & 0xff, (solidCrc >>> 16) & 0xff, (solidCrc >>> 24) & 0xff);
    nh.push(0x00); // kEnd (UnpackInfo)

    // kSubStreamsInfo
    nh.push(0x08); // kSubStreamsInfo
    nh.push(0x0d); // kNumUnpackStream
    write7zVarint(nh, files.length);

    nh.push(0x09); // kSize
    for (let i = 0; i < files.length - 1; i++) {
      write7zVarint(nh, unpackSizes[i]);
    }

    nh.push(0x0a); // kCRC
    nh.push(0x01); // allAreDefined = 1
    for (const c of crcs) {
      nh.push(c & 0xff, (c >>> 8) & 0xff, (c >>> 16) & 0xff, (c >>> 24) & 0xff);
    }
    nh.push(0x00); // kEnd (SubStreamsInfo)
    nh.push(0x00); // kEnd (MainStreamsInfo)
  } else {
    // kPackInfo
    nh.push(0x06); // kPackInfo
    nh.push(0x00); // packPos = 0
    write7zVarint(nh, files.length); // numPackStreams
    nh.push(0x09); // kSize
    for (const sz of packSizes) {
      write7zVarint(nh, sz);
    }
    nh.push(0x00); // kEnd (PackInfo)

    // kUnpackInfo
    nh.push(0x07); // kUnpackInfo
    nh.push(0x0b); // kFolder
    write7zVarint(nh, files.length); // numFolders
    nh.push(0x00); // external = 0
    for (let i = 0; i < files.length; i++) {
      nh.push(0x01); // numCoders = 1
      if (coderType === 'lzma2') {
        nh.push(0x21, 0x21, 0x01, 0x14);
      } else if (coderType === 'lzma') {
        const p = fileProps[i] && fileProps[i].length === 5 ? fileProps[i] : Buffer.from([0x5d, 0x00, 0x00, 0x01, 0x00]);
        nh.push(0x23, 0x03, 0x01, 0x01, 0x05, ...p);
      } else if (coderType === 'deflate') {
        nh.push(0x03, 0x04, 0x01, 0x08);
      } else {
        nh.push(0x01, 0x00);
      }
    }

    nh.push(0x0c); // kCodersUnpackSize
    for (const us of unpackSizes) {
      write7zVarint(nh, us);
    }

    nh.push(0x00); // kEnd (UnpackInfo)

    // kSubStreamsInfo: one stream per folder, with the file CRC where 7-Zip lists it
    nh.push(0x08); // kSubStreamsInfo
    nh.push(0x0a); // kCRC
    nh.push(0x01); // allAreDefined = 1
    for (const c of crcs) {
      nh.push(c & 0xff, (c >>> 8) & 0xff, (c >>> 16) & 0xff, (c >>> 24) & 0xff);
    }
    nh.push(0x00); // kEnd (SubStreamsInfo)
    nh.push(0x00); // kEnd (MainStreamsInfo)
  }

  // kFilesInfo
  nh.push(0x05); // kFilesInfo
  write7zVarint(nh, files.length); // numFiles
  nh.push(0x11); // kName (0x11 per standard 7z spec)

  const nameBufs: Buffer[] = [];
  for (const f of files) {
    nameBufs.push(Buffer.from(f.filename + '\0', 'utf16le'));
  }
  const allNames = Buffer.concat(nameBufs);
  write7zVarint(nh, allNames.length + 1);
  nh.push(0x00); // external = 0

  const nhPrefix = Buffer.from(nh);
  const nhBuffer = Buffer.concat([nhPrefix, allNames, Buffer.from([0x00, 0x00])]);

  const nextHeaderOffset = packData.length;
  const nextHeaderSize = nhBuffer.length;
  const nextHeaderCrc = zlib.crc32(nhBuffer);

  const startHeader = Buffer.alloc(32);
  startHeader.write('7z\xBC\xAF\x27\x1C', 0, 6, 'binary');
  startHeader.writeUInt8(0, 6);
  startHeader.writeUInt8(4, 7);
  startHeader.writeBigUInt64LE(BigInt(nextHeaderOffset), 12);
  startHeader.writeBigUInt64LE(BigInt(nextHeaderSize), 20);
  startHeader.writeUInt32LE(nextHeaderCrc, 28);

  const shCrc = zlib.crc32(startHeader.subarray(12, 32));
  startHeader.writeUInt32LE(shCrc, 8);

  const fullArchive = Buffer.concat([startHeader, packData, nhBuffer]);
  return {
    buffer: fullArchive,
    mimeType: 'application/x-7z-compressed',
    filename: archiveName,
    size: fullArchive.length,
  };
}

// ============================================================================
// 7z Archive Extraction with Authentic Decompression
// ============================================================================

/**
 * The file table of a 7z archive (names, sizes, checksums, times, attributes) read in process. Only the header is
 * decoded, so the cost does not grow with the archive; a header this engine cannot decode (an encrypted or filtered
 * header) throws, and the caller then lists the archive with 7-Zip itself.
 */
export function listSevenZipEntries(sevenZipBuffer: Buffer): SevenZipListing {
  return listSevenZipArchive(
    sevenZipBuffer,
    createSevenZipFolderDecoder({ maxOutputBytes: ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE }),
    sevenZipReadLimits()
  );
}

function sevenZipReadLimits(limits: ArchiveExtractionLimits = ARCHIVE_SECURITY_LIMITS): SevenZipReadLimits {
  return {
    maxFiles: limits.MAX_FILES,
    maxUncompressedBytes: limits.MAX_UNCOMPRESSED_SIZE,
    maxRatio: limits.MAX_RATIO,
  };
}

/**
 * Extracts the files of a 7z archive in process. A damaged, truncated or mislabelled archive throws a
 * CorruptStreamError; it never yields an empty or partial file list. Folders with filter chains (BCJ, BCJ2, Delta,
 * ARM, PPC, SPARC, IA-64) are decoded, and AES-256 folders are decrypted with `password`; a method the engine does
 * not decode is an UnsupportedArchiveMethodError. A symbolic link is never extracted: it fails the archive with an
 * UnsafeArchiveError, or with `skipLinks` is left out and reported through `onSkippedLinks`.
 */
export function extract7zArchive(sevenZipBuffer: Buffer, options: SevenZipExtractOptions = {}): { filename: string; buffer: Buffer }[] {
  const limits = limitsOrDefault(options.limits);
  const entries = readSevenZipArchive(
    sevenZipBuffer,
    createSevenZipFolderDecoder({ password: options.password, maxOutputBytes: limits.MAX_UNCOMPRESSED_SIZE }),
    sevenZipReadLimits(limits)
  );
  return selectSevenZipFiles(entries, options);
}

/** The header of an encrypted archive can be encoded at most this deep, and each level may need its own key. */
const SEVEN_ZIP_MAX_KEY_ROUNDS_OF_DISCOVERY = 8;

/**
 * `extract7zArchive` for an archive with a password: the AES keys are derived before any data is decoded, large
 * derivations on a pool thread (stopped by `options.signal`), so a big key derivation never blocks the event loop. The
 * header is read first to learn which keys the folders need; each distinct key is derived once for the whole archive.
 */
export async function extract7zArchiveAsync(
  sevenZipBuffer: Buffer,
  options: SevenZipExtractOptions & { signal?: AbortSignal } = {}
): Promise<{ filename: string; buffer: Buffer }[]> {
  const keys = new AesKeyCache(options.password);
  keys.deferred = true;
  const decoder = createSevenZipFolderDecoder({ password: options.password, maxOutputBytes: ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE, keys });
  const limits = sevenZipReadLimits();
  let properties: Buffer[] = [];
  for (let round = 0; ; round += 1) {
    try {
      properties = collectSevenZipAesProperties(sevenZipBuffer, decoder, limits);
      break;
    } catch (err) {
      // An encrypted header needs its own key before the folders' keys can be read from it.
      if (!(err instanceof AesKeyMissingError) || round >= SEVEN_ZIP_MAX_KEY_ROUNDS_OF_DISCOVERY) throw err;
      await keys.prepare([err.request], options.signal);
      if (!keys.has(err.request)) throw err;
    }
  }
  await keys.prepare(properties.map(aesKeyRequestOf), options.signal);
  keys.deferred = false;
  return selectSevenZipFiles(readSevenZipArchive(sevenZipBuffer, decoder, limits), options);
}

interface SevenZipExtractOptions {
  /** The caps of this extraction; the defaults are ARCHIVE_SECURITY_LIMITS. */
  limits?: ArchiveExtractionLimits;
  password?: string;
  entries?: string[];
  skipLinks?: boolean;
  onSkippedLinks?: (names: string[]) => void;
}

function selectSevenZipFiles(entries: SevenZipEntry[], options: SevenZipExtractOptions): { filename: string; buffer: Buffer }[] {
  const files: { filename: string; buffer: Buffer }[] = [];
  const skippedLinks: string[] = [];
  for (const entry of entries) {
    const kind = classifySevenZipAttributes(entry.attributes);
    if (kind.isSpecial) {
      throw new UnsafeArchiveError('special-entry', `Archive contains a device, FIFO or socket entry (${quotedEntryName(entry.name)}), which is not extracted.`);
    }
    if (kind.isSymlink) {
      if (!options.skipLinks) {
        throw new UnsafeArchiveError('link-entry', 'Archive contains a symbolic or hard link entry, which is not extracted.');
      }
      skippedLinks.push(entry.name);
      continue;
    }
    const filename = canonicalEntryPath(entry.name);
    if (filename) files.push({ filename, buffer: entry.data });
  }
  options.onSkippedLinks?.(skippedLinks);
  if (options.entries && options.entries.length > 0) {
    return files.filter((f) => matchArchiveGlob(f.filename, options.entries));
  }
  return files;
}

