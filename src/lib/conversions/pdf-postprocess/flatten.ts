import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFStream,
  concatTransformationMatrix,
  drawObject,
  popGraphicsState,
  pushGraphicsState,
  type PDFDocument,
  type PDFPage,
} from 'pdf-lib';
import { PdfPostprocessError } from '../../types';
import { loadPdfDocument, openPdfForEditing, PDF_LIB_OBJECTS_PER_TICK, type PdfAccess } from '../pdf-access';
import { assertPdfHeader } from '../pdf-text-document';

/**
 * Flattens interactive AcroForm fields (`pdfDoc.getForm().flatten()`) and non-link page annotations
 * into static PDF page content via `pdf-lib`.
 * Interactive `/Link` annotations are preserved so hyperlinks continue to work; non-link annotations
 * with a normal `/AP /N` form XObject appearance stream are baked onto the page inside isolated
 * graphics state (`q ... Q`) before removal.
 */

function numericQuad(array: PDFArray | undefined): [number, number, number, number] | null {
  if (!array || array.size() < 4) return null;
  const nums: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const item = array.lookup(i);
    if (!(item instanceof PDFNumber)) return null;
    const val = item.asNumber();
    if (!Number.isFinite(val)) return null;
    nums.push(val);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function bakeAnnotationAppearance(page: PDFPage, annotDict: PDFDict, xObjName: string, doc: PDFDocument): void {
  const ap = annotDict.lookupMaybe(PDFName.of('AP'), PDFDict);
  if (!ap) return;
  const normalRaw = ap.get(PDFName.of('N'));
  const normalObj = normalRaw ? doc.context.lookup(normalRaw) : undefined;
  if (!(normalObj instanceof PDFStream)) return;
  const rect = numericQuad(annotDict.lookupMaybe(PDFName.of('Rect'), PDFArray));
  if (!rect) return;
  const minX = Math.min(rect[0], rect[2]);
  const minY = Math.min(rect[1], rect[3]);
  const width = Math.abs(rect[2] - rect[0]);
  const height = Math.abs(rect[3] - rect[1]);
  if (width <= 0 || height <= 0) return;

  if (!normalObj.dict.has(PDFName.of('Type'))) {
    normalObj.dict.set(PDFName.of('Type'), PDFName.of('XObject'));
  }
  if (!normalObj.dict.has(PDFName.of('Subtype'))) {
    normalObj.dict.set(PDFName.of('Subtype'), PDFName.of('Form'));
  }
  const streamRef = normalRaw instanceof PDFRef ? normalRaw : doc.context.register(normalObj);
  const bbox = numericQuad(normalObj.dict.lookupMaybe(PDFName.of('BBox'), PDFArray));
  const bw = bbox ? Math.abs(bbox[2] - bbox[0]) : width;
  const bh = bbox ? Math.abs(bbox[3] - bbox[1]) : height;
  const sx = bw > 0 ? width / bw : 1;
  const sy = bh > 0 ? height / bh : 1;
  const tx = minX - (bbox ? Math.min(bbox[0], bbox[2]) * sx : 0);
  const ty = minY - (bbox ? Math.min(bbox[1], bbox[3]) * sy : 0);

  page.node.setXObject(PDFName.of(xObjName), streamRef);
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(sx, 0, 0, sy, tx, ty),
    drawObject(xObjName),
    popGraphicsState()
  );
}

function flattenAcroFormSafely(doc: PDFDocument): void {
  const acroForm = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  if (!acroForm) return;
  try {
    const form = doc.getForm();
    if (form.getFields().length > 0) {
      try {
        form.flatten({ updateFieldAppearances: true });
      } catch {
        form.flatten({ updateFieldAppearances: false });
      }
    }
  } catch {
    // Some PDFs carry malformed or signature-only AcroForm dictionaries; proceed to strip/flatten widgets below.
  }
  doc.catalog.delete(PDFName.of('AcroForm'));
}

/** Flattens AcroForm fields and non-link annotations across all pages of a PDF document. */
export async function flattenPdf(pdf: Buffer, access: PdfAccess = {}): Promise<Buffer> {
  access.signal?.throwIfAborted();
  if (!pdf || pdf.length === 0) {
    throw new PdfPostprocessError('PDF buffer is empty.');
  }
  assertPdfHeader(pdf);
  const plain = await openPdfForEditing(pdf, 'flatten', access);
  access.signal?.throwIfAborted();

  const doc = await loadPdfDocument(plain);
  flattenAcroFormSafely(doc);

  let bakedCounter = 0;
  for (const page of doc.getPages()) {
    access.signal?.throwIfAborted();
    const annots = page.node.Annots();
    if (!(annots instanceof PDFArray)) continue;
    let pageWrapped = false;
    for (let i = annots.size() - 1; i >= 0; i -= 1) {
      const annot = annots.lookup(i);
      if (!(annot instanceof PDFDict)) {
        annots.remove(i);
        continue;
      }
      const subtype = annot.lookup(PDFName.of('Subtype'));
      if (subtype instanceof PDFName && subtype.asString() === '/Link') {
        continue;
      }
      if (!pageWrapped) {
        page.node.wrapContentStreams(
          doc.context.register(doc.context.stream('q\n')),
          doc.context.register(doc.context.stream('\nQ\n'))
        );
        pageWrapped = true;
      }
      bakedCounter += 1;
      bakeAnnotationAppearance(page, annot, `FlatAnnot${bakedCounter}`, doc);
      annots.remove(i);
    }
    if (annots.size() === 0) {
      page.node.delete(PDFName.of('Annots'));
    }
  }

  access.signal?.throwIfAborted();
  return Buffer.from(await doc.save({ objectsPerTick: PDF_LIB_OBJECTS_PER_TICK }));
}
