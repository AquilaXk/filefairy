import { PDFDocument, rgb } from 'pdf-lib';
import { PdfPostprocessError, UnsupportedOptionError } from '../../types';
import { loadPdfDocument, openPdfForEditing, PDF_LIB_OBJECTS_PER_TICK, type PdfAccess } from '../pdf-access';
import { assertPdfHeader } from '../pdf-text-document';

/**
 * N-up PDF page imposition (`2`, `4`, `6`, or `9` pages per sheet) via `pdf-lib` `embedPage`.
 * Scales each source page proportionally into its grid cell without distortion and optionally
 * draws subtle cell borders.
 */

export type PdfNupCount = 2 | 4 | 6 | 9;
export type PdfNupOrientation = 'auto' | 'portrait' | 'landscape';
export type PdfNupPageSize = 'a4' | 'letter';

export interface PdfNupOptions {
  pagesPerSheet?: PdfNupCount;
  orientation?: PdfNupOrientation;
  pageSize?: PdfNupPageSize;
  margin?: number;
  border?: boolean;
}

const VALID_PAGES_PER_SHEET: ReadonlySet<number> = new Set([2, 4, 6, 9]);
const VALID_ORIENTATIONS: ReadonlySet<string> = new Set(['auto', 'portrait', 'landscape']);
const PAGE_DIMENSIONS_PT: Readonly<Record<PdfNupPageSize, { width: number; height: number }>> = {
  a4: { width: 595.28, height: 841.89 },
  letter: { width: 612, height: 792 },
};
const DEFAULT_MARGIN = 18;
const MAX_MARGIN = 200;
const CELL_GAP_PT = 8;
const BORDER_COLOR = rgb(0.75, 0.78, 0.82);

function validateNupOptions(options: PdfNupOptions) {
  const pagesPerSheet = options.pagesPerSheet ?? 2;
  if (typeof pagesPerSheet !== 'number' || !VALID_PAGES_PER_SHEET.has(pagesPerSheet)) {
    throw new UnsupportedOptionError('Option "pagesPerSheet" must be 2, 4, 6, or 9.');
  }
  const orientation = options.orientation ?? 'auto';
  if (typeof orientation !== 'string' || !VALID_ORIENTATIONS.has(orientation)) {
    throw new UnsupportedOptionError('Option "orientation" must be "auto", "portrait", or "landscape".');
  }
  const pageSize = options.pageSize ?? 'a4';
  if (pageSize !== 'a4' && pageSize !== 'letter') {
    throw new UnsupportedOptionError('Option "pageSize" must be "a4" or "letter".');
  }
  const margin = options.margin ?? DEFAULT_MARGIN;
  if (typeof margin !== 'number' || !Number.isFinite(margin) || margin < 0 || margin > MAX_MARGIN) {
    throw new UnsupportedOptionError(`Option "margin" must be between 0 and ${MAX_MARGIN}.`);
  }
  if (options.border !== undefined && typeof options.border !== 'boolean') {
    throw new UnsupportedOptionError('Option "border" must be a boolean.');
  }
  return {
    pagesPerSheet: pagesPerSheet as PdfNupCount,
    orientation: orientation as PdfNupOrientation,
    pageSize,
    margin,
    border: options.border === true,
  };
}

function resolveGrid(pagesPerSheet: PdfNupCount, orientation: PdfNupOrientation): {
  cols: number;
  rows: number;
  landscape: boolean;
} {
  const landscape =
    orientation === 'landscape' || (orientation === 'auto' && (pagesPerSheet === 2 || pagesPerSheet === 6));
  if (pagesPerSheet === 2) return landscape ? { cols: 2, rows: 1, landscape: true } : { cols: 1, rows: 2, landscape: false };
  if (pagesPerSheet === 4) return { cols: 2, rows: 2, landscape };
  if (pagesPerSheet === 6) return landscape ? { cols: 3, rows: 2, landscape: true } : { cols: 2, rows: 3, landscape: false };
  return { cols: 3, rows: 3, landscape };
}

/** Imposes `pagesPerSheet` source PDF pages onto each output sheet. */
export async function imposeNupPdf(
  pdf: Buffer,
  options: PdfNupOptions = {},
  access: PdfAccess = {}
): Promise<Buffer> {
  access.signal?.throwIfAborted();
  if (!pdf || pdf.length === 0) {
    throw new PdfPostprocessError('PDF buffer is empty.');
  }
  assertPdfHeader(pdf);
  const cfg = validateNupOptions(options);
  const plain = await openPdfForEditing(pdf, 'nup', access);
  access.signal?.throwIfAborted();

  const srcDoc = await loadPdfDocument(plain);
  const srcPages = srcDoc.getPages();
  if (srcPages.length === 0) {
    throw new PdfPostprocessError('PDF has no pages to impose.');
  }

  const { cols, rows, landscape } = resolveGrid(cfg.pagesPerSheet, cfg.orientation);
  const baseDim = PAGE_DIMENSIONS_PT[cfg.pageSize];
  const sheetW = landscape ? baseDim.height : baseDim.width;
  const sheetH = landscape ? baseDim.width : baseDim.height;

  const usableW = sheetW - cfg.margin * 2 - CELL_GAP_PT * (cols - 1);
  const usableH = sheetH - cfg.margin * 2 - CELL_GAP_PT * (rows - 1);
  const cellW = usableW / cols;
  const cellH = usableH / rows;
  if (cellW <= 0 || cellH <= 0) {
    throw new UnsupportedOptionError('Margin leaves no printable area for the requested N-up grid.');
  }

  const outDoc = await PDFDocument.create();
  for (let sheetStart = 0; sheetStart < srcPages.length; sheetStart += cfg.pagesPerSheet) {
    access.signal?.throwIfAborted();
    const sheetSlice = srcPages.slice(sheetStart, sheetStart + cfg.pagesPerSheet);
    const embedded = await outDoc.embedPages(sheetSlice);
    const outPage = outDoc.addPage([sheetW, sheetH]);

    for (let slot = 0; slot < embedded.length; slot += 1) {
      const col = slot % cols;
      const row = Math.floor(slot / cols);
      const cellX = cfg.margin + col * (cellW + CELL_GAP_PT);
      // Row 0 is the top row in visual reading order.
      const cellY = sheetH - cfg.margin - (row + 1) * cellH - row * CELL_GAP_PT;

      const emb = embedded[slot];
      const srcW = Math.max(1, emb.width);
      const srcH = Math.max(1, emb.height);
      const scale = Math.min(cellW / srcW, cellH / srcH);
      const drawW = srcW * scale;
      const drawH = srcH * scale;
      const drawX = cellX + (cellW - drawW) / 2;
      const drawY = cellY + (cellH - drawH) / 2;

      outPage.drawPage(emb, { x: drawX, y: drawY, width: drawW, height: drawH });
      if (cfg.border) {
        outPage.drawRectangle({
          x: cellX,
          y: cellY,
          width: cellW,
          height: cellH,
          borderColor: BORDER_COLOR,
          borderWidth: 0.75,
        });
      }
    }
  }

  access.signal?.throwIfAborted();
  return Buffer.from(await outDoc.save({ objectsPerTick: PDF_LIB_OBJECTS_PER_TICK }));
}
