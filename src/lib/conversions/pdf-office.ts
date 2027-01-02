import { ConversionFailedError, type ConversionOptions, type PdfPageAnalysis } from '../types';
import { documentToEpub } from './document-model/epub';
import type { DocumentModel } from './document-model/model';
import { plainTextModel } from './document-model/plain';
import { remainingJobMs } from './job-time';
import { evaluatePageOcrDecisions, recognizeRenderedPdfPages } from './ocr';
import type { OcrResult } from './ocr-pdf-combiner';
import { filterRedoOcrPages } from './ocr-pdf-sandwich';
import { pageSelectionOf, type PageSelectionOptions } from './page-range';
import { openPdfForReading } from './pdf-access';
import { readPdfDocument, type ExtractedPdfDocument } from './pdf-text-document';
import { PdfTextGeometryError } from './pdf-text-types';

/**
 * The content of a PDF for the Office, e-book and slide writers: the structure of its text layer, with the pages that
 * have no text layer (scans, fonts without a Unicode mapping) recognized by OCR as the pages are displayed.
 */

const DEFAULT_DENSITY_THRESHOLD = 15;

/** The pages OCR read as text by page number; a page it read as empty is not one. */
function readPagesOf(results: Map<number, OcrResult>): Map<number, string> {
  return new Map(
    [...results]
      .filter(([, result]) => result.text.trim() !== '')
      .sort(([a], [b]) => a - b)
      .map(([pageNumber, result]): [number, string] => [pageNumber, result.text])
  );
}

/**
 * The pages OCR recognizes: those that need it, or every page when none is known to (undefined). A request that selects pages never
 * reaches the pages it did not select: they are not in `analyses`, which holds the selected pages only.
 */
function pagesToRecognize(pagesNeedingOcr: readonly number[], analyses: readonly PdfPageAnalysis[], selected: boolean): Set<number> | undefined {
  if (pagesNeedingOcr.length > 0) return new Set(pagesNeedingOcr);
  return selected ? new Set(analyses.map((analysis) => analysis.pageNumber)) : undefined;
}

/**
 * What a PDF holds for a writer: the structure of its text layer, or the text of its pages when OCR read some. A document read by OCR
 * keeps the structure of the pages that have a text layer (`extracted`, null when pdfjs could not read it) and says which pages OCR read.
 */
export type PdfOfficeContent =
  | { kind: 'layout'; extracted: ExtractedPdfDocument }
  | { kind: 'text'; pages: { pageNumber: number; text: string }[]; extracted: ExtractedPdfDocument | null; recognizedPages: ReadonlySet<number> };

/** What a writer places beyond the text: the pictures of the pages, and the colours of text, rules and shapes. */
export interface PdfOfficeReading {
  images?: boolean;
  colour?: boolean;
  /** The writer keeps the pages: their spacing, their indents and a page start for each (`ExtractPdfOptions.pages`). */
  pages?: boolean;
  /** Read only the pages a request selects (`page` and `pages`); the writers of the targets that offer the selection ask for it. */
  select?: PageSelectionOptions;
}

/**
 * @param reading what the writer places: `images` carries the pictures of the pages, `colour` the colours of text, rules and shapes.
 * @throws PdfTextUnmappedError when no page of the document reads for want of a Unicode mapping and OCR is off.
 * @throws PdfPasswordRequiredError when the document needs an open password that the request lacks or got wrong.
 * @throws InvalidPageRangeError when `reading.select` names a page the document does not have, or when pdf.js cannot read the document and so cannot say which pages the selection names.
 * @throws ConversionFailedError when the document has no text and OCR finds none.
 * @throws OcrEngineUnavailableError when a page needs OCR and no engine can render it.
 */
export async function readPdfContentForOffice(source: Buffer, options: ConversionOptions, reading: PdfOfficeReading = {}): Promise<PdfOfficeContent> {
  // An encrypted document is read from a copy qpdf decrypted with the request's password, the empty one when there is none.
  const inputBuffer = await openPdfForReading(source, options.password, options.signal);
  const densityThreshold = options.ocrDensityThreshold || DEFAULT_DENSITY_THRESHOLD;
  let read: Awaited<ReturnType<typeof readPdfDocument>> | null = null;
  try {
    read = await readPdfDocument(inputBuffer, { densityThreshold, onUnmapped: options.ocrEnabled ? 'omit' : 'throw', images: reading.images, colour: reading.colour, pages: reading.pages, select: reading.select, signal: options.signal });
  } catch (err) {
    // A document pdfjs cannot read is recognized as displayed when OCR was asked for; otherwise it is refused. Its page count is
    // unknown then, so a selection is refused with it: recognizing every page would answer a request that names some.
    if (!(options.ocrEnabled && err instanceof PdfTextGeometryError && reading.select === undefined)) throw err;
  }
  const extracted = read?.extracted ?? null;
  const hasText = (extracted?.text.trim() ?? '') !== '';
  const analyses = read?.analyses ?? [];
  const ocrMode = options.ocrMode || 'skip_text';
  let { pagesNeedingOcr } = evaluatePageOcrDecisions(analyses, ocrMode);
  if (ocrMode === 'redo' && pagesNeedingOcr.length > 0) {
    pagesNeedingOcr = await filterRedoOcrPages(inputBuffer, pagesNeedingOcr);
  }
  const needsOcr = !hasText || (options.ocrEnabled === true && (pagesNeedingOcr.length > 0 || analyses.length === 0));
  if (!needsOcr && extracted) return { kind: 'layout', extracted };

  const recognized = await recognizeRenderedPdfPages(inputBuffer, pagesToRecognize(pagesNeedingOcr, analyses, reading.select !== undefined), {
    dpi: options.dpi,
    language: options.ocrLanguage,
    detectOrientation: options.ocrDetectOrientation,
    jobDeadlineMs: remainingJobMs(options),
    signal: options.signal,
  });
  // A page OCR read as empty is not a recognized page: it keeps its own text layer, and so its tables.
  const readByOcr = readPagesOf(recognized);
  if (readByOcr.size === 0) {
    if (extracted && hasText) return { kind: 'layout', extracted };
    throw new ConversionFailedError('PDF has no text layer and OCR recognised no text on any page.');
  }
  // Pages read by OCR and pages with their own text are joined in page order as paragraphs.
  const pages: { pageNumber: number; text: string }[] = [];
  if (analyses.length > 0) {
    for (const analysis of analyses) {
      const ocrText = readByOcr.get(analysis.pageNumber);
      if (ocrText !== undefined) pages.push({ pageNumber: analysis.pageNumber, text: ocrText });
      else if (analysis.text) pages.push({ pageNumber: analysis.pageNumber, text: analysis.text });
    }
  } else {
    for (const [pageNumber, text] of readByOcr) pages.push({ pageNumber, text });
  }
  return { kind: 'text', pages, extracted, recognizedPages: new Set(readByOcr.keys()) };
}

/** The document model of a PDF for the Office, e-book and slide writers; see `readPdfContentForOffice` for the failures. */
export async function readPdfForOffice(source: Buffer, options: ConversionOptions, reading: PdfOfficeReading = {}): Promise<DocumentModel> {
  const content = await readPdfContentForOffice(source, options, reading);
  return content.kind === 'layout' ? content.extracted.model : plainTextModel(content.pages.map((page) => page.text).join('\n\n'));
}

/**
 * An EPUB from a PDF, written from the block model its reader built, as it is for a DOCX: the text never passes through Markdown,
 * whose rules read a row of numbers as nested lists and whose limits are those of a user's document. Only the pages the request selects
 * are read (policy entry 393); the calibre e-book targets are written from this EPUB.
 */
export async function pdfToEpub(source: Buffer, options: ConversionOptions, title: string): Promise<Buffer> {
  return documentToEpub(await readPdfForOffice(source, options, { select: pageSelectionOf(options) }), { title, language: options.language });
}
