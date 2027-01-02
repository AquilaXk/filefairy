import { ConversionFailedError, type ConversionOptions, type PdfPageAnalysis } from '../types';
import { analyzeDocumentLayout, analyzeDocumentLayoutWithRegions, type DlaBlock, type DlaBoundingBox } from './dla-engine';
import { blankDocument } from './document-model/build';
import { documentToEpub } from './document-model/epub';
import type { Block, DocumentModel, HeadingBlock, ListBlock, ListItem, ParagraphBlock } from './document-model/model';
import { plainTextModel } from './document-model/plain';
import { remainingJobMs } from './job-time';
import { evaluatePageOcrDecisions, recognizeRenderedPdfPages } from './ocr';
import { characterWeightedConfidence } from './ocr-calibration';
import type { OcrLineBlock, OcrResult } from './ocr-pdf-combiner';
import { filterRedoOcrPages } from './ocr-pdf-sandwich';
import { buildBorderlessTableBlock, extractOcrTablesFromResult } from './ocr-ruled-table';
import { pageSelectionOf, type PageSelectionOptions } from './page-range';
import { openPdfForReading } from './pdf-access';
import { readPdfDocument, type ExtractedPdfDocument } from './pdf-text-document';
import { PdfTextGeometryError } from './pdf-text-types';

/**
 * The content of a PDF for the Office, e-book and slide writers: the structure of its text layer, with the pages that
 * have no text layer (scans, fonts without a Unicode mapping) recognized by OCR as the pages are displayed.
 */

const DEFAULT_DENSITY_THRESHOLD = 15;

/** The pages OCR read as non-empty results by page number, sorted ascending. */
function readResultsOf(results: Map<number, OcrResult>): Map<number, OcrResult> {
  return new Map(
    [...results]
      .filter(([, result]) => result.text.trim() !== '')
      .sort(([a], [b]) => a - b)
  );
}

const RTL_CHAR_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const BULLET_PREFIX_RE = /^[•●○▪▫\-\*]\s+/;
const DECIMAL_LIST_PREFIX_RE = /^(\d+)[.)]\s+/;

function textIsRtl(text: string): boolean {
  return RTL_CHAR_RE.test(text);
}

function makeOcrParagraph(text: string): ParagraphBlock {
  return {
    type: 'paragraph',
    runs: [{ text, bold: false, italic: false, monospace: false }],
    rtl: textIsRtl(text),
    align: 'left',
  };
}

function makeOcrHeading(text: string, level: number = 2): HeadingBlock {
  return {
    type: 'heading',
    level,
    runs: [{ text, bold: false, italic: false, monospace: false }],
    rtl: textIsRtl(text),
  };
}

/** Splits a DLA `table` block's items or text into a 2D cell grid when multi-column structure is present. */
export function parseDlaTableGrid(block: DlaBlock): string[][] {
  if (block.items && block.items.length > 0) {
    const valid = block.items.filter((item) => (item.text ?? '').trim() !== '');
    if (valid.length > 0) {
      // Cluster items into visual rows by vertical overlap / median box height.
      const heights = valid.map((item) => Math.max(1, item.height)).sort((a, b) => a - b);
      const medH = heights[heights.length >> 1] || 12;
      const rowTol = Math.max(4, medH * 0.6);
      const sorted = [...valid].sort((a, b) => a.y + a.height / 2 - (b.y + b.height / 2) || a.x - b.x);
      const visualRows: DlaBoundingBox[][] = [];
      const rowCenters: number[] = [];
      for (const item of sorted) {
        const cy = item.y + item.height / 2;
        let match = -1;
        for (let r = visualRows.length - 1; r >= 0; r--) {
          if (Math.abs(cy - rowCenters[r]) <= rowTol) {
            match = r;
            break;
          }
        }
        if (match >= 0) {
          visualRows[match].push(item);
          rowCenters[match] = (rowCenters[match] * (visualRows[match].length - 1) + cy) / visualRows[match].length;
        } else {
          visualRows.push([item]);
          rowCenters.push(cy);
        }
      }
      const gridFromItems = visualRows.map((row) => {
        row.sort((a, b) => a.x - b.x);
        const cells: string[] = [];
        for (const item of row) {
          const raw = (item.text ?? '').trim();
          if (raw.includes('\t')) {
            cells.push(...raw.split(/\t+/).map((c) => c.trim()).filter(Boolean));
          } else if (raw.includes('|')) {
            cells.push(...raw.split('|').map((c) => c.trim()).filter(Boolean));
          } else {
            cells.push(raw);
          }
        }
        return cells;
      });
      const maxCols = Math.max(...gridFromItems.map((r) => r.length), 0);
      if (maxCols >= 2) {
        return gridFromItems.map((row) =>
          row.length < maxCols ? [...row, ...new Array<string>(maxCols - row.length).fill('')] : row
        );
      }
    }
  }
  const lines = block.text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const splitLines = lines.map((line) => {
    if (line.includes('\t')) return line.split(/\t+/).map((c) => c.trim());
    if (line.includes('|')) {
      const trimmed = line.replace(/^\|/, '').replace(/\|$/, '');
      return trimmed.split('|').map((c) => c.trim());
    }
    if (/\s{2,}/.test(line)) return line.split(/\s{2,}/).map((c) => c.trim());
    return [line];
  });
  const maxCols = Math.max(...splitLines.map((r) => r.length), 0);
  if (maxCols < 2) return splitLines;
  return splitLines.map((row) =>
    row.length < maxCols ? [...row, ...new Array<string>(maxCols - row.length).fill('')] : row
  );
}

function lineBlockToDlaBox(lb: OcrLineBlock, fallbackConfidence: number | undefined): DlaBoundingBox {
  const fontSize = lb.rowHeight ?? lb.bbox.height;
  return {
    x: lb.bbox.x,
    y: lb.bbox.y,
    width: lb.bbox.width,
    height: lb.bbox.height,
    text: lb.text,
    confidence: characterWeightedConfidence([lb]) ?? fallbackConfidence,
    ...(fontSize > 0 ? { fontSize } : {}),
  };
}

function medianPageFontSize(lineBlocks: readonly OcrLineBlock[]): number | null {
  const sizes = lineBlocks
    .map((lb) => lb.rowHeight ?? lb.bbox.height)
    .filter((s) => Number.isFinite(s) && s > 0)
    .sort((a, b) => a - b);
  return sizes.length > 0 ? sizes[sizes.length >> 1] : null;
}

function dlaBlockToDocumentBlocks(
  blocks: readonly DlaBlock[],
  nextListId: () => number,
  pageMedianFont: number | null
): Array<{ y: number; block: Block }> {
  const out: Array<{ y: number; block: Block }> = [];
  let pendingList: { y: number; ordered: boolean; items: ListItem[] } | null = null;

  const flushList = (): void => {
    if (!pendingList) return;
    const listBlock: ListBlock = {
      type: 'list',
      id: nextListId(),
      levels: [
        pendingList.ordered
          ? { kind: 'decimal', punctuation: 'dot', glyph: '' }
          : { kind: 'bullet', punctuation: 'dot', glyph: '•' },
      ],
      items: pendingList.items,
    };
    out.push({ y: pendingList.y, block: listBlock });
    pendingList = null;
  };

  for (const b of blocks) {
    const text = b.text.trim();
    if (!text) continue;
    if (b.type === 'list_item') {
      const decMatch = DECIMAL_LIST_PREFIX_RE.exec(text);
      const isOrdered = decMatch !== null;
      const cleanText = decMatch ? text.slice(decMatch[0].length).trim() : text.replace(BULLET_PREFIX_RE, '').trim();
      const value = decMatch ? Math.max(1, Number.parseInt(decMatch[1], 10)) : 1;
      if (pendingList && pendingList.ordered !== isOrdered) flushList();
      if (!pendingList) pendingList = { y: b.bbox.y, ordered: isOrdered, items: [] };
      pendingList.items.push({
        runs: [{ text: cleanText || text, bold: false, italic: false, monospace: false }],
        level: 0,
        rtl: textIsRtl(cleanText || text),
        value,
      });
      continue;
    }
    flushList();
    const firstFont = b.items?.[0]?.fontSize;
    const promotedHeading =
      b.type === 'paragraph' &&
      pageMedianFont !== null &&
      firstFont !== undefined &&
      firstFont >= pageMedianFont * 1.25 &&
      (b.items?.length ?? 1) <= 2 &&
      text.length < 120;
    if (b.type === 'heading' || promotedHeading) {
      out.push({ y: b.bbox.y, block: makeOcrHeading(text, 2) });
    } else if (b.type === 'table') {
      const grid = parseDlaTableGrid(b);
      if (grid.length > 0 && grid[0].length >= 2) {
        const colW = Math.max(1, Math.round(b.bbox.width / grid[0].length));
        out.push({
          y: b.bbox.y,
          block: buildBorderlessTableBlock(grid, new Array<number>(grid[0].length).fill(colW), grid.length >= 2),
        });
      } else {
        out.push({ y: b.bbox.y, block: makeOcrParagraph(text) });
      }
    } else {
      out.push({ y: b.bbox.y, block: makeOcrParagraph(text) });
    }
  }
  flushList();
  return out;
}

/**
 * Builds structured `DocumentModel` blocks (`HeadingBlock`, `ParagraphBlock`, `ListBlock`, `TableBlock`)
 * for a single recognized OCR page, combining ruled & borderless table recovery with DLA layout analysis.
 */
export function buildStructuredOcrPageBlocks(
  ocr: OcrResult,
  nextListId: () => number,
  fallbackSize?: { width?: number; height?: number }
): Block[] {
  const lineBlocks = ocr.lineBlocks ?? [];
  if (lineBlocks.length === 0) {
    return ocr.text.trim() ? plainTextModel(ocr.text).sections[0].blocks : [];
  }

  const tables = extractOcrTablesFromResult(ocr);
  const consumed = new Set<number>(tables.flatMap((t) => t.lineIndices));
  const pageConf = ocr.confidence ?? undefined;
  const nonTableBoxes: DlaBoundingBox[] = [];
  for (let i = 0; i < lineBlocks.length; i++) {
    if (consumed.has(i)) continue;
    if (lineBlocks[i].text.trim() === '') continue;
    nonTableBoxes.push(lineBlockToDlaBox(lineBlocks[i], pageConf));
  }

  const ordered: Array<{ y: number; block: Block }> = [];
  for (const t of tables) {
    ordered.push({ y: t.bbox.y, block: t.tableBlock });
  }

  if (nonTableBoxes.length > 0) {
    const inferredW = Math.max(...nonTableBoxes.map((b) => b.x + b.width), 1);
    const inferredH = Math.max(...nonTableBoxes.map((b) => b.y + b.height), 1);
    const layoutW = ocr.imageWidth ?? fallbackSize?.width ?? inferredW;
    const layoutH = ocr.imageHeight ?? fallbackSize?.height ?? inferredH;
    const layout =
      ocr.layoutRegions && ocr.layoutRegions.length > 0
        ? analyzeDocumentLayoutWithRegions(nonTableBoxes, layoutW, layoutH, ocr.layoutRegions)
        : analyzeDocumentLayout(nonTableBoxes, layoutW, layoutH);
    ordered.push(...dlaBlockToDocumentBlocks(layout.blocks, nextListId, medianPageFontSize(lineBlocks)));
  }

  ordered.sort((a, b) => a.y - b.y);
  return ordered.map((item) => item.block);
}

/**
 * Assembles a multi-page structured `DocumentModel` from recognized OCR pages (and optional
 * plain-text digital pages in mixed PDFs), preserving headings, lists, paragraphs, and ruled or
 * borderless tables per page.
 */
export function buildStructuredOcrDocumentModel(
  pages: ReadonlyArray<{ pageNumber: number; text: string; ocr?: OcrResult; width?: number; height?: number }>
): DocumentModel {
  let listId = 0;
  const nextListId = (): number => ++listId;
  const allBlocks: Block[] = [];
  let pageCount = 0;

  for (const page of pages) {
    const pageBlocks = page.ocr
      ? buildStructuredOcrPageBlocks(page.ocr, nextListId, { width: page.width, height: page.height })
      : plainTextModel(page.text).sections[0].blocks;
    if (pageBlocks.length === 0) continue;
    if (pageCount > 0) allBlocks.push({ type: 'pageBreak' });
    allBlocks.push(...pageBlocks);
    pageCount++;
  }

  const model = blankDocument([{ columns: 1, blocks: allBlocks }]);
  return { ...model, pageCount: Math.max(1, pageCount) };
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
  | {
      kind: 'text';
      pages: { pageNumber: number; text: string }[];
      extracted: ExtractedPdfDocument | null;
      recognizedPages: ReadonlySet<number>;
      /** Full per-page OCR results (lineBlocks, tables, layoutRegions) for structured DOCX/XLSX/EPUB writers. */
      ocrResults?: ReadonlyMap<number, OcrResult>;
    };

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
  const readByOcr = readResultsOf(recognized);
  if (readByOcr.size === 0) {
    if (extracted && hasText) return { kind: 'layout', extracted };
    throw new ConversionFailedError('PDF has no text layer and OCR recognised no text on any page.');
  }
  // Pages read by OCR and pages with their own text are kept in page order along with full OcrResult geometry.
  const pages: { pageNumber: number; text: string }[] = [];
  if (analyses.length > 0) {
    for (const analysis of analyses) {
      const ocrResult = readByOcr.get(analysis.pageNumber);
      if (ocrResult !== undefined) pages.push({ pageNumber: analysis.pageNumber, text: ocrResult.text });
      else if (analysis.text) pages.push({ pageNumber: analysis.pageNumber, text: analysis.text });
    }
  } else {
    for (const [pageNumber, ocrResult] of readByOcr) pages.push({ pageNumber, text: ocrResult.text });
  }
  return { kind: 'text', pages, extracted, recognizedPages: new Set(readByOcr.keys()), ocrResults: readByOcr };
}

/** The document model of a PDF for the Office, e-book and slide writers; see `readPdfContentForOffice` for the failures. */
export async function readPdfForOffice(source: Buffer, options: ConversionOptions, reading: PdfOfficeReading = {}): Promise<DocumentModel> {
  const content = await readPdfContentForOffice(source, options, reading);
  if (content.kind === 'layout') return content.extracted.model;
  if (content.ocrResults && content.ocrResults.size > 0) {
    const sizeByPage = new Map((content.extracted?.pages ?? []).map((p) => [p.pageNumber, { width: p.width, height: p.height }]));
    const structured = buildStructuredOcrDocumentModel(
      content.pages.map((page) => ({
        pageNumber: page.pageNumber,
        text: page.text,
        ocr: content.ocrResults?.get(page.pageNumber),
        width: sizeByPage.get(page.pageNumber)?.width,
        height: sizeByPage.get(page.pageNumber)?.height,
      }))
    );
    if (structured.sections[0].blocks.length > 0) return structured;
  }
  return plainTextModel(content.pages.map((page) => page.text).join('\n\n'));
}

/**
 * An EPUB from a PDF, written from the block model its reader built, as it is for a DOCX: the text never passes through Markdown,
 * whose rules read a row of numbers as nested lists and whose limits are those of a user's document. Only the pages the request selects
 * are read (policy entry 393); the calibre e-book targets are written from this EPUB.
 */
export async function pdfToEpub(source: Buffer, options: ConversionOptions, title: string): Promise<Buffer> {
  return documentToEpub(await readPdfForOffice(source, options, { select: pageSelectionOf(options) }), { title, language: options.language });
}
