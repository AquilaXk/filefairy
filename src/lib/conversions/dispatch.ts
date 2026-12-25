// First import on purpose: the flag must be set before any WebAssembly instance exists (docs/policy-decisions.md, entry 115).
import './wasm-import-wrappers';
import { constants as bufferConstants } from 'node:buffer';
import fs from 'node:fs';
import { DATA_URI_MAX_BYTES } from '../api/file-size-limit';
import { FORMAT_REGISTRY } from '../registry';
import { normalizeFormat } from '../type-guards';
import { engineSourceFormat } from '../format-aliases';
import {
  ComplexScriptRequiresNativeEngineError,
  CpuTaskTimeoutError,
  EngineUnavailableError,
  OcrEngineUnavailableError,
  OcrLanguageUnknownError,
  PayloadLimitError,
  RawEngineRequiredError,
  UnsupportedTargetError,
} from '../types';
import { SandboxedTimeoutError } from '../security/process-sandbox';
import { isCalibreOnlyPair } from './calibre-ebook-targets';
import { requiresNativeEngine } from './native-engine-pairs';
import { BUILT_IN_ENGINE, type EngineId } from './engine-ids';
import { checkFfmpeg } from './media';
import { resolveOcrLanguages } from './ocr-languages';
import { onnxOcrUnavailableReason } from './ocr-onnx-helper';
import { onnxPrimaryRecognizer } from './ocr-onnx-route';
import { withBinaryOverrides } from '../runtime/binary-overrides';
import { engineOfResult, installedEngineVersion, resolveEngineChoice } from '../../worker/engine-registry';
import { OFFICE_SUITE_SOURCE_FORMATS } from './office/office-suite-sources';
import { checkConversionOutput } from './output-check';
import { applyPdfPostProcessing, assertPdfPostProcessOptions, normalisePdfADates, verifyPdfA } from './index';
import { directPdfAExportConformance, pdfaMetadata, resolvePdfAConformance } from './pdf-export-options';
import { assertConversionOptionsObject } from './options-guard';
import { assertValidCustomFontRefs } from './custom-fonts';
import { canConvertPair } from './route-formats';
import {
  executeWorkerConversion,
  type WorkerConversionResult,
  type WorkerEngineOptions,
  type WorkerVfsPayload,
} from '../../worker/engines';

const PDF_FORMAT = 'pdf';
const OCR_MARKUP_SOURCES: ReadonlySet<string> = new Set(['hocr', 'alto']);
/** Sources of the office suite, PDF, PostScript, XPS, DjVu, plain-document and Calibre tools, whose time-limit failures are typed. */
const TIMEOUT_TYPED_SOURCES: ReadonlySet<string> = new Set([
  'pdf', 'ps', 'eps', 'svg', 'ai', 'xps', 'oxps', 'djvu', 'djv', 'doc', 'docx', 'docm', 'dotx', 'dotm', 'rtf', 'odt', 'xls', 'xlsx', 'xlsm', 'xltx', 'xltm', 'ods', 'ppt', 'pptx', 'pptm', 'potx', 'potm', 'ppsx', 'ppsm', 'odp', 'txt', 'html', 'htm', 'md', 'rst', 'csv', 'tsv', 'json', 'parquet', 'hwp', 'hwpx',
  ...OFFICE_SUITE_SOURCE_FORMATS,
]);
const IN_PROCESS_ENGINE: WorkerConversionResult['engineUsed'] = 'internal-fallback';

export { requiresNativeEngine, canConvertPair };

function assertAdvertised(src: string, tgt: string, options: WorkerEngineOptions): void {
  if (canConvertPair(src, tgt, options)) return;
  throw new UnsupportedTargetError(`Unsupported conversion from .${src} to .${tgt}: the pair is not offered`);
}

/**
 * Engine-missing conditions that engines raise as other typed errors surface as
 * EngineUnavailableError (HTTP 503): complex-script rendering needs LibreOffice, OCR needs
 * Tesseract, camera RAW sensor decoding needs LibRaw (`dcraw_emu`). A missing OCR language stays a client error.
 */
function toEngineUnavailable(err: unknown, src: string, tgt: string): unknown {
  // A render of a document or PDF that outruns its tool's limit is deterministic: a typed refusal, not a retried crash.
  if (err instanceof SandboxedTimeoutError && (TIMEOUT_TYPED_SOURCES.has(src) || isCalibreOnlyPair(src, tgt))) {
    return new CpuTaskTimeoutError(`.${src} to .${tgt} conversion`, err.timeoutMs);
  }
  if (err instanceof ComplexScriptRequiresNativeEngineError) {
    return new EngineUnavailableError('soffice', err.message);
  }
  if (err instanceof RawEngineRequiredError) {
    return new EngineUnavailableError('dcraw_emu', err.message);
  }
  // A language the table does not know stays a client error; one whose data is not installed here is a missing
  // engine part (503), which another worker may have.
  if (err instanceof OcrEngineUnavailableError && !(err instanceof OcrLanguageUnknownError)) {
    return new EngineUnavailableError('tesseract', err.message);
  }
  return err;
}

const MAX_FS_READ_BUFFER_BYTES = 0x7fff_ffff;
const MAX_IN_MEMORY_OUTPUT_BYTES = Math.min(bufferConstants.MAX_LENGTH, MAX_FS_READ_BUFFER_BYTES);

/** Reads a native engine's temporary output into memory and deletes the file. */
function materialize(result: WorkerConversionResult): WorkerConversionResult {
  const filePath = result.filePath;
  if (!filePath) return result;
  const fileBytes = fs.statSync(filePath).size;
  if (fileBytes > MAX_IN_MEMORY_OUTPUT_BYTES) {
    fs.rmSync(filePath, { force: true });
    throw new PayloadLimitError(
      `Converted output is ${fileBytes} bytes, which exceeds the ${MAX_IN_MEMORY_OUTPUT_BYTES}-byte in-memory Buffer limit.`
    );
  }
  const buffer = fs.readFileSync(filePath);
  fs.rmSync(filePath, { force: true });
  const descriptors = Object.getOwnPropertyDescriptors(result);
  descriptors.buffer = { value: buffer, writable: true, enumerable: true, configurable: true };
  descriptors.size = { value: buffer.length, writable: true, enumerable: true, configurable: true };
  descriptors.filePath = { value: undefined, writable: true, enumerable: true, configurable: true };
  return Object.create(Object.getPrototypeOf(result), descriptors) as WorkerConversionResult;
}

/** Async variant of `materialize` for hot conversion paths so large outputs do not block the event loop. */
async function materializeAsync(result: WorkerConversionResult): Promise<WorkerConversionResult> {
  const filePath = result.filePath;
  if (!filePath) return result;
  const fileBytes = (await fs.promises.stat(filePath)).size;
  if (fileBytes > MAX_IN_MEMORY_OUTPUT_BYTES) {
    await fs.promises.rm(filePath, { force: true });
    throw new PayloadLimitError(
      `Converted output is ${fileBytes} bytes, which exceeds the ${MAX_IN_MEMORY_OUTPUT_BYTES}-byte in-memory Buffer limit.`
    );
  }
  const buffer = await fs.promises.readFile(filePath);
  await fs.promises.rm(filePath, { force: true });
  const descriptors = Object.getOwnPropertyDescriptors(result);
  descriptors.buffer = { value: buffer, writable: true, enumerable: true, configurable: true };
  descriptors.size = { value: buffer.length, writable: true, enumerable: true, configurable: true };
  descriptors.filePath = { value: undefined, writable: true, enumerable: true, configurable: true };
  return Object.create(Object.getPrototypeOf(result), descriptors) as WorkerConversionResult;
}

export { materialize as materializeResultForTest };

/** Engines that are LibreOffice: their PDF export can write PDF/A in the same pass. */
const SOFFICE_ENGINES: ReadonlySet<string> = new Set(['native-soffice', 'native-soffice-pool']);

/**
 * Applies watermark, PDF/A and protection to PDF output a native engine produced. The in-process
 * engine already applies them inside convertFile, so its output is never processed twice.
 *
 * An Office export LibreOffice already wrote as PDF/A skips the Draw round trip, which re-encodes
 * images and drops the outline and links; its identification and validation are checked instead.
 */
async function postProcessNativePdf(
  result: WorkerConversionResult,
  tgt: string,
  options: WorkerEngineOptions,
  keepOnDisk: boolean
): Promise<WorkerConversionResult> {
  if (tgt !== PDF_FORMAT || result.engineUsed === IN_PROCESS_ENGINE) return result;
  const exportedAs = SOFFICE_ENGINES.has(result.engineUsed) ? directPdfAExportConformance(options) : null;
  const needsPostProcessing = Boolean(
    options.watermark || options.optimize !== undefined || resolvePdfAConformance(options) || options.protect
  );
  if (!needsPostProcessing && !exportedAs) return result;
  const processed: WorkerConversionResult = { ...result, buffer: result.buffer };
  await applyPdfPostProcessing(processed, options, { pdfaExported: exportedAs !== null });
  if (exportedAs) {
    if (exportedAs === 'pdfa-1b') {
      processed.buffer = await normalisePdfADates(processed.buffer);
      processed.size = processed.buffer.length;
    }
    const verdict = await verifyPdfA(processed.buffer, exportedAs);
    processed.metadata = { ...processed.metadata, ...pdfaMetadata(verdict.pdfaValidated, verdict.conformanceLevel) };
  }
  if (processed.filePath) {
    if (keepOnDisk) {
      await fs.promises.writeFile(processed.filePath, processed.buffer);
    } else {
      await fs.promises.rm(processed.filePath, { force: true });
      processed.filePath = undefined;
    }
  }
  return processed;
}

/**
 * The options the worker runs with. A pair only a native engine converts runs without a fallback, and a request's engine
 * is dropped for it: its one engine is the program, and the worker's inner steps (the in-process write of an interchange file)
 * must not be held to it. For any other pair a chosen engine reaches the worker, which runs only that engine's routes; the
 * built-in converter also keeps FFmpeg out of the media engine, which it would otherwise run itself.
 */
function workerOptionsFor(src: string, tgt: string, options: WorkerEngineOptions, chosen: EngineId | undefined): WorkerEngineOptions {
  if (requiresNativeEngine(src, tgt)) {
    const { engine: _engine, engineVersion: _version, ...rest } = options;
    return { ...rest, inProcessFallback: false };
  }
  return chosen === BUILT_IN_ENGINE ? { ...options, disableNativeEngine: true } : options;
}

function ocrFallbackTarget(raw: unknown): string | undefined {
  const entry = Array.isArray(raw) ? raw.at(-1) : raw;
  if (typeof entry !== 'object' || entry === null) return undefined;
  const to = (entry as { to?: unknown }).to;
  return typeof to === 'string' ? to : undefined;
}

/** Resolves the OCR engine backend that recognized the document, preserving `engineUsed` contracts. */
function resolveOcrEngine(
  result: WorkerConversionResult,
  src: string,
  options: WorkerEngineOptions
): string | undefined {
  if (result.ocrSkipped || OCR_MARKUP_SOURCES.has(src)) return undefined;
  const rawExplicit = typeof result.ocrEngine === 'string' ? result.ocrEngine : result.metadata?.ocrEngine;
  if (typeof rawExplicit === 'string' && rawExplicit.trim()) return rawExplicit.trim();
  if (result.ocrExtractedText === undefined && typeof result.ocrConfidence !== 'number') {
    return undefined;
  }
  const fallbackTo = ocrFallbackTarget(result.metadata?.engineFallback);
  if (fallbackTo === 'cli') return 'tesseract-cli';
  if (fallbackTo === 'wasm') return 'tesseract-wasm';
  if (result.metadata?.ocrEngineMarkup !== undefined) return 'tesseract-cli';
  try {
    const resolved = resolveOcrLanguages(options.ocrLanguage);
    const primaryRecognizer = onnxPrimaryRecognizer(resolved.traineddata);
    if (primaryRecognizer && onnxOcrUnavailableReason(undefined, primaryRecognizer) === null) {
      return 'onnx-ppocrv5';
    }
  } catch {
    // Unknown language fails before recognition; default to the WASM label.
  }
  return 'tesseract-wasm';
}

/** Clones a result while preserving any lazy `buffer` getter on disk-backed outputs. */
function cloneWithEngineFields(
  result: WorkerConversionResult,
  engine: EngineId,
  engineVersion: string | undefined,
  ocrEngine: string | undefined
): WorkerConversionResult {
  const descriptors = Object.getOwnPropertyDescriptors(result);
  descriptors.engine = { value: engine, writable: true, enumerable: true, configurable: true };
  if (engineVersion !== undefined) {
    descriptors.engineVersion = { value: engineVersion, writable: true, enumerable: true, configurable: true };
  }
  if (ocrEngine !== undefined) {
    descriptors.ocrEngine = { value: ocrEngine, writable: true, enumerable: true, configurable: true };
  }
  return Object.create(Object.getPrototypeOf(result), descriptors) as WorkerConversionResult;
}

/** The result with the engine that converted and its installed version, as the formats API names them. */
async function withEngine(
  result: WorkerConversionResult,
  src: string,
  tgt: string,
  chosen: EngineId | undefined,
  workerOptions: WorkerEngineOptions,
  chosenVersion?: string
): Promise<WorkerConversionResult> {
  const ffmpegRanInProcess = !workerOptions.disableNativeEngine && checkFfmpeg();
  const engine = chosen ?? engineOfResult(src, tgt, result.engineUsed, ffmpegRanInProcess);
  const engineVersion = chosenVersion ?? (await installedEngineVersion(engine));
  const ocrEngine = resolveOcrEngine(result, src, workerOptions);
  return cloneWithEngineFields(result, engine, engineVersion, ocrEngine);
}

/**
 * Single conversion dispatcher for every entry point (sync and batch APIs, graph executor,
 * queue workers).
 *
 * Tries the native engine route when the pair has one and the engine is installed, otherwise
 * the in-process engine. A pair only a native engine converts never falls back: a missing
 * engine raises EngineUnavailableError. A pair the registry does not offer is rejected first.
 *
 * Buffer input with no requested output path returns the result in memory, so no temporary
 * engine output stays on disk.
 */
export async function dispatchConversion(
  input: Buffer | WorkerVfsPayload,
  sourceFormat: string,
  targetFormat: string,
  options: WorkerEngineOptions = {},
  originalFilename = 'file',
  dispatchOptions?: { keepFileBacked?: boolean }
): Promise<WorkerConversionResult> {
  assertConversionOptionsObject(options, targetFormat);
  if (options.customFonts !== undefined) {
    assertValidCustomFontRefs(options.customFonts);
  }
  const declaredSrc = normalizeFormat(sourceFormat);
  const tgt = normalizeFormat(targetFormat);
  assertAdvertised(declaredSrc, tgt, options);
  // The pair is checked under the name the request gave; the engines read the format that name stands for.
  const src = engineSourceFormat(declaredSrc);
  if (tgt === PDF_FORMAT) {
    assertPdfPostProcessOptions(options);
  }

  const choice = await resolveEngineChoice(src, tgt, options);
  const workerOptions = workerOptionsFor(src, tgt, options, choice?.engine);
  let converted: WorkerConversionResult;
  try {
    converted = await withBinaryOverrides(choice?.binaryOverrides, () =>
      executeWorkerConversion(input, src, tgt, workerOptions, originalFilename)
    );
  } catch (err) {
    throw toEngineUnavailable(err, src, tgt);
  }
  const keepOnDisk =
    !Buffer.isBuffer(input) ||
    Boolean(options.zeroHeap) ||
    Boolean((options as { outputPath?: string }).outputPath) ||
    (Boolean(dispatchOptions?.keepFileBacked) &&
      Boolean(converted.filePath) &&
      converted.size > DATA_URI_MAX_BYTES);
  const processed = await checkConversionOutput(await postProcessNativePdf(converted, tgt, options, keepOnDisk), src, tgt);
  const result = await withEngine(processed, src, tgt, choice?.engine, workerOptions, choice?.version);

  return keepOnDisk ? result : materializeAsync(result);
}
