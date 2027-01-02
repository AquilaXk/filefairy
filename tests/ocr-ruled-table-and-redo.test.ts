import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument, PDFName, StandardFonts, rgb } from 'pdf-lib';
import sharp from 'sharp';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { wordF1 } from '../bench/text-metrics';
import { convertFile } from '../src/lib/conversions/index';
import * as ocrMod from '../src/lib/conversions/ocr';
import { performOcr, recognizePage, shutdownOcrWorkerPool } from '../src/lib/conversions/ocr';
import { renderOcrSearchablePdf } from '../src/lib/conversions/ocr-direct-pdf';
import { readPdfContentForOffice } from '../src/lib/conversions/pdf-office';
import { locateLanguageData } from '../src/lib/conversions/ocr-language-data';
import * as onnxHelper from '../src/lib/conversions/ocr-onnx-helper';
import { onnxOcrUnavailableReason } from '../src/lib/conversions/ocr-onnx-helper';
import { createLosslessSandwichPdfFromImage, sortLineBlocksTopological, type OcrLineBlock } from '../src/lib/conversions/ocr-pdf-combiner';
import {
  createLosslessSandwichPdfFromImages,
  createLosslessSandwichPdfFromPdf,
  filterRedoOcrPages,
} from '../src/lib/conversions/ocr-pdf-sandwich';
import { preprocessOcrImage } from '../src/lib/conversions/ocr-preprocess';
import {
  buildRuledTableTextLines,
  detectBorderlessTablesFromLines,
  hasUncoveredRuledTableInk,
  parsePnmView,
  tagRuledTableCells,
} from '../src/lib/conversions/ocr-ruled-table';
import {
  inspectPageTextRenderModes,
  stripInvisibleTextBlocks,
  stripPageInvisibleOcrText,
} from '../src/lib/conversions/ocr-strip-invisible-text';
import { documentToHtml } from '../src/lib/conversions/document-model/html';
import { documentToMarkdown } from '../src/lib/conversions/document-model/markdown';
import { encodePgm } from '../src/lib/conversions/pnm';
import { DecompressionLimitError } from '../src/lib/types';
import { characterErrorRatePercent } from './helpers/ocr-cer';
import { oracleTest } from './helpers/oracle-test';
import { skipUnless } from './helpers/strict-skip';

const FIXTURES = path.join(__dirname, 'fixtures', 'ocr');
const TIMEOUT_MS = 180_000;
const hasEngData = locateLanguageData('eng') !== null;
const engMissing = skipUnless('eng.traineddata (Tesseract English data)', hasEngData);
const onnxEngMissing = skipUnless(
  'ONNX English OCR models and eng.traineddata',
  onnxOcrUnavailableReason(undefined, 'eng') === null && hasEngData
);

function extractPdfText(pdfBuffer: Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-redo-test-'));
  const pdfPath = path.join(dir, 'out.pdf');
  try {
    fs.writeFileSync(pdfPath, pdfBuffer);
    return execFileSync('pdftotext', ['-enc', 'UTF-8', pdfPath, '-'], { encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('Ruled-table uncovered glyph-ink detector (ocr-ruled-table)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await shutdownOcrWorkerPool();
  });

  it('rejects malformed, truncated, or over-budget Netpbm headers cleanly', () => {
    expect(parsePnmView(Buffer.from(''))).toBeNull();
    expect(parsePnmView(Buffer.from('PNG\r\n'))).toBeNull();
    expect(parsePnmView(Buffer.from('P5\n8000 8000\n255\n'))).toBeNull();
    expect(parsePnmView(Buffer.from('P5\n10 10\n255\nshort'))).toBeNull();
    expect(hasUncoveredRuledTableInk(Buffer.from('P5\n10 10\n255\nshort'), [])).toBe(false);
  });

  it('flags a synthetic ruled grid when cell ink is uncovered and stays silent when cells are covered or unruled', () => {
    const width = 600;
    const height = 360;
    const gray = new Uint8Array(width * height).fill(255);
    // Draw 4 horizontal rules (y = 40, 120, 200, 280) and 3 vertical rules (x = 40, 300, 560)
    for (const ry of [40, 120, 200, 280]) {
      for (let x = 40; x <= 560; x++) {
        gray[ry * width + x] = 0;
        gray[(ry + 1) * width + x] = 0;
      }
    }
    for (const rx of [40, 300, 560]) {
      for (let y = 40; y <= 280; y++) {
        gray[y * width + rx] = 0;
        gray[y * width + rx + 1] = 0;
      }
    }
    // Paint short glyph strokes in all 3 rows x 2 cols
    const cellOrigins = [
      [70, 70], [330, 70],
      [70, 150], [330, 150],
      [70, 230], [330, 230],
    ];
    for (const [cx, cy] of cellOrigins) {
      for (let dy = 0; dy < 14; dy++) {
        for (let g = 0; g < 6; g++) {
          for (let dx = 0; dx < 8; dx++) {
            gray[(cy + dy) * width + (cx + g * 14 + dx)] = 10;
          }
        }
      }
    }
    const pnm = encodePgm(gray, width, height);

    // Partial boxes covering only Row 0 -> 67% of cell glyph ink is uncovered -> true
    const partialBlocks: OcrLineBlock[] = [
      {
        text: 'Row0',
        bbox: { x: 65, y: 65, width: 400, height: 24 },
        words: [
          { text: 'Cell00', bbox: { x: 65, y: 65, width: 100, height: 24 }, confidence: 0.96 },
          { text: 'Cell01', bbox: { x: 325, y: 65, width: 100, height: 24 }, confidence: 0.95 },
        ],
      },
    ];
    expect(hasUncoveredRuledTableInk(pnm, partialBlocks)).toBe(true);

    // Medium-gray borders (luminance 140, between 128 and DARK_GRAY_MAX=160) on P5 grayscale must still trigger rescue.
    const grayBorders = new Uint8Array(gray);
    for (const ry of [40, 120, 200, 280]) {
      for (let x = 40; x <= 560; x++) {
        grayBorders[ry * width + x] = 140;
        grayBorders[(ry + 1) * width + x] = 140;
      }
    }
    for (const rx of [40, 300, 560]) {
      for (let y = 40; y <= 280; y++) {
        grayBorders[y * width + rx] = 140;
        grayBorders[y * width + rx + 1] = 140;
      }
    }
    expect(hasUncoveredRuledTableInk(encodePgm(grayBorders, width, height), partialBlocks)).toBe(true);

    // Complete boxes covering all 6 cells -> uncovered ink is 0% -> false
    const completeBlocks: OcrLineBlock[] = cellOrigins.map(([cx, cy], idx) => ({
      text: `Cell${idx}`,
      bbox: { x: cx - 4, y: cy - 4, width: 96, height: 22 },
      words: [{ text: `Cell${idx}`, bbox: { x: cx - 4, y: cy - 4, width: 96, height: 22 }, confidence: 0.95 }],
    }));
    expect(hasUncoveredRuledTableInk(pnm, completeBlocks)).toBe(false);
  });

  it('flags a grid with one dropped cell even when the rest of the page is read, and ignores a speck in a cell', () => {
    const width = 600;
    const height = 360;
    const gray = new Uint8Array(width * height).fill(255);
    for (const ry of [40, 120, 200, 280]) {
      for (let x = 40; x <= 560; x++) {
        gray[ry * width + x] = 0;
        gray[(ry + 1) * width + x] = 0;
      }
    }
    for (const rx of [40, 300, 560]) {
      for (let y = 40; y <= 280; y++) {
        gray[y * width + rx] = 0;
        gray[y * width + rx + 1] = 0;
      }
    }
    const cellOrigins = [
      [70, 70], [330, 70],
      [70, 150], [330, 150],
      [70, 230], [330, 230],
    ];
    for (const [cx, cy] of cellOrigins) {
      for (let dy = 0; dy < 14; dy++) {
        for (let g = 0; g < 6; g++) {
          for (let dx = 0; dx < 8; dx++) gray[(cy + dy) * width + (cx + g * 14 + dx)] = 10;
        }
      }
    }
    const boxesOf = (origins: number[][]): OcrLineBlock[] =>
      origins.map(([cx, cy], idx) => ({
        text: `Cell${idx}`,
        bbox: { x: cx - 4, y: cy - 4, width: 96, height: 22 },
        words: [{ text: `Cell${idx}`, bbox: { x: cx - 4, y: cy - 4, width: 96, height: 22 }, confidence: 0.95 }],
      }));
    // One cell of six has no word at all: 17% of the ink of the grid is uncovered, under the 25% of the grid as a whole, yet a cell is lost.
    expect(hasUncoveredRuledTableInk(encodePgm(gray, width, height), boxesOf(cellOrigins.slice(0, 5)))).toBe(true);
    // The cell is read by a word that stops short of its last third (a cell that lost its end, as `14,2` for `14,250.00`).
    const shortWord = boxesOf(cellOrigins.slice(0, 5));
    const [lx, ly] = cellOrigins[5];
    shortWord.push({ text: 'Cell5', bbox: { x: lx - 4, y: ly - 4, width: 30, height: 22 }, words: [{ text: 'Cell5', bbox: { x: lx - 4, y: ly - 4, width: 30, height: 22 }, confidence: 0.95 }] });
    expect(hasUncoveredRuledTableInk(encodePgm(gray, width, height), shortWord)).toBe(true);
    // All six cells read: silent. A speck of a few pixels in an unread cell is not a cell with text.
    const speck = new Uint8Array(gray);
    for (let dy = 0; dy < 14; dy++) for (let dx = 0; dx < 84; dx++) speck[(150 + dy) * width + 330 + dx] = dy < 3 && dx < 4 ? 10 : 255;
    expect(hasUncoveredRuledTableInk(encodePgm(speck, width, height), boxesOf([...cellOrigins.slice(0, 3), ...cellOrigins.slice(4)]))).toBe(false);
  });

  it.skipIf(engMissing)(
    'detects uncovered cells on table_ruled.png under Tesseract, triggers ONNX second reading, and stays silent on prose',
    async () => {
      const ruledBuf = fs.readFileSync(path.join(FIXTURES, 'table_ruled.png'));
      const preparedRuled = await preprocessOcrImage(ruledBuf, { rescale: true, deskew: true, binarize: false });
      const tesseractOnly = await recognizePage(ruledBuf, 'eng', { detectOrientation: false, enginePath: 'wasm' });
      // Map boxes into prepared coordinates if rescaled, or check via performOcr wire-up below
      expect((tesseractOnly.result.confidence ?? 0)).toBeGreaterThan(0.85);

      const spy = vi.spyOn(onnxHelper, 'recognizePageWithOnnxHelper').mockResolvedValue({
        text: 'Item Qty Unit price Total\nHex bolt M8 x 30 1,500 $0.12 $180.00\nGasket, rubber (set) 48 $7.90 $379.20\nSteel bracket 40 mm 120 $2.35 $282.00\nCable tie 200 mm 2,000 $0.03 $60.00\nShipping and handling 1 $45.50 $45.50\nTotal due (net 30) $946.70',
        confidence: 0.99,
        wordCount: 40,
        lines: ['Item Qty Unit price Total', 'Hex bolt M8 x 30 1,500 $0.12 $180.00'],
        lineBlocks: [
          {
            text: 'Item Qty Unit price Total Hex bolt M8 x 30 1,500 $0.12 $180.00 Gasket, rubber (set) 48 $7.90 $379.20 Steel bracket 40 mm 120 $2.35 $282.00 Cable tie 200 mm 2,000 $0.03 $60.00 Shipping and handling 1 $45.50 $45.50 Total due (net 30) $946.70',
            bbox: { x: 20, y: 20, width: 500, height: 300 },
            words: [
              {
                text: 'Item Qty Unit price Total Hex bolt M8 x 30 1,500 $0.12 $180.00 Gasket, rubber (set) 48 $7.90 $379.20 Steel bracket 40 mm 120 $2.35 $282.00 Cable tie 200 mm 2,000 $0.03 $60.00 Shipping and handling 1 $45.50 $45.50 Total due (net 30) $946.70',
                bbox: { x: 20, y: 20, width: 500, height: 300 },
                confidence: 0.99,
              },
            ],
          },
        ],
      });

      const rescued = await performOcr(ruledBuf, 'eng', undefined, false);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(rescued.text).toContain('Hex bolt M8 x 30');
      expect(rescued.text).toContain('Gasket, rubber');

      // Prose and borderless fixtures must NOT trigger the ONNX helper
      spy.mockClear();
      for (const fixture of ['en_a__clean300.png', 'twocol__clean300.png', 'table_borderless.png']) {
        const buf = fs.readFileSync(path.join(FIXTURES, fixture));
        const prep = await preprocessOcrImage(buf, { rescale: true, deskew: true, binarize: false });
        expect(hasUncoveredRuledTableInk(prep.image, []), fixture).toBe(false);
      }
      await performOcr(fs.readFileSync(path.join(FIXTURES, 'en_a__clean300.png')), 'eng', undefined, false);
      expect(spy).not.toHaveBeenCalled();
      expect(preparedRuled.image.byteLength).toBeGreaterThan(1000);
    },
    TIMEOUT_MS
  );

  it.skipIf(onnxEngMissing)(
    'automatically rescues table_ruled.png via default English recognition when ONNX models are installed',
    async () => {
      const ruledBuf = fs.readFileSync(path.join(FIXTURES, 'table_ruled.png'));
      const truth = fs.readFileSync(path.join(FIXTURES, 'table_ruled.gt.txt'), 'utf8');
      const result = await performOcr(ruledBuf, 'eng', undefined, false);
      expect(characterErrorRatePercent(truth.replace(/\s+/g, ''), result.text.replace(/\s+/g, ''))).toBeLessThanOrEqual(2);
      expect(wordF1(truth, result.text)).toBeGreaterThanOrEqual(0.98);
    },
    TIMEOUT_MS
  );
});

describe('Prior invisible OCR (3 Tr) layer stripping and ocrMode=redo (ocr-strip-invisible-text)', () => {
  it('strips 3 Tr BT..ET blocks while keeping visible 0 Tr text and graphics state intact', () => {
    const stream = Buffer.from(
      'q 1 0 0 1 0 0 cm /Im0 Do Q\n' +
        'BT /F1 12 Tf 1 0 0 1 48 700 Tm (VISIBLE BORN DIGITAL HEADING) Tj ET\n' +
        'q 3 Tr BT /ECToUnicodeFont 11 Tf 1 0 0 1 48 640 Tm <004F004C0044> Tj ET Q\n',
      'latin1'
    );
    const res = stripInvisibleTextBlocks(stream);
    expect(res.strippedInvisibleBlocks).toBe(1);
    expect(res.visibleTextBlocks).toBe(1);
    const out = Buffer.from(res.bytes).toString('latin1');
    expect(out).toContain('VISIBLE BORN DIGITAL HEADING');
    expect(out).toContain('/Im0 Do');
    expect(out).not.toContain('<004F004C0044>');
  });

  it('rejects a compressed content stream exceeding the 32 MiB decompression cap', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 200]);
    const hugeZeros = Buffer.alloc(33 * 1024 * 1024, 0x20);
    const compressed = zlib.deflateSync(hugeZeros, { level: 1 });
    const stream = doc.context.stream(compressed, { Filter: 'FlateDecode' });
    page.node.set(PDFName.of('Contents'), doc.context.register(stream));
    expect(() => stripPageInvisibleOcrText(page)).toThrow(DecompressionLimitError);
  });

  describe.skipIf(engMissing)('with eng.traineddata installed', () => {
    oracleTest(
      'replaces a prior wrong 3 Tr OCR layer on redo without duplicating visible vector text on hybrid PDFs',
      ['pdftotext', 'tesseract'],
      async () => {
        // Build a scan image reading "FRESH SCAN OCR 7741"
      const scanPng = await sharp(
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="180">' +
            '<rect width="640" height="180" fill="#ffffff"/>' +
            '<text x="36" y="110" font-family="DejaVu Sans, Arial, sans-serif" font-size="44" fill="#000000">FRESH SCAN OCR 7741</text>' +
            '</svg>'
        )
      )
        .png()
        .toBuffer();

      // Wrap scanPng in a sandwich PDF carrying a WRONG prior 3 Tr layer ("STALE GARBLED LAYER 9999")
      const staleSandwich = await createLosslessSandwichPdfFromImage(scanPng, {
        text: 'STALE GARBLED LAYER 9999',
        confidence: 0.5,
        wordCount: 4,
        lines: ['STALE GARBLED LAYER 9999'],
        imageWidth: 640,
        imageHeight: 180,
        lineBlocks: [
          {
            text: 'STALE GARBLED LAYER 9999',
            bbox: { x: 36, y: 70, width: 520, height: 44 },
            words: [
              { text: 'STALE', bbox: { x: 36, y: 70, width: 110, height: 44 }, confidence: 0.5 },
              { text: 'GARBLED', bbox: { x: 160, y: 70, width: 150, height: 44 }, confidence: 0.5 },
              { text: 'LAYER', bbox: { x: 325, y: 70, width: 110, height: 44 }, confidence: 0.5 },
              { text: '9999', bbox: { x: 450, y: 70, width: 90, height: 44 }, confidence: 0.5 },
            ],
          },
        ],
      });
      expect(extractPdfText(staleSandwich)).toContain('STALE GARBLED LAYER 9999');

      // Assemble a 2-page hybrid PDF:
      //   Page 1: visible 0 Tr born-digital vector text ("VECTOR HEADER 314159")
      //   Page 2: copied from staleSandwich (scan image + stale 3 Tr OCR layer)
      const hybridDoc = await PDFDocument.create();
      const font = await hybridDoc.embedFont(StandardFonts.Helvetica);
      const p1 = hybridDoc.addPage([612, 300]);
      p1.drawText('VECTOR HEADER 314159 PRESERVED ONCE', { x: 40, y: 200, size: 18, font, color: rgb(0, 0, 0) });
      const staleLoaded = await PDFDocument.load(staleSandwich);
      const [copiedScanPage] = await hybridDoc.copyPages(staleLoaded, [0]);
      hybridDoc.addPage(copiedScanPage);
      const hybridBytes = Buffer.from(await hybridDoc.save());

      // Run ocrMode: 'redo' -> Page 1 keeps VECTOR HEADER 314159 ONCE, Page 2 drops STALE 9999 and gains FRESH 7741
      const rebuilt = await convertFile(
        hybridBytes,
        'pdf',
        'pdf',
        { ocrEnabled: true, ocrLanguage: 'eng', ocrMode: 'redo' },
        'hybrid.pdf'
      );
      const extracted = extractPdfText(rebuilt.buffer);
      const vectorMatches = extracted.match(/314159/g) ?? [];
      expect(vectorMatches).toHaveLength(1);
      expect(extracted).not.toContain('STALE');
      expect(extracted).not.toContain('9999');
      expect(extracted.toUpperCase()).toContain('FRESH');
      expect(extracted).toContain('7741');

      // Direct createLosslessSandwichPdfFromPdf in 'redo' mode strips prior 3 Tr layers, whereas default leaves both readable
      const redoneDirect = await createLosslessSandwichPdfFromPdf(
        staleSandwich,
        new Map([
          [
            1,
            {
              text: 'REPLACED CLEAN 8888',
              confidence: 0.99,
              wordCount: 3,
              lines: ['REPLACED CLEAN 8888'],
              imageWidth: 640,
              imageHeight: 180,
              lineBlocks: [
                {
                  text: 'REPLACED CLEAN 8888',
                  bbox: { x: 36, y: 70, width: 420, height: 44 },
                  words: [
                    { text: 'REPLACED', bbox: { x: 36, y: 70, width: 160, height: 44 }, confidence: 0.99 },
                    { text: 'CLEAN', bbox: { x: 210, y: 70, width: 110, height: 44 }, confidence: 0.99 },
                    { text: '8888', bbox: { x: 335, y: 70, width: 90, height: 44 }, confidence: 0.99 },
                  ],
                },
              ],
            },
          ],
        ]),
        { ocrMode: 'redo' }
      );
      const redoneText = extractPdfText(redoneDirect);
      expect(redoneText).not.toContain('STALE');
      expect(redoneText).toContain('REPLACED CLEAN 8888');
    },
    TIMEOUT_MS
  );
  });

  it('traverses Form XObjects when stripping prior 3 Tr invisible OCR text and handles cyclic references safely', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 300]);
    const formBytes = Buffer.from(
      'BT /F1 12 Tf 1 0 0 1 20 200 Tm (VISIBLE FORM TITLE) Tj ET\n' +
        'q 3 Tr BT /F1 12 Tf 1 0 0 1 20 150 Tm (STALE FORM OCR LAYER) Tj ET Q\n',
      'latin1'
    );
    const formStream = doc.context.flateStream(formBytes, {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 400, 300],
    });
    const formRef = doc.context.register(formStream);
    // Add a cyclic self-reference in the Form XObject's own Resources to verify cycle termination.
    const formResources = doc.context.obj({ XObject: { SelfForm: formRef } });
    formStream.dict.set(PDFName.of('Resources'), formResources);
    page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Fm0: formRef } }));
    const pageStream = doc.context.flateStream(Buffer.from('q /Fm0 Do Q\n', 'latin1'));
    page.node.set(PDFName.of('Contents'), doc.context.register(pageStream));

    const modesBefore = inspectPageTextRenderModes(page);
    expect(modesBefore).toEqual({ invisibleTextBlocks: 1, visibleTextBlocks: 1 });

    const stripped = stripPageInvisibleOcrText(page);
    expect(stripped).toEqual({ strippedInvisibleBlocks: 1, visibleTextBlocks: 1 });

    const modesAfter = inspectPageTextRenderModes(page);
    expect(modesAfter).toEqual({ invisibleTextBlocks: 0, visibleTextBlocks: 1 });

    // Confirm the updated Form XObject kept /Subtype /Form and dropped the 3 Tr text.
    const reloaded = await PDFDocument.load(await doc.save());
    const afterReload = inspectPageTextRenderModes(reloaded.getPage(0));
    expect(afterReload).toEqual({ invisibleTextBlocks: 0, visibleTextBlocks: 1 });
  });

  it('skips purely digital pages in filterRedoOcrPages before running OCR while retaining scanned and 3 Tr pages', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    // Page 1: purely born-digital visible text (0 Tr) -> must be skipped before OCR.
    const p1 = doc.addPage([400, 200]);
    p1.drawText('BORN DIGITAL PAGE ONLY', { x: 20, y: 100, size: 14, font, color: rgb(0, 0, 0) });
    // Page 2: image-only page (no text blocks) -> must remain candidate for OCR.
    doc.addPage([400, 200]);
    // Page 3: prior invisible 3 Tr OCR text -> must remain candidate for redo OCR.
    const p3 = doc.addPage([400, 200]);
    const invStream = doc.context.flateStream(
      Buffer.from('q 3 Tr BT /F1 12 Tf 1 0 0 1 20 100 Tm (OLD OCR) Tj ET Q\n', 'latin1')
    );
    p3.node.set(PDFName.of('Contents'), doc.context.register(invStream));

    const pdfBytes = Buffer.from(await doc.save());
    const kept = await filterRedoOcrPages(pdfBytes, [1, 2, 3]);
    expect(kept).toEqual([2, 3]);
  });

  it('applies lossless /Rotate in createLosslessSandwichPdfFromImages when ocrDetectOrientation is true', async () => {
    const pageImg = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const rotatedOcr = {
      text: 'Rotated Page',
      confidence: 0.95,
      wordCount: 2,
      lines: ['Rotated Page'],
      imageWidth: 200,
      imageHeight: 100,
      orientation: { status: 'applied' as const, rotationApplied: 90 as const, confidence: 8.5, suggestedRotation: 90 as const },
      lineBlocks: [
        {
          text: 'Rotated Page',
          bbox: { x: 10, y: 10, width: 120, height: 24 },
          words: [{ text: 'Rotated', bbox: { x: 10, y: 10, width: 60, height: 24 }, confidence: 0.95 }],
        },
      ],
    };
    const withRotate = await createLosslessSandwichPdfFromImages(
      [{ image: pageImg, ocrResult: rotatedOcr }],
      { ocrDetectOrientation: true },
      'rotated'
    );
    const loadedWithRotate = await PDFDocument.load(withRotate);
    expect(loadedWithRotate.getPage(0).getRotation().angle).toBe(90);

    const withoutRotate = await createLosslessSandwichPdfFromImages(
      [{ image: pageImg, ocrResult: rotatedOcr }],
      {},
      'unrotated'
    );
    const loadedWithoutRotate = await PDFDocument.load(withoutRotate);
    expect(loadedWithoutRotate.getPage(0).getRotation().angle).toBe(0);
  });
});

describe('Borderless table column recovery via whitespace-gutter projection (ocr-ruled-table)', () => {
  const makeRowLine = (y: number, cols: Array<[x: number, width: number, text: string]>): OcrLineBlock => {
    const words = cols.flatMap(([x, width, text]) => {
      const parts = text.split(' ');
      const partW = Math.max(10, Math.floor((width - (parts.length - 1) * 6) / parts.length));
      return parts.map((part, idx) => ({
        text: part,
        confidence: 0.96,
        bbox: { x: x + idx * (partW + 6), y, width: partW, height: 22 },
      }));
    });
    const x0 = cols[0][0];
    const last = cols[cols.length - 1];
    return {
      text: cols.map((c) => c[2]).join(' '),
      bbox: { x: x0, y, width: last[0] + last[1] - x0, height: 22 },
      words,
    };
  };

  it('recovers all 4 columns of a borderless invoice table into a structured TableBlock for Markdown and HTML', () => {
    const invoiceLines: OcrLineBlock[] = [
      makeRowLine(80, [[40, 180, 'Item'], [320, 60, 'Qty'], [460, 120, 'Unit price'], [660, 90, 'Total']]),
      makeRowLine(120, [[40, 180, 'Copper pipe'], [320, 60, '120'], [460, 90, '4.50'], [660, 100, '540.00']]),
      makeRowLine(160, [[40, 170, 'Valve DN50'], [320, 50, '16'], [460, 90, '38.20'], [660, 100, '611.20']]),
      makeRowLine(200, [[40, 190, 'Pump seal kit'], [320, 40, '8'], [460, 90, '72.00'], [660, 100, '576.00']]),
      makeRowLine(240, [[40, 170, 'Gasket set'], [320, 50, '40'], [460, 90, '6.75'], [660, 100, '270.00']]),
    ];

    const tables = detectBorderlessTablesFromLines(invoiceLines, 820);
    expect(tables).toHaveLength(1);
    expect(tables[0].hasHeader).toBe(true);
    expect(tables[0].columnWidths).toHaveLength(4);
    expect(tables[0].rows).toEqual([
      ['Item', 'Qty', 'Unit price', 'Total'],
      ['Copper pipe', '120', '4.50', '540.00'],
      ['Valve DN50', '16', '38.20', '611.20'],
      ['Pump seal kit', '8', '72.00', '576.00'],
      ['Gasket set', '40', '6.75', '270.00'],
    ]);

    const model = {
      sections: [{ columns: 1, blocks: [tables[0].tableBlock] }],
      images: [],
      pageWidthPt: 820,
      pageHeightPt: 400,
      margins: { top: 20, right: 20, bottom: 20, left: 20 },
      bodySize: 11,
      bodyFont: 'sans' as const,
      headingSizes: [],
      pageCount: 1,
    };
    const md = documentToMarkdown(model);
    expect(md).toContain('| Item | Qty | Unit price | Total |');
    expect(md).toContain('| Copper pipe | 120 | 4.50 | 540.00 |');
    const html = documentToHtml(model, 'invoice');
    expect(html).toContain('<th>Qty</th><th>Unit price</th>');
    expect(html).toContain('<td>120</td><td>4.50</td><td>540.00</td>');
  });

  it('produces zero false positives on two-column and three-column prose newsletters', () => {
    const twoColProse: OcrLineBlock[] = [
      makeRowLine(80, [
        [40, 340, 'The committee reviewed the quarterly report on'],
        [440, 340, 'Photosynthesis converts light energy into chemical'],
      ]),
      makeRowLine(115, [
        [40, 340, 'March and approved a budget for the regional'],
        [440, 340, 'energy stored in glucose during the reactions'],
      ]),
      makeRowLine(150, [
        [40, 340, 'water project delays at the northern station'],
        [440, 340, 'where water is split and oxygen is released'],
      ]),
      makeRowLine(185, [
        [40, 340, 'were attributed to supplier shortages before'],
        [440, 340, 'while the Calvin cycle fixes carbon dioxide'],
      ]),
    ];
    expect(detectBorderlessTablesFromLines(twoColProse, 820)).toEqual([]);

    const threeColProse: OcrLineBlock[] = [
      makeRowLine(80, [
        [30, 220, 'The committee met on Tuesday morning'],
        [300, 220, 'Volunteers will sweep the access road'],
        [570, 220, 'Members asked for written estimates'],
      ]),
      makeRowLine(115, [
        [30, 220, 'and approved the revised paint schedule'],
        [300, 220, 'before the autumn open day event starts'],
        [570, 220, 'from each vendor within working days'],
      ]),
      makeRowLine(150, [
        [30, 220, 'while rust on the lantern gallery rail'],
        [300, 220, 'the treasurer noted fuel costs had fallen'],
        [570, 220, 'the next meeting is set for first week'],
      ]),
    ];
    expect(detectBorderlessTablesFromLines(threeColProse, 820)).toEqual([]);
  });

  it('tags bordered table cells via hRules/vRules so column-major blocks reorder row-by-row while headers and footers stay outside (policy 647)', () => {
    const width = 600;
    const height = 420;
    const gray = new Uint8Array(width * height).fill(255);
    for (const ry of [80, 160, 240, 320]) {
      for (let x = 40; x <= 560; x++) {
        gray[ry * width + x] = 0;
        gray[(ry + 1) * width + x] = 0;
      }
    }
    for (const rx of [40, 220, 400, 560]) {
      for (let y = 80; y <= 320; y++) {
        gray[y * width + rx] = 0;
        gray[y * width + rx + 1] = 0;
      }
    }
    const pnm = encodePgm(gray, width, height);
    const makeCell = (text: string, x: number, y: number): OcrLineBlock => ({
      text,
      bbox: { x, y, width: 90, height: 22 },
      words: [{ text, bbox: { x, y, width: 90, height: 22 }, confidence: 0.95 }],
    });
    // Simulate column-major Tesseract order: title, then col0 (r0..r2), col1 (r0..r2), col2 (r0..r2), then footer.
    const columnMajor: OcrLineBlock[] = [
      makeCell('Medal Table', 220, 20),
      makeCell('Country', 60, 110),
      makeCell('USA', 60, 190),
      makeCell('KOR', 60, 270),
      makeCell('Gold', 240, 110),
      makeCell('40', 240, 190),
      makeCell('13', 240, 270),
      makeCell('Silver', 420, 110),
      makeCell('44', 420, 190),
      makeCell('9', 420, 270),
      makeCell('Source: Games', 220, 360),
    ];
    const { lineBlocks: tagged, taggedCount } = tagRuledTableCells(pnm, columnMajor);
    expect(taggedCount).toBe(9);
    expect(tagged[0].tableId).toBeUndefined();
    expect(tagged[tagged.length - 1].tableId).toBeUndefined();
    expect(tagged[1].bbox.tableCell).toEqual({ rowIndex: 0, colIndex: 0 });
    expect(tagged[5].bbox.tableCell).toEqual({ rowIndex: 1, colIndex: 1 });

    const sorted = sortLineBlocksTopological(tagged, width, height);
    expect(sorted.map((b) => b.text)).toEqual([
      'Medal Table',
      'Country', 'Gold', 'Silver',
      'USA', '40', '44',
      'KOR', '13', '9',
      'Source: Games',
    ]);
    const projected = buildRuledTableTextLines(sorted);
    expect(projected.lines).toEqual([
      'Medal Table',
      'Country Gold Silver',
      'USA 40 44',
      'KOR 13 9',
      'Source: Games',
    ]);
  });

  it('ignores thick solid scanner margins and filled halftone blocks (> 20 px) instead of splitting them into fake table rules (policy 648)', () => {
    const width = 800;
    const height = 600;
    const gray = new Uint8Array(width * height).fill(255);
    // Top 8 px edge, 120 px solid black bottom scanner margin, and 45 px solid black right margin + dark photo strips.
    for (let y = 4; y < 12; y++) gray.fill(0, y * width + 4, y * width + width - 4);
    for (let y = 470; y < 590; y++) gray.fill(0, y * width + 4, y * width + width - 4);
    for (let y = 12; y < 470; y++) {
      for (let x = 750; x < 795; x++) gray[y * width + x] = 0;
      for (let x = 180; x < 210; x++) gray[y * width + x] = 0;
    }
    const pnm = encodePgm(gray, width, height);
    const proseBlocks: OcrLineBlock[] = [
      {
        text: 'Magazine column line one',
        bbox: { x: 260, y: 120, width: 220, height: 22 },
        words: [{ text: 'Magazine', bbox: { x: 260, y: 120, width: 100, height: 22 }, confidence: 0.96 }],
      },
      {
        text: 'Magazine column line two',
        bbox: { x: 260, y: 160, width: 220, height: 22 },
        words: [{ text: 'Magazine', bbox: { x: 260, y: 160, width: 100, height: 22 }, confidence: 0.96 }],
      },
    ];
    expect(hasUncoveredRuledTableInk(pnm, proseBlocks)).toBe(false);
    expect(tagRuledTableCells(pnm, proseBlocks).taggedCount).toBe(0);
  });
});

describe('OCR AbortSignal propagation and pdf-office redo digital-page guard (policy 653)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('aborts renderOcrSearchablePdf and image-to-hocr OCR early when options.signal is already aborted', async () => {
    const png = await sharp({ create: { width: 32, height: 16, channels: 3, background: { r: 255, g: 255, b: 255 } } })
      .png()
      .toBuffer();
    const controller = new AbortController();
    controller.abort(new Error('cancelled by caller'));

    const recognizeSpy = vi.spyOn(ocrMod, 'recognizePage');
    const performSpy = vi.spyOn(ocrMod, 'performOcr');

    await expect(
      renderOcrSearchablePdf(png, { ocrEnabled: true, ocrLanguage: 'eng', signal: controller.signal }, 'scan', true)
    ).rejects.toThrow('cancelled by caller');
    expect(recognizeSpy).not.toHaveBeenCalled();

    await expect(
      convertFile(png, 'png', 'hocr', { ocrEnabled: true, ocrLanguage: 'eng', signal: controller.signal }, 'scan.png')
    ).rejects.toThrow('cancelled by caller');
    expect(performSpy).not.toHaveBeenCalled();
  });

  it('preserves digital vector PDF layout in readPdfContentForOffice when ocrMode is redo', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.drawText('Digital vector invoice line one with clear selectable text.', {
      x: 50,
      y: 720,
      size: 14,
      font,
      color: rgb(0, 0, 0),
    });
    const digitalPdf = Buffer.from(await doc.save());

    const ocrSpy = vi.spyOn(ocrMod, 'recognizeRenderedPdfPages');
    const content = await readPdfContentForOffice(digitalPdf, {
      ocrEnabled: true,
      ocrMode: 'redo',
      ocrLanguage: 'eng',
    });

    expect(ocrSpy).not.toHaveBeenCalled();
    expect(content.kind).toBe('layout');
    if (content.kind === 'layout') {
      expect(content.extracted.text).toContain('Digital vector invoice line one');
    }
  });
});
