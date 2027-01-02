import type { ConversionOptions, ConversionResult } from '../lib/types';

/** What a worker conversion takes and returns. Kept apart from the engines so the modules they call can name them. */

/**
 * Server-only key of the options of a page chain: the pages of the PDF an earlier stage of the same conversion drew and counted
 * from the file, so the PDF tools need not count it again. A symbol, so it cannot come out of request JSON; the request schema
 * has no such field.
 */
export const KNOWN_PDF_PAGE_COUNT = Symbol.for('easyconvert.knownPdfPageCount');

export interface WorkerVfsPayload {
  inputPath?: string;
  outputPath?: string;
  inputBuffer?: Buffer;
}


export interface WorkerEngineOptions extends ConversionOptions {
  timeoutMs?: number;
  maxBufferBytes?: number;
  page?: number;
  dpi?: number;
  zeroHeap?: boolean;
  signal?: AbortSignal;
  throwOnUnavailable?: boolean;
  /**
   * When false, a pair that no available native engine converted fails instead of falling back
   * to the in-process engine: the last EngineUnavailableError is rethrown, or an
   * UnsupportedTargetError when no native route handles the pair at all.
   */
  inProcessFallback?: boolean;
  /**
   * Pages of the printed document the office suite writes into the PDF of a chain (its range syntax, `1`). Set by the worker
   * for a spreadsheet that becomes the first page image; the request schema has no such field.
   */
  pdfExportPageRange?: string;
  /**
   * Runs the office suite in a profile of its own that leaves the Excel objects of a Microsoft document as objects instead of converting
   * them to Calc objects (`writeKeepExcelObjectsSetting`). Set by the worker for the second run of a presentation the first run failed on;
   * the request schema has no such field.
   */
  keepEmbeddedExcelObjects?: boolean;
  /**
   * Runs the office suite in a standalone profile that omits `DisableActiveContent` so Flat ODF files
   * containing safe inline `<draw:object><office:document>` charts can be imported while macro execution,
   * untrusted links, and external update locks remain enabled. Server-only; never set from client requests.
   */
  allowFlatOdfEmbeddedObjects?: boolean;
  /**
   * The PNG pages of a PDF are an intermediate that an image encoder reads and drops (the pages of a PDF written as BMP, GIF, WebP or AVIF),
   * so they are written with the cheap setting. Set by the worker's chain; the request schema has no such field.
   */
  intermediateRaster?: boolean;
  /**
   * The import filter the office suite opens the source with (`soffice --infilter=<name>:<options>`), over the one its source format names.
   * Set by the worker for a plain text file it hands to the suite as it is (`TEXT_IMPORT_FILTER`); the request schema has no such field.
   */
  officeImportFilter?: string;
  /** Sealed signing credential blob set exclusively by queue sealing (`sealPasswordOption`). Server-only. */
  sealedSignCredentials?: string;
  /** The pages of the PDF an earlier stage of this conversion drew and counted from the file. Server-only. */
  [KNOWN_PDF_PAGE_COUNT]?: number;
}

export interface WorkerConversionResult extends ConversionResult {
  engineUsed: 'native-soffice' | 'native-soffice-pool' | 'native-ffmpeg' | 'native-7z' | 'native-poppler' | 'native-postscript' | 'native-xps' | 'native-djvu' | 'native-calibre' | 'native-pandoc' | 'native-svg' | 'native-raw' | 'native-chrome' | 'in-process-raw' | 'internal-fallback';
  executionTimeMs: number;
  filePath?: string;
  metadata?: Record<string, unknown>;
  fallbackReason?: string;
  fallbackChain?: string[];
}
