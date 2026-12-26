import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFString, StandardFonts, rgb } from 'pdf-lib';
import sharp from 'sharp';
import { protectPdf, redactPdf, validatePdfRedactOptions } from '../src/lib/conversions/pdf-postprocess';
import { findPatternMatchesInText, MAX_REDACT_PAGE_SCAN_CHARS } from '../src/lib/conversions/pdf-postprocess/redact-patterns';
import { PdfPostprocessError, UnsupportedOptionError } from '../src/lib/types';

function extractTextWithPdftotext(workDir: string, name: string, pdf: Buffer): string {
  const filePath = path.join(workDir, name);
  fs.writeFileSync(filePath, pdf);
  return execFileSync('pdftotext', [filePath, '-'], { encoding: 'utf8' });
}

function decompressPdfWithQpdf(workDir: string, name: string, pdf: Buffer): string {
  const inPath = path.join(workDir, name);
  const outPath = path.join(workDir, `qdf-${name}`);
  fs.writeFileSync(inPath, pdf);
  execFileSync('qpdf', ['--qdf', '--object-streams=disable', inPath, outPath], { stdio: 'pipe' });
  // qpdf writes a random trailer /ID; its hex digits can contain short numeric PII tokens but are not document content.
  return fs.readFileSync(outPath, 'latin1').replace(/^ {2}\/ID \[<[0-9a-fA-F]+><[0-9a-fA-F]+>\]\n/m, '');
}

function verifyQpdfCheck(workDir: string, name: string, pdf: Buffer): void {
  const filePath = path.join(workDir, name);
  fs.writeFileSync(filePath, pdf);
  execFileSync('qpdf', ['--check', filePath], { stdio: 'pipe' });
}

function readPdfInfo(workDir: string, name: string, pdf: Buffer): string {
  const filePath = path.join(workDir, name);
  fs.writeFileSync(filePath, pdf);
  return execFileSync('pdfinfo', [filePath], { encoding: 'utf8' });
}

async function createPiiAndTextPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle('Confidential Financial Record');
  doc.setAuthor('Secret Author');
  doc.setKeywords(['TOP-SECRET-KEYWORD']);
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const page1 = doc.addPage([612, 792]);
  // Same-line mixed content: keep "Employee:" and "department" while redacting the secret PII tokens between them
  page1.drawText('Employee: alice.secret@example.com works in Engineering', { x: 50, y: 720, size: 12, font, color: rgb(0, 0, 0) });
  page1.drawText('Contact phone +1 415 555 0199 extension 42', { x: 50, y: 690, size: 12, font, color: rgb(0, 0, 0) });
  page1.drawText('Card 4111 1111 1111 1111 verified, invalid 5222 2222 2222 2223 kept', { x: 50, y: 660, size: 12, font, color: rgb(0, 0, 0) });
  page1.drawText('SSN 123-45-6789 and RRN 900101-1234567 plus bad-date 901332-1234567', { x: 50, y: 630, size: 12, font, color: rgb(0, 0, 0) });
  page1.drawText('IBAN DE89 3704 0044 0532 0130 00 vs invalid DE99 3704 0044 0532 0130 01', { x: 50, y: 600, size: 12, font, color: rgb(0, 0, 0) });
  page1.drawText('Server 192.168.10.25 and url https://user:pwtoken@internal.example.org/hook', { x: 50, y: 570, size: 12, font, color: rgb(0, 0, 0) });
  page1.drawText('Public summary remains readable below.', { x: 50, y: 520, size: 12, font, color: rgb(0, 0, 0) });

  const page2 = doc.addPage([612, 792]);
  page2.drawText('Project Apollo secret codename: OMEGA-BLACK-VAULT', { x: 50, y: 700, size: 12, font, color: rgb(0, 0, 0) });
  page2.drawText('Unrelated archive note stays intact.', { x: 50, y: 660, size: 12, font, color: rgb(0, 0, 0) });

  return Buffer.from(await doc.save({ useObjectStreams: true }));
}

async function createImageBackedPdf(): Promise<Buffer> {
  // Tiny 200x40 opaque white PNG painted onto the page behind text coordinates
  const png = await sharp({
    create: { width: 200, height: 40, channels: 3, background: { r: 240, g: 240, b: 255 } },
  }).png().toBuffer();

  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const img = await doc.embedPng(png);
  const page = doc.addPage([612, 792]);
  page.drawImage(img, { x: 50, y: 690, width: 200, height: 40 });
  page.drawText('IMAGE_SECRET_TOKEN', { x: 60, y: 705, size: 12, font, color: rgb(0, 0, 0) });
  page.drawText('AFTER_IMAGE_VISIBLE', { x: 50, y: 600, size: 12, font, color: rgb(0, 0, 0) });
  return Buffer.from(await doc.save());
}

describe('pdf.redact permanent destruction engine', () => {
  let workDir: string;
  let samplePdf: Buffer;
  let imagePdf: Buffer;

  beforeAll(async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-pdf-redact-test-'));
    samplePdf = await createPiiAndTextPdf();
    imagePdf = await createImageBackedPdf();
  });

  afterAll(() => {
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('permanently excises matching pattern words in stream mode while keeping surrounding words on the same line selectable', async () => {
    const redacted = await redactPdf(samplePdf, {
      patterns: ['OMEGA-BLACK-VAULT', 'alice.secret@example.com'],
      mode: 'stream',
      color: '#111827',
    });

    verifyQpdfCheck(workDir, 'redact-stream.pdf', redacted);
    const extracted = extractTextWithPdftotext(workDir, 'redact-stream.pdf', redacted);
    expect(extracted.includes('OMEGA-BLACK-VAULT')).toBe(false);
    expect(extracted.includes('alice.secret@example.com')).toBe(false);
    // Surrounding same-line text remains selectable
    expect(extracted).toMatch(/Employee:\s+works in Engineering/);
    expect(extracted.includes('Public summary remains readable below.')).toBe(true);
    expect(extracted.includes('Unrelated archive note stays intact.')).toBe(true);

    // Decompressed PDF byte stream (qpdf --qdf) must contain ZERO trace of the redacted tokens
    const qdfText = decompressPdfWithQpdf(workDir, 'redact-stream.pdf', redacted);
    expect(qdfText.includes('OMEGA-BLACK-VAULT')).toBe(false);
    expect(qdfText.includes('alice.secret@example.com')).toBe(false);
  });

  it('detects and permanently destroys all pii preset categories while preserving non-matching invalid lookalikes', async () => {
    const redacted = await redactPdf(samplePdf, {
      preset: 'pii',
      mode: 'stream',
    });

    const extracted = extractTextWithPdftotext(workDir, 'redact-pii.pdf', redacted);
    const qdfText = decompressPdfWithQpdf(workDir, 'redact-pii.pdf', redacted);

    // Valid PII must be wiped from BOTH extracted text and raw decompressed object streams
    for (const secret of [
      'alice.secret@example.com',
      '415',
      '0199',
      '4111',
      '123-45-6789',
      '900101-1234567',
      'DE89',
      '0130 00',
    ]) {
      expect(extracted).not.toContain(secret);
      expect(qdfText).not.toContain(secret);
    }

    // Invalid Luhn / bad KR RRN date / bad IBAN mod-97 / strict-only URL stay preserved in pii preset
    expect(extracted).toContain('5222 2222 2222 2223');
    expect(extracted).toContain('901332-1234567');
    expect(extracted).toContain('DE99 3704 0044 0532 0130 01');
    expect(extracted).toContain('192.168.10.25');
    expect(extracted).toContain('pwtoken');
  });

  it('redacts strict preset targets (IPv4 + credential/query URL) and strips document metadata by default', async () => {
    const redacted = await redactPdf(samplePdf, {
      preset: 'strict',
      mode: 'stream',
    });

    const extracted = extractTextWithPdftotext(workDir, 'redact-strict.pdf', redacted);
    const qdfText = decompressPdfWithQpdf(workDir, 'redact-strict.pdf', redacted);
    expect(extracted.includes('192.168.10.25')).toBe(false);
    expect(extracted.includes('pwtoken')).toBe(false);
    expect(qdfText.includes('192.168.10.25')).toBe(false);
    expect(qdfText.includes('pwtoken')).toBe(false);

    // Document /Info metadata was stripped cleanly
    const info = readPdfInfo(workDir, 'redact-strict.pdf', redacted);
    expect(info.includes('Confidential Financial Record')).toBe(false);
    expect(info.includes('Secret Author')).toBe(false);
    expect(qdfText.includes('TOP-SECRET-KEYWORD')).toBe(false);
  });

  it('handles explicit coordinate regions and optional overlayText cleanly', async () => {
    const redacted = await redactPdf(samplePdf, {
      regions: [{ page: 2, x: 200, y: 690, width: 220, height: 30 }],
      overlayText: '[REDACTED]',
      mode: 'stream',
    });

    const extracted = extractTextWithPdftotext(workDir, 'redact-region.pdf', redacted);
    const qdfText = decompressPdfWithQpdf(workDir, 'redact-region.pdf', redacted);
    expect(extracted.includes('OMEGA-BLACK-VAULT')).toBe(false);
    expect(qdfText.includes('OMEGA-BLACK-VAULT')).toBe(false);
    expect(extracted.includes('[REDACTED]')).toBe(true);
    expect(extracted.includes('Unrelated archive note stays intact.')).toBe(true);
  });

  it('escalates intersecting raster images to rasterize in auto mode and fails closed in stream mode', async () => {
    await expect(
      redactPdf(imagePdf, {
        regions: [{ page: 1, x: 50, y: 690, width: 200, height: 40 }],
        mode: 'stream',
      })
    ).rejects.toThrow(PdfPostprocessError);

    const autoRedacted = await redactPdf(imagePdf, {
      regions: [{ page: 1, x: 50, y: 690, width: 200, height: 40 }],
      mode: 'auto',
      dpi: 150,
    });
    verifyQpdfCheck(workDir, 'redact-auto-image.pdf', autoRedacted);
    const extracted = extractTextWithPdftotext(workDir, 'redact-auto-image.pdf', autoRedacted);
    const qdfText = decompressPdfWithQpdf(workDir, 'redact-auto-image.pdf', autoRedacted);
    expect(extracted).not.toContain('IMAGE_SECRET_TOKEN');
    expect(extracted).not.toContain('AFTER_IMAGE_VISIBLE'); // page 1 escalated cleanly to full-page rasterization
    expect(qdfText).not.toContain('IMAGE_SECRET_TOKEN');

    // Verify rendered raster pixel inside redacted region { x: 50, y: 690, width: 200, height: 40 } is opaque black
    const rasterCheckPrefix = path.join(workDir, 'verify-auto-img');
    execFileSync('pdftoppm', ['-r', '72', '-f', '1', '-l', '1', '-png', '-singlefile', path.join(workDir, 'redact-auto-image.pdf'), rasterCheckPrefix], { stdio: 'pipe' });
    const renderedPng = await sharp(`${rasterCheckPrefix}.png`).raw().toBuffer({ resolveWithObject: true });
    // Center of box (x=150, y=710 in PDF bottom-up coords -> top-down y = 792 - 710 = 82)
    const sampleIdx = (82 * renderedPng.info.width + 150) * renderedPng.info.channels;
    expect(renderedPng.data[sampleIdx]).toBeLessThan(15);
    expect(renderedPng.data[sampleIdx + 1]).toBeLessThan(15);
    expect(renderedPng.data[sampleIdx + 2]).toBeLessThan(15);
  });

  it('escalates intersecting Form XObjects cleanly in auto mode and fails closed in stream mode', async () => {
    const srcDoc = await PDFDocument.create();
    const font = await srcDoc.embedFont(StandardFonts.Helvetica);
    const srcPage = srcDoc.addPage([200, 60]);
    srcPage.drawText('FORM_SECRET_99', { x: 10, y: 20, size: 12, font });

    const hostDoc = await PDFDocument.create();
    const [embeddedForm] = await hostDoc.embedPdf(srcDoc, [0]);
    const page = hostDoc.addPage([612, 792]);
    page.drawPage(embeddedForm, { x: 50, y: 690 });
    const formPdf = Buffer.from(await hostDoc.save());

    await expect(
      redactPdf(formPdf, {
        regions: [{ page: 1, x: 50, y: 690, width: 200, height: 60 }],
        mode: 'stream',
      })
    ).rejects.toThrow(PdfPostprocessError);

    const autoForm = await redactPdf(formPdf, {
      regions: [{ page: 1, x: 50, y: 690, width: 200, height: 60 }],
      mode: 'auto',
      dpi: 150,
    });
    expect(extractTextWithPdftotext(workDir, 'redact-auto-form.pdf', autoForm).includes('FORM_SECRET_99')).toBe(false);
    expect(decompressPdfWithQpdf(workDir, 'redact-auto-form.pdf', autoForm).includes('FORM_SECRET_99')).toBe(false);
  });

  it('supports explicit rasterize mode without leaving any selectable text on affected pages', async () => {
    const redacted = await redactPdf(samplePdf, {
      patterns: ['OMEGA-BLACK-VAULT'],
      mode: 'rasterize',
      dpi: 150,
      overlayText: 'REMOVED',
    });

    verifyQpdfCheck(workDir, 'redact-rasterize.pdf', redacted);
    const extracted = extractTextWithPdftotext(workDir, 'redact-rasterize.pdf', redacted);
    // Page 2 had match -> rasterized (no text); page 1 was untouched -> still has text
    expect(extracted.includes('OMEGA-BLACK-VAULT')).toBe(false);
    expect(extracted.includes('Public summary remains readable below.')).toBe(true);
    const qdfText = decompressPdfWithQpdf(workDir, 'redact-rasterize.pdf', redacted);
    expect(qdfText.includes('OMEGA-BLACK-VAULT')).toBe(false);
  });

  it('decrypts password-protected PDFs before redaction and strips intersecting annotations', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.drawText('Hidden link secret@example.org here', { x: 50, y: 700, size: 12, font });
    // Add an annotation intersecting the redacted region
    const linkAnnot = doc.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [120, 695, 290, 720],
      A: { Type: 'Action', S: 'URI', URI: 'https://secret.example.org/private' },
    });
    const annotRef = doc.context.register(linkAnnot);
    page.node.set(PDFName.of('Annots'), doc.context.obj([annotRef]));
    const raw = Buffer.from(await doc.save());

    const encrypted = await protectPdf(raw, {
      userPassword: 'redact-open-pw',
      ownerPassword: 'redact-owner-pw',
      keyLength: 256,
    });

    const redacted = await redactPdf(
      encrypted,
      { preset: 'pii', mode: 'stream' },
      { password: 'redact-open-pw', confirmEditRights: true }
    );
    const qdfText = decompressPdfWithQpdf(workDir, 'redact-annot-enc.pdf', redacted);
    expect(qdfText.includes('secret@example.org')).toBe(false);
    expect(qdfText.includes('https://secret.example.org/private')).toBe(false);
  });

  it('rejects invalid options and adversarial inputs cleanly', async () => {
    expect(() => validatePdfRedactOptions({})).toThrow(UnsupportedOptionError);
    expect(() => validatePdfRedactOptions({ patterns: ['ok'], dpi: 72 })).toThrow(UnsupportedOptionError);
    expect(() => validatePdfRedactOptions({ patterns: ['ok'], overlayText: 'bad\nline' })).toThrow(UnsupportedOptionError);
    expect(() => validatePdfRedactOptions({ patterns: Array.from({ length: 101 }, (_, i) => `p${i}`) })).toThrow(UnsupportedOptionError);
    expect(() =>
      validatePdfRedactOptions({
        regions: Array.from({ length: 501 }, () => ({ page: 1, x: 0, y: 0, width: 10, height: 10 })),
      })
    ).toThrow(UnsupportedOptionError);
    expect(() =>
      validatePdfRedactOptions({ regions: [{ page: 1, x: 0, y: 0, width: -5, height: 10 }] })
    ).toThrow(UnsupportedOptionError);

    await expect(
      redactPdf(samplePdf, { regions: [{ page: 99, x: 0, y: 0, width: 50, height: 20 }] })
    ).rejects.toThrow(UnsupportedOptionError);
  });

  it('preserves inherited /Pages /Resources when adding overlayText without breaking surviving text or sibling pages', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page1 = doc.addPage([612, 792]);
    page1.drawText('SecretToken KeepPageOneText', { x: 50, y: 700, size: 12, font });
    const page2 = doc.addPage([612, 792]);
    page2.drawText('KeepSiblingPageTwoText', { x: 50, y: 700, size: 12, font });

    // Move combined /Resources strictly onto /Pages (ISO 32000-1 §7.7.3.4 inheritance)
    const pagesTree = doc.catalog.lookup(PDFName.of('Pages'), PDFDict);
    const sharedFonts = doc.context.obj({});
    for (const p of [page1, page2]) {
      const fonts = p.node.lookup(PDFName.of('Resources'), PDFDict).lookup(PDFName.of('Font'), PDFDict);
      for (const [k, v] of fonts.entries()) sharedFonts.set(k, v);
      p.node.delete(PDFName.of('Resources'));
    }
    pagesTree.set(PDFName.of('Resources'), doc.context.obj({ Font: sharedFonts }));

    const inheritedPdf = Buffer.from(await doc.save({ useObjectStreams: false }));
    const redacted = await redactPdf(inheritedPdf, {
      patterns: ['SecretToken'],
      overlayText: 'REDACTED',
      mode: 'stream',
    });

    verifyQpdfCheck(workDir, 'redact-inherited-res.pdf', redacted);
    const extracted = extractTextWithPdftotext(workDir, 'redact-inherited-res.pdf', redacted);
    expect(extracted).not.toContain('SecretToken');
    expect(extracted).toContain('REDACTED');
    expect(extracted).toContain('KeepPageOneText');
    expect(extracted).toContain('KeepSiblingPageTwoText');

    // Original font entry on page 1 must survive alongside _ECRedactF, and page 2 must stay clean
    const reloaded = await PDFDocument.load(redacted);
    const p1Res = reloaded.getPage(0).node.lookup(PDFName.of('Resources'), PDFDict);
    const p1Fonts = p1Res.lookup(PDFName.of('Font'), PDFDict);
    const fontKeys = [...p1Fonts.keys()].map((k) => k.decodeText());
    expect(fontKeys.some((k) => k.startsWith('_ECRedactF'))).toBe(true);
    expect(fontKeys.some((k) => !k.startsWith('_ECRedactF'))).toBe(true);

    const pagesRes = reloaded.catalog.lookup(PDFName.of('Pages'), PDFDict).lookupMaybe(PDFName.of('Resources'), PDFDict);
    const pagesFonts = pagesRes ? pagesRes.lookupMaybe(PDFName.of('Font'), PDFDict) : undefined;
    if (pagesFonts) {
      expect([...pagesFonts.keys()].some((k) => k.decodeText().startsWith('_ECRedactF'))).toBe(false);
    }
  });

  it('redacts cross-line PII phone numbers and line-wrapped literal patterns in stream and auto modes without pixel leaks', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.drawText('Phone: (555)', { x: 50, y: 720, size: 12, font });
    page.drawText('123-4567 call back', { x: 50, y: 704, size: 12, font });
    page.drawText('CONFIDENTIAL', { x: 50, y: 660, size: 12, font });
    page.drawText('ALPHA PROJECT', { x: 50, y: 644, size: 12, font });
    page.drawText('Surviving Footer Line', { x: 50, y: 500, size: 12, font });
    const wrappedPdf = Buffer.from(await doc.save());

    for (const mode of ['stream', 'auto'] as const) {
      const redacted = await redactPdf(wrappedPdf, {
        preset: 'pii',
        patterns: ['CONFIDENTIAL ALPHA'],
        mode,
      });
      verifyQpdfCheck(workDir, `redact-wrap-${mode}.pdf`, redacted);
      const extracted = extractTextWithPdftotext(workDir, `redact-wrap-${mode}.pdf`, redacted);
      const qdfText = decompressPdfWithQpdf(workDir, `redact-wrap-${mode}.pdf`, redacted);
      expect(extracted).not.toContain('555');
      expect(extracted).not.toContain('123-4567');
      expect(extracted).not.toContain('CONFIDENTIAL');
      expect(extracted).not.toContain('ALPHA');
      expect(extracted).toContain('Surviving Footer Line');
      expect(qdfText).not.toContain('123-4567');
      expect(qdfText).not.toContain('CONFIDENTIAL');

      const checkPrefix = path.join(workDir, `verify-wrap-${mode}`);
      execFileSync('pdftoppm', ['-r', '72', '-f', '1', '-l', '1', '-png', '-singlefile', path.join(workDir, `redact-wrap-${mode}.pdf`), checkPrefix], { stdio: 'pipe' });
      const rendered = await sharp(`${checkPrefix}.png`).raw().toBuffer({ resolveWithObject: true });
      // Sample pixels on line 1 "(555)" (x ~ 102, PDF y ~ 724 -> top-down y = 68) and line 2 "123-4567" (x ~ 72, PDF y ~ 708 -> top-down y = 84)
      for (const [px, py] of [[102, 68], [72, 84], [80, 128], [65, 144]] as const) {
        const idx = (py * rendered.info.width + px) * rendered.info.channels;
        expect(rendered.data[idx]).toBeLessThan(20);
        expect(rendered.data[idx + 1]).toBeLessThan(20);
        expect(rendered.data[idx + 2]).toBeLessThan(20);
      }
    }
  });

  it('scans full dense pages past 32 KiB without silent truncation and fails closed above the hard page cap', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 1600]);
    const fillerLine = 'Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India Juliet Kilo Lima Mike November Oscar Papa Quebec Romeo ';
    // > 36,000 characters before the PII tail line
    for (let i = 0; i < 340; i++) {
      page.drawText(`${String(i).padStart(3, '0')} ${fillerLine}`, { x: 20, y: 1580 - i * 4.4, size: 4, font });
    }
    page.drawText('Tail SSN 123-45-6789 TAILSECRET', { x: 20, y: 60, size: 10, font });
    const densePdf = Buffer.from(await doc.save());

    const redacted = await redactPdf(densePdf, {
      preset: 'pii',
      patterns: ['TAILSECRET'],
      mode: 'stream',
    });
    verifyQpdfCheck(workDir, 'redact-dense.pdf', redacted);
    const extracted = extractTextWithPdftotext(workDir, 'redact-dense.pdf', redacted);
    const qdfText = decompressPdfWithQpdf(workDir, 'redact-dense.pdf', redacted);
    expect(extracted).not.toContain('123-45-6789');
    expect(extracted).not.toContain('TAILSECRET');
    expect(qdfText).not.toContain('123-45-6789');
    expect(qdfText).not.toContain('TAILSECRET');
    expect(extracted).toContain('Alpha Bravo');

    expect(() =>
      findPatternMatchesInText('A'.repeat(MAX_REDACT_PAGE_SCAN_CHARS + 1), ['TAILSECRET'], undefined, false)
    ).toThrow(PdfPostprocessError);
  });

  it('destroys boundary glyphs in proportional-font partial tokens (no leading 1 or a leaked)', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.drawText('KeepLeft i:123-45-6789WWWWWWWWWW KeepRight', { x: 50, y: 720, size: 12, font });
    page.drawText('PrefixWord li:alice@example.com SuffixWord', { x: 50, y: 690, size: 12, font });
    const propPdf = Buffer.from(await doc.save());

    const redacted = await redactPdf(propPdf, {
      preset: 'pii',
      mode: 'stream',
    });
    verifyQpdfCheck(workDir, 'redact-prop-boundary.pdf', redacted);
    const extracted = extractTextWithPdftotext(workDir, 'redact-prop-boundary.pdf', redacted);
    const qdfText = decompressPdfWithQpdf(workDir, 'redact-prop-boundary.pdf', redacted);

    for (const leaked of ['123-45-6789', '23-45-6789', 'i:1', '123', 'alice@example.com', 'lice@example.com', 'li:a', 'alice']) {
      expect(extracted.includes(leaked)).toBe(false);
      expect(qdfText.includes(leaked)).toBe(false);
    }
    expect(extracted.trim().split(/\s+/).sort()).toEqual(['KeepLeft', 'KeepRight', 'PrefixWord', 'SuffixWord']);
  });

  it('cleans hierarchical AcroForm parent /V and /Kids widgets across both stream and rasterize modes', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page1 = doc.addPage([612, 792]);
    page1.drawText('Form page one header', { x: 50, y: 730, size: 12, font });
    const page2 = doc.addPage([612, 792]);
    page2.drawText('Form page two header', { x: 50, y: 730, size: 12, font });

    const widget1 = doc.context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      Rect: [50, 650, 250, 680],
      P: page1.ref,
    });
    const widget1Ref = doc.context.register(widget1);
    const parentSecretField = doc.context.obj({
      FT: 'Tx',
      T: PDFString.of('secretField'),
      V: PDFString.of('SECRET-FORM-VALUE'),
      DV: PDFString.of('SECRET-DEFAULT-VALUE'),
      Kids: [widget1Ref],
    });
    const parentSecretRef = doc.context.register(parentSecretField);
    widget1.set(PDFName.of('Parent'), parentSecretRef);
    page1.node.set(PDFName.of('Annots'), doc.context.obj([widget1Ref]));

    const widget2 = doc.context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      Rect: [50, 650, 250, 680],
      P: page2.ref,
    });
    const widget2Ref = doc.context.register(widget2);
    const parentPublicField = doc.context.obj({
      FT: 'Tx',
      T: PDFString.of('publicField'),
      V: PDFString.of('PUBLIC-FORM-OK'),
      Kids: [widget2Ref],
    });
    const parentPublicRef = doc.context.register(parentPublicField);
    widget2.set(PDFName.of('Parent'), parentPublicRef);
    page2.node.set(PDFName.of('Annots'), doc.context.obj([widget2Ref]));

    doc.catalog.set(
      PDFName.of('AcroForm'),
      doc.context.obj({
        Fields: [parentSecretRef, parentPublicRef],
      })
    );
    const formPdf = Buffer.from(await doc.save());

    for (const mode of ['stream', 'rasterize'] as const) {
      const byRegion = await redactPdf(formPdf, {
        regions: [{ page: 1, x: 50, y: 650, width: 200, height: 30 }],
        mode,
        dpi: 150,
      });
      verifyQpdfCheck(workDir, `redact-acroform-${mode}.pdf`, byRegion);
      const qdfText = decompressPdfWithQpdf(workDir, `redact-acroform-${mode}.pdf`, byRegion);
      expect(qdfText.includes('SECRET-FORM-VALUE')).toBe(false);
      expect(qdfText.includes('SECRET-DEFAULT-VALUE')).toBe(false);
      expect(qdfText.includes('PUBLIC-FORM-OK')).toBe(true);

      const reloaded = await PDFDocument.load(byRegion);
      const fields = reloaded.catalog.lookup(PDFName.of('AcroForm'), PDFDict).lookup(PDFName.of('Fields'), PDFArray);
      expect(fields.size()).toBe(1);
      const survivingField = reloaded.context.lookupMaybe(fields.get(0), PDFDict)!;
      expect(survivingField.lookup(PDFName.of('T'), PDFString).decodeText()).toBe('publicField');
    }

    const byPattern = await redactPdf(formPdf, {
      patterns: ['SECRET-FORM-VALUE'],
      pages: '1',
      mode: 'stream',
    });
    verifyQpdfCheck(workDir, 'redact-acroform-pattern.pdf', byPattern);
    const patternQdf = decompressPdfWithQpdf(workDir, 'redact-acroform-pattern.pdf', byPattern);
    expect(patternQdf.includes('SECRET-FORM-VALUE')).toBe(false);
    expect(patternQdf.includes('SECRET-DEFAULT-VALUE')).toBe(false);
    expect(patternQdf.includes('PUBLIC-FORM-OK')).toBe(true);
    const reloadedPattern = await PDFDocument.load(byPattern);
    expect(reloadedPattern.catalog.lookup(PDFName.of('AcroForm'), PDFDict).lookup(PDFName.of('Fields'), PDFArray).size()).toBe(1);
  });

  it('isolates unbalanced q/Q, top-level Y-flip cm, and clip paths before drawing redaction boxes', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    // Ensure /F1 font resource exists
    page.drawText('', { x: 0, y: 0, size: 12, font });
    const fontDict = page.node.lookup(PDFName.of('Resources'), PDFDict).lookup(PDFName.of('Font'), PDFDict);
    const fontKey = [...fontDict.keys()][0].decodeText();

    // Unbalanced leading Q + top-level Y-flip (pdfkit/Skia style) + unclosed q with tiny clip path
    const rawStream = [
      'Q',
      '1 0 0 -1 0 792 cm',
      'BT',
      `/${fontKey} 12 Tf`,
      '1 0 0 -1 50 100 Tm',
      '(FLIPPED_SECRET_TARGET) Tj',
      'ET',
      'q',
      '0 0 10 10 re W n',
    ].join('\n');
    const customStream = doc.context.flateStream(Buffer.from(rawStream, 'latin1'));
    page.node.set(PDFName.of('Contents'), doc.context.register(customStream));
    const flippedPdf = Buffer.from(await doc.save());

    // FLIPPED_SECRET_TARGET sits at user-space (x=50, y=692) -> top-down y = 792 - 692 = 100
    const redacted = await redactPdf(flippedPdf, {
      regions: [{ page: 1, x: 45, y: 680, width: 180, height: 30 }],
      mode: 'stream',
    });
    verifyQpdfCheck(workDir, 'redact-yflip.pdf', redacted);
    const extracted = extractTextWithPdftotext(workDir, 'redact-yflip.pdf', redacted);
    const qdfText = decompressPdfWithQpdf(workDir, 'redact-yflip.pdf', redacted);
    expect(extracted).not.toContain('FLIPPED_SECRET_TARGET');
    expect(qdfText).not.toContain('FLIPPED_SECRET_TARGET');

    const checkPrefix = path.join(workDir, 'verify-yflip');
    execFileSync('pdftoppm', ['-r', '72', '-f', '1', '-l', '1', '-png', '-singlefile', path.join(workDir, 'redact-yflip.pdf'), checkPrefix], { stdio: 'pipe' });
    const rendered = await sharp(`${checkPrefix}.png`).raw().toBuffer({ resolveWithObject: true });
    // Expected redaction rect center: PDF (x=100, y=695) -> top-down (x=100, y=97) must be black
    const expectedIdx = (97 * rendered.info.width + 100) * rendered.info.channels;
    expect(rendered.data[expectedIdx]).toBeLessThan(20);
    expect(rendered.data[expectedIdx + 1]).toBeLessThan(20);
    expect(rendered.data[expectedIdx + 2]).toBeLessThan(20);
    // Inverted mirror position (x=100, y=695) must remain white
    const mirroredIdx = (695 * rendered.info.width + 100) * rendered.info.channels;
    expect(rendered.data[mirroredIdx]).toBeGreaterThan(240);
    expect(rendered.data[mirroredIdx + 1]).toBeGreaterThan(240);
    expect(rendered.data[mirroredIdx + 2]).toBeGreaterThan(240);
  });

  it('escalates Form XObjects with missing /BBox conservatively and strips /AF, /OCProperties, and /PageLabels', async () => {
    const srcDoc = await PDFDocument.create();
    const srcFont = await srcDoc.embedFont(StandardFonts.Helvetica);
    const srcPage = srcDoc.addPage([200, 60]);
    srcPage.drawText('BBOXLESS_FORM_SECRET', { x: 10, y: 20, size: 12, font: srcFont });

    const hostDoc = await PDFDocument.create();
    const [embedded] = await hostDoc.embedPdf(srcDoc, [0]);
    const page = hostDoc.addPage([612, 792]);
    page.drawPage(embedded, { x: 100, y: 500 });
    hostDoc.catalog.set(PDFName.of('AF'), hostDoc.context.obj([hostDoc.context.obj({ SecretAttr: PDFString.of('HIDDEN_AF') })]));
    hostDoc.catalog.set(PDFName.of('OCProperties'), hostDoc.context.obj({ D: hostDoc.context.obj({}) }));
    hostDoc.catalog.set(PDFName.of('PageLabels'), hostDoc.context.obj({ Nums: [0, hostDoc.context.obj({ P: PDFString.of('SecretLabel') })] }));
    page.node.set(PDFName.of('AF'), hostDoc.context.obj([]));

    // Save first so pdf-lib materializes the Form XObject stream before deleting /BBox
    const materialized = await PDFDocument.load(await hostDoc.save());
    const matPage = materialized.getPage(0);
    const matXobjs = matPage.node.lookup(PDFName.of('Resources'), PDFDict).lookup(PDFName.of('XObject'), PDFDict);
    for (const [, val] of matXobjs.entries()) {
      const formStream = materialized.context.lookup(val);
      if (formStream instanceof PDFRawStream) {
        formStream.dict.delete(PDFName.of('BBox'));
      }
    }
    const missingBboxPdf = Buffer.from(await materialized.save({ useObjectStreams: false }));

    // Stream mode must fail closed on missing Form /BBox (never silently treat as [0,0,0,0])
    await expect(
      redactPdf(missingBboxPdf, {
        regions: [{ page: 1, x: 400, y: 700, width: 40, height: 20 }],
        mode: 'stream',
      })
    ).rejects.toThrow(PdfPostprocessError);

    // Auto mode escalates cleanly and strips /AF, /OCProperties, /PageLabels
    const autoOut = await redactPdf(missingBboxPdf, {
      regions: [{ page: 1, x: 95, y: 495, width: 210, height: 70 }],
      mode: 'auto',
      dpi: 150,
    });
    verifyQpdfCheck(workDir, 'redact-bbox-meta.pdf', autoOut);
    const reloaded = await PDFDocument.load(autoOut);
    expect(reloaded.catalog.has(PDFName.of('AF'))).toBe(false);
    expect(reloaded.catalog.has(PDFName.of('OCProperties'))).toBe(false);
    expect(reloaded.catalog.has(PDFName.of('PageLabels'))).toBe(false);
    expect(reloaded.getPage(0).node.has(PDFName.of('AF'))).toBe(false);
  });

  it('fails closed in auto mode instead of rasterizing a page for an uncovered pattern leak', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.drawText('RegionBoxTarget', { x: 50, y: 700, size: 12, font });
    // AcroForm field with a zero-area widget on page 1: produces no redaction rect, so pattern leak has no covering rect.
    const orphanWidget = doc.context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      Rect: [0, 0, 0, 0],
      P: page.ref,
    });
    const orphanRef = doc.context.register(orphanWidget);
    const parentField = doc.context.obj({
      FT: 'Tx',
      T: PDFString.of('uncoveredField'),
      V: PDFString.of('UNCOVERED-LEAK-TOKEN'),
      Kids: [orphanRef],
    });
    const parentRef = doc.context.register(parentField);
    orphanWidget.set(PDFName.of('Parent'), parentRef);
    doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [parentRef] }));
    const uncoveredPdf = Buffer.from(await doc.save());

    await expect(
      redactPdf(uncoveredPdf, {
        regions: [{ page: 1, x: 45, y: 690, width: 140, height: 25 }],
        patterns: ['UNCOVERED-LEAK-TOKEN'],
        mode: 'auto',
      })
    ).rejects.toThrow(PdfPostprocessError);
  });

  it('rasterizes multi-page PDFs with batched pdftoppm and direct FlateDecode XObjects cleanly with and without overlayText', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= 3; i++) {
      const page = doc.addPage([612, 792]);
      page.drawText(`Page ${i} public header`, { x: 50, y: 720, size: 14, font });
      page.drawText(`Secret email: user${i}@secret.example.com`, { x: 50, y: 680, size: 12, font });
    }
    const threePagePdf = Buffer.from(await doc.save());

    for (const overlayText of [undefined, 'REDACTED'] as const) {
      const out = await redactPdf(threePagePdf, {
        preset: 'pii',
        mode: 'rasterize',
        dpi: 150,
        ...(overlayText ? { overlayText } : {}),
      });
      const label = overlayText ? 'redact-raster-3p-overlay.pdf' : 'redact-raster-3p-plain.pdf';
      verifyQpdfCheck(workDir, label, out);
      const reloaded = await PDFDocument.load(out);
      expect(reloaded.getPageCount()).toBe(3);
      for (const page of reloaded.getPages()) {
        expect(page.getWidth()).toBeCloseTo(612, 0);
        expect(page.getHeight()).toBeCloseTo(792, 0);
      }
      const extracted = extractTextWithPdftotext(workDir, label, out);
      const qdfText = decompressPdfWithQpdf(workDir, label, out);
      for (let i = 1; i <= 3; i++) {
        expect(extracted).not.toContain(`user${i}@secret.example.com`);
        expect(qdfText).not.toContain(`user${i}@secret.example.com`);
      }
    }
  });
});
