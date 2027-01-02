import fs from 'node:fs';
import path from 'node:path';
import { cleanupDirectoryTree } from '../lib/conversions/archive-extraction-safety';
import { MAX_DOCUMENT_INFLATE_BYTES } from '../lib/conversions/bounded-inflate';
import { getFormatByExtension } from '../lib/registry';
import { readSandboxOutput } from '../lib/security/sandbox-output';
import { PayloadTooLargeForMemoryError, getMaxInMemoryBytes } from '../lib/storage/errors';
import { assertRegularFileSync, makeJobDirectory, moveIntoPlace, stagedOutputPath } from '../lib/storage/temp-file';
import { readPersistedOutput } from './persisted-output';
import { PayloadLimitError, type ConversionResult } from '../lib/types';
import type { WorkerConversionResult, WorkerEngineOptions, WorkerVfsPayload } from './worker-types';

/**
 * The files a worker conversion reads and writes: its job directory, the input on disk, and the output handed to its
 * destination. Every native route shares them; they know nothing of the engines that use them.
 */

/**
 * Runs `operation` in a directory of its own, removed afterwards. With the local driver the directory is in the storage
 * directory, so the output the job writes there is stored by a rename (see `makeJobDirectory`).
 */
export async function withSandboxDir<T>(
  prefix: string,
  operation: (tempDir: string) => Promise<T>
): Promise<T> {
  const tempDir = makeJobDirectory(prefix);
  try {
    return await operation(tempDir);
  } finally {
    cleanupDirectoryTree(tempDir);
  }
}

/**
 * The most bytes of drawn PDF that an image target reads into memory for the PDF tools, which take a buffer: half the
 * inflate budget of a document, since the parts of the source (XPS) are held at the same time. A PDF target hands the file on
 * by its path and is bound by the output limit of the program only.
 */
export const MAX_DRAWN_PDF_BYTES_FOR_IMAGES = MAX_DOCUMENT_INFLATE_BYTES / 2;

/** The refusal for a PDF that `program` drew from a `src` file and that is larger than the `limit` bytes that can be taken further. */
export function drawnPdfTooLargeError(program: string, src: string, size: number, limit: number): PayloadLimitError {
  return new PayloadLimitError(`${program} drew ${size} bytes of PDF from the .${src} file, more than the ${limit} bytes that can be taken further.`);
}

/** The PDF a program drew, read whole for an image target; a file above MAX_DRAWN_PDF_BYTES_FOR_IMAGES is refused before it is read. */
export function readDrawnPdfForImages(pdfPath: string, program: string, src: string): Buffer {
  return readSandboxOutput(pdfPath, (size) => {
    if (size > MAX_DRAWN_PDF_BYTES_FOR_IMAGES) throw drawnPdfTooLargeError(program, src, size, MAX_DRAWN_PDF_BYTES_FOR_IMAGES);
  });
}

/** Reads the whole input into memory, within the in-memory payload limit. */
export function readRawInputBuffer(input: Buffer | WorkerVfsPayload): Buffer {
  if (Buffer.isBuffer(input)) return input;
  if (input.inputBuffer) return input.inputBuffer;
  if (input.inputPath && fs.existsSync(input.inputPath)) {
    const size = fs.statSync(input.inputPath).size;
    if (size > getMaxInMemoryBytes()) {
      throw new PayloadTooLargeForMemoryError(
        `Payload size (${size} bytes) exceeds in-memory buffer limit of ${getMaxInMemoryBytes()} bytes. Native worker required.`,
        { size, limit: getMaxInMemoryBytes() }
      );
    }
    return fs.readFileSync(input.inputPath);
  }
  throw new Error('Worker conversion received invalid input payload: neither inputPath nor inputBuffer provided');
}

/**
 * Resolves disk input path and ownership from Buffer or WorkerVfsPayload.
 * When `inputPath` comes from VFS storage without the declared extension (for example `<sha256>.bin`),
 * links it into `tempDir` as `input.<ext>` so native tools and refusal diagnostics see the declared extension
 * without copying the file bytes.
 */
export function resolveInputContext(
  input: Buffer | WorkerVfsPayload,
  ext: string,
  tempDir: string
): { inputPath: string; isTemporary: boolean } {
  if (Buffer.isBuffer(input)) {
    const p = path.join(tempDir, `input.${ext}`);
    fs.writeFileSync(p, input);
    return { inputPath: p, isTemporary: true };
  }
  if (typeof input === 'object' && input !== null) {
    if (input.inputPath && fs.existsSync(input.inputPath)) {
      const cleanExt = ext.trim().replace(/^\.+/, '');
      const safeExt = /^[a-z0-9][a-z0-9._-]*$/i.test(cleanExt) ? cleanExt : '';
      const hasMatchingExt =
        safeExt.length === 0 ||
        input.inputPath.toLowerCase().endsWith(`.${safeExt.toLowerCase()}`);
      if (hasMatchingExt) {
        return { inputPath: input.inputPath, isTemporary: false };
      }
      const targetPath = path.resolve(input.inputPath);
      const linkPath = path.join(tempDir, `input.${safeExt}`);
      const existing = fs.lstatSync(linkPath, { throwIfNoEntry: false });
      if (existing) {
        if (existing.isSymbolicLink() && fs.readlinkSync(linkPath) === targetPath) {
          return { inputPath: linkPath, isTemporary: true };
        }
        fs.unlinkSync(linkPath);
      }
      fs.symlinkSync(targetPath, linkPath);
      return { inputPath: linkPath, isTemporary: true };
    }
    if (input.inputBuffer) {
      const p = path.join(tempDir, `input.${ext}`);
      fs.writeFileSync(p, input.inputBuffer);
      return { inputPath: p, isTemporary: true };
    }
  }
  throw new Error('Worker conversion received invalid input payload: neither inputPath nor inputBuffer provided');
}

/** The folder of a run's directory that holds the input of the office suite; the suite writes its output beside it, in the run's directory itself. */
const OFFICE_INPUT_FOLDER = 'source';
const OFFICE_FILE_STEM = 'input';

/**
 * The input of an office suite run as a file called `input.<ext>` in a folder of its own under `dir`, which is not the folder the suite writes its
 * output to. The suite names its output after the file it is given, so a file of the store (`<digest>.bin`, `<uuid>.staged`) is linked under
 * the name the output is looked for by (`findOfficeOutput`), and its extension is the one the suite picks its import filter by. The stored file is
 * linked, not copied, and the suite's lock file lands in the folder of the run instead of the store. An output of the format of the source
 * (`input.odd` of `input.odd`) does not replace the input.
 */
export function resolveOfficeInputContext(input: Buffer | WorkerVfsPayload, ext: string, dir: string): { inputPath: string } {
  const folder = path.join(dir, OFFICE_INPUT_FOLDER);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const inputPath = path.join(folder, `${OFFICE_FILE_STEM}.${ext}`);
  if (!Buffer.isBuffer(input) && input.inputPath && fs.existsSync(input.inputPath)) {
    fs.symlinkSync(path.resolve(input.inputPath), inputPath);
    return { inputPath };
  }
  const bytes = Buffer.isBuffer(input) ? input : input.inputBuffer;
  if (!bytes) throw new Error('Worker conversion received invalid input payload: neither inputPath nor inputBuffer provided');
  fs.writeFileSync(inputPath, bytes);
  return { inputPath };
}

/** The file the office suite wrote for `resolveOfficeInputContext`'s input to the run's directory `dir`, or undefined when it wrote none. */
export function findOfficeOutput(dir: string): string | undefined {
  const written = fs.readdirSync(dir).find((name) => name.startsWith(`${OFFICE_FILE_STEM}.`));
  return written === undefined ? undefined : path.join(dir, written);
}

/**
 * Persists an output file to target VFS destination outside ephemeral sandbox before cleanup.
 */
function resolveOutputPath(targetFormat: string, options?: WorkerEngineOptions, vfsPayload?: WorkerVfsPayload): string {
  const desiredOutput = vfsPayload?.outputPath || (options as { outputPath?: string } | undefined)?.outputPath;
  return desiredOutput || stagedOutputPath(targetFormat);
}

/**
 * Where the in-process engine's output is written: the destination the request named, a file of the worker's own naming when the
 * heap must stay empty (`zeroHeap`), and otherwise nowhere, as the output stays in memory.
 */
export function inProcessOutputPath(targetFormat: string, options: WorkerEngineOptions, vfsPayload?: WorkerVfsPayload): string | undefined {
  const named = vfsPayload?.outputPath || (options as { outputPath?: string }).outputPath;
  return named || (options.zeroHeap ? resolveOutputPath(targetFormat, options, vfsPayload) : undefined);
}

/** Why a conversion left the native engines for the in-process one, and the engines it passed on the way. */
interface InProcessFallback {
  reason?: string;
  chain: readonly string[];
}

/** The in-process engine's result as the worker hands it out, written to `outputPath` when there is one. */
export function internalFallbackResult(
  internalRes: ConversionResult,
  outputPath: string | undefined,
  startTime: number,
  fallback: InProcessFallback
): WorkerConversionResult {
  if (outputPath) fs.writeFileSync(outputPath, internalRes.buffer);
  return {
    ...internalRes,
    ...(outputPath ? { filePath: outputPath } : {}),
    engineUsed: 'internal-fallback',
    executionTimeMs: Date.now() - startTime,
    metadata: { ...internalRes.metadata, ...(fallback.reason ? { fallbackReason: fallback.reason } : {}) },
    fallbackReason: fallback.reason,
    fallbackChain: fallback.chain.length > 0 ? [...fallback.chain] : undefined,
  };
}

/** Copies the engine's output, which must be a regular file and not a link to another file, to its destination. */
export function preserveOutput(
  tempOutputPath: string,
  targetFormat: string,
  options?: WorkerEngineOptions,
  vfsPayload?: WorkerVfsPayload
): string {
  assertRegularFileSync(tempOutputPath);
  const finalPath = resolveOutputPath(targetFormat, options, vfsPayload);
  fs.copyFileSync(tempOutputPath, finalPath);
  return finalPath;
}

/**
 * Hands the finished output of a job to its destination and leaves nothing of it in the job directory. An output
 * nobody named a place for goes to a file of the worker's own naming beside the job directory, so it is renamed and its
 * bytes are not written a second time (`moveIntoPlace` copies across volumes); when the caller named the destination
 * (which may be a link or a mount of its own), it is copied. An output that is not a regular file is refused.
 */
export async function handOffOutput(
  tempOutputPath: string,
  targetFormat: string,
  options?: WorkerEngineOptions,
  vfsPayload?: WorkerVfsPayload
): Promise<string> {
  const named = vfsPayload?.outputPath || (options as { outputPath?: string } | undefined)?.outputPath;
  if (named) return preserveOutput(tempOutputPath, targetFormat, options, vfsPayload);
  const finalPath = resolveOutputPath(targetFormat, options, vfsPayload);
  await moveIntoPlace(tempOutputPath, finalPath, options?.signal);
  return finalPath;
}

/**
 * Writes `pending` to the descriptor's position with `writev`, and again for what a call left, until none is left. One
 * call takes any number of buffers, since libuv splits the vector per system call (`IOV_MAX`). The call returns the bytes
 * it wrote, which may stop inside a range; the call that follows retries what is left, and raises if the failure
 * persists. A count above the pending bytes cannot come from a working descriptor and is an error.
 */
function writeVectored(fd: number, pending: readonly Uint8Array[]): void {
  let rest = pending;
  while (rest.length > 0) {
    const total = fs.writevSync(fd, rest);
    let written = total;
    let skipped = 0;
    while (skipped < rest.length) {
      const seg = rest[skipped];
      if (!seg || written < seg.byteLength) break;
      written -= seg.byteLength;
      skipped++;
    }
    if (skipped === rest.length && written > 0) throw new Error('The output file reported more bytes written than were pending.');
    const next = rest.slice(skipped);
    if (total === 0 && next.length > 0) throw new Error('The output file accepted no bytes of the write.');
    if (written > 0 && next[0]) next[0] = next[0].subarray(written);
    rest = next;
  }
}

/**
 * Writes an output that is already in memory as byte ranges straight to its destination, without a temporary copy, in one
 * `writev` for the whole list (a tar of 2,000 members is 6,001 ranges), and a short write continues where it stopped.
 */
export function writeOutputSegments(
  segments: readonly Uint8Array[],
  targetFormat: string,
  options?: WorkerEngineOptions,
  vfsPayload?: WorkerVfsPayload
): string {
  const finalPath = resolveOutputPath(targetFormat, options, vfsPayload);
  const fd = fs.openSync(finalPath, 'w');
  try {
    writeVectored(fd, segments);
  } finally {
    fs.closeSync(fd);
  }
  return finalPath;
}

/** The pages each rendered result holds, kept beside the result so that they never reach a client with it. */
const renderedPageNumbers = new WeakMap<WorkerConversionResult, readonly number[]>();

/** The result, recording which pages its files hold (one file, or the ZIP entries in page order). */
export function withPageNumbers(result: WorkerConversionResult, pageNumbers: readonly number[]): WorkerConversionResult {
  renderedPageNumbers.set(result, [...pageNumbers]);
  return result;
}

/** The pages a rendered result holds (see `withPageNumbers`), or none when they were not recorded. */
export function pageNumbersOf(result: WorkerConversionResult): readonly number[] {
  return renderedPageNumbers.get(result) ?? [];
}

/** Whether the caller wants the conversion output persisted on disk (VFS payload, zeroHeap, or explicit outputPath). */
export function wantsOutputOnDisk(
  input: Buffer | WorkerVfsPayload,
  options?: WorkerEngineOptions
): boolean {
  return !Buffer.isBuffer(input) || Boolean(options?.zeroHeap) || Boolean((options as { outputPath?: string } | undefined)?.outputPath);
}

/**
 * Creates an in-memory WorkerConversionResult without round-tripping through disk when the caller
 * passed a Buffer and did not request a persisted output file.
 */
export function createBufferConversionResult(
  buffer: Buffer,
  targetFormat: string,
  baseName: string,
  engineUsed: WorkerConversionResult['engineUsed'],
  executionTimeMs: number
): WorkerConversionResult {
  return {
    buffer,
    mimeType: getMimeType(targetFormat),
    filename: `${baseName}.${targetFormat}`,
    size: buffer.length,
    engineUsed,
    executionTimeMs,
  };
}

/**
 * Creates lazy zero-heap WorkerConversionResult supporting 2GB+ payloads without heap overflow.
 */
export function createConversionResult(
  persistedFilePath: string,
  targetFormat: string,
  baseName: string,
  engineUsed: WorkerConversionResult['engineUsed'],
  executionTimeMs: number
): WorkerConversionResult {
  const stat = fs.statSync(persistedFilePath);
  let cachedBuffer: Buffer | null = null;
  return {
    filePath: persistedFilePath,
    mimeType: getMimeType(targetFormat),
    filename: `${baseName}.${targetFormat}`,
    size: stat.size,
    engineUsed,
    executionTimeMs,
    get buffer(): Buffer {
      cachedBuffer ??= readPersistedOutput(persistedFilePath, stat.size);
      return cachedBuffer;
    },
    set buffer(b: Buffer) {
      cachedBuffer = b;
    },
  };
}

export function getMimeType(format: string): string {
  const cleanFormat = format.toLowerCase().trim();
  const regDef = getFormatByExtension(cleanFormat);
  if (regDef?.mimeType) {
    return regDef.mimeType;
  }

  const map: Record<string, string> = {
    pdf: 'application/pdf',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    zip: 'application/zip',
    '7z': 'application/x-7z-compressed',
    tar: 'application/x-tar',
    gz: 'application/gzip',
    tgz: 'application/gzip',
    bz2: 'application/x-bzip2',
    tbz2: 'application/x-bzip-compressed-tar',
    xz: 'application/x-xz',
    txz: 'application/x-xz',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    tiff: 'image/tiff',
    ppm: 'image/x-portable-pixmap',
    svg: 'image/svg+xml',
    txt: 'text/plain',
  };
  return map[cleanFormat] || 'application/octet-stream';
}
