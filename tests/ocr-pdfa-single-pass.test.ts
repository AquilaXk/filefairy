import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFString,
  StandardFonts,
  decodePDFRawStream,
} from 'pdf-lib';
import { isSrgbProfile } from '../src/lib/conversions/icc-srgb';
import { applyPdfPostProcessing, assertPdfPostProcessOptions } from '../src/lib/conversions/index';
import {
  buildMinimalTrueTypeFont,
  createLosslessSandwichPdfFromImage,
  type OcrResult,
} from '../src/lib/conversions/ocr-pdf-combiner';
import {
  createLosslessSandwichPdfFromImages,
  createLosslessSandwichPdfFromPdf,
} from '../src/lib/conversions/ocr-pdf-sandwich';
import {
  NARROW_GLYPH_ADVANCE,
  NARROW_GLYPH_GID,
  WIDE_GLYPH_ADVANCE,
  WIDE_GLYPH_GID,
  ZERO_WIDTH_GLYPH_GID,
  glyphAdvanceForCodePoint,
  glyphIdForCodePoint,
} from '../src/lib/conversions/ocr-text-layer-font';
import {
  applyPdfADirectEnvelope,
  canSpeculativePdfADirect,
  convertOcrPdfToPdfAWithGhostscript,
  directPdfAConformanceForOcr,
  isImageEligibleForDirectPdfA,
  markPdfADirectExported,
} from '../src/lib/conversions/pdfa-direct-envelope';
import { getPdfASrgbIccProfile } from '../src/lib/conversions/pdfa-srgb-icc';
import {
  EngineUnavailableError,
  PdfAValidationError,
  UnsupportedOptionError,
  type ConversionResult,
  type PdfAConformance,
} from '../src/lib/types';
import { getOracleToolPath } from './helpers/differential-oracle';
import { withMissingBinary } from './helpers/native-tools';
import { oracleTest } from './helpers/oracle-test';
import {
  NON_COMPLIANT_REPORT,
  NON_COMPLIANT_RULES,
  createValidatorScripts,
  withValidator,
  type ValidatorScripts,
} from './helpers/pdfa-route-harness';

/**
 * Single-pass Searchable PDF/A-2b/3b emitter (Phase 1) and PDF -> Searchable PDF/A-2b/3b
 * speculative/Ghostscript fallback (Phase 2) verification suite.
 */

const COMPLIANT_VERAPDF_REPORT =
  '{"report":{"jobs":[{"validationResult":[{"compliant":true,"profileName":"PDF/A-2B validation profile","details":{"ruleSummaries":[]}}]}]}}';

const SAMPLE_LINES = ['Invoice 2026-04', '한글 테스트', 'Cafe\u0301 \u{20BB7}'];
const PAGE_W = 420;
const PAGE_H = 200;

let workDir: string;
let validators: ValidatorScripts;

function sampleOcrResult(lines: string[] = SAMPLE_LINES): OcrResult {
  return {
    imageWidth: PAGE_W,
    imageHeight: PAGE_H,
    text: lines.join('\n'),
    confidence: 0.94,
    wordCount: lines.join(' ').split(' ').length,
    lines,
    lineBlocks: lines.map((line, idx) => {
      const y = 24 + idx * 44;
      let x = 16;
      const words = line.split(' ').map((word) => {
        const width = Math.max(24, word.length * 14);
        const bbox = { x, y, width, height: 22 };
        x += width + 10;
        return { text: word, bbox };
      });
      return {
        text: line,
        bbox: { x: 16, y, width: x - 26, height: 22 },
        words,
      };
    }),
  };
}

function readSfntTables(ttf: Buffer): Map<string, Buffer> {
  const numTables = ttf.readUInt16BE(4);
  const tables = new Map<string, Buffer>();
  for (let i = 0; i < numTables; i += 1) {
    const dir = 12 + i * 16;
    const tag = ttf.toString('ascii', dir, dir + 4);
    const offset = ttf.readUInt32BE(dir + 8);
    const length = ttf.readUInt32BE(dir + 12);
    tables.set(tag, ttf.subarray(offset, offset + length));
  }
  return tables;
}

function readXmpAndInfo(doc: PDFDocument): {
  xmp: string;
  xmpCompressed: boolean;
  info: PDFDict;
} {
  const metadata = doc.catalog.lookup(PDFName.of('Metadata')) as PDFRawStream;
  const xmpCompressed = metadata.dict.has(PDFName.of('Filter'));
  const xmp = Buffer.from(decodePDFRawStream(metadata).decode()).toString('utf-8');
  const info = doc.context.lookup(doc.context.trailerInfo.Info, PDFDict);
  return { xmp, xmpCompressed, info };
}

function withTempPdf<T>(pdf: Buffer, fn: (pdfPath: string) => T): T {
  const dir = fs.mkdtempSync(path.join(workDir, 'case-'));
  try {
    const file = path.join(dir, 'doc.pdf');
    fs.writeFileSync(file, pdf);
    return fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function extractPdftotext(pdf: Buffer): string {
  return withTempPdf(pdf, (pdfPath) => {
    const tool = getOracleToolPath('pdftotext') as string;
    const out = execFileSync(tool, ['-enc', 'UTF-8', pdfPath, '-'], { encoding: 'utf8' });
    return out.replace(/\s+/g, ' ').trim().normalize('NFC');
  });
}

function runRealVerapdf(pdf: Buffer, flavour: '2b' | '3b'): { compliant: boolean; failedRules: string[] } {
  return withTempPdf(pdf, (pdfPath) => {
    const verapdf = getOracleToolPath('verapdf') as string;
    const proc = spawnSync(verapdf, ['--flavour', flavour, '--format', 'json', pdfPath], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    const parsed = JSON.parse(proc.stdout);
    const res = parsed.report.jobs[0].validationResult[0];
    const summaries = (res.details?.ruleSummaries ?? []) as Array<{ clause: string; testNumber: number; status: string }>;
    return {
      compliant: Boolean(res.compliant),
      failedRules: summaries.filter((r) => r.status === 'failed').map((r) => `${r.clause}-${r.testNumber}`),
    };
  });
}

beforeAll(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-pdfa-single-pass-'));
  validators = createValidatorScripts();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(() => {
  validators.dispose();
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe('3-glyph width-consistent TrueType font (ISO 19005-2 §6.2.11.5)', () => {
  it('builds a valid 3-glyph SFNT binary with hmtx advances [1000, 500, 0] and 4-entry loca table', () => {
    const ttf = buildMinimalTrueTypeFont();
    const tables = readSfntTables(ttf);
    const maxp = tables.get('maxp')!;
    const hhea = tables.get('hhea')!;
    const hmtx = tables.get('hmtx')!;
    const loca = tables.get('loca')!;

    expect(maxp.readUInt16BE(4)).toBe(3);
    expect(hhea.readUInt16BE(34)).toBe(3);
    expect(hmtx.length).toBe(12);
    expect([hmtx.readUInt16BE(0), hmtx.readUInt16BE(4), hmtx.readUInt16BE(8)]).toEqual([
      WIDE_GLYPH_ADVANCE,
      NARROW_GLYPH_ADVANCE,
      0,
    ]);
    expect(loca.length).toBe(8);
    expect([loca.readUInt16BE(0), loca.readUInt16BE(2), loca.readUInt16BE(4), loca.readUInt16BE(6)]).toEqual([
      0, 5, 5, 5,
    ]);

    expect(glyphIdForCodePoint(0x41)).toBe(NARROW_GLYPH_GID);
    expect(glyphIdForCodePoint(0xac00)).toBe(WIDE_GLYPH_GID);
    expect(glyphIdForCodePoint(0x0301)).toBe(ZERO_WIDTH_GLYPH_GID);
  });

  it('maps every CID in /CIDToGIDMap to a GID whose TrueType hmtx advance equals its /W entry', async () => {
    const png = await sharp({ create: { width: PAGE_W, height: PAGE_H, channels: 3, background: '#ffffff' } })
      .png()
      .toBuffer();
    const pdf = await createLosslessSandwichPdfFromImage(
      png,
      sampleOcrResult(),
      { pdfa: { conformance: 'pdfa-2b' } },
      'Width Sync'
    );
    const doc = await PDFDocument.load(pdf);
    const resources = doc.getPage(0).node.Resources() as PDFDict;
    const fonts = resources.lookup(PDFName.of('Font'), PDFDict);
    const type0 = fonts.lookup(fonts.keys()[0], PDFDict);
    const cidFont = type0.lookup(PDFName.of('DescendantFonts'), PDFArray).lookup(0, PDFDict);
    const cidToGidStream = cidFont.lookup(PDFName.of('CIDToGIDMap')) as PDFRawStream;
    const cidToGid = Buffer.from(decodePDFRawStream(cidToGidStream).decode());
    const wArray = cidFont.lookup(PDFName.of('W'), PDFArray);
    const widths = wArray.lookup(1, PDFArray);
    const descriptor = cidFont.lookup(PDFName.of('FontDescriptor'), PDFDict);
    const fontFile2 = descriptor.lookup(PDFName.of('FontFile2')) as PDFRawStream;
    const hmtx = readSfntTables(Buffer.from(decodePDFRawStream(fontFile2).decode())).get('hmtx')!;
    const hmtxAdvances = [hmtx.readUInt16BE(0), hmtx.readUInt16BE(4), hmtx.readUInt16BE(8)];

    expect(widths.size()).toBeGreaterThan(5);
    expect(cidToGid.length).toBe((widths.size() + 1) * 2);
    // CID 0 -> GID 0 (advance 1000)
    expect(cidToGid.readUInt16BE(0)).toBe(0);
    for (let i = 0; i < widths.size(); i += 1) {
      const cid = i + 1;
      const declaredWidth = (widths.lookup(i, PDFNumber) as PDFNumber).asNumber();
      const gid = cidToGid.readUInt16BE(cid * 2);
      expect(hmtxAdvances[gid]).toBe(declaredWidth);
    }
    // Sanity check all three advance classes were exercised (wide, narrow, combining zero-width)
    const distinctWidths = new Set(
      Array.from({ length: widths.size() }, (_, i) => (widths.lookup(i, PDFNumber) as PDFNumber).asNumber())
    );
    expect(distinctWidths).toEqual(new Set([0, 500, 1000]));
    expect(glyphAdvanceForCodePoint(0x0301)).toBe(0);
  });
});

describe('Bundled sRGB v2 ICC profile (pdfa-srgb-icc.ts)', () => {
  it('generates a valid ICC v2.1.0 Display RGB profile recognized as IEC 61966-2-1 sRGB', () => {
    const icc = Buffer.from(getPdfASrgbIccProfile());
    expect(icc.readUInt32BE(0)).toBe(icc.length);
    expect(icc.readUInt32BE(8)).toBe(0x02100000);
    expect(icc.toString('ascii', 12, 16)).toBe('mntr');
    expect(icc.toString('ascii', 16, 20)).toBe('RGB ');
    expect(icc.toString('ascii', 20, 24)).toBe('XYZ ');
    expect(icc.toString('ascii', 36, 40)).toBe('acsp');
    expect(icc.readUInt32BE(128)).toBe(10);
    expect(isSrgbProfile(icc)).toBe(true);
  });
});

describe('Single-pass direct PDF/A-2b and PDF/A-3b emission (Phase 1)', () => {
  for (const conformance of ['pdfa-2b', 'pdfa-3b'] as const) {
    const expectedPart = conformance === 'pdfa-3b' ? '3' : '2';

    it(`emits OutputIntent, uncompressed synchronized XMP, and trailer /ID for ${conformance} on PNG RGB & RGBA`, async () => {
      const rgbaPng = await sharp({
        create: { width: PAGE_W, height: PAGE_H, channels: 4, background: { r: 240, g: 245, b: 255, alpha: 0.7 } },
      })
        .png()
        .toBuffer();
      const pdf = await createLosslessSandwichPdfFromImage(
        rgbaPng,
        sampleOcrResult(),
        { pdfa: { conformance } },
        'Archive & <Report>'
      );
      const doc = await PDFDocument.load(pdf, { updateMetadata: false });
      const { xmp, xmpCompressed, info } = readXmpAndInfo(doc);

      expect(xmpCompressed).toBe(false);
      expect(xmp).toContain(`<pdfaid:part>${expectedPart}</pdfaid:part>`);
      expect(xmp).toContain('<pdfaid:conformance>B</pdfaid:conformance>');
      expect(xmp).toContain('Archive &amp; &lt;Report&gt;');
      expect(xmp).toContain('<xmp:CreatorTool>FileFairy Lossless Sandwich PDF Engine</xmp:CreatorTool>');
      expect(xmp).toContain('<pdf:Producer>FileFairy PDF/A Engine</pdf:Producer>');

      const createPdf = (info.lookup(PDFName.of('CreationDate')) as PDFString).decodeText();
      const modPdf = (info.lookup(PDFName.of('ModDate')) as PDFString).decodeText();
      expect(createPdf).toBe(modPdf);
      const match = /^D:(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(createPdf);
      expect(match).not.toBeNull();
      const expectedXmpDate = `${match![1]}-${match![2]}-${match![3]}T${match![4]}:${match![5]}:${match![6]}Z`;
      expect(xmp).toContain(`<xmp:CreateDate>${expectedXmpDate}</xmp:CreateDate>`);
      expect(xmp).toContain(`<xmp:ModifyDate>${expectedXmpDate}</xmp:ModifyDate>`);

      // OutputIntent with GTS_PDFA1 and N=3 ICC stream
      const intents = doc.catalog.lookup(PDFName.of('OutputIntents'), PDFArray);
      expect(intents.size()).toBe(1);
      const intent = intents.lookup(0, PDFDict);
      expect(intent.lookup(PDFName.of('S'))?.toString()).toBe('/GTS_PDFA1');
      const profile = intent.lookup(PDFName.of('DestOutputProfile')) as PDFRawStream;
      expect((profile.dict.lookup(PDFName.of('N')) as PDFNumber).asNumber()).toBe(3);

      // Trailer /ID present
      const idArray = doc.context.lookup(doc.context.trailerInfo.ID, PDFArray);
      expect(idArray.size()).toBe(2);
      expect(idArray.lookup(0)).toBeInstanceOf(PDFHexString);

      // RGBA PNG page MUST carry Transparency /Group with /CS /DeviceRGB (ISO 19005-2 §6.2.10)
      const group = doc.getPage(0).node.lookup(PDFName.of('Group'), PDFDict);
      expect(group.lookup(PDFName.of('S'))?.toString()).toBe('/Transparency');
      expect(group.lookup(PDFName.of('CS'))?.toString()).toBe('/DeviceRGB');
    });
  }

  it('bypasses direct PDF/A envelope on pdfa-1b, watermark, optimize, and unprofiled DeviceCMYK JPEG', async () => {
    expect(directPdfAConformanceForOcr({ pdfa: { conformance: 'pdfa-1b' } })).toBeNull();
    expect(directPdfAConformanceForOcr({ pdfa: { conformance: 'pdfa-2b' }, watermark: { text: 'CONFIDENTIAL' } })).toBeNull();
    expect(directPdfAConformanceForOcr({ pdfa: { conformance: 'pdfa-2b' }, optimize: { profile: 'web' } })).toBeNull();
    expect(directPdfAConformanceForOcr({ pdfa: { conformance: 'pdfa-2b' } })).toBe('pdfa-2b');
    expect(directPdfAConformanceForOcr({ pdfa: { conformance: 'pdfa-3b' } })).toBe('pdfa-3b');

    const cmykJpeg = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 100, g: 120, b: 140, alpha: 1 } },
    })
      .toColourspace('cmyk')
      .jpeg()
      .toBuffer();
    expect(isImageEligibleForDirectPdfA(cmykJpeg)).toBe(false);

    const pdf = await createLosslessSandwichPdfFromImage(
      cmykJpeg,
      sampleOcrResult(['CMYK']),
      { pdfa: { conformance: 'pdfa-2b' } },
      'cmyk'
    );
    const doc = await PDFDocument.load(pdf, { updateMetadata: false });
    expect(doc.catalog.get(PDFName.of('OutputIntents'))).toBeUndefined();
    expect(doc.catalog.get(PDFName.of('Metadata'))).toBeUndefined();

    // ocrEnabled + pdfa + protect rejected upfront (HTTP 400)
    expect(() =>
      assertPdfPostProcessOptions({
        ocrEnabled: true,
        pdfa: { conformance: 'pdfa-2b' },
        protect: { userPassword: 'secret' },
      })
    ).toThrow(UnsupportedOptionError);
  });

  it('skips LibreOffice Draw in applyPdfPostProcessing when pdfaDirectExported is set and enforces Policy #151 fail-closed veraPDF gate', async () => {
    const rgbPng = await sharp({ create: { width: PAGE_W, height: PAGE_H, channels: 3, background: '#ffffff' } })
      .png()
      .toBuffer();
    const directPdf = await createLosslessSandwichPdfFromImage(
      rgbPng,
      sampleOcrResult(),
      { pdfa: { conformance: 'pdfa-2b' } },
      'Direct'
    );

    // Sentinel soffice binary that fails loudly if invoked
    const sofficeTrap = validators.write('soffice-trap', 'echo "soffice must not be called" >&2\nexit 88');
    vi.stubEnv('SOFFICE_PATH', sofficeTrap);

    const okValidator = validators.printing('verapdf-ok', COMPLIANT_VERAPDF_REPORT, 0);
    const result: ConversionResult = {
      buffer: directPdf,
      mimeType: 'application/pdf',
      filename: 'direct.pdf',
      size: directPdf.length,
    };
    markPdfADirectExported(result, 'pdfa-2b');

    await withValidator(okValidator, () =>
      applyPdfPostProcessing(result, { ocrEnabled: true, pdfa: { conformance: 'pdfa-2b' } })
    );
    expect(result.metadata).toMatchObject({ pdfaValidated: true, pdfaProfile: 'pdfa-2b' });
    expect(result.buffer).toBe(directPdf);

    // Missing veraPDF -> EngineUnavailableError('verapdf') (HTTP 503)
    const missingResult: ConversionResult = { ...result };
    markPdfADirectExported(missingResult, 'pdfa-2b');
    await expect(
      withMissingBinary('VERAPDF_PATH', () =>
        applyPdfPostProcessing(missingResult, { ocrEnabled: true, pdfa: { conformance: 'pdfa-2b' } })
      )
    ).rejects.toMatchObject({ engineName: 'verapdf' });

    // Non-compliant veraPDF -> PdfAValidationError (HTTP 422, fail-closed)
    const failingValidator = validators.printing('verapdf-fail', NON_COMPLIANT_REPORT, 1);
    const badResult: ConversionResult = { ...result };
    markPdfADirectExported(badResult, 'pdfa-2b');
    const err = await withValidator(failingValidator, () =>
      applyPdfPostProcessing(badResult, { ocrEnabled: true, pdfa: { conformance: 'pdfa-2b' } })
    ).then(
      () => null,
      (caught: unknown) => caught
    );
    expect(err).toBeInstanceOf(PdfAValidationError);
    expect((err as PdfAValidationError).failedRules).toEqual(NON_COMPLIANT_RULES);
  });

  oracleTest('preserves 100% of OCR text via pdftotext and passes qpdf --check on direct PDF/A-2b', ['pdftotext', 'qpdf'], async () => {
    const rgbPng = await sharp({ create: { width: PAGE_W, height: PAGE_H, channels: 3, background: '#ffffff' } })
      .png()
      .toBuffer();
    const srgbJpeg = await sharp({ create: { width: PAGE_W, height: PAGE_H, channels: 3, background: '#f8f8f8' } })
      .jpeg({ quality: 90 })
      .toBuffer();
    const multiPagePdf = await createLosslessSandwichPdfFromImages(
      [
        { image: rgbPng, ocrResult: sampleOcrResult(['PageOne 1234', '한글 첫째']) },
        { image: srgbJpeg, ocrResult: sampleOcrResult(['PageTwo 5678', 'Cafe\u0301']) },
      ],
      { pdfa: { conformance: 'pdfa-2b' } },
      'MultiPage'
    );

    const extracted = extractPdftotext(multiPagePdf);
    expect(extracted).toContain('PageOne 1234');
    expect(extracted).toContain('한글 첫째');
    expect(extracted).toContain('PageTwo 5678');
    expect(extracted).toContain('Caf\u00e9');

    withTempPdf(multiPagePdf, (pdfPath) => {
      const qpdf = getOracleToolPath('qpdf') as string;
      const check = spawnSync(qpdf, ['--check', pdfPath], { encoding: 'utf8' });
      expect(check.status, check.stdout + check.stderr).toBe(0);
    });
  });

  oracleTest('passes real veraPDF --flavour 2b and 3b on PNG RGB, bitonal CCITT G4, RGBA, JPEG sRGB, and multi-page', ['verapdf'], async () => {
    const rgbPng = await sharp({ create: { width: PAGE_W, height: PAGE_H, channels: 3, background: '#ffffff' } })
      .png()
      .toBuffer();
    const bitonalPng = await sharp({ create: { width: PAGE_W, height: PAGE_H, channels: 3, background: '#ffffff' } })
      .greyscale()
      .threshold(128)
      .png()
      .toBuffer();
    const rgbaPng = await sharp({
      create: { width: PAGE_W, height: PAGE_H, channels: 4, background: { r: 220, g: 230, b: 240, alpha: 0.6 } },
    })
      .png()
      .toBuffer();
    const srgbJpeg = await sharp({ create: { width: PAGE_W, height: PAGE_H, channels: 3, background: '#ffffff' } })
      .jpeg({ quality: 92 })
      .toBuffer();

    const cases: Array<{ label: string; buf: Buffer; conformance: PdfAConformance; flavour: '2b' | '3b' }> = [
      { label: 'png-rgb-2b', buf: await createLosslessSandwichPdfFromImage(rgbPng, sampleOcrResult(), { pdfa: { conformance: 'pdfa-2b' } }, 'rgb'), conformance: 'pdfa-2b', flavour: '2b' },
      { label: 'png-bitonal-2b', buf: await createLosslessSandwichPdfFromImage(bitonalPng, sampleOcrResult(), { pdfa: { conformance: 'pdfa-2b' } }, 'bitonal'), conformance: 'pdfa-2b', flavour: '2b' },
      { label: 'png-rgba-2b', buf: await createLosslessSandwichPdfFromImage(rgbaPng, sampleOcrResult(), { pdfa: { conformance: 'pdfa-2b' } }, 'rgba'), conformance: 'pdfa-2b', flavour: '2b' },
      { label: 'jpeg-srgb-2b', buf: await createLosslessSandwichPdfFromImage(srgbJpeg, sampleOcrResult(), { pdfa: { conformance: 'pdfa-2b' } }, 'jpeg'), conformance: 'pdfa-2b', flavour: '2b' },
      {
        label: 'multipage-3b',
        buf: await createLosslessSandwichPdfFromImages(
          [
            { image: rgbPng, ocrResult: sampleOcrResult(['First']) },
            { image: rgbaPng, ocrResult: sampleOcrResult(['Second']) },
          ],
          { pdfa: { conformance: 'pdfa-3b' } },
          'multi'
        ),
        conformance: 'pdfa-3b',
        flavour: '3b',
      },
    ];

    for (const item of cases) {
      const verdict = runRealVerapdf(item.buf, item.flavour);
      expect(verdict, `${item.label} failed veraPDF rules: ${verdict.failedRules.join(', ')}`).toEqual({
        compliant: true,
        failedRules: [],
      });
    }
  }, 180_000);
});

describe('Phase 2: PDF -> Searchable PDF/A-2b/3b speculative check & Ghostscript fallback', () => {
  it('canSpeculativePdfADirect accepts clean scanned image PDFs and rejects unembedded fonts, actions, CMYK, and LZW', async () => {
    // Clean scanned PDF with embedded 3-glyph OCR font
    const png = await sharp({ create: { width: PAGE_W, height: PAGE_H, channels: 3, background: '#ffffff' } })
      .png()
      .toBuffer();
    const cleanPdf = await createLosslessSandwichPdfFromImage(png, sampleOcrResult(), {}, 'Clean');
    expect(canSpeculativePdfADirect(await PDFDocument.load(cleanPdf))).toBe(true);

    // Unembedded StandardFonts.Helvetica -> rejected
    const unembeddedDoc = await PDFDocument.create();
    const page = unembeddedDoc.addPage([200, 100]);
    page.drawText('Hello', { x: 10, y: 50, size: 12, font: await unembeddedDoc.embedFont(StandardFonts.Helvetica) });
    expect(canSpeculativePdfADirect(await PDFDocument.load(await unembeddedDoc.save()))).toBe(false);

    // Catalog /OpenAction -> rejected
    const actionDoc = await PDFDocument.load(cleanPdf);
    actionDoc.catalog.set(PDFName.of('OpenAction'), actionDoc.context.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }));
    expect(canSpeculativePdfADirect(actionDoc)).toBe(false);

    // Unprofiled DeviceCMYK image -> rejected
    const cmykDoc = await PDFDocument.create();
    cmykDoc.addPage([100, 100]);
    cmykDoc.context.register(
      cmykDoc.context.stream(new Uint8Array([0, 0, 0, 0]), {
        Type: 'XObject',
        Subtype: 'Image',
        Width: 1,
        Height: 1,
        ColorSpace: 'DeviceCMYK',
        BitsPerComponent: 8,
      })
    );
    expect(canSpeculativePdfADirect(cmykDoc)).toBe(false);

    // Forbidden /LZWDecode filter -> rejected
    const lzwDoc = await PDFDocument.create();
    lzwDoc.addPage([100, 100]);
    lzwDoc.context.register(lzwDoc.context.stream(new Uint8Array([0x80]), { Filter: 'LZWDecode' }));
    expect(canSpeculativePdfADirect(lzwDoc)).toBe(false);
  });

  it('uses speculative direct envelope on clean PDF -> PDF OCR+PDF/A without invoking gs or soffice', async () => {
    const png = await sharp({ create: { width: PAGE_W, height: PAGE_H, channels: 3, background: '#ffffff' } })
      .png()
      .toBuffer();
    const cleanSandwich = await createLosslessSandwichPdfFromImage(png, sampleOcrResult(), {}, 'Speculative');
    const trap = validators.write('no-external-converter', 'echo "external converter must not run" >&2\nexit 77');
    vi.stubEnv('SOFFICE_PATH', trap);
    vi.stubEnv('GS_PATH', trap);
    const okValidator = validators.printing('verapdf-spec-ok', COMPLIANT_VERAPDF_REPORT, 0);

    const res: ConversionResult = {
      buffer: cleanSandwich,
      mimeType: 'application/pdf',
      filename: 'speculative.pdf',
      size: cleanSandwich.length,
    };
    await withValidator(okValidator, () =>
      applyPdfPostProcessing(res, { ocrEnabled: true, pdfa: { conformance: 'pdfa-2b' } }, { ocrPdfSource: true })
    );
    expect(res.metadata).toMatchObject({ pdfaValidated: true, pdfaProfile: 'pdfa-2b' });
    const loaded = await PDFDocument.load(res.buffer, { updateMetadata: false });
    expect(readXmpAndInfo(loaded).xmp).toContain('<pdfaid:part>2</pdfaid:part>');
  });

  oracleTest(
    'Ghostscript pdfwrite -dPDFA=2 fallback converts messy PDFs with unembedded fonts while preserving 3 Tr OCR text',
    ['gs', 'pdftotext'],
    async () => {
      // Build a PDF with an unembedded standard font (disqualifying speculative direct path) + 3 Tr OCR layer
      const baseDoc = await PDFDocument.create();
      const page = baseDoc.addPage([PAGE_W, PAGE_H]);
      page.drawText('Header', { x: 12, y: 170, size: 12, font: await baseDoc.embedFont(StandardFonts.Helvetica) });
      const baseBytes = Buffer.from(await baseDoc.save());

      const ocrPdf = await createLosslessSandwichPdfFromPdf(
        baseBytes,
        new Map([[1, sampleOcrResult(['Ghostscript OCR 9042'])]])
      );
      expect(canSpeculativePdfADirect(await PDFDocument.load(ocrPdf))).toBe(false);

      const gsPdf = await convertOcrPdfToPdfAWithGhostscript(ocrPdf, 'pdfa-2b');
      expect(gsPdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      const loaded = await PDFDocument.load(gsPdf, { updateMetadata: false });
      const { xmp } = readXmpAndInfo(loaded);
      expect(xmp).toMatch(/pdfaid:part\s*(?:=\s*["']2["']|>\s*2\s*<)/);
      expect(loaded.catalog.lookup(PDFName.of('OutputIntents'), PDFArray).size()).toBeGreaterThanOrEqual(1);

      const extracted = extractPdftotext(gsPdf);
      expect(extracted).toContain('Header');
      expect(extracted).toContain('Ghostscript OCR 9042');

      // Also verify applyPdfPostProcessing routes through GS fallback without invoking soffice
      const sofficeTrap = validators.write('soffice-gs-trap', 'echo "soffice must not run when gs succeeds" >&2\nexit 88');
      vi.stubEnv('SOFFICE_PATH', sofficeTrap);
      const okValidator = validators.printing('verapdf-gs-ok', COMPLIANT_VERAPDF_REPORT, 0);
      const res: ConversionResult = {
        buffer: ocrPdf,
        mimeType: 'application/pdf',
        filename: 'gs-fallback.pdf',
        size: ocrPdf.length,
      };
      await withValidator(okValidator, () =>
        applyPdfPostProcessing(res, { ocrEnabled: true, pdfa: { conformance: 'pdfa-2b' } }, { ocrPdfSource: true })
      );
      expect(res.metadata).toMatchObject({ pdfaValidated: true, pdfaProfile: 'pdfa-2b' });
      expect(extractPdftotext(res.buffer)).toContain('Ghostscript OCR 9042');
    },
    60_000
  );

  it('applyPdfADirectEnvelope fails closed on missing Ghostscript when called directly', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    applyPdfADirectEnvelope(doc, { conformance: 'pdfa-2b', title: 'Direct' });
    const bytes = Buffer.from(await doc.save({ useObjectStreams: false }));
    expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    const run = withMissingBinary('GS_PATH', () => convertOcrPdfToPdfAWithGhostscript(bytes, 'pdfa-2b'));
    await expect(run).rejects.toBeInstanceOf(EngineUnavailableError);
    await expect(run).rejects.toMatchObject({ engineName: 'ghostscript' });
  });
});
