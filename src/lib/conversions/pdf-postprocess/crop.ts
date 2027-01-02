import { PdfPostprocessError, UnsupportedOptionError } from '../../types';
import { parsePageRanges, validatePageRangeSyntax } from '../page-range';
import { loadPdfDocument, openPdfForEditing, PDF_LIB_OBJECTS_PER_TICK, type PdfAccess } from '../pdf-access';
import { assertPdfHeader } from '../pdf-text-document';

/**
 * Crops PDF page boxes (`CropBox` and `MediaBox`) via `pdf-lib`.
 * Supports either margins (`top`, `right`, `bottom`, `left`) or an explicit rectangle
 * (`x`, `y`, `width`, `height`), with optional `pages` range selection.
 * Fails closed when any cropped page collapses to non-positive width or height.
 */

export interface PdfCropOptions {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  pages?: string;
}

const MAX_BOX_POINTS = 100_000;

function readNonNegativeMargin(value: unknown, name: string): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_BOX_POINTS) {
    throw new UnsupportedOptionError(`Option "${name}" must be a finite number between 0 and ${MAX_BOX_POINTS}.`);
  }
  return value;
}

function readBoxCoord(value: unknown, name: string, positiveOnly: boolean): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new UnsupportedOptionError(`Option "${name}" must be a finite number.`);
  }
  if (positiveOnly && value <= 0) {
    throw new UnsupportedOptionError(`Option "${name}" must be greater than 0.`);
  }
  if (Math.abs(value) > MAX_BOX_POINTS) {
    throw new UnsupportedOptionError(`Option "${name}" exceeds ${MAX_BOX_POINTS} points.`);
  }
  return value;
}

type ValidatedCropSpec =
  | { mode: 'margins'; top: number; right: number; bottom: number; left: number; pages?: string }
  | { mode: 'box'; x: number; y: number; width: number; height: number; pages?: string };

function validateCropOptions(options: PdfCropOptions): ValidatedCropSpec {
  const hasMargins =
    options.top !== undefined ||
    options.right !== undefined ||
    options.bottom !== undefined ||
    options.left !== undefined;
  const hasBox =
    options.x !== undefined ||
    options.y !== undefined ||
    options.width !== undefined ||
    options.height !== undefined;

  if (hasMargins && hasBox) {
    throw new UnsupportedOptionError('Specify either crop margins (top/right/bottom/left) or an explicit box (x/y/width/height), not both.');
  }
  if (!hasMargins && !hasBox) {
    throw new UnsupportedOptionError('Crop requires either margins (top/right/bottom/left) or an explicit box (x/y/width/height).');
  }

  let pages: string | undefined;
  if (options.pages !== undefined && options.pages !== '') {
    if (typeof options.pages !== 'string') {
      throw new UnsupportedOptionError('Option "pages" must be a page range string.');
    }
    validatePageRangeSyntax(options.pages, 'Option "pages"');
    pages = options.pages.trim();
  }

  if (hasBox) {
    if (options.x === undefined || options.y === undefined || options.width === undefined || options.height === undefined) {
      throw new UnsupportedOptionError('Explicit crop box requires all four coordinates: x, y, width, and height.');
    }
    return {
      mode: 'box',
      x: readBoxCoord(options.x, 'x', false),
      y: readBoxCoord(options.y, 'y', false),
      width: readBoxCoord(options.width, 'width', true),
      height: readBoxCoord(options.height, 'height', true),
      pages,
    };
  }

  return {
    mode: 'margins',
    top: readNonNegativeMargin(options.top, 'top'),
    right: readNonNegativeMargin(options.right, 'right'),
    bottom: readNonNegativeMargin(options.bottom, 'bottom'),
    left: readNonNegativeMargin(options.left, 'left'),
    pages,
  };
}

/** Crops selected (or all) pages of a PDF document by margins or an explicit rectangle. */
export async function cropPdf(
  pdf: Buffer,
  options: PdfCropOptions,
  access: PdfAccess = {}
): Promise<Buffer> {
  access.signal?.throwIfAborted();
  if (!pdf || pdf.length === 0) {
    throw new PdfPostprocessError('PDF buffer is empty.');
  }
  assertPdfHeader(pdf);
  const spec = validateCropOptions(options);
  const plain = await openPdfForEditing(pdf, 'crop', access);
  access.signal?.throwIfAborted();

  const doc = await loadPdfDocument(plain);
  const pages = doc.getPages();
  const totalPages = pages.length;
  if (totalPages === 0) {
    throw new PdfPostprocessError('PDF has no pages to crop.');
  }

  const selectedIndices = spec.pages
    ? new Set(parsePageRanges(spec.pages, totalPages).map((p) => p - 1))
    : null;

  for (let i = 0; i < totalPages; i += 1) {
    access.signal?.throwIfAborted();
    if (selectedIndices !== null && !selectedIndices.has(i)) continue;
    const page = pages[i];
    const base = page.getCropBox() ?? page.getMediaBox();
    let newX: number;
    let newY: number;
    let newW: number;
    let newH: number;
    if (spec.mode === 'margins') {
      newX = base.x + spec.left;
      newY = base.y + spec.bottom;
      newW = base.width - spec.left - spec.right;
      newH = base.height - spec.top - spec.bottom;
    } else {
      newX = spec.x;
      newY = spec.y;
      newW = spec.width;
      newH = spec.height;
    }
    if (!Number.isFinite(newW) || !Number.isFinite(newH) || newW <= 0 || newH <= 0) {
      throw new UnsupportedOptionError(
        `Crop on page ${i + 1} collapses dimensions to ${Math.round(newW)}x${Math.round(newH)} pt (must be > 0).`
      );
    }
    page.setCropBox(newX, newY, newW, newH);
    page.setMediaBox(newX, newY, newW, newH);
  }

  access.signal?.throwIfAborted();
  return Buffer.from(await doc.save({ objectsPerTick: PDF_LIB_OBJECTS_PER_TICK }));
}
