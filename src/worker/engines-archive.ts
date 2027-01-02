import fs from 'node:fs';
import path from 'node:path';
import { stageTimeoutMs } from '../lib/conversions/job-time';
import {
  ArchiveEncryptionUnavailableError,
  ArchiveNotEncryptedError,
  ConversionFailedError,
  EngineUnavailableError,
  UnsupportedOptionError,
} from '../lib/types';
import { ARCHIVE_EXTRACT_FORMATS, ARCHIVE_TARGET_FORMATS } from './native-route-formats';
import { ARCHIVE_SECURITY_LIMITS } from '../lib/conversions/archive';
import { sanitizeLeafFilename } from '../lib/conversions/archive-extraction-safety';
import { withExtractionNotes } from '../lib/conversions/archive-alternate-streams';
import { planNativeArchiveRoute, type NativeArchiveRoute } from '../lib/conversions/archive-stream-route';
import { extractSourceArchive } from './archive-source-extraction';
import { rarToTar, tarToBzip2, tarToGzip, tarToZip, zipToTar } from '../lib/conversions/archive-repack';
import { tarPlanFor } from '../lib/conversions/archive-single-stream';
import { writeDeflatedZipFile, type ZipFile } from '../lib/conversions/zip-writer';
import { sevenZipToTar, stageTarForSevenZip, streamToTar, type ArchiveSource, type StagedTar, type StreamedArchive } from '../lib/conversions/archive-stream';
import {
  SEVEN_ZIP_ASK_PASSWORD_SWITCH,
  MAX_ENCRYPTION_LISTING_BYTES,
  archiveFailureStderr,
  assertArchivePasswordSafe,
  assertListingShowsEncryption,
  assertEncryptedArchiveInputWithinLimits,
  assertZipPasswordSupported,
  sevenZipCreatePasswordInput,
  sevenZipEncryptionCheckInput,
  walkArchiveTreePaths,
} from '../lib/conversions/archive-password';
import { resolveArchiveCompressionLevel } from '../lib/conversions/archive-compression-level';
import { launchSandboxedBinary } from '../lib/security/sandbox-launcher';
import { readSandboxOutput, sandboxOutputSize } from '../lib/security/sandbox-output';
import { rethrowSandboxUnavailable, SandboxedProcessError } from './sandbox';
import { createConversionResult, getMimeType, handOffOutput, preserveOutput, resolveInputContext, withSandboxDir, writeOutputSegments } from './worker-output';
import { safeOutputStem } from '../lib/conversions/page-range';
import type { WorkerConversionResult, WorkerEngineOptions, WorkerVfsPayload } from './worker-types';
import { resolveBinaryFor, validateFormat } from './engines-binary';
function get7zArchiveType(format: string): string | null {
  switch (format.toLowerCase()) {
    case '7z':
      return '7z';
    case 'zip':
      return 'zip';
    case 'tar':
      return 'tar';
    case 'gz':
    case 'gzip':
    case 'tgz':
    case 'tar.gz':
      return 'gzip';
    case 'bz2':
    case 'bzip2':
    case 'tbz2':
    case 'tar.bz2':
      return 'bzip2';
    case 'xz':
    case 'txz':
    case 'tar.xz':
      return 'xz';
    default:
      return null;
  }
}

interface Package7zArchiveParams {
  p7zBin: string;
  tgt: string;
  extractDir: string;
  tempDir: string;
  tempOutputPath: string;
  timeout: number;
  maxBuffer: number;
  options?: WorkerEngineOptions;
  /** Validated level, passed to 7-Zip as `-mx`. */
  compressionLevel: number;
}

/**
 * Lists the password-protected archive just written, without its password, and throws
 * ArchiveNotEncryptedError unless it is encrypted: a 7-Zip that ignores its prompt exits 0 with
 * a plaintext archive.
 */
async function assertCreatedArchiveEncrypted(
  p7zBin: string,
  archivePath: string,
  format: 'zip' | '7z',
  limits: { cwd: string; timeoutMs: number; signal?: AbortSignal }
): Promise<void> {
  let outcome: { listing?: string; failureOutput?: string };
  try {
    const result = await launchSandboxedBinary(p7zBin, ['l', '-slt', archivePath], {
      cwd: limits.cwd, workDir: limits.cwd, readDirs: [archivePath],
      timeoutMs: limits.timeoutMs,
      maxBuffer: MAX_ENCRYPTION_LISTING_BYTES,
      networkIsolated: true,
      stdin: sevenZipEncryptionCheckInput(),
      signal: limits.signal,
      expectedOutputBytes: 4096, autoStart: false,
    });
    outcome = { listing: result.stdout.toString('utf-8') };
  } catch (err) {
    rethrowSandboxUnavailable(err);
    outcome = { failureOutput: archiveFailureStderr(err) };
  }
  assertListingShowsEncryption(format, outcome);
}

async function package7zArchive(params: Package7zArchiveParams): Promise<string | null> {
  const { p7zBin, tgt, extractDir, tempDir, tempOutputPath, timeout, maxBuffer, options, compressionLevel } = params;
  const levelArgs = [`-mx=${compressionLevel}`];
  const tarPlan = tarPlanFor(tgt, extractDir);
  if (options?.password && tgt !== 'zip' && tgt !== '7z') {
    throw new UnsupportedOptionError(`Target archive format '${tgt}' does not support password encryption.`);
  }

  if (tarPlan) {
    const tarPath = path.join(tempDir, 'archive.tar');
    await launchSandboxedBinary(p7zBin, ['a', '-y', '-ttar', tarPath, '.'], {
      cwd: extractDir, workDir: tempDir, timeoutMs: timeout, maxBuffer, networkIsolated: true,
      signal: options?.signal, expectedOutputBytes: 0, autoStart: false,
    });
    await launchSandboxedBinary(p7zBin, ['a', '-y', tarPlan.codecSwitch, ...levelArgs, tempOutputPath, tarPath], {
      cwd: tempDir, workDir: tempDir, timeoutMs: timeout, maxBuffer, networkIsolated: true,
      signal: options?.signal, expectedOutputBytes: 0, autoStart: false,
    });
    return tarPlan.outputFormat;
  }

  const archiveType = get7zArchiveType(tgt);
  if (!archiveType) return null;

  if (options?.password && (tgt === 'zip' || tgt === '7z')) {
    assertEncryptedArchiveInputWithinLimits(walkArchiveTreePaths(extractDir));
  }
  const pwArgs: string[] = [];
  if (options?.password) {
    if (tgt === '7z') {
      pwArgs.push('-mhe=on', SEVEN_ZIP_ASK_PASSWORD_SWITCH);
    } else if (tgt === 'zip') {
      pwArgs.push('-mem=AES256', SEVEN_ZIP_ASK_PASSWORD_SWITCH);
    }
  }
  const pwInput =
    options?.password && (tgt === 'zip' || tgt === '7z')
      ? sevenZipCreatePasswordInput(options.password)
      : undefined;

  await launchSandboxedBinary(p7zBin, ['a', '-y', `-t${archiveType}`, ...(tgt === 'tar' ? [] : levelArgs), ...pwArgs, tempOutputPath, '.'], {
    cwd: extractDir, workDir: tempDir,
    timeoutMs: timeout,
    maxBuffer,
    networkIsolated: true,
    stdin: pwInput,
    signal: options?.signal,
    expectedOutputBytes: 0, autoStart: false,
  });
  if (options?.password && (tgt === 'zip' || tgt === '7z')) {
    await assertCreatedArchiveEncrypted(p7zBin, tempOutputPath, tgt, {
      cwd: tempDir,
      timeoutMs: timeout,
      signal: options.signal,
    });
  }
  return tgt;
}

/** Turns a failed `7z a` run into a typed error; other failures (timeouts, aborts) keep their own type. */
function toPackagingFailure(err: unknown, targetFormat: string): unknown {
  if (err instanceof SandboxedProcessError) {
    return new ConversionFailedError(
      `7-Zip failed to create the ${targetFormat} archive (exit code ${err.exitCode ?? 'unknown'}).`
    );
  }
  return err;
}

/** 7-Zip opens a Z stream by its `.z` name; it does not know `.tz`, the registry name of a tar compressed with compress, and it reads `.tlz` under the `.lzma` stream name. */
const SEVEN_ZIP_INPUT_EXTENSION: ReadonlyMap<string, string> = new Map([['tz', 'z'], ['taz', 'z'], ['tlz', 'lzma']]);

/**
 * The result of a streamed conversion. The dispatcher keeps an output on disk only for a payload that already lives on
 * disk, a zero-heap request or a requested output path; any other caller gets the bytes back in memory, so a Buffer
 * conversion writes no output file only to read it back and delete it.
 */
function streamedArchiveResult(
  streamed: StreamedArchive,
  context: { tgt: string; baseName: string; options: WorkerEngineOptions; vfsPayload?: WorkerVfsPayload; startTime: number }
): WorkerConversionResult {
  const { tgt, baseName, options, vfsPayload, startTime } = context;
  const wantsFile = vfsPayload !== undefined || Boolean(options.zeroHeap) || Boolean((options as { outputPath?: string }).outputPath);
  if (wantsFile) {
    const persistedPath = writeOutputSegments(streamed.segments, tgt, options, vfsPayload);
    return createConversionResult(persistedPath, tgt, baseName, 'native-7z', Date.now() - startTime);
  }
  const singleSegment = streamed.segments.length === 1 ? streamed.segments[0] : undefined;
  const buffer = singleSegment
    ? Buffer.from(singleSegment.buffer, singleSegment.byteOffset, singleSegment.byteLength)
    : Buffer.concat(streamed.segments);
  return {
    mimeType: getMimeType(tgt),
    filename: `${baseName}.${tgt}`,
    size: buffer.length,
    buffer,
    engineUsed: 'native-7z',
    executionTimeMs: Date.now() - startTime,
  };
}

/** The archive a conversion reads, as the streaming routes take it: in memory, or a file left where it is. */
function archiveSourceOf(input: Buffer | WorkerVfsPayload): ArchiveSource {
  if (Buffer.isBuffer(input)) return { buffer: input };
  if (input.inputBuffer) return { buffer: input.inputBuffer };
  if (input.inputPath && fs.existsSync(input.inputPath)) return { filePath: input.inputPath };
  throw new Error('Worker conversion received invalid input payload: neither inputPath nor inputBuffer provided');
}

/** Runs a streaming route; null hands the request to the general pipeline (see archive-stream.ts). */
async function runStreamingRoute(
  route: Exclude<NativeArchiveRoute, { kind: 'tar-to-seven-zip' }>,
  params: {
    p7zBin: string;
    input: Buffer | WorkerVfsPayload;
    originalFilename: string;
    timeout: number;
    options: WorkerEngineOptions;
    compressionLevel: number;
  }
): Promise<StreamedArchive | null> {
  const common = {
    p7zBin: params.p7zBin,
    source: archiveSourceOf(params.input),
    originalFilename: params.originalFilename,
    timeoutMs: params.timeout,
    skipLinks: params.options.skipLinks,
    collisionPolicy: params.options.collisionPolicy,
    signal: params.options.signal,
  };
  const packing = { ...common, compressionLevel: params.compressionLevel };
  switch (route.kind) {
    case 'stream-to-tar':
      return streamToTar({ ...common, compressor: route.source.compressor });
    case 'seven-zip-to-tar':
      return sevenZipToTar(common);
    case 'zip-to-tar':
      return zipToTar(common);
    case 'rar-to-tar':
      return rarToTar(common);
    case 'tar-to-zip':
      return tarToZip(packing);
    case 'tar-to-gzip':
      return tarToGzip(packing);
    case 'tar-to-bzip2':
      return tarToBzip2(packing);
  }
}

/**
 * Converts or extracts archives using the native 7-Zip CLI engine.
 */
export async function convertWithNative7z(
  input: Buffer | WorkerVfsPayload,
  sourceFormat: string,
  targetFormat: string,
  options: WorkerEngineOptions = {},
  originalFilename = 'file'
): Promise<WorkerConversionResult | null> {
  const src = validateFormat(sourceFormat);
  const tgt = validateFormat(targetFormat);
  assertArchivePasswordSafe(options.password);
  // Refused before any tool runs; the pack steps read the same validated value.
  const compressionLevel = resolveArchiveCompressionLevel(options.compressionLevel);

  if (options.password && tgt !== 'zip' && tgt !== '7z') {
    throw new UnsupportedOptionError(`Target archive format '${tgt}' does not support password encryption.`);
  }
  if (tgt === 'zip') assertZipPasswordSupported(options.password);

  // Stock 7-Zip builds cannot open or create Zstandard streams; the in-process zstd engine owns them.
  if (src.includes('zst') || tgt.includes('zst')) {
    return null;
  }

  const p7zBin = resolveBinaryFor('p7zip');
  if (!p7zBin) {
    if (options.password) {
      throw new ArchiveEncryptionUnavailableError(
        'Archive encryption is unavailable: native 7z binary is required for encrypted archives.'
      );
    }
    if (options.throwOnUnavailable) {
      throw new EngineUnavailableError('7z', '7-Zip binary is not installed or not in PATH');
    }
    return null;
  }

  const baseName = safeOutputStem(originalFilename);
  const startTime = Date.now();
  const timeout = Math.min(stageTimeoutMs(options, 60000), 180000);
  const maxBuffer = Math.min(options.maxBufferBytes || 200 * 1024 * 1024, 500 * 1024 * 1024);
  const vfsPayload = Buffer.isBuffer(input) ? undefined : input;

  // The routing decision lives in planNativeArchiveRoute; a null plan is the general extract-then-pack pipeline.
  const route = planNativeArchiveRoute(src, tgt, options);
  if (route && route.kind !== 'tar-to-seven-zip') {
    const streamed = await runStreamingRoute(route, { p7zBin, input, originalFilename, timeout, options, compressionLevel });
    if (streamed) {
      const result = streamedArchiveResult(streamed, { tgt, baseName, options, vfsPayload, startTime });
      if (streamed.skippedLinks.length > 0) {
        result.skippedLinks = streamed.skippedLinks;
      }
      return result;
    }
  }

  // Failures are typed errors that propagate: a bad archive must never become a null that lets a
  // caller drop to another engine.
  return withSandboxDir('easyconvert-7z-', async (tempDir) => {
    // A tar headed for 7z is read and vetted in process and written once into the tree 7-Zip packs.
    const staged: StagedTar | null =
      route?.kind === 'tar-to-seven-zip'
        ? stageTarForSevenZip({
            source: archiveSourceOf(input),
            workDir: tempDir,
            skipLinks: options.skipLinks,
            collisionPolicy: options.collisionPolicy,
          })
        : null;

    let extractDir = path.join(tempDir, 'extracted');
    let entryCount: number;
    let skippedLinks: string[] = [];
    let alternateStreams = 0;
    let mayBeEmpty = false;
    if (staged) {
      extractDir = staged.stagingDir;
      entryCount = staged.entryCount;
      skippedLinks = staged.skippedLinks;
    } else {
      const inputExt = SEVEN_ZIP_INPUT_EXTENSION.get(src) ?? (src.includes('.') ? src.split('.').pop()! : src);
      const { inputPath } = resolveInputContext(input, inputExt, tempDir);
      fs.mkdirSync(extractDir, { recursive: true });

      // Step 1: Extract if source is an archive container, otherwise copy/place single file into extract directory
      if (ARCHIVE_EXTRACT_FORMATS.has(src)) {
        const extraction = await extractSourceArchive(
          {
            p7zBin,
            inputPath,
            extractDir,
            tempDir,
            timeout,
            maxBuffer,
            archiveName: originalFilename,
            options,
          },
          src
        );
        entryCount = extraction.entryCount;
        skippedLinks = extraction.skippedLinks;
        alternateStreams = extraction.alternateStreams;
        extractDir = extraction.root ?? extractDir;
        mayBeEmpty = extraction.mayBeEmpty === true;
      } else {
        // The caller-supplied name becomes a single path component inside the extraction root.
        const destPath = path.join(extractDir, sanitizeLeafFilename(originalFilename || `file.${src}`));
        fs.copyFileSync(inputPath, destPath);
        entryCount = 1;
      }
    }

    if (entryCount === 0 && !mayBeEmpty) {
      throw new ConversionFailedError('The archive contains no files to convert.');
    }

    const tempOutputPath = path.join(tempDir, `output.${tgt}`);
    let packagedFormat: string | null;
    try {
      packagedFormat = await package7zArchive({
        p7zBin,
        tgt,
        extractDir,
        tempDir,
        tempOutputPath,
        timeout,
        maxBuffer,
        options,
        compressionLevel,
      });
    } catch (err) {
      throw toPackagingFailure(err, tgt);
    } finally {
      // The staged directories keep the tar's modes while 7-Zip packs them; the sandbox removes them afterwards.
      staged?.release();
    }
    if (packagedFormat === null || sandboxOutputSize(tempOutputPath) === null) {
      throw new ConversionFailedError('7-Zip packaging failed to produce output archive');
    }

    const persistedPath = preserveOutput(tempOutputPath, packagedFormat, options, vfsPayload);

    return withExtractionNotes(createConversionResult(persistedPath, packagedFormat, baseName, 'native-7z', Date.now() - startTime), { skippedLinks, alternateStreams });
  });
}

/**
 * Counts the pages of a PDF. A password never reaches the pdfinfo command line: the document is
 * decrypted into a private copy under `tempDir` first (see `withDecryptedPdf`).
 */
