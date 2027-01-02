import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString, StandardFonts } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import {
  cropPdf,
  flattenPdf,
  getOpensslBinaryPath,
  getQpdfBinaryPath,
  imposeNupPdf,
  linearizePdf,
  repairPdf,
  signPdf,
  stampPdfPageNumbers,
  verifyPdfSignatures,
} from '../src/lib/conversions/pdf-postprocess';
import { POST as postPageNumbers } from '../src/app/api/tools/page-numbers/route';
import { POST as postRepairPdf } from '../src/app/api/tools/repair-pdf/route';
import { POST as postLinearizePdf } from '../src/app/api/tools/linearize-pdf/route';
import { POST as postFlattenPdf } from '../src/app/api/tools/flatten-pdf/route';
import { POST as postVerifySig } from '../src/app/api/tools/verify-pdf-signature/route';
import { POST as postCropPdf } from '../src/app/api/tools/crop-pdf/route';
import { POST as postNupPdf } from '../src/app/api/tools/nup-pdf/route';
import { runWithoutFileConfinement } from './helpers/unconfined-files';

runWithoutFileConfinement();

async function createSamplePdf(pageCount = 3, width = 612, height = 792): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pageCount; i += 1) {
    const page = doc.addPage([width, height]);
    page.drawText(`Sample Body Page ${i}`, { x: 72, y: height - 96, size: 16, font });
  }
  return Buffer.from(await doc.save());
}

function makeToolRequest(pathname: string, file: Buffer, filename: string, options?: Record<string, unknown>): NextRequest {
  const form = new FormData();
  form.append('files', new File([new Uint8Array(file)], filename, { type: 'application/pdf' }));
  if (options !== undefined) {
    form.append('options', JSON.stringify(options));
  }
  return new NextRequest(`https://easyconvert.app${pathname}`, {
    method: 'POST',
    body: form,
  });
}

describe('Batch 4A: 7 Permissive PDF Backend Operations', () => {
  let tmpDir: string;
  let certPem: string;
  let keyPem: string;

  beforeAll(() => {
    const openssl = getOpensslBinaryPath();
    if (!openssl) throw new Error('openssl binary is required for signature verification tests.');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'batch4a-pdf-'));
    const keyPath = path.join(tmpDir, 'signer.key');
    const certPath = path.join(tmpDir, 'signer.crt');
    execFileSync(
      openssl,
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '30',
        '-subj',
        '/CN=Batch4A QA Signer/O=EasyConvert Test',
      ],
      { stdio: 'pipe' }
    );
    keyPem = fs.readFileSync(keyPath, 'utf8');
    certPem = fs.readFileSync(certPath, 'utf8');
  });

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('page-numbers', () => {
    it('stamps formatted page numbers onto selected pages and exposes /api/tools/page-numbers', async () => {
      const pdf = await createSamplePdf(3);
      const numbered = await stampPdfPageNumbers(pdf, {
        position: 'bottom-right',
        format: 'Page {n} of {total}',
        startNumber: 10,
        fontSize: 12,
        margin: 28,
        color: '#1a2b3c',
        pages: '1-2',
      });
      const loaded = await PDFDocument.load(numbered);
      expect(loaded.getPageCount()).toBe(3);

      // Verify stamped bytes via qpdf --qdf uncompressed content inspection
      const qpdf = getQpdfBinaryPath()!;
      const inPath = path.join(tmpDir, 'numbered.pdf');
      const qdfPath = path.join(tmpDir, 'numbered.qdf');
      fs.writeFileSync(inPath, numbered);
      execFileSync(qpdf, ['--qdf', '--object-streams=disable', inPath, qdfPath], { stdio: 'pipe' });
      const qdfText = fs.readFileSync(qdfPath, 'latin1');
      expect(qdfText).toContain('Page 10 of 3');
      expect(qdfText).toContain('Page 11 of 3');
      expect(qdfText).not.toContain('Page 12 of 3');

      const res = await postPageNumbers(
        makeToolRequest('/api/tools/page-numbers', pdf, 'report.pdf', {
          position: 'top-center',
          format: '{n}',
          fontSize: 10,
        })
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/pdf');
      const resBuf = Buffer.from(await res.arrayBuffer());
      expect(resBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    });

    it('rejects invalid options and respects AbortSignal', async () => {
      const pdf = await createSamplePdf(1);
      await expect(stampPdfPageNumbers(pdf, { fontSize: 4 })).rejects.toThrow(/fontSize/i);
      await expect(stampPdfPageNumbers(pdf, { position: 'middle' as 'bottom-center' })).rejects.toThrow(/position/i);
      const ac = new AbortController();
      ac.abort(new Error('cancelled'));
      await expect(stampPdfPageNumbers(pdf, {}, { signal: ac.signal })).rejects.toThrow(/cancelled/);
    });
  });

  describe('repair-pdf', () => {
    it('salvages a PDF with broken xref offsets and preamble noise, and fails closed on non-PDF or unrecoverable corruption', async () => {
      const clean = await createSamplePdf(2);
      // Corrupt xref offsets + prepend noise before %PDF-
      const brokenStr = 'JUNK_PREAMBLE\n' + clean.toString('latin1').replace(/0000000\d{3} 00000 n/g, '0000000000 00000 n');
      const damaged = Buffer.from(brokenStr, 'latin1');

      const repaired = await repairPdf(damaged);
      const doc = await PDFDocument.load(repaired);
      expect(doc.getPageCount()).toBe(2);

      // Verify repaired PDF passes qpdf --check cleanly
      const qpdf = getQpdfBinaryPath()!;
      const repPath = path.join(tmpDir, 'repaired.pdf');
      fs.writeFileSync(repPath, repaired);
      execFileSync(qpdf, ['--check', repPath], { stdio: 'pipe' });

      // Route check
      const res = await postRepairPdf(makeToolRequest('/api/tools/repair-pdf', damaged, 'broken.pdf'));
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString('ascii')).toBe('%PDF-');

      // Adversarial fail-closed checks
      await expect(repairPdf(Buffer.from('not a pdf at all'))).rejects.toThrow(/PDF header/i);
      await expect(repairPdf(Buffer.from('%PDF-1.7\ncompletely garbled unrecoverable bytes'))).rejects.toThrow(/Repairing the PDF failed/i);
    });
  });

  describe('linearize-pdf', () => {
    it('linearizes a PDF for Fast Web View and passes qpdf --show-linearization', async () => {
      const pdf = await createSamplePdf(4);
      const linearized = await linearizePdf(pdf);
      expect(linearized.subarray(0, 4096).toString('latin1')).toContain('/Linearized');

      const qpdf = getQpdfBinaryPath()!;
      const linPath = path.join(tmpDir, 'linearized.pdf');
      fs.writeFileSync(linPath, linearized);
      const linOut = execFileSync(qpdf, ['--show-linearization', linPath], { stdio: 'pipe' }).toString('utf8');
      expect(linOut.toLowerCase()).toContain('linearization');

      const res = await postLinearizePdf(makeToolRequest('/api/tools/linearize-pdf', pdf, 'book.pdf'));
      expect(res.status).toBe(200);
      const resBuf = Buffer.from(await res.arrayBuffer());
      expect(resBuf.subarray(0, 4096).toString('latin1')).toContain('/Linearized');
    });
  });

  describe('flatten-pdf', () => {
    it('flattens AcroForm fields and non-link annotations while preserving /Link annotations', async () => {
      const doc = await PDFDocument.create();
      const page = doc.addPage([400, 400]);
      const form = doc.getForm();
      const tf = form.createTextField('customer_name');
      tf.setText('Jane Doe');
      tf.addToPage(page, { x: 40, y: 300, width: 150, height: 24 });

      // Non-link Stamp annotation with appearance stream
      const apStream = doc.context.flateStream('1 0 0 rg 0 0 80 30 re f', {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [0, 0, 80, 30],
      });
      const apRef = doc.context.register(apStream);
      const stampRef = doc.context.register(
        doc.context.obj({
          Type: 'Annot',
          Subtype: 'Stamp',
          Rect: [40, 200, 120, 230],
          AP: doc.context.obj({ N: apRef }),
        })
      );

      // Link annotation that MUST survive flattening
      const linkRef = doc.context.register(
        doc.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: [40, 100, 200, 120],
          A: doc.context.obj({ S: 'URI', URI: PDFString.of('https://example.com') }),
        })
      );

      const annots = page.node.Annots() as PDFArray;
      annots.push(stampRef);
      annots.push(linkRef);

      const inputBuf = Buffer.from(await doc.save());
      const flattened = await flattenPdf(inputBuf);
      const outDoc = await PDFDocument.load(flattened);
      expect(outDoc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict)).toBeUndefined();

      const outAnnots = outDoc.getPages()[0].node.Annots();
      expect(outAnnots).toBeInstanceOf(PDFArray);
      expect((outAnnots as PDFArray).size()).toBe(1);
      const remaining = (outAnnots as PDFArray).lookup(0, PDFDict);
      expect(remaining.lookup(PDFName.of('Subtype'))?.toString()).toBe('/Link');

      const res = await postFlattenPdf(makeToolRequest('/api/tools/flatten-pdf', inputBuf, 'form.pdf'));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/pdf');
    });
  });

  describe('verify-pdf-signature', () => {
    it('verifies a validly signed PDF, detects single-byte tampering, and fails closed on invalid ByteRange', async () => {
      const basePdf = await createSamplePdf(2);
      const signed = await signPdf(basePdf, {
        certificatePem: certPem,
        privateKeyPem: keyPem,
        reason: 'QA Verification',
        location: 'Seoul',
      });

      // 1. Valid signature verification (library + HTTP route)
      const report = await verifyPdfSignatures(signed);
      expect(report.valid).toBe(true);
      expect(report.signatureCount).toBe(1);
      expect(report.signatures[0]).toMatchObject({
        byteRangeValid: true,
        integrityValid: true,
        subFilter: 'adbe.pkcs7.detached',
        coversWholeDocument: true,
        reason: 'QA Verification',
      });
      expect(report.signatures[0].signer).toContain('Batch4A QA Signer');
      expect(report.signatures[0].issuer).toContain('Batch4A QA Signer');
      expect(report.signatures[0].validFrom).toBeTruthy();
      expect(report.signatures[0].validTo).toBeTruthy();

      const res = await postVerifySig(makeToolRequest('/api/tools/verify-pdf-signature', signed, 'signed.pdf'));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { valid: boolean; signatureCount: number };
      expect(body.valid).toBe(true);
      expect(body.signatureCount).toBe(1);

      // 2. Adversarial: tamper 1 byte inside signed document range -> integrityValid: false
      const tampered = Buffer.from(signed);
      const markerPos = tampered.indexOf('endobj');
      expect(markerPos).toBeGreaterThan(0);
      tampered[markerPos] ^= 0x01;
      const tamperedReport = await verifyPdfSignatures(tampered);
      expect(tamperedReport.valid).toBe(false);
      expect(tamperedReport.signatureCount).toBe(1);
      expect(tamperedReport.signatures[0].byteRangeValid).toBe(true);
      expect(tamperedReport.signatures[0].integrityValid).toBe(false);

      // 3. Adversarial: invalid / out-of-bounds ByteRange -> fail-closed (byteRangeValid: false, integrityValid: false)
      const badRangeStr = signed.toString('latin1').replace(/\/ByteRange\s*\[[^\]]+\]/, '/ByteRange [0 999999999 10 20]');
      const badRangeReport = await verifyPdfSignatures(Buffer.from(badRangeStr, 'latin1'));
      expect(badRangeReport.valid).toBe(false);
      expect(badRangeReport.signatureCount).toBe(1);
      expect(badRangeReport.signatures[0].byteRangeValid).toBe(false);
      expect(badRangeReport.signatures[0].integrityValid).toBe(false);

      // 4. Unsigned PDF -> signatureCount: 0, valid: false
      const unsignedReport = await verifyPdfSignatures(basePdf);
      expect(unsignedReport).toEqual({ valid: false, signatureCount: 0, signatures: [] });

      // 5. Non-PDF rejected fail-closed
      await expect(verifyPdfSignatures(Buffer.from('not a pdf'))).rejects.toThrow();
    });
  });

  describe('crop-pdf', () => {
    it('crops by margins and explicit box, preserves unselected pages, and fails closed on collapsed dimensions', async () => {
      const pdf = await createSamplePdf(2, 600, 800);

      // Margin crop on page 1 only
      const marginCropped = await cropPdf(pdf, { top: 50, right: 40, bottom: 30, left: 20, pages: '1' });
      const doc1 = await PDFDocument.load(marginCropped);
      expect(doc1.getPages()[0].getCropBox()).toEqual({ x: 20, y: 30, width: 540, height: 720 });
      expect(doc1.getPages()[1].getCropBox()).toEqual({ x: 0, y: 0, width: 600, height: 800 });

      // Explicit box crop via API route
      const res = await postCropPdf(
        makeToolRequest('/api/tools/crop-pdf', pdf, 'doc.pdf', { x: 10, y: 20, width: 300, height: 400 })
      );
      expect(res.status).toBe(200);
      const doc2 = await PDFDocument.load(Buffer.from(await res.arrayBuffer()));
      expect(doc2.getPages()[0].getCropBox()).toEqual({ x: 10, y: 20, width: 300, height: 400 });

      // Adversarial fail-closed: margins collapse width <= 0
      await expect(cropPdf(pdf, { left: 300, right: 300 })).rejects.toThrow(/collapses dimensions/i);
      await expect(cropPdf(pdf, { top: 10, x: 0, y: 0, width: 100, height: 100 })).rejects.toThrow(/not both/i);
    });
  });

  describe('nup-pdf', () => {
    it('imposes 2, 4, 6, and 9 pages per sheet with configurable orientation, pageSize, margin, and border', async () => {
      const pdf = await createSamplePdf(5, 612, 792);

      const nup2 = await imposeNupPdf(pdf, { pagesPerSheet: 2, orientation: 'auto', pageSize: 'a4', margin: 16, border: true });
      const doc2 = await PDFDocument.load(nup2);
      expect(doc2.getPageCount()).toBe(3); // ceil(5 / 2)
      expect(doc2.getPages()[0].getWidth()).toBeGreaterThan(doc2.getPages()[0].getHeight()); // landscape auto for 2-up

      const nup4 = await imposeNupPdf(pdf, { pagesPerSheet: 4, orientation: 'portrait', pageSize: 'letter' });
      const doc4 = await PDFDocument.load(nup4);
      expect(doc4.getPageCount()).toBe(2); // ceil(5 / 4)
      expect(doc4.getPages()[0].getWidth()).toBeCloseTo(612, 0);
      expect(doc4.getPages()[0].getHeight()).toBeCloseTo(792, 0);

      const nup6 = await imposeNupPdf(pdf, { pagesPerSheet: 6 });
      expect((await PDFDocument.load(nup6)).getPageCount()).toBe(1);

      const nup9 = await imposeNupPdf(pdf, { pagesPerSheet: 9, border: true });
      expect((await PDFDocument.load(nup9)).getPageCount()).toBe(1);

      const res = await postNupPdf(
        makeToolRequest('/api/tools/nup-pdf', pdf, 'slides.pdf', { pagesPerSheet: 4, border: true })
      );
      expect(res.status).toBe(200);
      expect((await PDFDocument.load(Buffer.from(await res.arrayBuffer()))).getPageCount()).toBe(2);

      // Invalid options fail-closed
      await expect(imposeNupPdf(pdf, { pagesPerSheet: 3 as 2 })).rejects.toThrow(/pagesPerSheet/i);
    });
  });
});
