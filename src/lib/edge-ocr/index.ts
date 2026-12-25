import { PDFDocument } from 'pdf-lib';
import type { ConversionOptions, ConversionQueueItem } from '../types';
import { injectInvisibleTextLayer, parseTesseractBlocks, OcrResult } from '../conversions/ocr-pdf-combiner';
import { calibrateOcrResult, characterWeightedConfidence } from '../conversions/ocr-calibration';
import { resolveImageDpi } from '../conversions/ocr-dpi';
import { resolveOcrLanguages } from '../conversions/ocr-languages';

export interface EdgeOcrResult {
  blob: Blob;
  text: string;
  confidence: number;
  filename: string;
}

/**
 * Raised when the edge tier cannot produce a searchable PDF: the OCR engine failed to load or
 * run, recognized nothing, or the input needs processing the edge tier does not have.
 * Callers escalate to the cloud tier instead of returning an unsearchable result.
 */
export class EdgeOcrError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'EdgeOcrError';
  }
}

/** PDF user space unit: 1/72 inch. */
const POINTS_PER_INCH = 72;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
/** Edge OCR only produces a searchable PDF; other OCR targets go through the normal flow. */
const EDGE_OCR_TARGET_FORMAT = 'pdf';

export const EDGE_OCR_ASSET_VERSION = '7.0.0';
export const EDGE_OCR_ASSET_BASE_PATH = `/_assets/ocr/${EDGE_OCR_ASSET_VERSION}`;
export const EDGE_OCR_WORKER_PATH = `${EDGE_OCR_ASSET_BASE_PATH}/worker.min.js`;
export const EDGE_OCR_CORE_PATH = EDGE_OCR_ASSET_BASE_PATH;
export const EDGE_OCR_LANG_PATH = `${EDGE_OCR_ASSET_BASE_PATH}/tessdata`;

/** Idle lifetime for a warm browser OCR worker before automatic termination. */
const WARM_WORKER_IDLE_MS = 60_000;

interface EdgeOcrWorkerHandle {
  recognize: (
    image: unknown,
    opts?: Record<string, unknown>,
    output?: Record<string, unknown>
  ) => Promise<{ data: { text?: string; blocks?: unknown[] | null } }>;
  terminate: () => Promise<unknown>;
}

interface WarmEdgeOcrSlot {
  language: string;
  worker: EdgeOcrWorkerHandle;
  onProgress?: (percent: number) => void;
  onError?: (err: unknown) => void;
}

let warmWorkerSlot: WarmEdgeOcrSlot | null = null;
let warmWorkerIdleTimer: ReturnType<typeof setTimeout> | null = null;
let browserCleanupBound = false;

function canReuseBrowserWorker(): boolean {
  return typeof window !== 'undefined';
}

function clearWarmWorkerTimer(): void {
  if (warmWorkerIdleTimer !== null) {
    clearTimeout(warmWorkerIdleTimer);
    warmWorkerIdleTimer = null;
  }
}

/** Terminates any cached browser OCR worker and clears its idle timer. */
export async function terminateEdgeOcrWorker(): Promise<void> {
  clearWarmWorkerTimer();
  const slot = warmWorkerSlot;
  warmWorkerSlot = null;
  if (slot) {
    slot.onProgress = undefined;
    slot.onError = undefined;
    await slot.worker.terminate().catch(() => undefined);
  }
}

function bindBrowserCleanup(): void {
  if (browserCleanupBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return;
  }
  browserCleanupBound = true;
  window.addEventListener('pagehide', () => {
    void terminateEdgeOcrWorker();
  });
}

async function checkoutWarmWorker(language: string): Promise<WarmEdgeOcrSlot | null> {
  if (!canReuseBrowserWorker() || warmWorkerSlot === null) {
    return null;
  }
  clearWarmWorkerTimer();
  const slot = warmWorkerSlot;
  warmWorkerSlot = null;
  if (slot.language === language) {
    return slot;
  }
  slot.onProgress = undefined;
  slot.onError = undefined;
  await slot.worker.terminate().catch(() => undefined);
  return null;
}

async function releaseWarmWorker(slot: WarmEdgeOcrSlot): Promise<void> {
  slot.onProgress = undefined;
  slot.onError = undefined;
  if (!canReuseBrowserWorker() || warmWorkerSlot !== null) {
    await slot.worker.terminate().catch(() => undefined);
    return;
  }
  warmWorkerSlot = slot;
  bindBrowserCleanup();
  warmWorkerIdleTimer = setTimeout(() => {
    void terminateEdgeOcrWorker();
  }, WARM_WORKER_IDLE_MS);
  if (typeof warmWorkerIdleTimer === 'object' && typeof warmWorkerIdleTimer.unref === 'function') {
    warmWorkerIdleTimer.unref();
  }
}

/**
 * Returns true if the client environment supports in-browser WebAssembly & Web Worker execution.
 */
export function isClientEdgeOcrSupported(): boolean {
  return typeof Blob !== 'undefined' && typeof Uint8Array !== 'undefined';
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err === undefined || err === null || err === '') return 'worker failed to start';
  return String(err);
}

/**
 * The traineddata names of the request, from the table the server uses. A language the table does not know is
 * refused here, as the server would refuse it, so the page is escalated instead of loading data that does not exist.
 */
function resolveTesseractLanguage(language: string | undefined): string {
  try {
    return resolveOcrLanguages(language).joined;
  } catch (err: unknown) {
    throw new EdgeOcrError(`Edge OCR cannot use language '${language}': ${describeError(err)}`, { cause: err });
  }
}

function hasSignature(bytes: Uint8Array, signature: readonly number[]): boolean {
  return signature.every((byte, i) => bytes[i] === byte);
}

async function createEdgeOcrSlot(
  language: string,
  callbacks: { onProgress?: (percent: number) => void; onError: (err: unknown) => void },
  startFailed: Promise<never>
): Promise<WarmEdgeOcrSlot> {
  const Tesseract = await import('tesseract.js');
  let slotRef: WarmEdgeOcrSlot | null = null;
  const started = Tesseract.createWorker(language, 1, {
    workerPath: EDGE_OCR_WORKER_PATH,
    corePath: EDGE_OCR_CORE_PATH,
    langPath: EDGE_OCR_LANG_PATH,
    gzip: false,
    workerBlobURL: false,
    cacheMethod: 'none',
    errorHandler: (err: unknown) => {
      (slotRef ? slotRef.onError : callbacks.onError)?.(err);
    },
    logger: (m) => {
      if (m.status === 'recognizing text' && typeof m.progress === 'number') {
        (slotRef ? slotRef.onProgress : callbacks.onProgress)?.(Math.round(35 + m.progress * 45));
      }
    },
  });
  try {
    const worker = (await Promise.race([started, startFailed])) as EdgeOcrWorkerHandle;
    const slot: WarmEdgeOcrSlot = {
      language,
      worker,
      onProgress: callbacks.onProgress,
      onError: callbacks.onError,
    };
    slotRef = slot;
    return slot;
  } catch (err: unknown) {
    void started.then(
      (late) => late.terminate().catch(() => undefined),
      () => undefined
    );
    throw err;
  }
}

async function recognizeImage(
  file: File,
  arrayBuffer: ArrayBuffer,
  options: ConversionOptions,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal
): Promise<OcrResult> {
  signal?.throwIfAborted();
  const language = resolveTesseractLanguage(options.ocrLanguage);
  let data: { text?: string; blocks?: unknown[] | null };
  try {
    let failStart: (reason: Error) => void = () => undefined;
    const startFailed = new Promise<never>((_, reject) => {
      failStart = reject;
    });
    const onAbort = () => {
      failStart(signal?.reason instanceof Error ? signal.reason : new DOMException('Edge OCR aborted', 'AbortError'));
    };
    const onWorkerError = (err: unknown) => {
      failStart(
        new EdgeOcrError(`Edge OCR worker for '${language}' failed: ${describeError(err)}`, {
          cause: err,
        })
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let slot: WarmEdgeOcrSlot | null = null;
    let workerHealthy = false;
    try {
      slot = await checkoutWarmWorker(language);
      if (slot) {
        slot.onProgress = onProgress;
        slot.onError = onWorkerError;
      } else {
        slot = await createEdgeOcrSlot(language, { onProgress, onError: onWorkerError }, startFailed);
      }
      const input = typeof Buffer !== 'undefined' ? Buffer.from(arrayBuffer) : file;
      ({ data } = await Promise.race([slot.worker.recognize(input, {}, { blocks: true }), startFailed]));
      workerHealthy = true;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (slot) {
        if (workerHealthy && !signal?.aborted) {
          await releaseWarmWorker(slot);
        } else {
          slot.onProgress = undefined;
          slot.onError = undefined;
          await slot.worker.terminate().catch(() => undefined);
        }
      }
    }
  } catch (err: unknown) {
    if (signal?.aborted) throw err;
    if (err instanceof EdgeOcrError) throw err;
    throw new EdgeOcrError(`Edge OCR engine failed: ${describeError(err)}`, { cause: err });
  }

  const text = (data.text ?? '').trim();
  if (!text) {
    throw new EdgeOcrError('Edge OCR recognized no text in the image');
  }
  const { lines, lineBlocks, wordMerge } = parseTesseractBlocks(data.blocks as readonly unknown[] | null | undefined, undefined, undefined, language);
  if (lineBlocks.length === 0) {
    throw new EdgeOcrError('Edge OCR returned text without line geometry, so no text layer can be placed');
  }

  // The browser engine is the same WebAssembly build the server uses, so its scores are calibrated
  // with the table of that path.
  const result = calibrateOcrResult(
    {
      text,
      confidence: characterWeightedConfidence(lineBlocks),
      wordCount: text.split(/\s+/).length,
      lines,
      lineBlocks,
      language,
      wordMerge,
    },
    'wasm'
  );
  if (result.confidence === null) {
    throw new EdgeOcrError('Edge OCR engine reported no recognition confidence');
  }
  return result;
}

/**
 * Executes client-side Edge OCR and Searchable PDF generation for a raster image.
 * The input image remains in client memory without being uploaded, while the OCR worker script,
 * WebAssembly core, and language data are loaded from first-party `/_assets/ocr/7.0.0/...` assets.
 * Throws {@link EdgeOcrError} whenever no searchable text layer can be produced.
 */
export async function runClientEdgeOcr(
  file: File,
  options: ConversionOptions = {},
  onProgress?: (percent: number) => void,
  signal?: AbortSignal
): Promise<EdgeOcrResult> {
  signal?.throwIfAborted();
  if (!isClientEdgeOcrSupported()) {
    throw new EdgeOcrError('Client-side Edge OCR is not supported in this environment.');
  }

  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf' || file.type === 'application/pdf') {
    throw new EdgeOcrError('Edge OCR cannot rasterize PDF pages; the document needs server-side OCR');
  }

  // Orientation detection needs the legacy engine and its data, which the browser tier does not load.
  if (options.ocrDetectOrientation === true) {
    throw new EdgeOcrError('Edge OCR cannot detect page orientation; the request needs server-side OCR');
  }

  // Levelling the page is done where the page is written; the browser tier writes it as scanned.
  if (options.ocrDeskew === true) {
    throw new EdgeOcrError('Edge OCR cannot level a skewed page; the request needs server-side OCR');
  }

  onProgress?.(10);
  const arrayBuffer = await file.arrayBuffer();
  signal?.throwIfAborted();
  const fileBytes = new Uint8Array(arrayBuffer);
  const fileName = file.name.replace(/\.[^/.]+$/, '');

  // Check the bytes, not the name or MIME type, before spending time on recognition.
  const isJpg = hasSignature(fileBytes, JPEG_SIGNATURE);
  if (!isJpg && !hasSignature(fileBytes, PNG_SIGNATURE)) {
    throw new EdgeOcrError(`Edge OCR can only embed PNG or JPEG images, not "${ext || file.type}"`);
  }

  onProgress?.(35);
  const ocrResult = await recognizeImage(file, arrayBuffer, options, onProgress, signal);
  signal?.throwIfAborted();
  onProgress?.(80);

  const doc = await PDFDocument.create();
  doc.setTitle(fileName);
  doc.setCreator('FileFairy Client-Side Edge OCR');

  const embeddedImage = isJpg ? await doc.embedJpg(fileBytes) : await doc.embedPng(fileBytes);
  const { width, height } = embeddedImage;
  // The page is as large as the scan was: pixels x 72 / dpi, with the resolution the file declares
  // or the documented default, which is recorded on the result.
  const imageDpi = resolveImageDpi(fileBytes);
  const pointsPerPixel = POINTS_PER_INCH / imageDpi.dpi;
  ocrResult.imageWidth = width;
  ocrResult.imageHeight = height;
  ocrResult.imageDpi = imageDpi;

  const page = doc.addPage([width * pointsPerPixel, height * pointsPerPixel]);
  page.drawImage(embeddedImage, { x: 0, y: 0, width: width * pointsPerPixel, height: height * pointsPerPixel });
  injectInvisibleTextLayer(page, ocrResult, pointsPerPixel, pointsPerPixel);

  onProgress?.(90);
  const pdfBytes = await doc.save();
  const blob = new Blob([pdfBytes.buffer as ArrayBuffer], { type: 'application/pdf' });
  onProgress?.(100);

  return {
    blob,
    text: ocrResult.text,
    confidence: ocrResult.confidence as number,
    filename: `${fileName}.pdf`,
  };
}

/**
 * Executes client-side Edge OCR for a queue item when edge OCR is enabled and the target is PDF.
 * Returns null when edge OCR does not apply (including non-PDF targets, which the normal flow
 * handles); throws {@link EdgeOcrError} when it applies but fails,
 * so the caller can escalate to the cloud tier and record why.
 */
export async function tryProcessClientEdgeOcr(
  item: ConversionQueueItem,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal
): Promise<{ resultUrl: string; resultSize: number } | null> {
  if (item.options.clientEdgeMode === false || !item.options.ocrEnabled || typeof window === 'undefined') {
    return null;
  }
  if (item.targetFormat.toLowerCase() !== EDGE_OCR_TARGET_FORMAT) {
    return null;
  }

  const edgeResult = await runClientEdgeOcr(item.file, item.options, onProgress, signal);
  signal?.throwIfAborted();
  return {
    resultUrl: URL.createObjectURL(edgeResult.blob),
    resultSize: edgeResult.blob.size,
  };
}
