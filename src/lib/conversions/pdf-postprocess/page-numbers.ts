import { StandardFonts, rgb } from 'pdf-lib';
import { PdfPostprocessError, UnsupportedOptionError } from '../../types';
import { parsePageRanges, validatePageRangeSyntax } from '../page-range';
import { loadPdfDocument, openPdfForEditing, PDF_LIB_OBJECTS_PER_TICK, type PdfAccess } from '../pdf-access';
import { assertPdfHeader } from '../pdf-text-document';
import { parsePdfColor } from './color';

/**
 * Stamps page numbers onto PDF pages via `pdf-lib`.
 * Positions are resolved against each page's CropBox (falling back to MediaBox),
 * respecting margin bounds and full `AbortSignal` cancellation.
 */

export type PdfPageNumberPosition =
  | 'bottom-center'
  | 'bottom-right'
  | 'bottom-left'
  | 'top-center'
  | 'top-right'
  | 'top-left';

export const PDF_PAGE_NUMBER_POSITIONS: ReadonlySet<PdfPageNumberPosition> = new Set([
  'bottom-center',
  'bottom-right',
  'bottom-left',
  'top-center',
  'top-right',
  'top-left',
]);

export interface PdfPageNumberOptions {
  position?: PdfPageNumberPosition;
  format?: string;
  startNumber?: number;
  fontSize?: number;
  margin?: number;
  color?: string;
  pages?: string;
}

const DEFAULT_POSITION: PdfPageNumberPosition = 'bottom-center';
const DEFAULT_FORMAT = '{n} / {total}';
const DEFAULT_START_NUMBER = 1;
const DEFAULT_FONT_SIZE = 11;
const DEFAULT_MARGIN = 24;
const DEFAULT_COLOR = '#333333';
const MIN_FONT_SIZE = 6;
const MAX_FONT_SIZE = 72;
const MIN_MARGIN = 0;
const MAX_MARGIN = 400;
const MAX_FORMAT_CHARS = 128;
const MAX_START_NUMBER = 999_999;
// eslint-disable-next-line no-control-regex -- forbid control chars in stamped PDF text
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isWinAnsiSafe(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0xff) return false;
  }
  return true;
}

function validatePageNumberOptions(options: PdfPageNumberOptions) {
  const position = options.position ?? DEFAULT_POSITION;
  if (typeof position !== 'string' || !PDF_PAGE_NUMBER_POSITIONS.has(position as PdfPageNumberPosition)) {
    throw new UnsupportedOptionError(
      `Option "position" must be one of ${[...PDF_PAGE_NUMBER_POSITIONS].join(', ')}.`
    );
  }
  const format = options.format ?? DEFAULT_FORMAT;
  if (typeof format !== 'string' || format.trim().length === 0 || format.length > MAX_FORMAT_CHARS) {
    throw new UnsupportedOptionError(`Option "format" must be a non-empty string up to ${MAX_FORMAT_CHARS} characters.`);
  }
  if (CONTROL_CHAR_RE.test(format)) {
    throw new UnsupportedOptionError('Option "format" contains disallowed control characters.');
  }
  if (!isWinAnsiSafe(format)) {
    throw new UnsupportedOptionError('Option "format" must use Latin/WinAnsi characters.');
  }
  const startNumber = options.startNumber ?? DEFAULT_START_NUMBER;
  if (
    typeof startNumber !== 'number' ||
    !Number.isInteger(startNumber) ||
    startNumber < -MAX_START_NUMBER ||
    startNumber > MAX_START_NUMBER
  ) {
    throw new UnsupportedOptionError(
      `Option "startNumber" must be an integer between -${MAX_START_NUMBER} and ${MAX_START_NUMBER}.`
    );
  }
  const fontSize = options.fontSize ?? DEFAULT_FONT_SIZE;
  if (typeof fontSize !== 'number' || !Number.isFinite(fontSize) || fontSize < MIN_FONT_SIZE || fontSize > MAX_FONT_SIZE) {
    throw new UnsupportedOptionError(`Option "fontSize" must be between ${MIN_FONT_SIZE} and ${MAX_FONT_SIZE}.`);
  }
  const margin = options.margin ?? DEFAULT_MARGIN;
  if (typeof margin !== 'number' || !Number.isFinite(margin) || margin < MIN_MARGIN || margin > MAX_MARGIN) {
    throw new UnsupportedOptionError(`Option "margin" must be between ${MIN_MARGIN} and ${MAX_MARGIN}.`);
  }
  const color = parsePdfColor(options.color ?? DEFAULT_COLOR, 'color');
  let pages: string | undefined;
  if (options.pages !== undefined && options.pages !== '') {
    if (typeof options.pages !== 'string') {
      throw new UnsupportedOptionError('Option "pages" must be a page range string.');
    }
    validatePageRangeSyntax(options.pages, 'Option "pages"');
    pages = options.pages.trim();
  }
  return { position, format, startNumber, fontSize, margin, color, pages };
}

function resolveStampCoordinates(
  position: PdfPageNumberPosition,
  box: { x: number; y: number; width: number; height: number },
  textWidth: number,
  fontSize: number,
  margin: number
): { x: number; y: number } {
  const isTop = position.startsWith('top-');
  const y = isTop ? box.y + box.height - margin - fontSize : box.y + margin;
  let x: number;
  if (position.endsWith('-left')) {
    x = box.x + margin;
  } else if (position.endsWith('-right')) {
    x = box.x + box.width - margin - textWidth;
  } else {
    x = box.x + (box.width - textWidth) / 2;
  }
  return {
    x: Math.max(box.x, Math.min(box.x + Math.max(0, box.width - textWidth), x)),
    y: Math.max(box.y, Math.min(box.y + Math.max(0, box.height - fontSize), y)),
  };
}

/** Stamps formatted page numbers onto selected (or all) pages of a PDF document. */
export async function stampPdfPageNumbers(
  pdf: Buffer,
  options: PdfPageNumberOptions = {},
  access: PdfAccess = {}
): Promise<Buffer> {
  access.signal?.throwIfAborted();
  if (!pdf || pdf.length === 0) {
    throw new PdfPostprocessError('PDF buffer is empty.');
  }
  assertPdfHeader(pdf);
  const cfg = validatePageNumberOptions(options);
  const plain = await openPdfForEditing(pdf, 'page-numbers', access);
  access.signal?.throwIfAborted();

  const doc = await loadPdfDocument(plain);
  const pages = doc.getPages();
  const totalPages = pages.length;
  if (totalPages === 0) {
    throw new PdfPostprocessError('PDF has no pages to number.');
  }

  const selectedIndices = cfg.pages
    ? new Set(parsePageRanges(cfg.pages, totalPages).map((p) => p - 1))
    : null;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const fill = rgb(cfg.color.r, cfg.color.g, cfg.color.b);

  for (let i = 0; i < totalPages; i += 1) {
    access.signal?.throwIfAborted();
    if (selectedIndices !== null && !selectedIndices.has(i)) continue;
    const page = pages[i];
    const displayNumber = cfg.startNumber + i;
    const label = cfg.format
      .replace(/\{n\}/g, String(displayNumber))
      .replace(/\{total\}/g, String(totalPages));
    const textWidth = font.widthOfTextAtSize(label, cfg.fontSize);
    const box = page.getCropBox() ?? page.getMediaBox();
    const { x, y } = resolveStampCoordinates(cfg.position, box, textWidth, cfg.fontSize, cfg.margin);
    page.drawText(label, { x, y, size: cfg.fontSize, font, color: fill });
  }

  access.signal?.throwIfAborted();
  return Buffer.from(await doc.save({ objectsPerTick: PDF_LIB_OBJECTS_PER_TICK }));
}
