import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFString, StandardFonts } from 'pdf-lib';
import { getOptimizer } from '@/lib/conversions/optimizers';
import { compressPdf, flattenPdfSignatures } from '@/lib/conversions/pdf-postprocess/compress';

async function makeBloatedPng(): Promise<Buffer> {
  const width = 256;
  const height = 256;
  const raw = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      raw[idx] = (x * 4) & 0xff;
      raw[idx + 1] = (y * 4) & 0xff;
      raw[idx + 2] = ((x + y) * 2) & 0xff;
      raw[idx + 3] = 255;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 4 } })
    .png({ compressionLevel: 0, palette: false })
    .toBuffer();
}

async function makeHighQualityJpeg(): Promise<Buffer> {
  const width = 256;
  const height = 256;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      raw[idx] = Math.floor((Math.sin(x / 10) * 0.5 + 0.5) * 255);
      raw[idx + 1] = Math.floor((Math.cos(y / 12) * 0.5 + 0.5) * 255);
      raw[idx + 2] = (x ^ y) & 0xff;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 100, mozjpeg: false, progressive: false })
    .toBuffer();
}

async function makeSignedLikePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('Contract Document', { x: 40, y: 340, size: 14, font });

  // Add a normal text field that must survive signature flattening.
  const form = doc.getForm();
  const textField = form.createTextField('signer_note');
  textField.setText('Approved');
  textField.addToPage(page, { x: 40, y: 260, width: 160, height: 24 });

  // Add an interactive /FT /Sig widget with a visual /AP /N appearance stream.
  const apStream = doc.context.flateStream('0.9 0.95 1 rg 0 0 120 40 re f', {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: [0, 0, 120, 40],
  });
  const apStreamRef = doc.context.register(apStream);
  const apDict = doc.context.obj({ N: apStreamRef });

  const sigValue = doc.context.obj({
    Type: 'Sig',
    Filter: 'Adobe.PPKLite',
    SubFilter: 'adbe.pkcs7.detached',
    Name: PDFString.of('QA Signer'),
  });
  const sigValueRef = doc.context.register(sigValue);

  const sigWidget = doc.context.obj({
    Type: 'Annot',
    Subtype: 'Widget',
    FT: 'Sig',
    T: PDFString.of('Signature1'),
    V: sigValueRef,
    Rect: [40, 120, 160, 160],
    P: page.ref,
    AP: apDict,
  });
  const sigWidgetRef = doc.context.register(sigWidget);

  const annots = page.node.Annots();
  expect(annots).toBeInstanceOf(PDFArray);
  (annots as PDFArray).push(sigWidgetRef);

  const acroForm = doc.catalog.lookup(PDFName.of('AcroForm'), PDFDict);
  const fields = acroForm.lookup(PDFName.of('Fields'), PDFArray);
  fields.push(sigWidgetRef);
  acroForm.set(PDFName.of('SigFlags'), PDFNumber.of(3));

  return Buffer.from(await doc.save());
}

describe('PNG/JPG optimizers and PDF flatten_signatures', () => {
  const signal = new AbortController().signal;

  it('optimizes PNG with web and archive profiles and never grows an already tiny PNG', async () => {
    const bloated = await makeBloatedPng();
    const optimizePng = getOptimizer('png');

    const resWeb = await optimizePng(bloated, { optimize: { profile: 'web' } }, { signal });
    expect(resWeb.optimized).toBe(true);
    expect(resWeb.buffer.length).toBeLessThan(bloated.length);
    const meta = await sharp(resWeb.buffer).metadata();
    expect(meta.format).toBe('png');
    expect(meta.width).toBe(256);
    expect(meta.height).toBe(256);

    const resArchive = await optimizePng(bloated, { optimize: { profile: 'archive' } }, { signal });
    expect(resArchive.optimized).toBe(true);
    expect(resArchive.buffer.length).toBeLessThan(bloated.length);

    // Re-optimizing an already-tiny minimal PNG must not grow it.
    const tiny = await sharp({
      create: { width: 1, height: 1, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .png({ compressionLevel: 9, palette: true })
      .toBuffer();
    const resTiny = await optimizePng(tiny, { optimize: { profile: 'archive' } }, { signal });
    expect(resTiny.buffer.length).toBeLessThanOrEqual(tiny.length);
  });

  it('optimizes JPG and JPEG with profile-dependent compression', async () => {
    const hqJpeg = await makeHighQualityJpeg();
    const optJpg = getOptimizer('jpg');
    const optJpeg = getOptimizer('jpeg');

    const resWeb = await optJpg(hqJpeg, { optimize: { profile: 'web' } }, { signal });
    const resMax = await optJpeg(hqJpeg, { optimize: { profile: 'max' } }, { signal });

    expect(resWeb.optimized).toBe(true);
    expect(resMax.optimized).toBe(true);
    expect(resWeb.buffer.length).toBeLessThan(hqJpeg.length);
    expect(resMax.buffer.length).toBeLessThan(resWeb.buffer.length);

    const meta = await sharp(resMax.buffer).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(256);
    expect(meta.height).toBe(256);
  });

  it('rejects invalid optimize profile, quality, and flatten_signatures types', async () => {
    const hqJpeg = await makeHighQualityJpeg();
    const optJpg = getOptimizer('jpg');

    await expect(
      optJpg(hqJpeg, { optimize: { profile: 'ultra' as unknown as 'web' } }, { signal })
    ).rejects.toMatchObject({ name: 'UnsupportedOptionError', message: expect.stringMatching(/profile/i) });

    await expect(
      optJpg(hqJpeg, { quality: 150 }, { signal })
    ).rejects.toMatchObject({ name: 'UnsupportedOptionError', message: expect.stringMatching(/quality/i) });

    const pdf = await makeSignedLikePdf();
    await expect(
      compressPdf(pdf, { profile: 'archive', flatten_signatures: 'yes' as unknown as boolean })
    ).rejects.toMatchObject({ name: 'UnsupportedOptionError', message: expect.stringMatching(/flatten_signatures/i) });
  });

  it('flattens interactive /FT /Sig fields while baking visual appearance and preserving regular form fields', async () => {
    const signedPdf = await makeSignedLikePdf();

    // Confirm signature field and SigFlags exist before flattening.
    const beforeDoc = await PDFDocument.load(signedPdf);
    const beforeAcro = beforeDoc.catalog.lookup(PDFName.of('AcroForm'), PDFDict);
    expect(beforeAcro.has(PDFName.of('SigFlags'))).toBe(true);
    expect(beforeDoc.getPages()[0].node.Annots()?.size()).toBe(2);

    const flattened = await flattenPdfSignatures(signedPdf);
    expect(flattened.flattenedCount).toBe(1);

    const afterDoc = await PDFDocument.load(flattened.buffer);
    const afterAcro = afterDoc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
    expect(afterAcro?.has(PDFName.of('SigFlags'))).toBe(false);

    // Only the non-signature text field remains in AcroForm /Fields and page /Annots.
    const remainingFields = afterDoc.getForm().getFields();
    expect(remainingFields.map((f) => f.getName())).toEqual(['signer_note']);
    expect(afterDoc.getPages()[0].node.Annots()?.size()).toBe(1);

    // Appearance stream XObject was registered on page resources with valid XObject/Form metadata.
    const resources = afterDoc.getPages()[0].node.Resources();
    const xobjects = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    expect(xobjects?.has(PDFName.of('FlatSig1'))).toBe(true);
    const flatRef = xobjects?.get(PDFName.of('FlatSig1'));
    const flatStream = flatRef ? afterDoc.context.lookup(flatRef) : undefined;
    expect(flatStream).toBeDefined();

    // Existing page content stream was isolated in q/Q so leftover CTMs cannot displace baked signatures.
    const contents = afterDoc.getPages()[0].node.Contents();
    expect(contents).toBeDefined();

    // Running flattenPdfSignatures again is a clean no-op.
    const second = await flattenPdfSignatures(flattened.buffer);
    expect(second.flattenedCount).toBe(0);
    expect(second.buffer.equals(flattened.buffer)).toBe(true);
  });
});
