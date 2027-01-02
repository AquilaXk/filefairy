import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import sharp from 'sharp';
import { ConversionFailedError, InvalidPageRangeError, PayloadLimitError, PdfPasswordRequiredError, UnsupportedOptionError } from '../lib/types';
import { ARCHIVE_SECURITY_LIMITS } from '../lib/conversions/archive';
import { InputPixelLimitError } from '../lib/conversions/image-input-limits';
import { checkOpenedPdfRasterPageBudget, openPdfForReading } from '../lib/conversions/pdf-access';
import { renderedSizePixels, type PdfPageFrame } from '../lib/conversions/pdf-page-geometry';
import { launchSandboxedBinary, type LaunchedExecutionOptions } from '../lib/security/sandbox-launcher';
import { readSandboxOutputAsync, sandboxOutputSizeAsync } from '../lib/security/sandbox-output';
import { readConfigVar } from '../lib/config';
import { availableCpus } from '../lib/workers/available-cpus';
import { withCpuThreadBudget } from '../lib/workers/cpu-thread-budget';
import { SandboxedBufferLimitError, type SandboxedExecutionResult } from './sandbox';

/**
 * PNG pages from Poppler without Poppler's PNG writer.
 *
 * `pdftoppm -png` spends more time compressing the page (libpng, every filter tried per row) than rasterising it
 * (about 9 ms of 14 ms for a letter page at 72 dpi, 22 of 32 ms at 150 dpi). The worker asks for the uncompressed PPM
 * page instead and compresses it with the in-process encoder, which writes a PNG with the same pixels, the same
 * 8-bit RGB layout and the same pixel density.
 */

/** Explicit sandbox RSS & output file size bounds enforced on Poppler utilities (`pdfinfo`, `pdftotext`, `pdftoppm`, `pdftocairo`, `pdftops`). */
export const POPPLER_MEMORY_LIMIT_MB = 2048;
export const POPPLER_MAX_FILE_SIZE = ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE;

/** A page larger than this (raw RGB bytes) is rendered the way it always was, as a PNG written by Poppler. */
export const PPM_PAGE_MAX_BYTES = 128 * 1024 * 1024;
/** Raw bytes one batch of pages may leave on disk before they are encoded: the batch holds at most this many letter pages. */
const PPM_BATCH_BYTES = 48 * 1024 * 1024;
const PPM_BATCH_MAX_PAGES = 8;
/** Pages one `pdftoppm` run draws when the program writes the final pictures itself (JPEG, TIFF): there is no raw page to bound, so a run is as long as a raw batch. */
export const DIRECT_RENDER_BATCH_PAGES = PPM_BATCH_MAX_PAGES;
/**
 * Most `pdftoppm` processes one request runs at once. Poppler's rasteriser has one thread and no option for more, so the
 * pages of a document are drawn by one process per batch of pages (the way the common PDF-to-image libraries split a
 * document). High-core hosts scale up to 8 concurrent page batches while concurrent jobs coordinate through
 * `sharedCpuThreadBudget`; raw pages in flight stay below `PAGE_RENDER_MAX_PROCESSES * PPM_BATCH_BYTES` (384 MiB).
 */
export const PAGE_RENDER_MAX_PROCESSES = 8;
const LETTER_WIDTH_INCHES = 8.5;
const LETTER_HEIGHT_INCHES = 11;
const RGB_CHANNELS = 3;
const PPM_MAGIC = 'P6';
const PPM_MAX_VALUE = 255;
/** `P6`, two sizes and the maximum value, each followed by one white space: far below this many bytes. */
const PPM_HEADER_MAX_BYTES = 64;
const METRES_PER_INCH = 0.0254;
const WHITE_SPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);

export interface PpmPage {
  width: number;
  height: number;
  /** Offset of the first pixel byte. */
  dataOffset: number;
}

/** Pages one `pdftoppm` run may render before their raw files are encoded and removed, for pages of roughly letter size. */
export function ppmBatchPages(dpi: number): number {
  const letterBytes = RGB_CHANNELS * LETTER_WIDTH_INCHES * dpi * LETTER_HEIGHT_INCHES * dpi;
  return Math.max(1, Math.min(PPM_BATCH_MAX_PAGES, Math.floor(PPM_BATCH_BYTES / letterBytes)));
}

/** A run of consecutive pages: both ends included. */
export interface PageBatch {
  start: number;
  end: number;
}

/** Environment variable that caps concurrent Poppler page-render processes per worker (clamped to `[1, PAGE_RENDER_MAX_PROCESSES]`). */
export const PDF_PAGE_CONCURRENCY_ENV = 'EASYCONVERT_PDF_PAGE_CONCURRENCY';

const POSITIVE_INTEGER_TEXT = /^\d+$/;

/** Parses `EASYCONVERT_PDF_PAGE_CONCURRENCY` when it holds a positive integer, clamped to `[1, PAGE_RENDER_MAX_PROCESSES]`. */
export function pdfPageConcurrencyLimit(raw?: string): number | undefined {
  if (arguments.length === 0) {
    const configured = readConfigVar(PDF_PAGE_CONCURRENCY_ENV);
    return configured === undefined ? undefined : Math.min(configured, PAGE_RENDER_MAX_PROCESSES);
  }
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!POSITIVE_INTEGER_TEXT.test(trimmed)) return undefined;
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1) return undefined;
  return Math.min(value, PAGE_RENDER_MAX_PROCESSES);
}

/** Processes one request may draw pages with: the cores this process may use, capped by `PAGE_RENDER_MAX_PROCESSES` and any valid env cap. */
export function pageRenderProcesses(
  cores: number = availableCpus(),
  envCap: number | undefined = pdfPageConcurrencyLimit()
): number {
  const limit =
    envCap !== undefined && Number.isFinite(envCap)
      ? Math.max(1, Math.min(PAGE_RENDER_MAX_PROCESSES, Math.floor(envCap)))
      : PAGE_RENDER_MAX_PROCESSES;
  return Math.max(1, Math.min(cores, limit));
}

export function withPageRenderLanes<T>(fn: (lanes: number) => Promise<T>): Promise<T> {
  return withCpuThreadBudget(pageRenderProcesses(), fn);
}

/** Splits the pages of an interval into batches of at most `size` consecutive pages. */
export function splitIntoBatches(start: number, end: number, size: number): PageBatch[] {
  const batches: PageBatch[] = [];
  for (let first = start; first <= end; first += size) {
    batches.push({ start: first, end: Math.min(end, first + size - 1) });
  }
  return batches;
}

class PpmReader {
  private at = 0;
  constructor(private readonly bytes: Buffer) {}

  private skipComments(): void {
    for (;;) {
      while (this.at < this.bytes.length && WHITE_SPACE.has(this.bytes[this.at] ?? -1)) this.at++;
      if (this.bytes[this.at] !== 0x23) return;
      while (this.at < this.bytes.length && this.bytes[this.at] !== 0x0a) this.at++;
    }
  }

  token(): string {
    this.skipComments();
    const begin = this.at;
    while (this.at < this.bytes.length && !WHITE_SPACE.has(this.bytes[this.at] ?? -1) && this.at - begin < PPM_HEADER_MAX_BYTES) this.at++;
    return this.bytes.toString('latin1', begin, this.at);
  }

  /** The single white space byte that separates the header from the pixels. */
  endOfHeader(): number {
    if (this.at >= this.bytes.length || !WHITE_SPACE.has(this.bytes[this.at] ?? -1)) throw malformed('the header is not closed');
    return this.at + 1;
  }
}

function malformed(reason: string): ConversionFailedError {
  return new ConversionFailedError(`The PDF renderer wrote a page image that is not a binary PPM: ${reason}.`);
}

/** The size of a binary PPM (`P6`, 8 bits) from its first bytes. Anything else is refused: a page is never guessed. */
export function parsePpmHeader(head: Buffer): PpmPage {
  const reader = new PpmReader(head);
  if (reader.token() !== PPM_MAGIC) throw malformed('it does not start with P6');
  const width = Number(reader.token());
  const height = Number(reader.token());
  const maxValue = Number(reader.token());
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw malformed('the size is not two positive integers');
  if (maxValue !== PPM_MAX_VALUE) throw malformed(`the sample range is ${maxValue}, not ${PPM_MAX_VALUE}`);
  return { width, height, dataOffset: reader.endOfHeader() };
}

/** True when the file holds pages too large to compress in memory next to the others. */
export function exceedsPpmPageLimit(sizeBytes: number): boolean {
  return sizeBytes > PPM_PAGE_MAX_BYTES;
}

/** The PNG of a page that is returned: level 5 with the encoder's search for the best filter of every row. */
const DELIVERED_PNG_OPTIONS = { compressionLevel: 5, adaptiveFiltering: true } as const;
/**
 * The PNG of a page that only feeds an image encoder and is dropped (the pages of a PDF written as BMP, GIF, WebP or AVIF): the
 * pixels are the same and the file is written in a third of the time (a scanned letter page at 150 dpi: 54 ms against 17 ms, and
 * 5 percent fewer bytes) because the encoder tries one filter instead of five for each row.
 */
const SCRATCH_PNG_OPTIONS = { compressionLevel: 3, adaptiveFiltering: false } as const;

const PNG_SIGNATURE_BYTES = 8;
const PNG_CHUNK_OVERHEAD_BYTES = 12;
const PNG_IHDR_BYTES = 13;
const PNG_PHYS_DATA_BYTES = 9;
const PNG_METRE_UNIT = 1;

/**
 * The pixel density Poppler records: whole pixels per metre, rounded down (150 dpi is 5905, where rounding to the
 * nearest would write 5906).
 */
function pixelsPerMetre(dpi: number): number {
  return Math.floor(dpi / METRES_PER_INCH);
}

/**
 * The PNG with Poppler's pixel density: one `pHYs` chunk after the header chunk, where Poppler writes it. The encoder
 * writes a chunk of its own there (1000 pixels per metre) which is replaced; asking the encoder for the density would
 * also embed a colour profile, which Poppler's pages do not have.
 */
function withPixelDensity(png: Buffer, dpi: number): Buffer {
  const at = PNG_SIGNATURE_BYTES + PNG_CHUNK_OVERHEAD_BYTES + PNG_IHDR_BYTES;
  const chunk = Buffer.alloc(PNG_CHUNK_OVERHEAD_BYTES + PNG_PHYS_DATA_BYTES);
  chunk.writeUInt32BE(PNG_PHYS_DATA_BYTES, 0);
  chunk.write('pHYs', 4, 'latin1');
  chunk.writeUInt32BE(pixelsPerMetre(dpi), 8);
  chunk.writeUInt32BE(pixelsPerMetre(dpi), 12);
  chunk.writeUInt8(PNG_METRE_UNIT, 16);
  chunk.writeUInt32BE(zlib.crc32(chunk.subarray(4, 4 + 4 + PNG_PHYS_DATA_BYTES)), 17);
  const encoderOwnsOne = png.toString('latin1', at + 4, at + 8) === 'pHYs';
  const after = encoderOwnsOne ? at + chunk.length : at;
  return Buffer.concat([png.subarray(0, at), chunk, png.subarray(after)]);
}

/**
 * The PNG of one binary PPM page held in memory, with the pixel density Poppler's PNG pages have. A file that holds
 * more or fewer pixels than its header says is refused.
 */
export async function compressPpmPage(file: Buffer, dpi: number, scratch = false): Promise<Buffer> {
  const { width, height, dataOffset } = parsePpmHeader(file.subarray(0, PPM_HEADER_MAX_BYTES * 2));
  const expected = width * height * RGB_CHANNELS;
  if (file.length - dataOffset !== expected) {
    throw malformed(`${file.length - dataOffset} pixel bytes for a ${width} x ${height} page, expected ${expected}`);
  }
  const png = await sharp(file.subarray(dataOffset), { raw: { width, height, channels: RGB_CHANNELS } })
    .png(scratch ? SCRATCH_PNG_OPTIONS : DELIVERED_PNG_OPTIONS)
    .toBuffer();
  return withPixelDensity(png, dpi);
}

/** Number of bytes the first page of a stream of binary PPM pages takes, or null when the stream ends inside it. */
export function ppmPageEnd(stream: Buffer): number | null {
  const { width, height, dataOffset } = parsePpmHeader(stream.subarray(0, PPM_HEADER_MAX_BYTES * 2));
  const end = dataOffset + width * height * RGB_CHANNELS;
  return end <= stream.length ? end : null;
}

/** Compresses one PPM page file into a PNG file and removes the PPM. */
export async function encodePpmPageAsPng(ppmPath: string, pngPath: string, dpi: number, scratch = false): Promise<void> {
  const ppmBytes = await readSandboxOutputAsync(ppmPath);
  await fs.promises.writeFile(pngPath, await compressPpmPage(ppmBytes, dpi, scratch));
  await fs.promises.rm(ppmPath, { force: true });
}

/** `pdftoppm` writes its pages to files in the job directory and prints nothing, so the launcher has no output to move back. */
const NO_PIPED_OUTPUT_BYTES = 0;

/** Runs `pdftoppm` in the sandbox, from the launcher helper when the fork it saves costs more than the helper does (sandbox-launcher.ts). */
export async function runPdftoppm(pdftoppm: string, args: readonly string[], sandbox: LaunchedExecutionOptions): Promise<void> {
  await launchSandboxedBinary(pdftoppm, [...args], { ...sandbox, expectedOutputBytes: NO_PIPED_OUTPUT_BYTES });
}

/** What `pdfinfo` prints for a document: its fields, a few hundred bytes. */
const PDFINFO_OUTPUT_BYTES = 4096;

/** Runs `pdfinfo` in the sandbox, from the launcher helper when that pays; its output is the page count and the fields of the document. */
export function runPdfinfo(pdfinfo: string, args: readonly string[], sandbox: LaunchedExecutionOptions): Promise<SandboxedExecutionResult> {
  return launchSandboxedBinary(pdfinfo, [...args], { ...sandbox, expectedOutputBytes: PDFINFO_OUTPUT_BYTES });
}

/** The `pdftoppm` arguments of a PNG request, as the same request for PPM pages (the program's default output). */
function asRawPages(pngArguments: readonly string[]): string[] {
  return pngArguments.filter((argument) => argument !== '-png');
}

/** The number in a raw page's name (`page-07.ppm`, `page-123.ppm`), or null for any other file. */
function rawPageNumber(name: string): number | null {
  const found = /^page-(\d+)\.ppm$/.exec(name);
  return found === null ? null : Number(found[1]);
}

/**
 * Renders one batch of pages to PNG files in `tempDir`: Poppler writes PPM pages and the worker compresses them. A page
 * above the raw-size limit is not held in memory: the batch is drawn again with Poppler's own PNG writer, as every page
 * was before. `pngArguments` is the `pdftoppm` command line of the batch with `-png`, and `batch` the pages it draws: other
 * batches run in the same directory, so the raw pages of the pages outside it are not this batch's to read or remove.
 */
export function renderPngBatch(
  pdftoppm: string,
  tempDir: string,
  dpi: number,
  sandbox: LaunchedExecutionOptions,
  pngArguments: readonly string[],
  batch: PageBatch
): Promise<void> {
  return renderPngBatchWith((ppmPath, pngPath) => encodePpmPageAsPng(ppmPath, pngPath, dpi), pdftoppm, tempDir, sandbox, pngArguments, batch);
}

/** `renderPngBatch` for pages that only feed an image encoder: the PNG files are written with the cheap setting (`SCRATCH_PNG_OPTIONS`). */
export function renderScratchPngBatch(
  pdftoppm: string,
  tempDir: string,
  dpi: number,
  sandbox: LaunchedExecutionOptions,
  pngArguments: readonly string[],
  batch: PageBatch
): Promise<void> {
  return renderPngBatchWith((ppmPath, pngPath) => encodePpmPageAsPng(ppmPath, pngPath, dpi, true), pdftoppm, tempDir, sandbox, pngArguments, batch);
}

async function renderPngBatchWith(
  encode: (ppmPath: string, pngPath: string) => Promise<void>,
  pdftoppm: string,
  tempDir: string,
  sandbox: LaunchedExecutionOptions,
  pngArguments: readonly string[],
  batch: PageBatch
): Promise<void> {
  const isRawPageOfBatch = (name: string) => {
    const page = rawPageNumber(name);
    return page !== null && page >= batch.start && page <= batch.end;
  };
  let fitsInMemory = true;
  try {
    await runPdftoppm(pdftoppm, asRawPages(pngArguments), { ...sandbox, maxFileSize: PPM_PAGE_MAX_BYTES });
  } catch (err) {
    if (!(err instanceof SandboxedBufferLimitError)) throw err;
    fitsInMemory = false;
  }
  const rawPages = (await fs.promises.readdir(tempDir)).filter(isRawPageOfBatch);
  if (fitsInMemory) {
    const sizes = await Promise.all(
      rawPages.map((name) => sandboxOutputSizeAsync(path.join(tempDir, name)))
    );
    if (sizes.some((size) => exceedsPpmPageLimit(size ?? 0))) fitsInMemory = false;
  }
  if (!fitsInMemory) {
    await Promise.all(rawPages.map((name) => fs.promises.rm(path.join(tempDir, name), { force: true })));
    await runPdftoppm(pdftoppm, pngArguments, sandbox);
    return;
  }
  await Promise.all(rawPages.map((name) => encode(path.join(tempDir, name), path.join(tempDir, name.replace(/\.ppm$/, '.png')))));
}

/**
 * Runs `tasks` in the order given with at most `limit` at once: `limit` lanes take the next task as they finish one. A run
 * already under way (`underWay`, the first batch started before the page count was known) holds one lane until it ends, so the
 * bound counts it. After a failure no task starts, the tasks in flight finish (nothing is left running over a directory
 * that is about to be removed) and the first failure is the one reported.
 */
export async function runBounded(tasks: ReadonlyArray<() => Promise<void>>, limit: number, underWay?: Promise<void>): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | undefined;
  const lane = async (leading?: Promise<void>): Promise<void> => {
    try {
      await leading;
      while (failure === undefined && next < tasks.length) {
        const task = tasks[next++];
        if (task) await task();
      }
    } catch (error) {
      failure ??= { error };
    }
  };
  const lanes = Math.max(1, Math.min(limit, tasks.length + (underWay === undefined ? 0 : 1)));
  await Promise.all(Array.from({ length: lanes }, (_unused, index) => lane(index === 0 ? underWay : undefined)));
  if (failure !== undefined) throw failure.error;
}

/** True when the request names pages (`page` or `pages`), so the pages to render depend on the document. */
export function selectsPages(options: { page?: unknown; pages?: unknown }): boolean {
  const named = (value: unknown) => value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');
  return named(options.page) || named(options.pages);
}

/** Raster density of a PDF page image: the default and the range the API accepts. */
const PDF_RASTER_DEFAULT_DPI = 150;
const PDF_RASTER_MIN_DPI = 72;
const PDF_RASTER_MAX_DPI = 600;

const BMP_HEADER_SIZE = 54;
const BMP_BYTES_PER_RGB_PIXEL = 3;
const BMP_ROW_ALIGNMENT = 4;
const BMP_PALETTE_MAX_COLORS = 256;

export function assertRasterOutputWithinLimit(
  bytes: number,
  targetExtension: string,
  maxTotalBytes: number,
  multiPage: boolean
): void {
  if (bytes <= maxTotalBytes) return;
  const label = multiPage ? 'Multi-page' : 'Rendered';
  const mib = Math.round(maxTotalBytes / (1024 * 1024));
  throw new PayloadLimitError(
    `${label} ${targetExtension.toUpperCase()} output exceeds the ${maxTotalBytes} byte (${mib} MiB) uncompressed output limit.`
  );
}

export function assertPdfBmpFramesWithinLimit(
  frames: readonly PdfPageFrame[],
  dpi: number,
  maxTotalBytes: number,
  options: { colorDepth?: number; palette?: unknown; colors?: number }
): void {
  const palette8 = options.colorDepth === 8 || Boolean(options.palette);
  const paletteColors = palette8 ? Math.min(BMP_PALETTE_MAX_COLORS, Math.max(2, options.colors || BMP_PALETTE_MAX_COLORS)) : 0;
  let estimatedBytes = 0;
  for (const frame of frames) {
    const { width: w, height: h } = renderedSizePixels(frame, dpi);
    const rowBytes = palette8 ? w : w * BMP_BYTES_PER_RGB_PIXEL;
    const stride = Math.ceil(rowBytes / BMP_ROW_ALIGNMENT) * BMP_ROW_ALIGNMENT;
    estimatedBytes += BMP_HEADER_SIZE + paletteColors * BMP_ROW_ALIGNMENT + stride * h;
    if (estimatedBytes > maxTotalBytes) {
      const mib = Math.round(maxTotalBytes / (1024 * 1024));
      throw new PayloadLimitError(
        `Multi-page BMP output for ${frames.length} pages exceeds the ${maxTotalBytes} byte (${mib} MiB) uncompressed output limit. Select fewer pages with "pages", set "multiPageOutput" to "first", or lower "dpi".`
      );
    }
  }
}

export async function assertPdfBmpOutputWithinLimit(
  pdfBytes: Buffer | undefined,
  options: { width?: number; height?: number; dpi?: number; colorDepth?: number; palette?: unknown; colors?: number; password?: string; signal?: AbortSignal },
  selectPageNumbers: (pageCount: number) => readonly number[],
  maxTotalBytes: number
): Promise<void> {
  if (pdfBytes === undefined || options.width || options.height) return;
  const dpi = resolvePdfRasterDpi(options);
  let budget: { frames: readonly PdfPageFrame[] } | undefined;
  try {
    const readablePdf = await openPdfForReading(pdfBytes, options.password, options.signal);
    budget = await checkOpenedPdfRasterPageBudget(readablePdf, selectPageNumbers, dpi);
  } catch (err) {
    if (
      err instanceof PayloadLimitError ||
      err instanceof InputPixelLimitError ||
      err instanceof InvalidPageRangeError ||
      err instanceof PdfPasswordRequiredError ||
      options.signal?.aborted
    ) {
      throw err;
    }
    return;
  }
  if (budget) assertPdfBmpFramesWithinLimit(budget.frames, dpi, maxTotalBytes, options);
}

/** The raster density of a PDF page image, validated against the range the API accepts. */
export function resolvePdfRasterDpi(options: { dpi?: number }): number {
  const dpi = options.dpi ?? PDF_RASTER_DEFAULT_DPI;
  if (!Number.isFinite(dpi) || dpi < PDF_RASTER_MIN_DPI || dpi > PDF_RASTER_MAX_DPI) {
    throw new UnsupportedOptionError(`The dpi option ${options.dpi} is outside the supported range of ${PDF_RASTER_MIN_DPI} to ${PDF_RASTER_MAX_DPI}.`);
  }
  return dpi;
}
