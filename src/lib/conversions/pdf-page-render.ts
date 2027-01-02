import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import sharp from 'sharp';
import { readConfigVar } from '../config';
import { activeBinaryOverride } from '../runtime/binary-overrides';
import { ConversionFailedError, OcrEngineUnavailableError, PayloadLimitError, UnsupportedOptionError } from '../types';
import {
  SandboxedBufferLimitError,
  SandboxedMemoryLimitError,
  SandboxedProcessError,
  SandboxedTimeoutError,
} from '../security/process-sandbox';
import { launchSandboxedBinary } from '../security/sandbox-launcher';
import { assertInputPixels } from './image-input-limits';
import { OCR_DEFAULT_DPI, OCR_MAX_DPI, OCR_MIN_RENDER_DPI } from './ocr-dpi';
import type { RawGrayPage } from './ocr-preprocess';
import { checkOpenedPdfRasterPageBudget, openPdfForReading } from './pdf-access';
import { assertPdfJbig2WithinLimits } from './pdf-jbig2-guard';
import {
  assertPdfRasterPageBudget,
  renderedSizePixels,
  type PdfPageFrame,
  type RenderedPdfPage,
} from './pdf-page-geometry';
import { readPdfPageFrames } from './pdf-page-frames';
import { assertPdfImagesWithinLimit } from './pdf-rasterizer';
import { PAGE_IMAGE_MAX_PAGES, assertPageImageCount } from './page-range';
import { readSandboxOutputAsync } from '../security/sandbox-output';
import { createLogger } from '../logger';

const log = createLogger('conversions/pdf-page-render');

/**
 * Renders PDF pages to images for OCR with Poppler's `pdftoppm`, an external executable run under the process
 * sandbox (no Poppler code is used here). A scanned page is recognized as it is displayed, not as the image
 * objects it happens to hold: the render applies the content stream's matrices, /Rotate, the CropBox, image masks
 * and clipping, and puts vector text and images on one page. The pages come back as gray PNG files at the requested
 * resolution, with the resolution recorded in them, so the searchable PDF text layer is sized from the render.
 * pdftoppm is asked for the raw gray pixels (PGM) and the PNG is written here with the cheapest compression setting:
 * its own PNG encoder takes about nine tenths of the time of a letter-size scan at 300 dpi (0.7 s of 0.8 s), and the
 * file is decoded again as soon as the OCR reads it. The pixels are the ones pdftoppm draws.
 *
 * Every size is bounded before a page is drawn: the render's pixel count and the pixels of every image the PDF
 * holds against the image input limit (413), the number of pages against PAGE_IMAGE_MAX_PAGES (413, `assertPageImageCount`) and the
 * resolution against OCR_MAX_DPI (400).
 */

/** Most pages one request may render for OCR; each is a full page raster, so the count bounds the work. It is the limit of every page-image chain. */
export const OCR_MAX_RENDERED_PAGES = PAGE_IMAGE_MAX_PAGES;
/** One page that has not rendered in this time is stuck, not slow. */
export const OCR_RENDER_TIMEOUT_MS = 60_000;
/** Resident memory limit for one pdftoppm run; the sandbox kills the process group above it. */
export const OCR_RENDER_MEMORY_LIMIT_MB = 2048;
/** Diagnostics pdftoppm may print per page; more is runaway output. */
const RENDER_MAX_DIAGNOSTIC_BYTES = 1024 * 1024;
/** A rendered file is at most this many bytes per pixel (8-bit gray PGM) plus the header. */
const RENDER_MAX_BYTES_PER_PIXEL = 1;
const RENDER_FILE_OVERHEAD_BYTES = 64 * 1024;
/** Maximum contiguous pages rendered per `pdftoppm` invocation (matches Policy 637 batching with bounded temp disk). */
export const OCR_PDFTOPPM_MAX_BATCH_PAGES = 8;
/** Maximum combined uncompressed PGM bytes per `pdftoppm` batch so high-DPI pages never spike temp storage. */
const OCR_PDFTOPPM_MAX_BATCH_BYTES = 128 * 1024 * 1024;
const RENDER_JOB_DIR_PREFIX = 'easyconvert-ocr-pages-';
const RENDER_INPUT_NAME = 'input.pdf';
const RENDER_OUTPUT_BASE = 'page';
/** The header pdftoppm writes for an 8-bit gray page: `P5`, width, height and the largest sample value. */
const PGM_HEADER = /^P5\s+(\d+)\s+(\d+)\s+255\s/;
/** Zlib level of the PNG handed to the OCR: it is decoded again at once, so the time spent compressing it is lost. */
const RENDER_PNG_COMPRESSION_LEVEL = 1;
const PNG_SIGNATURE_BYTES = 8;
const PNG_IHDR_CHUNK_BYTES = 25;
const PNG_CHUNK_OVERHEAD_BYTES = 12;
const PHYS_DATA_BYTES = 9;
const PHYS_UNIT_METRE = 1;
const METRES_PER_INCH = 0.0254;
const PDFTOPPM_CANDIDATES = ['/usr/bin/pdftoppm', '/usr/local/bin/pdftoppm', '/opt/homebrew/bin/pdftoppm'];
const INCORRECT_PASSWORD = /incorrect password/i;
const DIAGNOSTIC_LOGGED_CHARS = 500;

interface GrayPage {
  width: number;
  height: number;
  pixels: Buffer;
}

/**
 * The PNG with a single `pHYs` chunk (ISO/IEC 15948 section 11.3.5.3) that records `dpi` on both axes, placed right
 * after IHDR. The image library writes a density of its own (1000 pixels per metre, 25.4 dpi) and writes a density
 * of the caller's only together with a colour profile, which turns a gray page into RGB; so its chunk is dropped and
 * ours put in its place, and a reader that takes the first or the last chunk sees the same resolution.
 */
function withPngDensity(png: Buffer, dpi: number): Buffer {
  const chunk = Buffer.alloc(PNG_CHUNK_OVERHEAD_BYTES + PHYS_DATA_BYTES);
  const pixelsPerMetre = Math.round(dpi / METRES_PER_INCH);
  chunk.writeUInt32BE(PHYS_DATA_BYTES, 0);
  chunk.write('pHYs', 4, 'latin1');
  chunk.writeUInt32BE(pixelsPerMetre, 8);
  chunk.writeUInt32BE(pixelsPerMetre, 12);
  chunk[16] = PHYS_UNIT_METRE;
  chunk.writeUInt32BE(zlib.crc32(chunk.subarray(4, 17)), 17);
  const afterHeader = PNG_SIGNATURE_BYTES + PNG_IHDR_CHUNK_BYTES;
  const parts: Buffer[] = [png.subarray(0, afterHeader), chunk];
  let offset = afterHeader;
  while (offset + PNG_CHUNK_OVERHEAD_BYTES <= png.length) {
    const end = offset + PNG_CHUNK_OVERHEAD_BYTES + png.readUInt32BE(offset);
    if (png.toString('latin1', offset + 4, offset + 8) !== 'pHYs') parts.push(png.subarray(offset, end));
    offset = end;
  }
  return Buffer.concat(parts);
}

/** The page of a binary 8-bit PGM file, or null when the file is not one or its pixels are not as many as its header says. */
function parseGrayPgm(file: Buffer): GrayPage | null {
  const header = PGM_HEADER.exec(file.toString('latin1', 0, 64));
  if (!header) return null;
  const width = Number(header[1]);
  const height = Number(header[2]);
  const pixels = file.subarray(header[0].length);
  if (width < 1 || height < 1 || pixels.length !== width * height) return null;
  return { width, height, pixels };
}

function findPdftoppm(): string | undefined {
  const selected = activeBinaryOverride('PDFTOPPM_PATH');
  if (selected !== undefined) return fs.existsSync(selected) ? selected : undefined;
  const fromEnvironment = readConfigVar('PDFTOPPM_PATH');
  if (fromEnvironment && fs.existsSync(fromEnvironment)) return fromEnvironment;
  return PDFTOPPM_CANDIDATES.find((candidate) => fs.existsSync(candidate));
}

/** The resolution to render at: the request's `dpi`, OCR_DEFAULT_DPI when unset, and a client error when out of range. */
export function resolveRenderDpi(requested: number | undefined): number {
  if (requested === undefined) return OCR_DEFAULT_DPI;
  if (!Number.isFinite(requested) || requested < OCR_MIN_RENDER_DPI || requested > OCR_MAX_DPI) {
    throw new UnsupportedOptionError(
      `Invalid dpi for OCR page rendering: ${String(requested)}. Allowed: ${OCR_MIN_RENDER_DPI} to ${OCR_MAX_DPI}.`
    );
  }
  return Math.round(requested);
}

export interface RenderedOcrPage {
  /** 1-based page number in the PDF. */
  pageNumber: number;
  /** The page as a gray PNG. */
  image: Buffer;
  /** How the image relates to the PDF page: frame, resolution and size in pixels. */
  page: RenderedPdfPage;
}

export interface RenderedRawOcrPage {
  /** 1-based page number in the PDF. */
  pageNumber: number;
  /** The page as uncompressed 8-bit grayscale pixels directly from Poppler P5 PGM. */
  raw: RawGrayPage;
  /** How the image relates to the PDF page: frame, resolution and size in pixels. */
  page: RenderedPdfPage;
}

/** What a caller sees of one page: the PDF's frame for it, before anything is drawn. */
export interface RenderPlan {
  pageNumbers: number[];
  frames: PdfPageFrame[];
  dpi: number;
  /** Total pages in the source PDF when known (used to resolve zero-padded multi-page pdftoppm filenames). */
  totalPdfPages?: number;
}

function selectOcrPageNumbers(pages: ReadonlySet<number> | undefined, pageCount: number): number[] {
  if (pages === undefined) {
    assertPageImageCount(pageCount);
    return Array.from({ length: pageCount }, (_, index) => index + 1);
  }
  const pageNumbers = [...pages].sort((a, b) => a - b);
  for (const pageNumber of pageNumbers) {
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pageCount) {
      throw new ConversionFailedError(`Page ${pageNumber} does not exist; the PDF has ${pageCount} page(s).`);
    }
  }
  assertPageImageCount(pageNumbers.length);
  return pageNumbers;
}

/**
 * Checks the pages and resolution against every limit before any page is drawn, and returns the frames of the
 * requested pages (all pages when `pages` is undefined).
 */
export async function planPageRender(pdf: Buffer, pages: ReadonlySet<number> | undefined, requestedDpi: number | undefined): Promise<RenderPlan> {
  const dpi = resolveRenderDpi(requestedDpi);
  assertPdfImagesWithinLimit(pdf);
  const checked = await checkOpenedPdfRasterPageBudget(pdf, (pageCount) => selectOcrPageNumbers(pages, pageCount), dpi);
  if (checked) {
    return { pageNumbers: checked.pageNumbers, frames: checked.frames, dpi };
  }
  const frames = await readPdfPageFrames(pdf);
  const pageNumbers = selectOcrPageNumbers(pages, frames.length);
  assertPdfRasterPageBudget(frames, pageNumbers, dpi);
  return { pageNumbers, frames: pageNumbers.map((pageNumber) => frames[pageNumber - 1]), dpi, totalPdfPages: frames.length };
}

/**
 * A page that Poppler could not draw: it ran out of time (`timeout`, a limit of the render) or it is not a page the engine can
 * draw (`malformed`). See `skippedOcrWarning` for who tells these and the limits apart.
 */
export class PdfPageRenderError extends ConversionFailedError {
  constructor(
    message: string,
    readonly reason: 'timeout' | 'malformed'
  ) {
    super(message);
    this.name = 'PdfPageRenderError';
  }
}

/**
 * One page needs more memory or output than a render may use: a fact of that page, not of the size of the request (HTTP 413, like
 * the other limits). `skippedOcrWarning` tells it from the page and work budgets of the request, which name pages to select.
 */
export class PdfPageRenderLimitError extends PayloadLimitError {
  constructor(message: string) {
    super(message);
    this.name = 'PdfPageRenderLimitError';
  }
}

function describeRenderFailure(err: unknown, pageNumber: number): Error {
  if (err instanceof SandboxedTimeoutError) {
    return new PdfPageRenderError(`Page ${pageNumber} could not be rendered for OCR within ${OCR_RENDER_TIMEOUT_MS} ms.`, 'timeout');
  }
  if (err instanceof SandboxedMemoryLimitError || err instanceof SandboxedBufferLimitError) {
    return new PdfPageRenderLimitError(`Page ${pageNumber} needs more memory or output than rendering for OCR allows.`);
  }
  if (err instanceof SandboxedProcessError) {
    if (INCORRECT_PASSWORD.test(err.stderr)) {
      return new ConversionFailedError('PDF OCR failed: the PDF is encrypted and needs a password, so its pages cannot be rendered.');
    }
    log.warn(`[ocr] pdftoppm failed on page ${pageNumber}: ${err.stderr.replace(/\s+/g, ' ').trim().slice(0, DIAGNOSTIC_LOGGED_CHARS)}`);
    return new PdfPageRenderError(`Page ${pageNumber} could not be rendered for OCR: the PDF is malformed or unsupported.`, 'malformed');
  }
  return err instanceof Error ? err : new Error(String(err));
}

/** A reader for the pages of one PDF, drawing each on demand into a private directory that `close` removes. */
export interface PdfPageRenderer {
  plan: RenderPlan;
  /** Batch identifier for each index in `plan.pageNumbers`, allowing concurrent callers to interleave across distinct batches. */
  batchOfIndex?: Int32Array;
  /** Draws page `plan.pageNumbers[index]` as a gray PNG; the file is not kept after the call returns. */
  render(index: number, signal?: AbortSignal): Promise<RenderedOcrPage>;
  /** Draws page `plan.pageNumbers[index]` as uncompressed 8-bit grayscale (no PNG round-trip). */
  renderRaw?(index: number, signal?: AbortSignal): Promise<RenderedRawOcrPage>;
  close(): Promise<void>;
}

export interface PdfPageRendererOptions {
  /** Override maximum pages per contiguous `pdftoppm` batch (clamped to `[1, OCR_PDFTOPPM_MAX_BATCH_PAGES]`). */
  maxBatchPages?: number;
  /** Optional index boundary where a batch must break (for example after the document ONNX switch probe wave). */
  splitAtIndex?: number;
  /** Concurrent OCR page workers; caps per-wave batch size to `floor(wavePages / concurrency)` so all cores stay saturated. */
  concurrency?: number;
}

interface PdftoppmBatch {
  firstPage: number;
  lastPage: number;
  indices: number[];
  maxPageBytes: number;
  prefix: string;
}

/**
 * Groups consecutive requested page indices into bounded contiguous `pdftoppm` batches (`<= maxBatchPages`
 * and `<= 128 MiB` combined PGM bytes) to amortize Poppler process startup without stalling parallel workers.
 */
export function planContiguousRenderBatches(
  plan: RenderPlan,
  jobDir: string,
  options: PdfPageRendererOptions = {}
): {
  batches: PdftoppmBatch[];
  batchOfIndex: Int32Array;
} {
  const maxCap = Math.max(1, Math.min(OCR_PDFTOPPM_MAX_BATCH_PAGES, options.maxBatchPages ?? OCR_PDFTOPPM_MAX_BATCH_PAGES));
  const splitAt = options.splitAtIndex;
  const total = plan.pageNumbers.length;
  const workers = options.concurrency && options.concurrency > 1 ? options.concurrency : 1;
  const hasSplit = splitAt !== undefined && splitAt > 0 && splitAt < total;
  const segments: Array<[number, number]> = hasSplit ? [[0, splitAt], [splitAt, total]] : [[0, total]];

  const batches: PdftoppmBatch[] = [];
  const batchOfIndex = new Int32Array(total);

  for (const [segStart, segEnd] of segments) {
    const segLen = segEnd - segStart;
    const segMaxBatch = workers > 1 ? Math.max(1, Math.min(maxCap, Math.floor(segLen / workers))) : maxCap;
    let cur: PdftoppmBatch | null = null;
    let curTotalBytes = 0;

    for (let i = segStart; i < segEnd; i++) {
      const pageNumber = plan.pageNumbers[i];
      const expected = renderedSizePixels(plan.frames[i], plan.dpi);
      const pageBytes = expected.width * expected.height * RENDER_MAX_BYTES_PER_PIXEL;
      const contiguous =
        cur !== null &&
        pageNumber === cur.lastPage + 1 &&
        cur.indices.length < segMaxBatch &&
        curTotalBytes + pageBytes <= OCR_PDFTOPPM_MAX_BATCH_BYTES;

      if (contiguous && cur !== null) {
        cur.lastPage = pageNumber;
        cur.indices.push(i);
        if (pageBytes > cur.maxPageBytes) cur.maxPageBytes = pageBytes;
        curTotalBytes += pageBytes;
      } else {
        cur = {
          firstPage: pageNumber,
          lastPage: pageNumber,
          indices: [i],
          maxPageBytes: pageBytes,
          prefix: path.join(jobDir, `${RENDER_OUTPUT_BASE}-b${batches.length}`),
        };
        batches.push(cur);
        curTotalBytes = pageBytes;
      }
      batchOfIndex[i] = batches.length - 1;
    }
  }
  return { batches, batchOfIndex };
}

function resolveBatchPgmPath(prefix: string, pageNumber: number, singleFile: boolean, preferredDigits: number): string | null {
  if (singleFile) {
    const direct = `${prefix}.pgm`;
    return fs.existsSync(direct) ? direct : null;
  }
  const preferred = `${prefix}-${String(pageNumber).padStart(preferredDigits, '0')}.pgm`;
  if (fs.existsSync(preferred)) return preferred;
  const unpadded = `${prefix}-${pageNumber}.pgm`;
  if (fs.existsSync(unpadded)) return unpadded;
  for (let digits = 2; digits <= 6; digits++) {
    if (digits === preferredDigits) continue;
    const candidate = `${prefix}-${String(pageNumber).padStart(digits, '0')}.pgm`;
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Opens a renderer for the requested pages. Without Poppler's pdftoppm the request cannot be served here and is an
 * OcrEngineUnavailableError (503): the pages are not read from the image objects as a substitute, because that would
 * recognize something other than the page.
 */
export async function openPdfPageRenderer(
  pdf: Buffer,
  pages: ReadonlySet<number> | undefined,
  requestedDpi: number | undefined,
  options: PdfPageRendererOptions = {}
): Promise<PdfPageRenderer> {
  // A file that opens with the empty password is checked, and drawn, as the plain document: its JBIG2 pages are declared in streams that are ciphertext in the input.
  const opened = await openPdfForReading(pdf);
  assertPdfJbig2WithinLimits(opened);
  const plan = await planPageRender(opened, pages, requestedDpi);
  const pdftoppm = findPdftoppm();
  if (!pdftoppm) {
    throw new OcrEngineUnavailableError('Rendering PDF pages for OCR needs Poppler pdftoppm, which is not installed on this server.');
  }
  const jobDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), RENDER_JOB_DIR_PREFIX));
  const inputPath = path.join(jobDir, RENDER_INPUT_NAME);
  try {
    await fs.promises.writeFile(inputPath, opened, { mode: 0o600 });
  } catch (err) {
    await fs.promises.rm(jobDir, { recursive: true, force: true });
    throw err;
  }

  const { batches, batchOfIndex } = planContiguousRenderBatches(plan, jobDir, options);
  const preferredDigits = Math.max(1, String(plan.totalPdfPages ?? plan.pageNumbers[plan.pageNumbers.length - 1] ?? 1).length);
  const batchPromises = new Map<number, Promise<void>>();
  const consumedIndices = new Set<number>();
  let singleRunSeq = 0;

  const invokePdftoppm = async (params: {
    firstPage: number;
    lastPage: number;
    outputBase: string;
    maxPageBytes: number;
    pageCount: number;
    errorPageNumber: number;
    signal?: AbortSignal;
  }): Promise<void> => {
    const { firstPage, lastPage, outputBase, maxPageBytes, pageCount, errorPageNumber, signal } = params;
    const singleFile = firstPage === lastPage;
    const args = [
      '-gray',
      '-cropbox',
      ...(singleFile ? ['-singlefile'] : []),
      '-r',
      String(plan.dpi),
      '-f',
      String(firstPage),
      '-l',
      String(lastPage),
      inputPath,
      outputBase,
    ];
    try {
      await launchSandboxedBinary(pdftoppm, args, {
        cwd: jobDir,
        workDir: jobDir,
        timeoutMs: OCR_RENDER_TIMEOUT_MS * Math.max(1, pageCount),
        maxBuffer: RENDER_MAX_DIAGNOSTIC_BYTES,
        maxFileSize: maxPageBytes + RENDER_FILE_OVERHEAD_BYTES,
        memoryLimitMb: OCR_RENDER_MEMORY_LIMIT_MB,
        networkIsolated: true,
        signal,
        expectedOutputBytes: 0,
      });
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      throw describeRenderFailure(err, errorPageNumber);
    }
  };

  const readRenderedPgmFile = async (
    pgmPath: string,
    pageNumber: number,
    frame: PdfPageFrame
  ): Promise<RenderedRawOcrPage> => {
    let file: Buffer;
    try {
      file = await readSandboxOutputAsync(pgmPath);
    } catch {
      throw new OcrEngineUnavailableError(`pdftoppm produced no image for page ${pageNumber}.`);
    } finally {
      await fs.promises.rm(pgmPath, { force: true });
    }
    const gray = parseGrayPgm(file);
    if (!gray) {
      throw new OcrEngineUnavailableError(`pdftoppm produced an unreadable image for page ${pageNumber}.`);
    }
    assertInputPixels(gray.width, gray.height);
    return {
      pageNumber,
      raw: { kind: 'raw-gray', pixels: gray.pixels, width: gray.width, height: gray.height, dpi: plan.dpi },
      page: { frame, dpi: plan.dpi, widthPx: gray.width, heightPx: gray.height },
    };
  };

  const renderSingleRaw = async (index: number, signal?: AbortSignal): Promise<RenderedRawOcrPage> => {
    const pageNumber = plan.pageNumbers[index];
    const frame = plan.frames[index];
    const expected = renderedSizePixels(frame, plan.dpi);
    const outputBase = path.join(jobDir, `${RENDER_OUTPUT_BASE}-s${++singleRunSeq}-${pageNumber}`);
    await invokePdftoppm({
      firstPage: pageNumber,
      lastPage: pageNumber,
      outputBase,
      maxPageBytes: expected.width * expected.height * RENDER_MAX_BYTES_PER_PIXEL,
      pageCount: 1,
      errorPageNumber: pageNumber,
      signal,
    });
    return readRenderedPgmFile(`${outputBase}.pgm`, pageNumber, frame);
  };

  const renderRaw = async (index: number, signal?: AbortSignal): Promise<RenderedRawOcrPage> => {
    const pageNumber = plan.pageNumbers[index];
    const frame = plan.frames[index];
    const batchId = batchOfIndex[index];
    const batch = batches[batchId];
    // Re-rendering an already-consumed page (or a single-page batch) uses a dedicated single-file run.
    if (batch.indices.length === 1 || consumedIndices.has(index)) {
      return renderSingleRaw(index, signal);
    }
    let promise = batchPromises.get(batchId);
    if (!promise) {
      promise = invokePdftoppm({
        firstPage: batch.firstPage,
        lastPage: batch.lastPage,
        outputBase: batch.prefix,
        maxPageBytes: batch.maxPageBytes,
        pageCount: batch.indices.length,
        errorPageNumber: batch.firstPage,
        signal,
      });
      batchPromises.set(batchId, promise);
      void promise.catch(() => {
        if (batchPromises.get(batchId) === promise) batchPromises.delete(batchId);
      });
    }
    try {
      await promise;
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      // Isolate batch failure to the exact failing page so healthy siblings and error messages stay exact.
      if (err instanceof PdfPageRenderError || err instanceof PdfPageRenderLimitError) {
        return renderSingleRaw(index, signal);
      }
      throw err;
    }
    signal?.throwIfAborted();
    consumedIndices.add(index);
    const pgmPath = resolveBatchPgmPath(batch.prefix, pageNumber, false, preferredDigits);
    if (!pgmPath) {
      return renderSingleRaw(index, signal);
    }
    return readRenderedPgmFile(pgmPath, pageNumber, frame);
  };

  return {
    plan,
    batchOfIndex,
    renderRaw,
    async render(index: number, signal?: AbortSignal): Promise<RenderedOcrPage> {
      const rendered = await renderRaw(index, signal);
      const { raw, page, pageNumber } = rendered;
      const encoded = await sharp(raw.pixels, { raw: { width: raw.width, height: raw.height, channels: 1 } })
        .toColourspace('b-w')
        .png({ compressionLevel: RENDER_PNG_COMPRESSION_LEVEL })
        .toBuffer();
      const image = withPngDensity(encoded, plan.dpi);
      return { pageNumber, image, page };
    },
    async close(): Promise<void> {
      await fs.promises.rm(jobDir, { recursive: true, force: true });
    },
  };
}
