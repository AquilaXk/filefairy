import {
  PDFDocument,
  concatTransformationMatrix,
  degrees,
  drawObject,
  popGraphicsState,
  pushGraphicsState,
  type PDFRef,
} from 'pdf-lib';
import type { ConversionOptions } from '../types';
import { type OcrResult, embeddedImageColorFlags, injectInvisibleTextLayer, injectRenderedPageTextLayer } from './ocr-pdf-combiner';
import { resolveImageDpi } from './ocr-dpi';
import { levelPageToText } from './ocr-output-deskew';
import { inspectPageTextRenderModes, stripPageInvisibleOcrText } from './ocr-strip-invisible-text';
import { normaliseLeafPageCatalog } from './pdf-page-geometry';
import { loadPdfLibDocument } from './pdf-lib-load';
import { hasPngSignature, planPngPassthrough } from './pdf-image-passthrough';
import { embedImagePlan } from './pdf-image-xobject';
import { refineBitonalPlanWithJbig2 } from './jbig2-encode';
import { resolvePdfAConformance } from './pdf-export-options';
import { applyPdfADirectEnvelope, directPdfAConformanceForOcr } from './pdfa-direct-envelope';

const POINTS_PER_INCH = 72;

export interface SandwichPdfOptions {
  ocrMode?: string;
  /** Level each page whose text layer is skewed (`ocrDeskew`); see ocr-output-deskew.ts. */
  ocrDeskew?: boolean;
  /** Apply detected quarter-turn orientation delta (`90`/`180`/`270`) to page `/Rotate` (clean-room parity with `ocrmypdf --rotate-pages`). */
  ocrDetectOrientation?: boolean;
}

export interface SandwichImagePageInput {
  image: Buffer;
  ocrResult?: OcrResult;
  /** Explicit DPI override when the source image header lacks print density. */
  dpi?: number;
}

/**
 * Inspects `candidatePages` in `pdfBuffer` before running OCR in `redo` mode: pages that carry
 * visible digital text (`0..2 Tr`) and zero prior invisible OCR text blocks (`3 Tr`) are skipped
 * upfront so purely digital pages never incur wasted OCR (`ocrmypdf --redo-ocr` behavior).
 */
export async function filterRedoOcrPages(
  pdfBuffer: Buffer,
  candidatePages: readonly number[]
): Promise<number[]> {
  if (candidatePages.length === 0) return [];
  const doc = await loadPdfLibDocument(pdfBuffer);
  const numPages = doc.getPageCount();
  const kept: number[] = [];
  for (const pageNum of candidatePages) {
    if (pageNum < 1 || pageNum > numPages) continue;
    const { visibleTextBlocks, invisibleTextBlocks } = inspectPageTextRenderModes(doc.getPage(pageNum - 1));
    if (visibleTextBlocks > 0 && invisibleTextBlocks === 0) {
      continue;
    }
    kept.push(pageNum);
  }
  return kept;
}

function looksLikeJpegBytes(buf: Buffer): boolean {
  return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

/**
 * Generates a multi-page Lossless Sandwich PDF from an ordered sequence of scanned page images
 * and their optional OCR results, embedding each image at full fidelity and layering invisible
 * searchable text on pages where text was recognized.
 */
export async function createLosslessSandwichPdfFromImages(
  pages: readonly SandwichImagePageInput[],
  options: ConversionOptions = {},
  title = 'Searchable Document'
): Promise<Buffer> {
  const directConformance = directPdfAConformanceForOcr(options);
  const allowJbig2 = resolvePdfAConformance(options) !== 'pdfa-1b';
  const doc = await PDFDocument.create({ updateMetadata: directConformance === null });
  doc.setTitle(title);
  doc.setCreator('FileFairy Lossless Sandwich PDF Engine');

  let hasTransparency = false;
  let hasUnprofiledCmyk = false;

  for (const entry of pages) {
    const imageBytes = entry.image;
    let imageRef: PDFRef;
    let imgWidth: number;
    let imgHeight: number;
    const rawPlan = hasPngSignature(imageBytes) ? planPngPassthrough(imageBytes) : null;
    const pngPlan = await refineBitonalPlanWithJbig2(rawPlan, { allowJbig2, signal: options.signal });
    if (pngPlan !== null) {
      imageRef = embedImagePlan(doc, pngPlan);
      imgWidth = pngPlan.width;
      imgHeight = pngPlan.height;
    } else {
      const embedBytes =
        imageBytes.byteOffset === 0 && imageBytes.byteLength === imageBytes.buffer.byteLength
          ? imageBytes
          : Uint8Array.from(imageBytes);
      const embedded = looksLikeJpegBytes(imageBytes) ? await doc.embedJpg(embedBytes) : await doc.embedPng(embedBytes);
      if (directConformance !== null) {
        await embedded.embed();
        const flags = embeddedImageColorFlags(doc, embedded.ref);
        if (flags.hasTransparency) hasTransparency = true;
        if (flags.hasUnprofiledCmyk) hasUnprofiledCmyk = true;
      }
      imageRef = embedded.ref;
      imgWidth = embedded.width;
      imgHeight = embedded.height;
    }

    const dpi = entry.dpi ?? (entry.ocrResult?.imageDpi ?? resolveImageDpi(imageBytes)).dpi;
    const pointsPerPixel = POINTS_PER_INCH / dpi;
    const pageWidth = imgWidth * pointsPerPixel;
    const pageHeight = imgHeight * pointsPerPixel;

    const page = doc.addPage([pageWidth, pageHeight]);
    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(pageWidth, 0, 0, pageHeight, 0, 0),
      drawObject(page.node.newXObject('Image', imageRef)),
      popGraphicsState()
    );

    if (entry.ocrResult && (entry.ocrResult.text.trim() !== '' || (entry.ocrResult.lineBlocks?.length ?? 0) > 0)) {
      const scaleX = pageWidth / (entry.ocrResult.imageWidth || imgWidth);
      const scaleY = pageHeight / (entry.ocrResult.imageHeight || imgHeight);
      const placed = injectInvisibleTextLayer(page, entry.ocrResult, scaleX, scaleY);
      if (options.ocrDeskew !== false) levelPageToText(page, placed);
      const appliedRotation = entry.ocrResult.orientation?.rotationApplied;
      if (
        options.ocrDetectOrientation === true &&
        (appliedRotation === 90 || appliedRotation === 180 || appliedRotation === 270)
      ) {
        page.setRotation(degrees(appliedRotation));
      }
    }
  }

  if (directConformance !== null && !hasUnprofiledCmyk) {
    applyPdfADirectEnvelope(doc, {
      conformance: directConformance,
      title,
      creator: 'FileFairy Lossless Sandwich PDF Engine',
      hasTransparency,
    });
    return Buffer.from(await doc.save({ useObjectStreams: false }));
  }

  return Buffer.from(await doc.save());
}

/**
 * Generates an authentic Lossless Sandwich PDF directly from an existing PDF document.
 * Preserves 100% of the original PDF's metadata, objects, vector artwork, annotations,
 * and compression streams while non-destructively injecting transparent text layers.
 * When `options.ocrMode === 'redo'`, any prior `3 Tr` invisible OCR text blocks on rebuilt
 * pages are stripped first so `redo` replaces rather than stacks duplicate OCR text layers,
 * and pages carrying visible (`0..2 Tr`) vector text with no prior invisible OCR layer
 * keep their vector text without a duplicate sandwich layer (`ocrmypdf --redo-ocr`).
 * Default and `force` passes leave existing content streams untouched (`ECToUnicodeFont1`...).
 * It lives apart from `ocr-pdf-combiner.ts`, which the browser OCR bundle reaches and which therefore cannot import the
 * Node-only check that `loadPdfLibDocument` runs before pdf-lib reads the file.
 * @throws DecompressionLimitError (413) and the other errors of `assertPdfLibParseWithinLimits`.
 */
export async function createLosslessSandwichPdfFromPdf(
  originalPdfBuffer: Buffer,
  pageOcrResults: Map<number, OcrResult>,
  options: SandwichPdfOptions = {}
): Promise<Buffer> {
  const doc = await loadPdfLibDocument(originalPdfBuffer);
  normaliseLeafPageCatalog(doc);
  const isRedo = options.ocrMode === 'redo';
  const numPages = doc.getPageCount();
  for (let i = 0; i < numPages; i++) {
    const pageNum = i + 1;
    const ocrResult = pageOcrResults.get(pageNum);
    if (!ocrResult) continue;

    const page = doc.getPage(i);
    if (isRedo) {
      const { strippedInvisibleBlocks, visibleTextBlocks } = stripPageInvisibleOcrText(page);
      if (visibleTextBlocks > 0 && strippedInvisibleBlocks === 0) {
        continue;
      }
    }
    const applyDetectedPageRotation = (): void => {
      const appliedRotation = ocrResult.orientation?.rotationApplied;
      if (
        options.ocrDetectOrientation === true &&
        (appliedRotation === 90 || appliedRotation === 180 || appliedRotation === 270)
      ) {
        const currentRotation = page.getRotation().angle;
        const nextRotation = (((currentRotation + appliedRotation) % 360) + 360) % 360;
        page.setRotation(degrees(nextRotation));
      }
    };
    if (ocrResult.pageRender) {
      const placed = injectRenderedPageTextLayer(page, ocrResult, ocrResult.pageRender);
      if (options.ocrDeskew === true) levelPageToText(page, placed);
      applyDetectedPageRotation();
      continue;
    }
    const { width: pageWidth, height: pageHeight } = page.getSize();

    const imgWidth = ocrResult.imageWidth || pageWidth;
    const imgHeight = ocrResult.imageHeight || pageHeight;

    const scaleX = pageWidth / imgWidth;
    const scaleY = pageHeight / imgHeight;

    const placed = injectInvisibleTextLayer(page, ocrResult, scaleX, scaleY);
    if (options.ocrDeskew === true) levelPageToText(page, placed);
    applyDetectedPageRotation();
  }

  const pdfBytes = await doc.save();
  return Buffer.from(pdfBytes);
}
