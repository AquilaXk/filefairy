import { renderHtmlToPdfWithChromium } from '../capture/website-capture';
import { remainingJobMs } from './job-time';
import { reportConversionWarning } from './conversion-warnings';
import { skippedOcrWarning } from './pdf-ocr-refusal';
import { ConversionOptions, ConversionResult, ConversionFailedError, UnsupportedTargetError, EngineUnavailableError } from '../types';
import { OXPS_MIMETYPE, XPS_MIMETYPE, buildOpenXpsPackage } from './openxps';
import { unconvertibleOfficeTarget } from './native-engine-pairs';
import { removeHtmlOpenings, replaceHtmlElements } from './html-markdown-tags';
import {
  convertOffice,
  extractTextFromRtf,
  generateOdtFromText,
  extractTextFromOdt,
  extractTextFromDoc,
  renderDrawingMlToSvg,
  parseDrawingMlShapes,
  escapeRtf,
  DrawingMlShape,
  TableBorder,
} from './office';
import {
  recognizeRenderedPdfPages,
  generateSearchablePdf,
  OcrResult,
  OcrPageResult,
  exportHocr,
  exportAlto,
  parseHocr,
  parseAlto,
  evaluatePageOcrDecisions,
  assembleCombinedOcrResult,
  STRUCTURED_OCR_TARGETS,
} from './ocr';
import { OcrPageDecision, PdfPageAnalysis } from '../types';
import { extractPdfTextLayerPages } from './pdf-text-geometry';
import { pageSelectionOf, type PageSelectionOptions } from './page-range';
import { PdfTextGeometryError } from './pdf-text-types';
import { openPdfForRebuilding, openPdfForReading, type PdfAccess } from './pdf-access';
import { assertPdfHeader, extractPdfDocument, readPdfDocument, type ExtractedPdfDocument, type ReadPdfResult } from './pdf-text-document';
import type { DocumentModel } from './document-model/model';
import { documentToHtml } from './document-model/html';
import { documentToMarkdown } from './document-model/markdown';
import { rethrowInputPixelLimit } from './image-input-limits';
import {
  createLosslessSandwichPdfFromPdf,
  filterRedoOcrPages,
} from './ocr-pdf-sandwich';
import { exportOcrToJson } from './ocr-export';
import { characterWeightedConfidence } from './ocr-calibration';
import { renderPdfBlocks } from './pdf-blocks';
import { renderPlainTextPdf } from './text-pdf-render';
import { canDrawInPdf, loadFontCoverageIndex } from './pdf-fonts';
import { parseHtmlToPdfBlocks } from './html-blocks';
import { decodeHtmlInput } from './html-encoding';
import { decodeTextInput } from './text-input';
import {
  asciiLower,
  emlMessageHtml,
  extractHtmlTitleText,
  findHtmlCommentEnd,
  findHtmlTagEnd,
  findRawTextEndTagRange,
  isAsciiLetterCode,
  matchesCdataOpen,
  RAW_HTML_TEXT_TAGS,
  readEmlMessage,
  SAFE_HTML_TAGS,
  sanitizeUntrustedHtmlFragment,
  scanTagNameEnd,
  skipSuppressedElement,
  SUPPRESSED_CONTAINER_TAGS,
  UNTRUSTED_HTML_CSP,
} from './office/eml-reader';
import { isMarkupTextSource, markupToMarkdown, markupToPlainText, replaceMarkdownLinksLinear, texToPlainText } from './office/markup-text';
import { decodeEntities as decodeHtmlEntities, htmlToText } from './office/html-text';
import { sourceBytesAsText } from './office/text-source';
import { markdownToSafeHtml } from './markdown-pdf';
import { renderMarkdownFragment } from '../markdown/safe-markdown';
import {
  analyzeDocumentLayout,
  analyzeDocumentLayoutWithRegions,
  DlaBoundingBox,
  DlaBlock,
  DlaLayoutRegion,
  DlaPageLayout,
} from './dla-engine';
import { buildStructuredOcrDocumentModel, parseDlaTableGrid } from './pdf-office';
import { extractOcrTablesFromResult } from './ocr-ruled-table';
import { escapeMarkupAttribute } from '../text/escape';

function collectPageDlaBoxes(ocr: OcrResult): DlaBoundingBox[] {
  const pageConfidence = ocr.confidence ?? undefined;
  if (ocr.lineBlocks && ocr.lineBlocks.length > 0) {
    return ocr.lineBlocks.map((lb) => {
      const fontSize = lb.rowHeight ?? lb.bbox.height;
      return {
        ...dlaGeometry(lb.bbox),
        text: lb.text,
        confidence: characterWeightedConfidence([lb]) ?? pageConfidence,
        ...(fontSize > 0 ? { fontSize } : {}),
      };
    });
  }
  if (ocr.lines && ocr.lines.length > 0) {
    return dlaBoxesOfLines(ocr.lines, pageConfidence);
  }
  return [];
}

/**
 * Resolves per-page Document Layout Analysis across all recognized OCR pages (lifting the single-page limit
 * so multi-page scanned PDFs emit structured HTML and Markdown rather than collapsing into `<pre>`).
 */
function resolvePageDlaLayouts(
  pageOcrResults: ReadonlyMap<number, OcrResult>,
  pageAnalyses: readonly PdfPageAnalysis[]
): DlaPageLayout[] {
  if (pageOcrResults.size === 0) return [];
  const analysisByPage = new Map(pageAnalyses.map((pa) => [pa.pageNumber, pa]));
  const layouts: DlaPageLayout[] = [];

  for (const [pageNumber, ocr] of [...pageOcrResults].sort(([a], [b]) => a - b)) {
    const boxes = collectPageDlaBoxes(ocr);
    if (boxes.length === 0) continue;
    const analysis = analysisByPage.get(pageNumber);
    const layoutWidth = ocr.imageWidth ?? analysis?.width;
    const layoutHeight = ocr.imageHeight ?? analysis?.height;
    if (!layoutWidth || !layoutHeight) continue;
    const layout =
      ocr.layoutRegions && ocr.layoutRegions.length > 0
        ? analyzeDocumentLayoutWithRegions(boxes, layoutWidth, layoutHeight, ocr.layoutRegions)
        : analyzeDocumentLayout(boxes, layoutWidth, layoutHeight);
    layouts.push({ ...layout, pageNumber });
  }
  return layouts;
}

/**
 * Facts about how the PDF's pages were recognized, for the result metadata: pages the WebAssembly engine failed on
 * and the native one read (`engineFallback`), and the engine's own markup when it was asked for (`ocrEngineMarkup`).
 * Undefined when there is nothing to report.
 */
function pdfOcrMetadata(results: Map<number, OcrResult>): Record<string, unknown> | undefined {
  const fallbacks = [...results].filter(([, result]) => result.engineFallback).map(([pageNumber, result]) => ({ pageNumber, ...result.engineFallback }));
  const markup = [...results].filter(([, result]) => result.engineMarkup).map(([pageNumber, result]) => ({ pageNumber, ...result.engineMarkup }));
  if (fallbacks.length === 0 && markup.length === 0) return undefined;
  return { ...(fallbacks.length > 0 ? { engineFallback: fallbacks } : {}), ...(markup.length > 0 ? { ocrEngineMarkup: markup } : {}) };
}

export {
  analyzeDocumentLayout,
  analyzeDocumentLayoutWithRegions,
  extractTextFromOdt,
  extractTextFromDoc,
  renderDrawingMlToSvg,
  parseDrawingMlShapes,
  escapeRtf,
  parseHocr,
  parseAlto,
};
export type { DrawingMlShape, TableBorder, DlaBoundingBox, DlaBlock, DlaLayoutRegion, DlaPageLayout };

/**
 * Strips LaTeX macro commands
 */
export function extractTextFromTex(tex: string): string {
  return texToPlainText(tex);
}

/**
 * The structure a PDF is written from as HTML or Markdown: the model of its own text layer, or of its pictures when it is
 * nothing but pictures and OCR recognized nothing (an empty page would lose them). Null when OCR recognized pages or
 * the document has neither text nor pictures; the OCR boxes lay those out.
 */
function structuredPdfModel(pdf: ExtractedPdfDocument | null, text: string, recognizedPages: number): DocumentModel | null {
  if (pdf === null || recognizedPages > 0) return null;
  return text.trim() !== '' || pdf.model.images.length > 0 ? pdf.model : null;
}

const FULL_PAGE_IMAGE_COVERAGE_RATIO = 0.85;

function modelHasFullPageImage(model: DocumentModel): boolean {
  if (model.images.length === 0 || model.pageWidthPt <= 0 || model.pageHeightPt <= 0) return false;
  return model.sections.some((section) =>
    section.blocks.some(
      (block) =>
        block.type === 'image' &&
        block.widthPt >= model.pageWidthPt * FULL_PAGE_IMAGE_COVERAGE_RATIO &&
        block.heightPt >= model.pageHeightPt * FULL_PAGE_IMAGE_COVERAGE_RATIO
    )
  );
}

/** HTML or Markdown written from the structure the layout analysis found (headings, lists, tables, columns), or null for another target. */
function structuredPdfResult(
  target: string,
  model: DocumentModel | null,
  baseName: string,
  options: ConversionOptions,
  omitFullPageScanImages = false
): ConversionResult | null {
  if (model === null) return null;
  if (target === 'html') {
    const buffer = Buffer.from(
      documentToHtml(model, baseName, { preserveTables: options.preserveTables, omitFullPageScanImages }),
      'utf-8'
    );
    return { buffer, mimeType: 'text/html', filename: `${baseName}.html`, size: buffer.length };
  }
  if (target === 'md') {
    const buffer = Buffer.from(
      `${documentToMarkdown(model, { preserveTables: options.preserveTables, omitFullPageScanImages })}\n`,
      'utf-8'
    );
    return { buffer, mimeType: 'text/markdown', filename: `${baseName}.md`, size: buffer.length };
  }
  return null;
}

/**
 * Builds a structured `DocumentModel` for recognized OCR pages when at least one page contains a
 * detected ruled or borderless table (preserving headings, lists, paragraphs, and every table column
 * for HTML/Markdown output), or null when no table was detected on any OCR page.
 */
function buildOcrStructuredTableModel(
  pageOcrResults: ReadonlyMap<number, OcrResult>,
  pageAnalyses: readonly PdfPageAnalysis[]
): DocumentModel | null {
  const sorted = [...pageOcrResults].sort(([a], [b]) => a - b);
  const hasAnyTable = sorted.some(([, ocr]) => extractOcrTablesFromResult(ocr).length > 0);
  if (!hasAnyTable) return null;
  const analysisByPage = new Map(pageAnalyses.map((pa) => [pa.pageNumber, pa]));
  const pages = sorted.map(([pageNumber, ocr]) => ({
    pageNumber,
    text: ocr.text,
    ocr,
    width: analysisByPage.get(pageNumber)?.width,
    height: analysisByPage.get(pageNumber)?.height,
  }));
  const model = buildStructuredOcrDocumentModel(pages);
  return model.sections[0].blocks.length > 0 ? model : null;
}

/** The text of a PDF (its text layer, in reading order); see `extractPdfDocument` for the failures. */
export async function extractTextFromPdf(pdfBuffer: Buffer): Promise<string> {
  return (await extractPdfDocument(pdfBuffer)).text;
}

/** The targets whose reader selects the pages a request names (`page`, `pages`); the others read every page. */
const PAGE_SELECTING_TARGETS: ReadonlySet<string> = new Set(['txt', 'html', 'rtf', 'md', 'hocr', 'alto', 'json']);

function pageSelectionFor(tgt: string, options: ConversionOptions): PageSelectionOptions | undefined {
  return PAGE_SELECTING_TARGETS.has(tgt) ? pageSelectionOf(options) : undefined;
}

/**
 * A document pdfjs cannot read is recognized as displayed when OCR was asked for; otherwise it is refused. A selection is refused with it:
 * the page count is unknown then, and recognizing every page would answer a request that names some.
 */
function assertRecognizable(err: unknown, tgt: string, options: ConversionOptions): void {
  if (!(options.ocrEnabled && err instanceof PdfTextGeometryError && pageSelectionFor(tgt, options) === undefined)) throw err;
}

function editAccessOf(options: ConversionOptions): PdfAccess {
  return { password: options.password, confirmEditRights: options.confirmEditRights };
}

/**
 * The PDF bytes the readers parse: a copy for reading, or, when OCR writes a PDF, a copy for editing. A searchable PDF is
 * written from that copy, so it is an edit: the document opens as unlock opens it, with the owner password or
 * `confirmEditRights`, before any page is recognized.
 */
function openPdfForConversion(inputBuffer: Buffer, tgt: string, options: ConversionOptions): Promise<Buffer> {
  return tgt === 'pdf' && options.ocrEnabled
    ? openPdfForRebuilding(inputBuffer, 'unlock', editAccessOf(options))
    : openPdfForReading(inputBuffer, options.password, options.signal);
}

/** The PDF bytes a searchable PDF is written from: a scanned PDF is rebuilt without OCR having been requested, and the rebuild is an edit all the same. */
async function openPdfForRebuild(inputBuffer: Buffer, openedBytes: Buffer, options: ConversionOptions): Promise<Buffer> {
  return options.ocrEnabled ? openedBytes : openPdfForRebuilding(inputBuffer, 'unlock', editAccessOf(options));
}

async function synthesizeSearchablePdf(
  pdf: Buffer,
  pageOcrResults: Map<number, OcrResult>,
  ocrMode?: string,
  ocrDeskew?: boolean,
  ocrDetectOrientation?: boolean
): Promise<Buffer> {
  try {
    return await createLosslessSandwichPdfFromPdf(pdf, pageOcrResults, { ocrMode, ocrDeskew, ocrDetectOrientation });
  } catch (pdfErr) {
    const reason = pdfErr instanceof Error && pdfErr.message ? pdfErr.message : 'Synthesis error';
    throw new ConversionFailedError(`PDF OCR failed: Failed to synthesize lossless searchable PDF: ${reason}`);
  }
}


interface PdfTargetSources {
  inputBuffer: Buffer;
  pdfBytes: Buffer;
  pageAnalyses: PdfPageAnalysis[];
  pageOcrResults: Map<number, OcrResult>;
  pagesNeedingOcr: number[];
  isScanned: boolean;
  /** Whether the conversion already warned that recognition was skipped. */
  ocrSkippedWarned: boolean;
  ocrMode: string;
  ocrText: string | undefined;
  ocrConfidence: number | null | undefined;
  ocrMetadata: Record<string, unknown> | undefined;
}

/**
 * PDF from a PDF. A document that recognition read becomes a searchable PDF; a document it read nothing on is refused when OCR
 * was requested and, when it was not (a drawing with no text is no scan), is returned as it is with a warning.
 */
async function pdfTargetResult(sources: PdfTargetSources, options: ConversionOptions, baseName: string): Promise<ConversionResult> {
  const { inputBuffer, pageOcrResults, pagesNeedingOcr, isScanned } = sources;
  const unchanged = { buffer: inputBuffer, mimeType: 'application/pdf', filename: `${baseName}.pdf`, size: inputBuffer.length };
  if (options.ocrEnabled || isScanned) {
    if (pageOcrResults.size === 0 && pagesNeedingOcr.length > 0 && options.ocrEnabled) {
      throw new ConversionFailedError('PDF OCR failed: Unsupported compression filter or no extractable raster image found in document.');
    }
    if (pageOcrResults.size > 0) {
      const searchablePdf = await synthesizeSearchablePdf(
        await openPdfForRebuild(inputBuffer, sources.pdfBytes, options),
        pageOcrResults,
        sources.ocrMode,
        options.ocrDeskew,
        options.ocrDetectOrientation
      );
      return {
        buffer: searchablePdf,
        mimeType: 'application/pdf',
        filename: `${baseName}.pdf`,
        size: searchablePdf.length,
        ocrExtractedText: sources.ocrText,
        ocrConfidence: sources.ocrConfidence,
        ...(sources.ocrMetadata ? { metadata: sources.ocrMetadata } : {}),
      };
    }
    // OCR recognised nothing. That is only acceptable when it had nothing to do: skip_text and every page already has text.
    if (sources.pageAnalyses.length > 0 && pagesNeedingOcr.length === 0 && !isScanned) return { ...unchanged, ocrSkipped: true };
    if (options.ocrEnabled) throw new ConversionFailedError('PDF OCR failed: no text was recognised on any page.');
    if (!sources.ocrSkippedWarned) {
      reportConversionWarning('Recognized no text with OCR, which the request did not ask for, and kept the document as it is.');
    }
  }
  return {
    ...unchanged,
    ocrExtractedText: sources.ocrText,
    ocrConfidence: sources.ocrConfidence,
    ...(sources.ocrMetadata ? { metadata: sources.ocrMetadata } : {}),
  };
}

interface PdfOcrMarkupSources {
  pdfBytes: Buffer;
  pageAnalyses: PdfPageAnalysis[];
  /** Word geometry of the pages that keep their own text layer. */
  textLayerResults: ReadonlyMap<number, OcrResult>;
  pageOcrResults: ReadonlyMap<number, OcrResult>;
  extractedText: string;
  confidence: number | null | undefined;
  ocrMetadata: Record<string, unknown> | undefined;
}

/**
 * hOCR, ALTO, or structured OCR JSON of a PDF. Pages OCR recognized keep their OCR result; the others take their word boxes
 * from the text layer. A page below the density threshold that recognition found nothing on has not been read for geometry yet.
 */
async function pdfOcrMarkupResult(
  tgt: 'hocr' | 'alto' | 'json',
  sources: PdfOcrMarkupSources,
  baseName: string,
  originalFilename: string,
  ocrLanguage?: string
): Promise<ConversionResult> {
  const { pdfBytes, pageAnalyses, textLayerResults, pageOcrResults } = sources;
  const unread = pageAnalyses.filter((page) => page.text !== '' && !textLayerResults.has(page.pageNumber) && !pageOcrResults.has(page.pageNumber));
  const sparseLayerResults = await extractPdfTextLayerPages(pdfBytes, new Set(unread.map((page) => page.pageNumber)));
  const combinedResult = assembleCombinedOcrResult(
    new Map([...textLayerResults, ...sparseLayerResults, ...pageOcrResults]),
    pageAnalyses,
    sources.extractedText,
    sources.confidence
  );
  if (tgt === 'json') {
    const json = exportOcrToJson(combinedResult, { language: ocrLanguage, filename: originalFilename });
    const buffer = Buffer.from(json, 'utf-8');
    return {
      buffer,
      mimeType: 'application/json',
      filename: `${baseName}.json`,
      size: buffer.length,
      ocrExtractedText: combinedResult.text,
      ocrConfidence: combinedResult.confidence,
      ...(sources.ocrMetadata ? { metadata: sources.ocrMetadata } : {}),
    };
  }
  const isHocr = tgt === 'hocr';
  const xml = isHocr
    ? exportHocr(combinedResult, { documentTitle: baseName, filename: originalFilename })
    : exportAlto(combinedResult, { filename: originalFilename });
  const buffer = Buffer.from(xml, 'utf-8');
  return {
    buffer,
    mimeType: isHocr ? 'application/xhtml+xml' : 'application/xml',
    filename: `${baseName}.${isHocr ? 'hocr' : 'xml'}`,
    size: buffer.length,
    ocrExtractedText: combinedResult.text,
    ocrConfidence: combinedResult.confidence,
    ...(sources.ocrMetadata ? { metadata: sources.ocrMetadata } : {}),
  };
}
/** A line box as an engine may report it: origin and size, or two corners. */
type LooseLineBox = Partial<Record<'x' | 'y' | 'width' | 'height' | 'x0' | 'y0' | 'x1' | 'y1', number | null>>;
/** A recognized line that is a plain string or an object with an optional box. */
type LooseOcrLine = string | { bbox?: LooseLineBox; text?: string; confidence?: number } | null;

const DLA_DEFAULT_BOX_WIDTH = 100;
const DLA_DEFAULT_BOX_HEIGHT = 20;

function dlaGeometry(box: LooseLineBox): Pick<DlaBoundingBox, 'x' | 'y' | 'width' | 'height'> {
  const x = box.x ?? box.x0 ?? 0;
  const y = box.y ?? box.y0 ?? 0;
  const width = box.width ?? (box.x1 != null ? Math.max(1, box.x1 - x) : DLA_DEFAULT_BOX_WIDTH);
  const height = box.height ?? (box.y1 != null ? Math.max(1, box.y1 - y) : DLA_DEFAULT_BOX_HEIGHT);
  return { x, y, width, height };
}

/** The boxes of a page whose lines carry none: strings stack down the page in fixed-size boxes. */
function dlaBoxesOfLines(lines: readonly LooseOcrLine[], pageConfidence: number | undefined): DlaBoundingBox[] {
  const boxes: DlaBoundingBox[] = [];
  let lineY = 0;
  for (const line of lines) {
    if (typeof line === 'object' && line !== null && line.bbox) {
      boxes.push({ ...dlaGeometry(line.bbox), text: line.text || '', confidence: line.confidence ?? pageConfidence });
    } else if (typeof line === 'string') {
      boxes.push({ x: 50, y: lineY, width: 500, height: 20, text: line, confidence: pageConfidence });
      lineY += 24;
    }
  }
  return boxes;
}

const OFFICE_DOCUMENT_FORMATS = new Set(['docx', 'xlsx', 'pptx', 'epub', 'ods', 'odp', 'odt', 'xls']);
const PDF_RASTER_TARGETS = new Set(['png', 'jpg', 'jpeg', 'tiff', 'tif', 'ppm']);

async function convertOcrMarkupSource(
  inputBuffer: Buffer,
  src: 'hocr' | 'alto',
  tgt: string,
  options: ConversionOptions,
  baseName: string,
  originalFilename: string
): Promise<ConversionResult | null> {
  const content = decodeTextInput(inputBuffer);
  const ocrResult = src === 'hocr' ? parseHocr(content) : parseAlto(content);
  const ocrFields = { ocrExtractedText: ocrResult.text, ocrConfidence: ocrResult.confidence };

  if (tgt === 'alto') {
    const xml = src === 'alto' ? content : exportAlto(ocrResult, { filename: originalFilename });
    const buffer = Buffer.from(xml, 'utf-8');
    return { buffer, mimeType: 'application/xml', filename: `${baseName}.xml`, size: buffer.length, ...ocrFields };
  }
  if (tgt === 'hocr') {
    const html = src === 'hocr' ? content : exportHocr(ocrResult, { documentTitle: baseName, filename: originalFilename });
    const buffer = Buffer.from(html, 'utf-8');
    return { buffer, mimeType: 'application/xhtml+xml', filename: `${baseName}.hocr`, size: buffer.length, ...ocrFields };
  }
  if (tgt === 'txt') {
    const buffer = Buffer.from(ocrResult.text, 'utf-8');
    return { buffer, mimeType: 'text/plain', filename: `${baseName}.txt`, size: buffer.length, ...ocrFields };
  }
  if (tgt === 'html') {
    const html = src === 'hocr' ? content : exportHocr(ocrResult, { documentTitle: baseName, filename: originalFilename });
    const buffer = Buffer.from(html, 'utf-8');
    return { buffer, mimeType: 'text/html', filename: `${baseName}.html`, size: buffer.length, ...ocrFields };
  }
  if (tgt === 'json') {
    const json = exportOcrToJson(ocrResult, { language: options.ocrLanguage, filename: originalFilename });
    const buffer = Buffer.from(json, 'utf-8');
    return { buffer, mimeType: 'application/json', filename: `${baseName}.json`, size: buffer.length, ...ocrFields };
  }
  if (tgt === 'pdf') {
    const res = await generatePdfFromText(ocrResult.text, src, options, baseName);
    return { ...res, ...ocrFields };
  }
  return null;
}

function renderDlaTableHtml(b: DlaBlock): string {
  const grid = parseDlaTableGrid(b);
  if (grid.length === 0) {
    return `<table border="1" cellpadding="6" style="border-collapse:collapse;width:100%;margin-bottom:1rem;border-color:#CCD2FC;"><tr><td>${escapeMarkupAttribute(b.text)}</td></tr></table>`;
  }
  const hasHeader = grid.length >= 2;
  const headerHtml = hasHeader
    ? `<thead><tr>${grid[0].map((cell) => `<th>${escapeMarkupAttribute(cell)}</th>`).join('')}</tr></thead>`
    : '';
  const bodyRows = hasHeader ? grid.slice(1) : grid;
  const bodyHtml = bodyRows
    .map((row) => `<tr>${row.map((cell) => `<td>${escapeMarkupAttribute(cell)}</td>`).join('')}</tr>`)
    .join('');
  return `<table border="1" cellpadding="6" style="border-collapse:collapse;width:100%;margin-bottom:1rem;border-color:#CCD2FC;">${headerHtml}<tbody>${bodyHtml}</tbody></table>`;
}

function escapePipeCell(cell: string): string {
  return cell.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function renderDlaTableMarkdown(b: DlaBlock): string {
  const grid = parseDlaTableGrid(b);
  if (grid.length === 0) return `| ${escapePipeCell(b.text)} |`;
  const colCount = Math.max(1, grid[0].length);
  const header = `| ${grid[0].map(escapePipeCell).join(' | ')} |`;
  const divider = `| ${new Array<string>(colCount).fill('---').join(' | ')} |`;
  if (grid.length === 1) return `${header}\n${divider}`;
  const body = grid.slice(1).map((row) => `| ${row.map(escapePipeCell).join(' | ')} |`);
  return [header, divider, ...body].join('\n');
}

export function renderDlaBlockHtml(b: DlaBlock, preserveTables = true): string {
  switch (b.type) {
    case 'header':
      return `<header style="font-size:0.875rem;color:#6E768E;border-bottom:1px solid #E1E4EE;margin-bottom:1.5rem;padding-bottom:0.5rem;">${escapeMarkupAttribute(b.text)}</header>`;
    case 'footer':
      return `<footer style="font-size:0.875rem;color:#6E768E;border-top:1px solid #E1E4EE;margin-top:2rem;padding-top:0.5rem;text-align:center;">${escapeMarkupAttribute(b.text)}</footer>`;
    case 'heading':
      return `<h2 style="font-size:1.5rem;color:#1F2340;margin-top:1.5rem;margin-bottom:0.5rem;">${escapeMarkupAttribute(b.text)}</h2>`;
    case 'list_item':
      return `<ul style="margin:0 0 0.5rem 1.5rem;padding:0;"><li>${escapeMarkupAttribute(b.text.replace(/^[•\-\*]\s*/, ''))}</li></ul>`;
    case 'table':
      return preserveTables
        ? renderDlaTableHtml(b)
        : `<p style="margin-bottom:1rem;color:#373D54;">${escapeMarkupAttribute(b.text)}</p>`;
    case 'paragraph':
    default:
      return `<p style="margin-bottom:1rem;color:#373D54;">${escapeMarkupAttribute(b.text)}</p>`;
  }
}

export function renderDlaBlockMarkdown(b: DlaBlock, preserveTables = true): string {
  switch (b.type) {
    case 'header':
      return `*${b.text}*\n\n---`;
    case 'footer':
      return `---\n*${b.text}*`;
    case 'heading':
      return `## ${b.text}`;
    case 'list_item':
      return `- ${b.text.replace(/^[•\-\*]\s*/, '')}`;
    case 'table':
      return preserveTables ? renderDlaTableMarkdown(b) : b.text;
    case 'paragraph':
    default:
      return b.text;
  }
}

interface PdfOcrPassResult {
  extractedText: string;
  ocrInfo: { text?: string; confidence?: number | null };
  ocrSkippedWarned: boolean;
}

function mergeRecognizedPdfPages(
  recognizedPages: Map<number, OcrResult>,
  pageAnalyses: readonly PdfPageAnalysis[],
  pageOcrResults: Map<number, OcrResult>,
  options: ConversionOptions,
  pagesNeedingOcr: readonly number[]
): { extractedText: string; ocrInfo: { text?: string; confidence?: number | null } } | null {
  const ocrTextPages: { pageNumber: number; text: string }[] = [];
  let totalConfidence = 0;
  let count = 0;

  for (const [pageNumber, ocr] of [...recognizedPages].sort(([a], [b]) => a - b)) {
    if (!ocr.text) continue;
    ocrTextPages.push({ pageNumber, text: ocr.text });
    pageOcrResults.set(pageNumber, ocr);
    if (ocr.confidence !== null) {
      totalConfidence += ocr.confidence;
      count++;
    }
  }

  if (ocrTextPages.length === 0) {
    if (options.ocrEnabled && pagesNeedingOcr.length > 0) {
      throw new ConversionFailedError('PDF OCR failed: Optical character recognition failed to detect readable text.');
    }
    return null;
  }

  const allTextParts: string[] = [];
  if (pageAnalyses.length > 0) {
    for (const pa of pageAnalyses) {
      const ocr = pageOcrResults.get(pa.pageNumber);
      if (ocr) allTextParts.push(ocr.text);
      else if (pa.text) allTextParts.push(pa.text);
    }
  } else {
    allTextParts.push(...ocrTextPages.map((page) => page.text));
  }
  const extractedText = allTextParts.join('\n\n').trim();
  return {
    extractedText,
    ocrInfo: { text: extractedText, confidence: count > 0 ? totalConfidence / count : null },
  };
}

async function runPdfOcrPass(params: {
  pdfBytes: Buffer;
  tgt: string;
  options: ConversionOptions;
  pagesNeedingOcr: readonly number[];
  pageAnalyses: readonly PdfPageAnalysis[];
  isScanned: boolean;
  extractedText: string;
  pageOcrResults: Map<number, OcrResult>;
}): Promise<PdfOcrPassResult> {
  const { pdfBytes, tgt, options, pagesNeedingOcr, pageAnalyses, isScanned, pageOcrResults } = params;
  const shouldRunOcr = options.ocrEnabled || isScanned || STRUCTURED_OCR_TARGETS.has(tgt);
  const needsRecognition = pagesNeedingOcr.length > 0 || (pageAnalyses.length === 0 && (options.ocrEnabled || isScanned));
  if (!shouldRunOcr || !needsRecognition) {
    return { extractedText: params.extractedText, ocrInfo: {}, ocrSkippedWarned: false };
  }

  const documentIsAnswer = tgt === 'pdf' && !options.ocrEnabled;
  let recognizedPages = new Map<number, OcrResult>();
  let ocrSkippedWarned = false;
  try {
    recognizedPages = await recognizeRenderedPdfPages(pdfBytes, pagesNeedingOcr.length > 0 ? new Set(pagesNeedingOcr) : undefined, {
      dpi: options.dpi,
      language: options.ocrLanguage,
      detectOrientation: options.ocrDetectOrientation,
      engineMarkup: options.ocrEngineMarkup,
      parallelBands: STRUCTURED_OCR_TARGETS.has(tgt) ? false : undefined,
      jobDeadlineMs: remainingJobMs(options),
      signal: options.signal,
    });
  } catch (err: unknown) {
    if (!documentIsAnswer) rethrowInputPixelLimit(err);
    const skipped =
      options.ocrEnabled || STRUCTURED_OCR_TARGETS.has(tgt)
        ? undefined
        : skippedOcrWarning(err, pagesNeedingOcr, isScanned, documentIsAnswer);
    if (skipped === undefined) {
      if (err instanceof ConversionFailedError) throw err;
      const rawMsg = err instanceof Error ? err.message : String(err);
      throw new ConversionFailedError(`PDF OCR failed: ${rawMsg.startsWith('PDF OCR failed: ') ? rawMsg.replace('PDF OCR failed: ', '') : rawMsg}`);
    }
    reportConversionWarning(skipped);
    ocrSkippedWarned = true;
  }

  if (recognizedPages.size === 0) {
    if (options.ocrEnabled && pagesNeedingOcr.length > 0) {
      throw new ConversionFailedError('PDF OCR failed: no page could be rendered and recognized.');
    }
    return { extractedText: params.extractedText, ocrInfo: {}, ocrSkippedWarned };
  }

  const merged = mergeRecognizedPdfPages(recognizedPages, pageAnalyses, pageOcrResults, options, pagesNeedingOcr);
  return {
    extractedText: merged?.extractedText ?? params.extractedText,
    ocrInfo: merged?.ocrInfo ?? {},
    ocrSkippedWarned,
  };
}

function renderPdfTextTarget(params: {
  tgt: string;
  extractedText: string;
  dlaLayouts: readonly DlaPageLayout[];
  baseName: string;
  ocrInfo: { text?: string; confidence?: number | null };
  ocrMetadata: Record<string, unknown> | undefined;
  preserveTables?: boolean;
}): ConversionResult | null {
  const { tgt, extractedText, dlaLayouts, baseName, ocrInfo, ocrMetadata } = params;
  const preserveTables = params.preserveTables !== false;
  const ocrFields = {
    ocrExtractedText: ocrInfo.text,
    ocrConfidence: ocrInfo.confidence,
    ...(ocrMetadata ? { metadata: ocrMetadata } : {}),
  };

  if (tgt === 'txt') {
    const textToEmit =
      dlaLayouts.length === 1 && dlaLayouts[0].fullText
        ? dlaLayouts[0].fullText
        : extractedText;
    const buffer = Buffer.from(textToEmit, 'utf-8');
    return { buffer, mimeType: 'text/plain', filename: `${baseName}.txt`, size: buffer.length, ...ocrFields };
  }

  const nonEmptyLayouts = dlaLayouts.filter((layout) => layout.blocks.length > 0);
  if (tgt === 'html') {
    const bodyContent =
      nonEmptyLayouts.length > 0
        ? nonEmptyLayouts
            .map((layout) => layout.blocks.map((b) => renderDlaBlockHtml(b, preserveTables)).join('\n'))
            .join('\n<hr style="border:none;border-top:1px solid #E1E4EE;margin:2rem 0;"/>\n')
        : `<pre>${escapeMarkupAttribute(extractedText)}</pre>`;
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeMarkupAttribute(
      baseName
    )}</title><style>body { font-family: system-ui, -apple-system, sans-serif; line-height: 1.6; padding: 2rem; max-width: 800px; margin: 0 auto; }</style></head><body>${bodyContent}</body></html>`;
    const buffer = Buffer.from(html, 'utf-8');
    return { buffer, mimeType: 'text/html', filename: `${baseName}.html`, size: buffer.length, ...ocrFields };
  }

  if (tgt === 'md') {
    const mdText =
      nonEmptyLayouts.length > 0
        ? nonEmptyLayouts
            .map((layout) => layout.blocks.map((b) => renderDlaBlockMarkdown(b, preserveTables)).join('\n\n'))
            .join('\n\n---\n\n')
        : extractedText;
    const buffer = Buffer.from(mdText, 'utf-8');
    return { buffer, mimeType: 'text/markdown', filename: `${baseName}.md`, size: buffer.length, ...ocrFields };
  }

  if (tgt === 'rtf') {
    const rtf = `{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Times New Roman;}}\\fs24 ${escapeRtf(extractedText)}}\n`;
    const buffer = Buffer.from(rtf, 'utf-8');
    return { buffer, mimeType: 'application/rtf', filename: `${baseName}.rtf`, size: buffer.length };
  }
  return null;
}

function renderStructuredOrOcrTableHtmlMd(params: {
  tgt: string;
  structuredPdf: ExtractedPdfDocument | null;
  extractedText: string;
  pageOcrResults: ReadonlyMap<number, OcrResult>;
  pageAnalyses: readonly PdfPageAnalysis[];
  baseName: string;
  options: ConversionOptions;
  ocrInfo: { text?: string; confidence?: number | null };
  ocrMetadata: Record<string, unknown> | undefined;
}): ConversionResult | null {
  const { tgt, structuredPdf, extractedText, pageOcrResults, pageAnalyses, baseName, options, ocrInfo, ocrMetadata } = params;
  if (tgt !== 'html' && tgt !== 'md') return null;
  const structuredModel = structuredPdfModel(structuredPdf, extractedText, pageOcrResults.size);
  if (structuredModel !== null) {
    const omitScanBackdrop =
      options.ocrEnabled === true &&
      extractedText.trim() !== '' &&
      modelHasFullPageImage(structuredModel);
    return structuredPdfResult(tgt, structuredModel, baseName, options, omitScanBackdrop);
  }
  if (pageOcrResults.size === 0 || options.preserveTables === false) return null;
  const ocrTableResult = structuredPdfResult(tgt, buildOcrStructuredTableModel(pageOcrResults, pageAnalyses), baseName, options, true);
  if (ocrTableResult === null) return null;
  return {
    ...ocrTableResult,
    ocrExtractedText: ocrInfo.text,
    ocrConfidence: ocrInfo.confidence,
    ...(ocrMetadata ? { metadata: ocrMetadata } : {}),
  };
}

async function readPdfWithOcrPlan(
  pdfBytes: Buffer,
  tgt: string,
  options: ConversionOptions,
  ocrMode: string
): Promise<{
  structuredPdf: ExtractedPdfDocument | null;
  initialText: string;
  pageAnalyses: PdfPageAnalysis[];
  textLayerResults: Map<number, OcrResult>;
  pagesNeedingOcr: number[];
}> {
  const densityThreshold = options.ocrDensityThreshold || 15;
  const geometryWanted = STRUCTURED_OCR_TARGETS.has(tgt) && ocrMode !== 'force' && ocrMode !== 'redo';
  let read: ReadPdfResult | null = null;
  try {
    read = await readPdfDocument(pdfBytes, {
      densityThreshold,
      geometry: geometryWanted ? 'text-pages' : 'none',
      onUnmapped: options.ocrEnabled ? 'omit' : 'throw',
      images: tgt === 'html' || tgt === 'md',
      select: pageSelectionFor(tgt, options),
      signal: options.signal,
    });
  } catch (err) {
    assertRecognizable(err, tgt, options);
  }
  const structuredPdf = read?.extracted ?? null;
  const pageAnalyses = read?.analyses ?? [];
  let { pagesNeedingOcr } = evaluatePageOcrDecisions(pageAnalyses, ocrMode);
  if (ocrMode === 'redo' && pagesNeedingOcr.length > 0) {
    pagesNeedingOcr = await filterRedoOcrPages(pdfBytes, pagesNeedingOcr);
  }
  return {
    structuredPdf,
    initialText: structuredPdf?.text ?? '',
    pageAnalyses,
    textLayerResults: read?.geometry ?? new Map<number, OcrResult>(),
    pagesNeedingOcr,
  };
}

function unsupportedDirectPdfTarget(tgt: string): never | null {
  if (PDF_RASTER_TARGETS.has(tgt)) {
    throw new EngineUnavailableError('pdftoppm', 'PDF page rasterization requires the native worker with Poppler pdftoppm.');
  }
  if (tgt === 'svg') {
    throw new UnsupportedTargetError('Direct PDF to SVG conversion without vector graphics renderer is unsupported.');
  }
  if (tgt === 'dxf') {
    throw new UnsupportedTargetError('Direct PDF to DXF conversion without vector CAD geometry is unsupported.');
  }
  return null;
}

async function convertPdfDocumentSource(
  inputBuffer: Buffer,
  tgt: string,
  options: ConversionOptions,
  baseName: string,
  originalFilename: string
): Promise<ConversionResult | null> {
  assertPdfHeader(inputBuffer);
  const pdfBytes = await openPdfForConversion(inputBuffer, tgt, options);
  const pageOcrResults = new Map<number, OcrResult>();
  const ocrMode = options.ocrMode || 'skip_text';

  const { structuredPdf, initialText, pageAnalyses, textLayerResults, pagesNeedingOcr } = await readPdfWithOcrPlan(
    pdfBytes,
    tgt,
    options,
    ocrMode
  );
  const isScanned = initialText.trim() === '';
  const { extractedText, ocrInfo, ocrSkippedWarned } = await runPdfOcrPass({
    pdfBytes,
    tgt,
    options,
    pagesNeedingOcr,
    pageAnalyses,
    isScanned,
    extractedText: initialText,
    pageOcrResults,
  });

  const ocrMetadata = pdfOcrMetadata(pageOcrResults);
  const dlaLayouts = resolvePageDlaLayouts(pageOcrResults, pageAnalyses);

  if (tgt === 'txt') {
    return renderPdfTextTarget({ tgt, extractedText, dlaLayouts, baseName, ocrInfo, ocrMetadata, preserveTables: options.preserveTables });
  }

  const structuredResult = renderStructuredOrOcrTableHtmlMd({
    tgt,
    structuredPdf,
    extractedText,
    pageOcrResults,
    pageAnalyses,
    baseName,
    options,
    ocrInfo,
    ocrMetadata,
  });
  if (structuredResult !== null) return structuredResult;

  const textTarget = renderPdfTextTarget({ tgt, extractedText, dlaLayouts, baseName, ocrInfo, ocrMetadata, preserveTables: options.preserveTables });
  if (textTarget !== null) return textTarget;

  if (tgt === 'pdf') {
    return pdfTargetResult(
      { inputBuffer, pdfBytes, pageAnalyses, pageOcrResults, pagesNeedingOcr, isScanned, ocrSkippedWarned, ocrMode, ocrText: ocrInfo.text, ocrConfidence: ocrInfo.confidence, ocrMetadata },
      options,
      baseName
    );
  }
  if (tgt === 'hocr' || tgt === 'alto' || tgt === 'json') {
    return pdfOcrMarkupResult(
      tgt,
      { pdfBytes, pageAnalyses, textLayerResults, pageOcrResults, extractedText, confidence: ocrInfo.confidence, ocrMetadata },
      baseName,
      originalFilename,
      options.ocrLanguage
    );
  }
  return unsupportedDirectPdfTarget(tgt);
}

async function extractTextSourceContent(inputBuffer: Buffer, src: string, tgt: string): Promise<string> {
  if (src === 'rtf') return extractTextFromRtf(inputBuffer);
  if (src === 'odt') return extractTextFromOdt(inputBuffer);
  if (src === 'doc') {
    if (tgt === 'pdf') await loadFontCoverageIndex();
    return extractTextFromDoc(inputBuffer, tgt === 'pdf' ? canDrawInPdf : undefined);
  }
  if (isMarkupTextSource(src)) return markupToMarkdown(sourceBytesAsText(inputBuffer, src), src);
  if (HTML_SOURCE_FORMATS.has(src)) return decodeHtmlInput(inputBuffer);
  if (STRICT_TEXT_PDF_SOURCES.has(src) && tgt === 'pdf') return decodeTextInput(inputBuffer);
  return sourceBytesAsText(inputBuffer, src);
}

export async function convertDocument(
  inputBuffer: Buffer,
  sourceFormat: string,
  targetFormat: string,
  options: ConversionOptions = {},
  originalFilename = 'file'
): Promise<ConversionResult> {
  const baseName = originalFilename.replace(/\.[^/.]+$/, '');
  const src = sourceFormat.toLowerCase();
  const tgt = targetFormat.toLowerCase();

  if (OFFICE_DOCUMENT_FORMATS.has(src) || OFFICE_DOCUMENT_FORMATS.has(tgt)) {
    return convertOffice(inputBuffer, src, tgt, options, originalFilename);
  }

  if (src === 'hocr' || src === 'alto') {
    const ocrResult = await convertOcrMarkupSource(inputBuffer, src, tgt, options, baseName, originalFilename);
    if (ocrResult) return ocrResult;
  }

  if (src === 'pdf' || src === 'pdfa') {
    const pdfResult = await convertPdfDocumentSource(inputBuffer, tgt, options, baseName, originalFilename);
    if (pdfResult) return pdfResult;
  }

  if (tgt === 'pdf' && HTML_SOURCE_FORMATS.has(src) && options.engine === 'chrome') {
    const rendered = await renderHtmlToPdfWithChromium({
      html: inputBuffer,
      title: baseName,
      options,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
    return {
      buffer: rendered.buffer,
      mimeType: 'application/pdf',
      filename: `${baseName}.pdf`,
      size: rendered.buffer.length,
      ...(rendered.warnings.length > 0 ? { metadata: { warnings: rendered.warnings } } : {}),
    };
  }

  const textContent = await extractTextSourceContent(inputBuffer, src, tgt);

  if (tgt === 'pdf') {
    return generatePdfFromText(textContent, isMarkupTextSource(src) ? MARKDOWN_SOURCE_FORMAT : src, options, baseName);
  }
  if (tgt === 'txt') {
    const buffer = Buffer.from(renderDocumentTxtTarget(src, textContent, inputBuffer), 'utf-8');
    return { buffer, mimeType: 'text/plain', filename: `${baseName}.txt`, size: buffer.length };
  }
  if (tgt === 'html') {
    const html = renderDocumentHtmlTarget(src, textContent, inputBuffer, baseName);
    const buffer = Buffer.from(html, 'utf-8');
    return { buffer, mimeType: 'text/html', filename: `${baseName}.html`, size: buffer.length };
  }
  if (tgt === 'md') {
    const md = HTML_SOURCE_FORMATS.has(src) ? htmlToMarkdown(textContent, src === 'xhtml') : textContent;
    const buffer = Buffer.from(md, 'utf-8');
    return { buffer, mimeType: 'text/markdown', filename: `${baseName}.md`, size: buffer.length };
  }
  if (tgt === 'odt') {
    const odtBuffer = await generateOdtFromText(textContent, baseName);
    return { buffer: odtBuffer, mimeType: 'application/vnd.oasis.opendocument.text', filename: `${baseName}.odt`, size: odtBuffer.length };
  }
  if (tgt === 'xps' || tgt === 'oxps') {
    return renderDocumentXpsTarget(textContent, baseName, tgt);
  }

  throw unconvertibleOfficeTarget(src, tgt);
}

// Defense in depth for the generated page: no script execution or network access beyond images,
// even if a future renderer change let active content through.
const MARKDOWN_HTML_CSP = UNTRUSTED_HTML_CSP;

async function renderDocumentXpsTarget(textContent: string, baseName: string, tgt: string): Promise<ConversionResult> {
  const lines = textContent.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const buffer = await buildOpenXpsPackage([{ title: baseName, lines }], baseName);
  return {
    buffer,
    mimeType: tgt === 'xps' ? XPS_MIMETYPE : OXPS_MIMETYPE,
    filename: `${baseName}.${tgt}`,
    size: buffer.length,
  };
}

function renderDocumentTxtTarget(src: string, textContent: string, inputBuffer: Buffer): string {
  if (HTML_SOURCE_FORMATS.has(src)) return htmlToText(stripHtmlStructuralContainers(textContent, src === 'xhtml'));
  if (isMarkupTextSource(src)) return markupToPlainText(sourceBytesAsText(inputBuffer, src), src);
  if (src === 'md') return stripMarkdownSyntax(textContent);
  return textContent;
}

function renderDocumentHtmlTarget(
  src: string,
  textContent: string,
  inputBuffer: Buffer,
  baseName: string
): string {
  if (src === 'md' || isMarkupTextSource(src)) return markdownToHtml(textContent, baseName);
  if (src === 'eml') return emlMessageHtml(readEmlMessage(inputBuffer), baseName);
  if (HTML_SOURCE_FORMATS.has(src)) return untrustedMarkupToHtml(textContent, baseName, src === 'xhtml');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeMarkupAttribute(
    baseName
  )}</title><style>body { font-family: system-ui, -apple-system, sans-serif; line-height: 1.6; padding: 2rem; max-width: 800px; margin: 0 auto; color:#1F2340; }h1{color:#5C6BC0;}</style></head><body><h1>${escapeMarkupAttribute(
    baseName
  )}</h1><pre>${escapeMarkupAttribute(textContent)}</pre></body></html>`;
}

function untrustedMarkupToHtml(html: string, fallbackTitle: string, xmlSelfClosing: boolean): string {
  const title = extractHtmlTitleText(html, xmlSelfClosing) || fallbackTitle;
  const body = sanitizeUntrustedHtmlFragment(html, { xmlSelfClosing });
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${MARKDOWN_HTML_CSP}"><title>${escapeMarkupAttribute(
    title
  )}</title><style>body{font-family:system-ui,-apple-system,sans-serif;line-height:1.6;padding:2rem;max-width:800px;margin:0 auto;color:#1F2340;}</style></head><body>${body}</body></html>`;
}

function markdownToHtml(md: string, title: string): string {
  const body = renderMarkdownFragment(md);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${MARKDOWN_HTML_CSP}">
  <title>${escapeMarkupAttribute(title)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.6; max-width: 800px; margin: 2rem auto; padding: 0 1rem; color: #1F2340; }
    h1, h2, h3 { color: #5C6BC0; }
    code { background: #F0F2FE; padding: 0.2rem 0.4rem; border-radius: 4px; font-family: monospace; font-size: 0.9em; }
    pre { background: #F8F9FF; border: 1px solid #CCD2FC; padding: 1rem; border-radius: 6px; overflow-x: auto; }
    pre code { background: none; padding: 0; }
    blockquote { margin: 1rem 0; padding: 0 1rem; border-left: 4px solid #CCD2FC; color: #4A5078; }
    table { border-collapse: collapse; margin: 1.5rem 0; width: 100%; }
    th, td { border: 1px solid #E1E4EE; padding: 8px; text-align: left; }
    th { background: #F0F2FE; color: #1F2340; }
    img { max-width: 100%; }
  </style>
</head>
<body>
${body}</body>
</html>`;
}

function skipNonTagToken(html: string, lt: number): number {
  if (html.startsWith('<!--', lt)) return findHtmlCommentEnd(html, lt + 4);
  if (matchesCdataOpen(html, lt)) {
    const cdataEnd = html.indexOf(']]>', lt + 9);
    return cdataEnd === -1 ? html.length : cdataEnd + 3;
  }
  const gt = html.indexOf('>', lt + 2);
  return gt === -1 ? html.length : gt + 1;
}

function findNonRawElementStop(html: string, targetTag: string, from: number, xmlSelfClosing: boolean): number {
  let depth = 1;
  let pos = from;
  while (pos < html.length) {
    const lt = html.indexOf('<', pos);
    if (lt === -1) return html.length;
    const next = html.charCodeAt(lt + 1);
    if (next === 0x21 /* '!' */ || next === 0x3f /* '?' */) {
      pos = skipNonTagToken(html, lt);
      continue;
    }
    const isEnd = next === 0x2f /* '/' */;
    const nameStart = isEnd ? lt + 2 : lt + 1;
    if (!isAsciiLetterCode(html.charCodeAt(nameStart))) {
      pos = lt + 1;
      continue;
    }
    const nameEnd = scanTagNameEnd(html, nameStart);
    const currentTag = asciiLower(html.slice(nameStart, nameEnd));
    const endInfo = findHtmlTagEnd(html, nameEnd, false);
    const afterTag = endInfo.closed ? endInfo.end + 1 : html.length;
    if (isEnd) {
      if (currentTag === targetTag) {
        depth -= 1;
        if (depth === 0) return afterTag;
      }
      pos = afterTag;
      continue;
    }
    if (targetTag === 'head' && (currentTag === 'body' || SAFE_HTML_TAGS.has(currentTag))) {
      return lt;
    }
    if (SUPPRESSED_CONTAINER_TAGS.has(currentTag) && currentTag !== targetTag) {
      pos = skipSuppressedElement(html, currentTag, afterTag, endInfo.selfClosing, xmlSelfClosing);
      continue;
    }
    if (currentTag === targetTag && !endInfo.selfClosing) {
      depth += 1;
    }
    pos = afterTag;
  }
  return html.length;
}

function withoutHtmlRawElement(html: string, tagName: string, xmlSelfClosing = false): string {
  if (!html.includes('<')) return html;
  const targetTag = asciiLower(tagName);
  const targetIsRaw = RAW_HTML_TEXT_TAGS.has(targetTag);
  const out: string[] = [];
  let pos = 0;
  let scan = 0;
  while (scan < html.length) {
    const lt = html.indexOf('<', scan);
    if (lt === -1) break;
    const next = html.charCodeAt(lt + 1);
    if (next === 0x21 || next === 0x3f) {
      scan = skipNonTagToken(html, lt);
      continue;
    }
    const isEnd = next === 0x2f;
    const nameStart = isEnd ? lt + 2 : lt + 1;
    if (!isAsciiLetterCode(html.charCodeAt(nameStart))) {
      scan = lt + 1;
      continue;
    }
    const nameEnd = scanTagNameEnd(html, nameStart);
    const currentTag = asciiLower(html.slice(nameStart, nameEnd));
    const endInfo = findHtmlTagEnd(html, nameEnd, false);
    const afterTag = endInfo.closed ? endInfo.end + 1 : html.length;
    if (!isEnd && currentTag === targetTag) {
      out.push(html.slice(pos, lt));
      let stopAt: number;
      if (endInfo.selfClosing && (!targetIsRaw || xmlSelfClosing)) {
        stopAt = afterTag;
      } else if (targetIsRaw) {
        stopAt = findRawTextEndTagRange(html, targetTag, afterTag).afterClose;
      } else {
        stopAt = findNonRawElementStop(html, targetTag, afterTag, xmlSelfClosing);
      }
      pos = stopAt;
      scan = stopAt;
      continue;
    }
    if (!isEnd && RAW_HTML_TEXT_TAGS.has(currentTag) && !(xmlSelfClosing && endInfo.selfClosing)) {
      scan = findRawTextEndTagRange(html, currentTag, afterTag).afterClose;
      continue;
    }
    scan = afterTag;
  }
  if (pos === 0) return html;
  out.push(html.slice(pos));
  return out.join('');
}

function stripAngleTags(html: string): string {
  if (!html.includes('<')) return html;
  const out: string[] = [];
  let pos = 0;
  while (pos < html.length) {
    const lt = html.indexOf('<', pos);
    if (lt === -1) {
      out.push(html.slice(pos));
      break;
    }
    if (html.startsWith('<!--', lt)) {
      out.push(html.slice(pos, lt));
      pos = findHtmlCommentEnd(html, lt + 4);
      continue;
    }
    if (matchesCdataOpen(html, lt)) {
      out.push(html.slice(pos, lt));
      const cdataEnd = html.indexOf(']]>', lt + 9);
      out.push(html.slice(lt + 9, cdataEnd === -1 ? html.length : cdataEnd));
      pos = cdataEnd === -1 ? html.length : cdataEnd + 3;
      continue;
    }
    const next = html.charCodeAt(lt + 1);
    if (next === 0x21 || next === 0x3f) {
      const gt = html.indexOf('>', lt + 2);
      if (gt === -1) {
        out.push(html.slice(pos));
        break;
      }
      out.push(html.slice(pos, lt));
      pos = gt + 1;
      continue;
    }
    const nameStart = next === 0x2f ? lt + 2 : lt + 1;
    if (!isAsciiLetterCode(html.charCodeAt(nameStart))) {
      out.push(html.slice(pos, lt + 1));
      pos = lt + 1;
      continue;
    }
    const nameEnd = scanTagNameEnd(html, nameStart);
    const endInfo = findHtmlTagEnd(html, nameEnd, false);
    if (!endInfo.closed) {
      out.push(html.slice(pos));
      break;
    }
    out.push(html.slice(pos, lt));
    pos = endInfo.end + 1;
  }
  return out.join('');
}

/** The inline and heading elements that the Markdown text pass rewrites, in the order they are applied. */
const HTML_MARKDOWN_ELEMENTS: ReadonlyArray<readonly [name: string, wrap: (content: string) => string]> = [
  ['h1', (content) => `# ${content}\n\n`],
  ['h2', (content) => `## ${content}\n\n`],
  ['h3', (content) => `### ${content}\n\n`],
  ['strong', (content) => `**${content}**`],
  ['b', (content) => `**${content}**`],
  ['em', (content) => `*${content}*`],
  ['i', (content) => `*${content}*`],
  ['code', (content) => `\`${content}\``],
];

const HTML_MARKDOWN_SUPPRESSED_CONTAINERS: readonly string[] = [
  'script', 'style', 'head', 'title', 'nav', 'svg', 'noscript',
];

function stripHtmlStructuralContainers(html: string, xmlSelfClosing = false): string {
  let out = html;
  for (const tag of HTML_MARKDOWN_SUPPRESSED_CONTAINERS) {
    out = withoutHtmlRawElement(out, tag, xmlSelfClosing);
  }
  return out;
}

const HAS_HTML_TABLE_TAG = /<\/?(?:table|tr|td|th)(?=[\s/>])/i;

interface MarkdownTableState {
  out: string[];
  inRow: boolean;
  inCell: boolean;
  rowHasHeader: boolean;
  tableHasSeparator: boolean;
  cells: string[];
  currentCell: string[];
}

function flushMarkdownTableCell(state: MarkdownTableState): void {
  if (!state.inCell) return;
  const text = stripAngleTags(state.currentCell.join('')).replace(/\s+/g, ' ').trim();
  state.currentCell = [];
  state.inCell = false;
  if (state.inRow) {
    state.cells.push(text);
  } else if (text.length > 0) {
    state.out.push(`${text} `);
  }
}

function flushMarkdownTableRow(state: MarkdownTableState): void {
  flushMarkdownTableCell(state);
  if (!state.inRow) return;
  if (state.cells.length > 0) {
    state.out.push(`| ${state.cells.join(' | ')} |\n`);
    if (state.rowHasHeader && !state.tableHasSeparator) {
      state.out.push(`| ${state.cells.map(() => '---').join(' | ')} |\n`);
      state.tableHasSeparator = true;
    }
  }
  state.cells = [];
  state.inRow = false;
  state.rowHasHeader = false;
}

/** Rewrites HTML table rows and cells into GFM pipe-table rows in one linear O(N) pass so cells never glue. */
function formatHtmlTablesForMarkdown(html: string): string {
  if (!HAS_HTML_TABLE_TAG.test(html)) return html;
  const state: MarkdownTableState = {
    out: [],
    inRow: false,
    inCell: false,
    rowHasHeader: false,
    tableHasSeparator: false,
    cells: [],
    currentCell: [],
  };
  let pos = 0;
  const emit = (chunk: string): void => {
    if (chunk.length === 0) return;
    if (state.inCell) state.currentCell.push(chunk);
    else if (!state.inRow) state.out.push(chunk);
  };
  while (pos < html.length) {
    const lt = html.indexOf('<', pos);
    if (lt === -1) {
      emit(html.slice(pos));
      break;
    }
    emit(html.slice(pos, lt));
    const next = html.charCodeAt(lt + 1);
    if (next === 0x21 || next === 0x3f) {
      const stop = skipNonTagToken(html, lt);
      emit(html.slice(lt, stop));
      pos = stop;
      continue;
    }
    const isEnd = next === 0x2f;
    const nameStart = isEnd ? lt + 2 : lt + 1;
    if (!isAsciiLetterCode(html.charCodeAt(nameStart))) {
      emit('<');
      pos = lt + 1;
      continue;
    }
    const nameEnd = scanTagNameEnd(html, nameStart);
    const tag = asciiLower(html.slice(nameStart, nameEnd));
    const endInfo = findHtmlTagEnd(html, nameEnd, false);
    if (!endInfo.closed) {
      emit(html.slice(lt));
      break;
    }
    const afterTag = endInfo.end + 1;
    if (tag === 'table') {
      flushMarkdownTableRow(state);
      if (!isEnd) state.tableHasSeparator = false;
      state.out.push('\n');
    } else if (tag === 'tr') {
      flushMarkdownTableRow(state);
      if (!isEnd) state.inRow = true;
    } else if (tag === 'th' || tag === 'td') {
      flushMarkdownTableCell(state);
      if (!isEnd) {
        state.inCell = true;
        if (tag === 'th') state.rowHasHeader = true;
      }
    } else {
      emit(html.slice(lt, afterTag));
    }
    pos = afterTag;
  }
  flushMarkdownTableRow(state);
  return state.out.join('');
}

function htmlToMarkdown(html: string, xmlSelfClosing = false): string {
  let cleaned = stripHtmlStructuralContainers(html, xmlSelfClosing);
  for (const [name, wrap] of HTML_MARKDOWN_ELEMENTS) cleaned = replaceHtmlElements(cleaned, name, wrap);
  cleaned = formatHtmlTablesForMarkdown(cleaned);
  cleaned = removeHtmlOpenings(cleaned.replace(/<br\s*[\/]?>/gi, '\n').replace(/<\/p>/gi, '\n\n'), 'p');
  return decodeHtmlEntities(stripAngleTags(cleaned)).trim();
}

export function stripHtmlTags(html: string, xmlSelfClosing = false): string {
  const withoutScripts = stripHtmlStructuralContainers(html, xmlSelfClosing);
  const withBreaks = withoutScripts
    .replace(/<br\s*[\/]?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|blockquote|h[1-6])>/gi, '\n');
  return stripAngleTags(withBreaks)
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

function stripMarkdownSyntax(md: string): string {
  const withoutInline = md
    .replace(/^#+\s+/gm, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
  return replaceMarkdownLinksLinear(withoutInline, (label) => label).trim();
}

/** Text sources decoded strictly (UTF-8, or UTF-16 with a byte order mark) when rendered to PDF. HTML is not one: it is decoded by encoding sniffing. */
const STRICT_TEXT_PDF_SOURCES: ReadonlySet<string> = new Set(['txt', 'md']);
/** Source formats parsed as HTML when rendered to PDF. */
const HTML_SOURCE_FORMATS: ReadonlySet<string> = new Set(['html', 'htm', 'xhtml']);
const MARKDOWN_SOURCE_FORMAT = 'md';
/**
 * Renders text, Markdown or HTML to PDF in-process. The page holds only the document content,
 * drawn with embedded fonts that cover every character (EngineUnavailableError otherwise).
 */
async function generatePdfFromText(
  text: string,
  sourceType: string,
  options: ConversionOptions,
  baseName: string
): Promise<ConversionResult> {
  if (!HTML_SOURCE_FORMATS.has(sourceType) && sourceType !== MARKDOWN_SOURCE_FORMAT) {
    const plain = await renderPlainTextPdf(
      { text, orientation: options.orientation, margin: options.margin, title: baseName },
      options.signal
    );
    return { buffer: plain, mimeType: 'application/pdf', filename: `${baseName}.pdf`, size: plain.length };
  }
  // Markdown goes through the escaping renderer: raw HTML and `<...>` text stay literal.
  const html = sourceType === MARKDOWN_SOURCE_FORMAT ? markdownToSafeHtml(text, baseName) : text;
  const { blocks, title: parsedTitle, warnings } = await parseHtmlToPdfBlocks(html, { requireResources: options.requireResources, signal: options.signal });
  const buffer = await renderPdfBlocks(blocks, {
    orientation: options.orientation,
    margin: options.margin,
    title: parsedTitle || baseName,
  });
  return {
    buffer,
    mimeType: 'application/pdf',
    filename: `${baseName}.pdf`,
    size: buffer.length,
    ...(warnings.length > 0 ? { metadata: { warnings } } : {}),
  };
}
