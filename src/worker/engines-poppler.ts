import fs from 'node:fs';
import path from 'node:path';
import { ZipArchive } from '../lib/archive/zip-archive';
import { stageTimeoutMs } from '../lib/conversions/job-time';
import { pageLoopBudget } from './page-loop-budget';
import {
  EngineUnavailableError,
  InvalidPageRangeError,
  PayloadLimitError,
  PdfPasswordRequiredError,
  UnsupportedOptionError,
  isTypedRefusal,
} from '../lib/types';
import { writeDeflatedZipFile } from '../lib/conversions/zip-writer';
import { ARCHIVE_SECURITY_LIMITS } from '../lib/conversions/archive';
import { officeInputBytes } from './libreoffice-pool';
import { POPPLER_IMAGE_FORMATS, isPdfSourceFormat } from './native-route-formats';
import { boundPageImages, pageEntryName, pagesToDraw, resolvePageIntervals, safeOutputStem } from '../lib/conversions/page-range';
import { pagesOfIntervals, type PageInterval } from '../lib/conversions/page-intervals';
import { checkOpenedPdfRasterPageBudget } from '../lib/conversions/pdf-access';
import { PdfStructureError } from '../lib/conversions/pdf-document';
import { loadPdfLibDocument } from '../lib/conversions/pdf-lib-load';
import { inspectPdfEncryption } from '../lib/conversions/pdf-encryption';
import { sanitizeSvgDocument } from '../lib/security/svg-sanitizer';
import { launchSandboxedBinary } from '../lib/security/sandbox-launcher';
import { readSandboxOutput, readSandboxOutputFiles, sandboxOutputSize } from '../lib/security/sandbox-output';
import { rethrowSandboxUnavailable } from './sandbox';
import { runWithDirectoryGrowthWatch } from './directory-growth-watch';
import { createConversionResult, getMimeType, handOffOutput, preserveOutput, resolveInputContext, withPageNumbers, withSandboxDir, writeOutputSegments } from './worker-output';
import { DIRECT_RENDER_BATCH_PAGES, POPPLER_MAX_FILE_SIZE, POPPLER_MEMORY_LIMIT_MB, assertPdfBmpOutputWithinLimit, assertRasterOutputWithinLimit, ppmBatchPages, renderPngBatch, renderScratchPngBatch, resolvePdfRasterDpi, runBounded, runPdfinfo, runPdftoppm, selectsPages, splitIntoBatches, withPageRenderLanes, type PageBatch } from './poppler-ppm';
import { buildPdftotextArgs, popplerTextPages, replaceVisualRtlPopplerText } from './poppler-text';
import { PDF_PASSWORD_REJECTED_MESSAGE, toPopplerDamageSignal, toPopplerOutputLimitError, toPopplerPasswordError, withDecryptedPdf } from './pdf-decrypt';
import { KNOWN_PDF_PAGE_COUNT, type WorkerConversionResult, type WorkerEngineOptions, type WorkerVfsPayload } from './worker-types';
import { resolveBinaryFor, validateFormat } from './engines-binary';

const PNG_FORMAT = 'png';
export async function getPdfPageCount(
  inputPath: string,
  tempDir: string,
  timeoutMs: number,
  signal?: AbortSignal,
  inputBuffer?: Buffer,
  password?: string
): Promise<number> {
  return withDecryptedPdf({ inputPath, tempDir, password, timeoutMs, signal }, (readablePath) =>
    countPagesOfReadablePdf(readablePath, tempDir, timeoutMs, signal, readablePath === inputPath ? inputBuffer : undefined)
  );
}

/** Page count of a PDF that Poppler can open without a password. */
export async function countPagesOfReadablePdf(
  inputPath: string,
  tempDir: string,
  timeoutMs: number,
  signal?: AbortSignal,
  inputBuffer?: Buffer
): Promise<number> {
  const pdfinfoBin = resolveBinaryFor('pdfinfo');
  if (pdfinfoBin) {
    try {
      const res = await runPdfinfo(pdfinfoBin, [inputPath], {
        cwd: tempDir, workDir: tempDir, readDirs: [inputPath],
        timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        memoryLimitMb: POPPLER_MEMORY_LIMIT_MB,
        maxFileSize: POPPLER_MAX_FILE_SIZE,
        networkIsolated: true,
        signal,
      });
      const match = res.stdout.toString('utf-8').match(/Pages:\s+(\d+)/i);
      if (match?.[1] !== undefined) {
        const pages = Number.parseInt(match[1], 10);
        if (pages > 0) return pages;
      }
    } catch (err) {
      rethrowSandboxUnavailable(err);
      const passwordError = toPopplerPasswordError(err);
      if (passwordError) {
        throw passwordError;
      }
      // Fall back to pdf-lib parsing if pdfinfo fails
    }
  }

  // Fallback via pdf-lib. A password was already applied through qpdf, so an encrypted buffer here is one nobody
  // opened: it is refused, never read with its encryption ignored.
  const buf = inputBuffer ?? fs.readFileSync(inputPath);
  try {
    if (inspectPdfEncryption(buf).encrypted) {
      throw new PdfPasswordRequiredError(PDF_PASSWORD_REJECTED_MESSAGE);
    }
    const pdfDoc = await loadPdfLibDocument(buf);
    const count = pdfDoc.getPageCount();
    if (count > 0) return count;
  } catch (err) {
    if (err instanceof PdfPasswordRequiredError || err instanceof PayloadLimitError) throw err;
    // Fall-through to the typed error
  }
  throw new PdfStructureError('Unable to determine PDF page count: invalid or corrupted PDF structure.');
}

/** Raster density of a PDF page image: the default and the range the API accepts. */
function buildPdftoppmArgs(
  tgt: string,
  options: WorkerEngineOptions,
  startPage: number,
  endPage: number,
  inputPath: string,
  prefix: string
): string[] {
  const dpi = resolvePdfRasterDpi(options);
  const args: string[] = ['-r', String(dpi)];

  if (tgt === 'png') {
    args.push('-png');
  } else if (tgt === 'jpg' || tgt === 'jpeg') {
    args.push('-jpeg');
  } else if (tgt === 'tiff' || tgt === 'tif') {
    args.push('-tiff');
  }

  args.push('-f', String(startPage), '-l', String(endPage), inputPath, prefix);
  return args;
}

async function convertPdfToTextWithPoppler(
  input: Buffer | WorkerVfsPayload,
  options: WorkerEngineOptions,
  originalFilename: string,
  startTime: number,
  timeout: number,
  maxBuffer: number
): Promise<WorkerConversionResult | null> {
  const pdftotextArgs = buildPdftotextArgs(options);
  const pdftotextBin = resolveBinaryFor('pdftotext');
  if (!pdftotextBin) {
    if (options.throwOnUnavailable) {
      throw new EngineUnavailableError('pdftotext', 'pdftotext binary is not installed or not in PATH');
    }
    return null;
  }

  const baseName = safeOutputStem(originalFilename);
  try {
    return await withSandboxDir('easyconvert-poppler-txt-', async (tempDir) => {
      const { inputPath } = resolveInputContext(input, 'pdf', tempDir);
      const tempOutputPath = path.join(tempDir, 'output.txt');

      await withDecryptedPdf(
        { inputPath, tempDir, password: options.password, timeoutMs: timeout, signal: options.signal },
        async (readablePath) => {
          const pages = await popplerTextPages(options, () => countPagesOfReadablePdf(readablePath, tempDir, timeout, options.signal));
          try {
            const diskLimit = officeInputBytes(readablePath) * 2 + POPPLER_MAX_FILE_SIZE + 64 * 1024 * 1024;
            await runWithDirectoryGrowthWatch({ root: tempDir, limits: { maxBytes: diskLimit, maxEntries: ARCHIVE_SECURITY_LIMITS.MAX_FILES }, label: 'pdftotext', callerSignal: options.signal }, (watchSignal) =>
              launchSandboxedBinary(pdftotextBin, [...pdftotextArgs, ...pages.args, readablePath, tempOutputPath], {
                cwd: tempDir, workDir: tempDir, readDirs: [readablePath], timeoutMs: timeout, maxBuffer,
                memoryLimitMb: POPPLER_MEMORY_LIMIT_MB, maxFileSize: POPPLER_MAX_FILE_SIZE,
                networkIsolated: true, signal: watchSignal, expectedOutputBytes: 0,
              })
            );
          } catch (err) {
            throw toPopplerPasswordError(err) ?? toPopplerOutputLimitError(err) ?? toPopplerDamageSignal(err, options.inProcessFallback) ?? err;
          }
          if (sandboxOutputSize(tempOutputPath) !== null) {
            pages.keepSelected(tempOutputPath);
            await replaceVisualRtlPopplerText(readablePath, tempOutputPath, options);
          }
        }
      );

      if (sandboxOutputSize(tempOutputPath) === null) {
        throw new Error(`pdftotext execution completed without producing expected output file "${tempOutputPath}"`);
      }

      const vfsPayload = Buffer.isBuffer(input) ? undefined : input;
      const persistedPath = preserveOutput(tempOutputPath, 'txt', options, vfsPayload);

      return createConversionResult(
        persistedPath,
        'txt',
        baseName,
        'native-poppler',
        Date.now() - startTime
      );
    });
  } catch (err) {
    if (options.throwOnUnavailable || err instanceof InvalidPageRangeError) {
      throw err;
    }
    // A missing sandbox is not a missing tool: it is never reported as "nothing converted".
    rethrowSandboxUnavailable(err);
    return null;
  }
}

/**
 * The pages a Poppler render draws, as intervals. Output of one file per page (page images, SVG, EPS) draws at most
 * `PAGE_IMAGE_MAX_PAGES` pages, selected or not, and a request for more is refused before any page is drawn. A single
 * PostScript file is not page images and is not counted.
 */
export function resolveRequestedPages(options: WorkerEngineOptions, pageCount: number, oneFilePerPage: boolean): PageInterval[] {
  const selected = resolvePageIntervals(
    options.page,
    options.pages,
    pageCount,
    (page, count) => new InvalidPageRangeError(`Page number ${page} is out of bounds (1-${count})`)
  ) ?? [{ start: 1, end: pageCount }];
  return oneFilePerPage ? boundPageImages(selected, options.multiPageOutput) : pagesToDraw(selected, options.multiPageOutput);
}

function matchOutputPageFiles(
  files: string[],
  requestedPages: number[]
): Array<{ file: string; pageNum: number }> {
  const pageRegex = /-(\d+)\.[^.]+$/;
  const parsedFiles = files
    .map((f) => {
      const m = pageRegex.exec(f);
      let pageNum = 0;
      if (m?.[1] !== undefined) {
        pageNum = Number.parseInt(m[1], 10);
      } else if (files.length === 1 && requestedPages.length === 1 && requestedPages[0] !== undefined) {
        pageNum = requestedPages[0];
      }
      return { file: f, pageNum };
    })
    .filter((item) => requestedPages.includes(item.pageNum))
    .sort((a, b) => a.pageNum - b.pageNum);

  return parsedFiles.length > 0
    ? parsedFiles
    : [...files]
        .sort((a, b) => a.localeCompare(b))
        .map((f, i) => ({ file: f, pageNum: requestedPages[i] ?? i + 1 }));
}

interface FinalizeMultiPageParams {
  singleFile?: boolean;
  tempDir: string;
  resolvedFiles: Array<{ file: string; pageNum: number }>;
  requestedPages: number[];
  tgt: string;
  baseName: string;
  options: WorkerEngineOptions;
  input: Buffer | WorkerVfsPayload;
  startTime: number;
}

async function finalizeMultiPageOutput(params: FinalizeMultiPageParams): Promise<WorkerConversionResult> {
  const {
    singleFile,
    tempDir,
    resolvedFiles,
    requestedPages,
    tgt,
    baseName,
    options,
    input,
    startTime,
  } = params;

  const isSingleOutput = singleFile || requestedPages.length === 1 || options.multiPageOutput === 'first';
  const vfsPayload = Buffer.isBuffer(input) ? undefined : input;

  if (isSingleOutput) {
    const selected = resolvedFiles[0];
    if (!selected) throw new Error('Poppler rendering produced no output page files.');
    const tempOutputPath = path.join(tempDir, selected.file);
    const persistedPath = preserveOutput(tempOutputPath, tgt, options, vfsPayload);
    const result = createConversionResult(persistedPath, tgt, baseName, 'native-poppler', Date.now() - startTime);
    return withPageNumbers(result, singleFile ? requestedPages : [selected.pageNum]);
  }

  // Multi-page bundle: package into ZIP with standard formatted names: <baseName>-p001.<tgt>
  const maxPage = requestedPages.at(-1) ?? 1;
  const pageFiles = resolvedFiles.map((item) => ({
    name: pageEntryName(baseName, item.pageNum, maxPage, tgt),
    data: readSandboxOutput(path.join(tempDir, item.file)),
  }));

  const zipOutputPath = path.join(tempDir, 'pages-output.zip');
  await writeDeflatedZipFile(zipOutputPath, pageFiles);

  const persistedPath = preserveOutput(zipOutputPath, 'zip', options, vfsPayload);
  const result = createConversionResult(persistedPath, 'zip', baseName, 'native-poppler', Date.now() - startTime);
  return withPageNumbers(result, resolvedFiles.map((item) => item.pageNum));
}

interface PopplerRenderParams {
  sandboxPrefix: string;
  /** The one output file covers every selected page (a multi-page PostScript file), so it is never zipped. */
  singleFile?: boolean;
  tgt: string;
  input: Buffer | WorkerVfsPayload;
  options: WorkerEngineOptions;
  originalFilename: string;
  startTime: number;
  timeout: number;
  rasterDpi?: number;
  filterOutputFile: (fileName: string) => boolean;
  missingOutputError: string;
  /**
   * Starts rendering the first pages while the page count is being read, when the request selects no pages: the count
   * is only needed to know how many pages follow. The count is read first, every failure it reports is reported, and
   * the early run is awaited (never left running) before the job directory goes.
   */
  startEarly?: (tempDir: string, inputPath: string, signal?: AbortSignal) => EarlyRender | null;
  renderPages: (tempDir: string, inputPath: string, intervals: PageInterval[], early: EarlyRender | null, signal?: AbortSignal) => Promise<void>;
}

/** Pages 1 to `throughPage` are being rendered by `done` (it resolves once they are on disk, and rejects as the render would). */
interface EarlyRender {
  throughPage: number;
  done: Promise<void>;
}

export function loadPdfInputBuffer(input: Buffer | WorkerVfsPayload): Buffer | undefined {
  if (Buffer.isBuffer(input)) {
    return input;
  }
  if (input.inputBuffer) {
    return input.inputBuffer;
  }
  return input.inputPath ? fs.readFileSync(input.inputPath) : undefined;
}

export async function executePopplerRender(params: PopplerRenderParams): Promise<WorkerConversionResult | null> {
  const { sandboxPrefix, singleFile, tgt, input, options, originalFilename, startTime, timeout, rasterDpi, filterOutputFile, missingOutputError, startEarly, renderPages } =
    params;

  const baseName = safeOutputStem(originalFilename);
  try {
    return await withSandboxDir(sandboxPrefix, async (tempDir) => {
      const { inputPath } = resolveInputContext(input, 'pdf', tempDir);
      // Poppler only ever sees a PDF it can open without a password; the credential stays in qpdf's private file.
      return withDecryptedPdf(
        { inputPath, tempDir, password: options.password, timeoutMs: timeout, signal: options.signal },
        async (readablePath) => {
          // An encrypted input is read through its decrypted copy (the fallback parser and the page budget never see the ciphertext).
          const inputBuffer = readablePath === inputPath ? loadPdfInputBuffer(input) : undefined;
          const pdfBytes = inputBuffer ?? (rasterDpi === undefined ? undefined : fs.readFileSync(readablePath));
          if (rasterDpi !== undefined && pdfBytes !== undefined) {
            await checkOpenedPdfRasterPageBudget(pdfBytes, (count) => pagesOfIntervals(resolveRequestedPages(options, count, !singleFile)), rasterDpi);
          }
          let requestedIntervals: PageInterval[] = [];
          const diskLimit = officeInputBytes(readablePath) * 2 + 2 * POPPLER_MAX_FILE_SIZE;
          await runWithDirectoryGrowthWatch(
            { root: tempDir, limits: { maxBytes: diskLimit, maxEntries: ARCHIVE_SECURITY_LIMITS.MAX_FILES }, label: 'Poppler', callerSignal: options.signal },
            async (watchSignal) => {
              const early = startEarly ? startEarly(tempDir, readablePath, watchSignal) : null;
              // An early run that fails is reported where the render would have reported it, below.
              early?.done.catch(() => undefined);
              try {
                const knownPageCount = readablePath === inputPath ? options[KNOWN_PDF_PAGE_COUNT] : undefined;
                const pageCount =
                  typeof knownPageCount === 'number' && Number.isInteger(knownPageCount) && knownPageCount > 0
                    ? knownPageCount
                    : await countPagesOfReadablePdf(readablePath, tempDir, timeout, watchSignal, pdfBytes);
                requestedIntervals = resolveRequestedPages(options, pageCount, !singleFile);
              } catch (err) {
                await early?.done.catch(() => undefined);
                throw err;
              }
              await renderPages(tempDir, readablePath, requestedIntervals, early, watchSignal);
            }
          );

          const files = fs.readdirSync(tempDir).filter(filterOutputFile);
          if (files.length === 0) {
            throw new Error(missingOutputError);
          }

          const requestedPages = pagesOfIntervals(requestedIntervals);
          const resolvedFiles = matchOutputPageFiles(files, requestedPages);
          return finalizeMultiPageOutput({
            singleFile,
            tempDir,
            resolvedFiles,
            requestedPages,
            tgt,
            baseName,
            options,
            input,
            startTime,
          });
        }
      );
    });
  } catch (err) {
    if (options.throwOnUnavailable || isTypedRefusal(err)) {
      throw toPopplerOutputLimitError(err) ?? err;
    }
    // A missing sandbox is not a missing tool: it is never reported as "nothing converted".
    rethrowSandboxUnavailable(err);
    return null;
  }
}

interface RenderPdfToImageParams {
  input: Buffer | WorkerVfsPayload;
  tgt: string;
  options: WorkerEngineOptions;
  originalFilename: string;
  startTime: number;
  timeout: number;
  maxBuffer: number;
}

async function renderPdfToImageWithPoppler(params: RenderPdfToImageParams): Promise<WorkerConversionResult | null> {
  const { input, tgt, options, originalFilename, startTime, timeout, maxBuffer } = params;
  const dpi = resolvePdfRasterDpi(options);
  const pdftoppmBin = resolveBinaryFor('pdftoppm');
  if (!pdftoppmBin) {
    if (options.throwOnUnavailable) {
      throw new EngineUnavailableError('pdftoppm', 'pdftoppm binary is not installed or not in PATH');
    }
    return null;
  }

  const writePngBatch = options.intermediateRaster === true ? renderScratchPngBatch : renderPngBatch;
  return executePopplerRender({
    sandboxPrefix: 'easyconvert-poppler-img-',
    tgt,
    input,
    options,
    originalFilename,
    startTime,
    timeout,
    rasterDpi: dpi,
    filterOutputFile: (f) => f.startsWith('page') && !f.endsWith('.pdf'),
    missingOutputError: 'pdftoppm execution completed without producing any output images',
    startEarly: (tempDir, inputPath, watchSignal) => {
      if (tgt !== PNG_FORMAT || selectsPages(options) || options.multiPageOutput === 'first') return null;
      const throughPage = ppmBatchPages(dpi);
      const sandbox = { cwd: tempDir, workDir: tempDir, readDirs: [inputPath], timeoutMs: timeout, maxBuffer, memoryLimitMb: POPPLER_MEMORY_LIMIT_MB, maxFileSize: POPPLER_MAX_FILE_SIZE, networkIsolated: true, signal: watchSignal ?? options.signal };
      const prefix = path.join(tempDir, 'page');
      const done = writePngBatch(pdftoppmBin, tempDir, dpi, sandbox, buildPdftoppmArgs(tgt, options, 1, throughPage, inputPath, prefix), { start: 1, end: throughPage });
      return { throughPage, done };
    },
    renderPages: async (tempDir, inputPath, intervals, early, watchSignal) => {
      const prefix = path.join(tempDir, 'page');
      const sandbox = { cwd: tempDir, workDir: tempDir, readDirs: [inputPath], timeoutMs: timeout, maxBuffer, memoryLimitMb: POPPLER_MEMORY_LIMIT_MB, maxFileSize: POPPLER_MAX_FILE_SIZE, networkIsolated: true, signal: watchSignal ?? options.signal };
      // Poppler draws on one thread, so the batches of pages run side by side (the early batch counted among them).
      const isPng = tgt === PNG_FORMAT;
      const batchPages = isPng ? ppmBatchPages(dpi) : DIRECT_RENDER_BATCH_PAGES;
      const drawnEarly = early?.throughPage ?? 0;
      const batches = intervals.flatMap((interval) => splitIntoBatches(Math.max(interval.start, drawnEarly + 1), interval.end, batchPages));
      const draw = (batch: PageBatch): Promise<void> => {
        const args = buildPdftoppmArgs(tgt, options, batch.start, batch.end, inputPath, prefix);
        return isPng ? writePngBatch(pdftoppmBin, tempDir, dpi, sandbox, args, batch) : runPdftoppm(pdftoppmBin, args, sandbox);
      };
      await withPageRenderLanes((lanes) => runBounded(batches.map((batch) => () => draw(batch)), lanes, early?.done));
    },
  });
}

async function renderPdfToSvgWithPoppler(
  input: Buffer | WorkerVfsPayload,
  options: WorkerEngineOptions,
  originalFilename: string,
  startTime: number,
  timeout: number,
  maxBuffer: number
): Promise<WorkerConversionResult | null> {
  const pdftocairoBin = resolveBinaryFor('pdftocairo');
  if (!pdftocairoBin) {
    if (options.throwOnUnavailable) {
      throw new EngineUnavailableError('pdftocairo', 'pdftocairo binary is not installed or not in PATH');
    }
    return null;
  }

  return executePopplerRender({
    sandboxPrefix: 'easyconvert-poppler-svg-',
    tgt: 'svg',
    input,
    options,
    originalFilename,
    startTime,
    timeout,
    filterOutputFile: (f) => f.endsWith('.svg'),
    missingOutputError: 'pdftocairo execution completed without producing any output SVG files',
    renderPages: async (tempDir, inputPath, intervals, _early, watchSignal) => {
      const pages = pagesOfIntervals(intervals);
      const budget = pageLoopBudget(options, pages.length, timeout);
      // One process for each page, several at once: a long document is drawn by the cores that are there, as its PNG pages are.
      await withPageRenderLanes((lanes) =>
        runBounded(
          pages.map((p) => async () => {
            const remaining = budget.remainingMs();
            const args = ['-svg', '-f', String(p), '-l', String(p), inputPath, path.join(tempDir, `page-${p}.svg`)];
            await launchSandboxedBinary(pdftocairoBin, args, {
              cwd: tempDir, workDir: tempDir, readDirs: [inputPath],
              timeoutMs: remaining, maxBuffer, memoryLimitMb: POPPLER_MEMORY_LIMIT_MB, maxFileSize: POPPLER_MAX_FILE_SIZE, networkIsolated: true, signal: watchSignal ?? options.signal, expectedOutputBytes: 0,
            });
          }),
          lanes
        )
      );
    },
  });
}

/**
 * Converts PDF documents using native Poppler utilities (pdftoppm, pdftocairo, and pdftotext).
 */
export async function convertWithNativePoppler(
  input: Buffer | WorkerVfsPayload,
  sourceFormat: string,
  targetFormat: string,
  options: WorkerEngineOptions = {},
  originalFilename = 'file'
): Promise<WorkerConversionResult | null> {
  const src = validateFormat(sourceFormat);
  const tgt = validateFormat(targetFormat);
  if (!isPdfSourceFormat(src)) return null;

  const startTime = Date.now();
  const timeout = Math.min(stageTimeoutMs(options, 45000), 120000);
  const maxBuffer = Math.min(options.maxBufferBytes || 100 * 1024 * 1024, 500 * 1024 * 1024);

  // 1. Text extraction via pdftotext
  if (tgt === 'txt' || tgt === 'text') {
    return convertPdfToTextWithPoppler(input, options, originalFilename, startTime, timeout, maxBuffer);
  }

  // 2. High-fidelity raster rendering via pdftoppm
  if (POPPLER_IMAGE_FORMATS.has(tgt)) {
    return renderPdfToImageWithPoppler({ input, tgt, options, originalFilename, startTime, timeout, maxBuffer });
  }

  // 3. Vector SVG rendering via pdftocairo
  if (tgt === 'svg') {
    return renderPdfToSvgWithPoppler(input, options, originalFilename, startTime, timeout, maxBuffer);
  }

  return null;
}
