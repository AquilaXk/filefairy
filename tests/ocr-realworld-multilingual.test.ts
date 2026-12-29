import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { convertDocument, extractTextFromPdf } from '../src/lib/conversions/document';
import {
  performOcr,
  performSmartMultiPagePdfOcr,
  recognizePage,
  shutdownOcrWorkerPool,
} from '../src/lib/conversions/ocr';
import { exportAlto, exportHocr } from '../src/lib/conversions/ocr-export';
import {
  mergeHorizontalRowFragments,
  normalizeVisualRtlLineBlock,
  normalizeVisualRtlWord,
  planDetectorSize,
  releaseOnnxOcr,
  shouldRotateVerticalBox,
  type RotatedBox,
} from '../src/lib/conversions/ocr-onnx';
import {
  ARABIC_DIGIT_MIN_SEPARATOR_PROB,
  detectUnconsumedInkIslands,
  isAcceptedWesternNumericRescue,
  MAX_ARABIC_DIGIT_ISLANDS_PER_LINE,
  normalizeWesternNumericText,
  slicePlanarStrip,
} from '../src/lib/conversions/ocr-onnx-arabic-digits';
import { onnxOcrModelDirectory, onnxOcrUnavailableReason } from '../src/lib/conversions/ocr-onnx-helper';
import { prepareOnnxInput, recognizePageOnnx } from '../src/lib/conversions/ocr-onnx-input';
import { createLosslessSandwichPdfFromPdf } from '../src/lib/conversions/ocr-pdf-sandwich';
import { sortLineBlocksTopological, type OcrLineBlock } from '../src/lib/conversions/ocr-pdf-combiner';
import { characterErrorRatePercent } from './helpers/ocr-cer';
import { skipUnless, skipWithoutTools } from './helpers/strict-skip';
import { validateAlto44 } from './helpers/xml-oracle';

const REALWORLD_DIR = path.join(__dirname, 'fixtures', 'ocr', 'realworld');
const MANIFEST_PATH = path.join(REALWORLD_DIR, 'MANIFEST.json');
const TIMEOUT_MS = 180_000;

interface ManifestSample {
  file: string;
  sourceUrl: string;
  sha256: string;
  bytes: number;
  license: string;
  category: string;
  expectedHighlights: string[];
}

interface RealworldManifest {
  schemaVersion: number;
  description: string;
  samples: ManifestSample[];
}

function readRealworld(file: string): Buffer {
  return fs.readFileSync(path.join(REALWORLD_DIR, file));
}

const modelDir = onnxOcrModelDirectory();
const allScriptModelsReady = (['kor', 'eng', 'cjk', 'latin', 'arabic', 'eslav'] as const).every(
  (rec) => onnxOcrUnavailableReason(modelDir, rec) === null
);
const multilingualModelsMissing = skipUnless(
  `all 6 ONNX OCR script recognizers in ${modelDir}`,
  allScriptModelsReady
);
const pdfToolsMissing = skipWithoutTools('pdftoppm', 'pdfinfo', 'tesseract');

afterAll(async () => {
  await releaseOnnxOcr();
  await shutdownOcrWorkerPool();
});

describe('realworld OCR fixture manifest integrity and licensing', () => {
  it('verifies SHA-256, byte count, compact size, and permissive Apache-2.0 / Public Domain provenance for every fixture', () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as RealworldManifest;
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.samples.length).toBeGreaterThanOrEqual(18);
    let totalBytes = 0;
    for (const entry of manifest.samples) {
      const fullPath = path.join(REALWORLD_DIR, entry.file);
      expect(fs.existsSync(fullPath), `${entry.file} must exist`).toBe(true);
      const data = fs.readFileSync(fullPath);
      expect(data.length, `${entry.file} byte length`).toBe(entry.bytes);
      expect(data.length, `${entry.file} must stay compact <= 500 KB`).toBeLessThanOrEqual(512_000);
      const digest = crypto.createHash('sha256').update(data).digest('hex');
      expect(digest, `${entry.file} sha256`).toBe(entry.sha256);
      expect(entry.sourceUrl).toMatch(/^https:\/\/raw\.githubusercontent\.com\//);
      expect(entry.license).toMatch(/^(Apache-2\.0|Public Domain)/);
      expect(entry.license).not.toMatch(/CC-BY-SA|GPL/i);
      expect(entry.expectedHighlights.length).toBeGreaterThan(0);
      totalBytes += data.length;
    }
    expect(totalBytes).toBeLessThanOrEqual(1_600_000);
  });
});

describe('OCR parity unit contracts (Arabic hyphenated dates, vertical guard, BiDi, export, dark-mode, receipts, PDF /Rotate)', () => {
  it('masks consumed columns in slicePlanarStrip, bridges thin hyphens, and normalizes hyphenated numeric rescues', () => {
    const stripWidth = 140;
    const plane = 48 * stripWidth;
    const strip = new Float32Array(3 * plane).fill(1);
    // Paint dark adjacent Arabic stroke at x=25..29 (inside consumed mask) and digit ink at x=34..90.
    for (let c = 0; c < 3; c++) {
      for (let y = 8; y < 40; y++) {
        for (let x = 25; x < 30; x++) strip[c * plane + y * stripWidth + x] = -1;
        for (let x = 34; x < 90; x++) strip[c * plane + y * stripWidth + x] = -0.8;
      }
    }
    const consumed = new Uint8Array(stripWidth);
    for (let x = 24; x < 31; x++) consumed[x] = 1;
    const sliced = slicePlanarStrip(strip, stripWidth, 34, 90, 8, consumed);
    // Consumed adjacent Arabic columns inside left padding [26..30] are blanked back to paper (+1).
    for (let x = 26; x <= 30; x++) {
      const dx = x - sliced.sliceStart;
      expect(sliced.data[20 * sliced.width + dx]).toBeCloseTo(1, 5);
    }
    // Unconsumed digit column at x=40 stays dark (-0.8).
    expect(sliced.data[20 * sliced.width + (40 - sliced.sliceStart)]).toBeCloseTo(-0.8, 5);

    // Thin anti-aliased hyphen gap (16 px with 1 px ink in middle) bridges into one island and passes hyphen density gate.
    const colInk = new Int32Array(300);
    for (let x = 30; x < 62; x++) colInk[x] = 18; // "2026"
    for (let x = 66; x < 74; x++) colInk[x] = 1; // thin anti-aliased "-"
    for (let x = 78; x < 94; x++) colInk[x] = 18; // "12"
    for (let x = 98; x < 106; x++) colInk[x] = 1; // thin anti-aliased "-"
    for (let x = 110; x < 126; x++) colInk[x] = 18; // "27"
    const islands = detectUnconsumedInkIslands({ text: '', confidence: 0, steps: 60, chars: [] }, colInk, 300);
    expect(islands).toEqual([{ start: 30, end: 126 }]);

    // Unicode dashes, separator-adjacent spaces, and separator softmax floor >= 0.45 pass while digit < 0.70 and "12 34" reject.
    expect(normalizeWesternNumericText('2026– 12 − 27')).toBe('2026-12-27');
    const mkLine = (text: string, probs: number[]) => ({
      text,
      confidence: probs.reduce((a, b) => a + b, 0) / probs.length,
      steps: 30,
      chars: [...text].map((char, idx) => ({ char, step: idx * 2 + 1, probability: probs[idx] })),
    });
    expect(
      isAcceptedWesternNumericRescue(
        mkLine('2026- 12-27', [0.98, 0.98, 0.98, 0.98, ARABIC_DIGIT_MIN_SEPARATOR_PROB, 0.2, 0.98, 0.98, 0.5, 0.98, 0.98])
      )
    ).toBe(true);
    expect(
      isAcceptedWesternNumericRescue(
        mkLine('2026–12−27', [0.97, 0.97, 0.97, 0.97, 0.52, 0.97, 0.97, 0.48, 0.97, 0.97])
      )
    ).toBe(true);
    expect(
      isAcceptedWesternNumericRescue(mkLine('2026-12-27', [0.99, 0.99, 0.99, 0.99, 0.44, 0.99, 0.99, 0.99, 0.99, 0.99]))
    ).toBe(false);
    expect(
      isAcceptedWesternNumericRescue(mkLine('2026-12-27', [0.99, 0.99, 0.99, 0.69, 0.99, 0.99, 0.99, 0.99, 0.99, 0.99]))
    ).toBe(false);
    expect(isAcceptedWesternNumericRescue(mkLine('12 34', [0.99, 0.99, 0.99, 0.99, 0.99]))).toBe(false);

    // Policy 648: overhanging Arabic glyph ink contiguous with a consumed character (`x=285..286` next to peak `x=291`)
    // is masked as consumed without crossing the inter-word whitespace gap (`x=274..284`), so `2026-12-27` stays clean.
    const line3Ink = new Int32Array(383);
    for (let x = 20; x <= 80; x++) line3Ink[x] = 10; // left Arabic word
    for (let x = 91; x <= 273; x++) line3Ink[x] = 14; // embedded date "2026-12-27"
    // 11-px inter-word blank gap at x=274..284 (<= 12 px bridgeGap), followed by Arabic word starting at x=285
    for (let x = 285; x <= 358; x++) line3Ink[x] = 11;
    const arLine = {
      text: 'يئاهنخيراتلا',
      confidence: 0.98,
      steps: 48,
      chars: [
        { char: 'ي', step: 3, probability: 0.99 },
        { char: 'ئ', step: 5, probability: 0.99 },
        { char: 'ا', step: 6, probability: 0.99 },
        { char: 'ه', step: 7, probability: 0.99 },
        { char: 'ن', step: 9, probability: 0.99 },
        { char: 'خ', step: 36, probability: 0.99 }, // cx ~ 291 -> radius 4 covers [287..295]; contiguous expand covers [285..286]
        { char: 'ي', step: 38, probability: 0.99 },
        { char: 'ر', step: 40, probability: 0.99 },
        { char: 'ا', step: 41, probability: 0.99 },
        { char: 'ت', step: 42, probability: 0.99 },
        { char: 'ل', step: 43, probability: 0.99 },
        { char: 'ا', step: 45, probability: 0.99 },
      ],
    };
    expect(detectUnconsumedInkIslands(arLine, line3Ink, 383)).toEqual([{ start: 91, end: 274 }]);
  });

  it('guards vertical box rotation by script/height, merges tight Arabic row fragments, and disables RTL tategaki mode', () => {
    const shortTallFrag: RotatedBox = { cx: 100, cy: 150, width: 22, height: 48, angle: 0, score: 0.9 };
    const tallSidewaysLine: RotatedBox = { cx: 100, cy: 300, width: 32, height: 320, angle: 0, score: 0.9 };

    expect(shouldRotateVerticalBox(shortTallFrag, 'arabic', 46)).toBe(false);
    expect(shouldRotateVerticalBox(tallSidewaysLine, 'arabic', null)).toBe(false);
    expect(shouldRotateVerticalBox(shortTallFrag, 'eng', 46)).toBe(false);
    expect(shouldRotateVerticalBox(tallSidewaysLine, 'eng', null)).toBe(true);
    expect(shouldRotateVerticalBox(shortTallFrag, 'cjk', 46)).toBe(true);
    expect(shouldRotateVerticalBox(shortTallFrag, 'kor', 46)).toBe(true);

    // 4 tight Arabic sub-word fragments on row 1 (y=120) merge into 1 line; separate row 2 (y=170) stays distinct.
    const boxes: RotatedBox[] = [
      { cx: 100, cy: 120, width: 28, height: 44, angle: 0, score: 0.9 },
      { cx: 132, cy: 121, width: 30, height: 44, angle: 0, score: 0.92 },
      { cx: 168, cy: 119, width: 28, height: 44, angle: 0, score: 0.91 },
      { cx: 204, cy: 120, width: 32, height: 44, angle: 0, score: 0.93 },
      { cx: 150, cy: 172, width: 140, height: 44, angle: 0, score: 0.95 },
    ];
    const merged = mergeHorizontalRowFragments(boxes, 'arabic', 800);
    expect(merged).toHaveLength(2);
    const topRow = merged.find((b) => Math.abs(b.cy - 120) < 5)!;
    expect(topRow.width).toBeCloseTo(134, 1);

    // RTL tall fragments inside a single column do not flip sortLineBlocksTopological into vertical tategaki mode.
    // (In vertical mode, dx = 110 - 80 = 30 > 15 would place 'التاريخ' before 'المبلغ'; horizontal mode sorts by y.)
    const rtlTallBlocks: OcrLineBlock[] = [
      { text: 'التاريخ', bbox: { x: 110, y: 120, width: 24, height: 48 }, words: [{ text: 'التاريخ', bbox: { x: 110, y: 120, width: 24, height: 48 } }] },
      { text: 'المبلغ', bbox: { x: 80, y: 40, width: 24, height: 48 }, words: [{ text: 'المبلغ', bbox: { x: 80, y: 40, width: 24, height: 48 } }] },
    ];
    const sortedRtl = sortLineBlocksTopological(rtlTallBlocks, 400, 300);
    expect(sortedRtl.map((b) => b.text)).toEqual(['المبلغ', 'التاريخ']);
  });

  it('preserves RTL BiDi emails/URLs/currencies/brackets/USD-number runs and fixes ALTO RTL <SP> and 180-deg baselines', () => {
    expect(normalizeVisualRtlWord('user@example.com')).toBe('user@example.com');
    expect(normalizeVisualRtlWord('https://example.com/a_b?k=1&v=2#top')).toBe('https://example.com/a_b?k=1&v=2#top');
    expect(normalizeVisualRtlWord('$12,500.50')).toBe('$12,500.50');
    expect(normalizeVisualRtlWord('(2026)')).toBe('(2026)');
    expect(normalizeVisualRtlWord('[100]')).toBe('[100]');
    expect(normalizeVisualRtlWord('(ابحرم)')).toBe('(مرحبا)');

    const visualRtlLine: OcrLineBlock = {
      text: 'USD 12,500.50 غلبملا',
      bbox: { x: 20, y: 20, width: 320, height: 30 },
      words: [
        { text: 'USD', confidence: 0.96, bbox: { x: 20, y: 20, width: 50, height: 30 } },
        { text: '12,500.50', confidence: 0.97, bbox: { x: 80, y: 20, width: 110, height: 30 } },
        { text: 'غلبملا', confidence: 0.95, bbox: { x: 210, y: 20, width: 120, height: 30 } },
      ],
    };
    const logicalLine = normalizeVisualRtlLineBlock(visualRtlLine);
    expect(logicalLine.text).toBe('المبلغ USD 12,500.50');
    expect(logicalLine.words.map((w) => w.text)).toEqual(['المبلغ', 'USD', '12,500.50']);

    // Tesseract-style visual RTL block also preserves `USD 12,500.50` through sortLineBlocksTopological.
    const tessRtlBlock: OcrLineBlock = {
      text: 'USD 12,500.50 المبلغ النهائي',
      bbox: { x: 20, y: 20, width: 420, height: 30 },
      words: [
        { text: 'USD', bbox: { x: 20, y: 20, width: 50, height: 30 } },
        { text: '12,500.50', bbox: { x: 80, y: 20, width: 100, height: 30 } },
        { text: 'النهائي', bbox: { x: 200, y: 20, width: 90, height: 30 } },
        { text: 'المبلغ', bbox: { x: 310, y: 20, width: 90, height: 30 } },
      ],
    };
    const sorted = sortLineBlocksTopological([tessRtlBlock], 500, 100);
    expect(sorted[0].words.map((w) => w.text)).toEqual(['المبلغ', 'النهائي', 'USD', '12,500.50']);

    // ALTO RTL <SP> sits between word[1].x1 and word[0].x0; 180-deg and vertical baselines are emitted cleanly.
    const exportInput = {
      text: 'مرحبا بالعالم',
      confidence: 0.95,
      wordCount: 2,
      lines: ['مرحبا بالعالم'],
      imageWidth: 400,
      imageHeight: 200,
      language: 'ara',
      lineBlocks: [
        {
          text: 'مرحبا بالعالم',
          bbox: { x: 100, y: 40, width: 200, height: 30 },
          baseline: { x0: 300, y0: 70, x1: 100, y1: 70 },
          words: [
            { text: 'مرحبا', confidence: 0.96, bbox: { x: 220, y: 40, width: 80, height: 30 } },
            { text: 'بالعالم', confidence: 0.94, bbox: { x: 100, y: 40, width: 90, height: 30 } },
          ],
        },
        {
          text: 'VERT',
          bbox: { x: 340, y: 20, width: 24, height: 120 },
          baseline: { x0: 364, y0: 20, x1: 364, y1: 140 },
          words: [{ text: 'VERT', confidence: 0.95, bbox: { x: 340, y: 20, width: 24, height: 120 } }],
        },
      ],
    };
    const alto = exportAlto(exportInput, { filename: 'rtl.png' });
    expect(alto).toContain('<SP HPOS="190" VPOS="40" WIDTH="30" />');
    expect(alto).toContain('BASELINE="300,70 100,70"');
    expect(alto).toContain('BASELINE="364,20 364,140"');
    const hocr = exportHocr(exportInput, { filename: 'rtl.png' });
    expect(hocr).toContain('baseline 0 0');
    const altoValidation = validateAlto44(alto);
    if (altoValidation.stderr !== '' && !altoValidation.stderr.includes('not installed')) {
      expect(altoValidation.ok).toBe(true);
    }
  });

  it('normalizes opaque dark-mode white-on-black inputs in prepareOnnxInput without inverting bright pages', async () => {
    const w = 160;
    const h = 80;
    const darkRaw = Buffer.alloc(w * h * 3, 16);
    for (let y = 25; y < 55; y++) {
      for (let x = 30; x < 130; x++) {
        if (x % 8 < 4) {
          const i = (y * w + x) * 3;
          darkRaw[i] = 240;
          darkRaw[i + 1] = 240;
          darkRaw[i + 2] = 240;
        }
      }
    }
    const darkPng = await sharp(darkRaw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
    const preparedDark = await prepareOnnxInput(darkPng, { detectorMinSide: 32, detectorMaxSide: 160 });
    // Dark background (16) inverted to bright paper (239); bright foreground (240 at x=32, 32%8===0) inverted to dark ink (15).
    expect(preparedDark.rgb[0]).toBe(239);
    expect(preparedDark.rgb[(35 * w + 32) * 3]).toBe(15);

    const lightRaw = Buffer.alloc(w * h * 3, 248);
    for (let y = 25; y < 55; y++) {
      for (let x = 30; x < 130; x++) {
        if (x % 8 < 4) {
          const i = (y * w + x) * 3;
          lightRaw[i] = 20;
          lightRaw[i + 1] = 20;
          lightRaw[i + 2] = 20;
        }
      }
    }
    const lightPng = await sharp(lightRaw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
    const preparedLight = await prepareOnnxInput(lightPng, { detectorMinSide: 32, detectorMaxSide: 160 });
    expect(preparedLight.rgb[0]).toBe(248);
    expect(preparedLight.rgb[(35 * w + 32) * 3]).toBe(20);
  });

  it('preserves short-side legibility on extreme-aspect tall receipts within strict detector pixel caps', () => {
    const receipt = planDetectorSize(600, 3000, 736, 1280);
    expect(receipt.width).toBeGreaterThanOrEqual(480);
    expect(receipt.width % 32).toBe(0);
    expect(receipt.height % 32).toBe(0);
    expect(receipt.width * receipt.height).toBeLessThanOrEqual(1280 * 1280);

    // Adversarial extreme 1:500 aspect banner stays bounded strictly within MAX_DETECTOR_PIXELS.
    const adversarial = planDetectorSize(100, 50000, 736, 1280);
    expect(adversarial.width * adversarial.height).toBeLessThanOrEqual(1280 * 1280);
    expect(adversarial.width % 32).toBe(0);
    expect(adversarial.height % 32).toBe(0);

    // Capped island count on adversarial dense striped ink.
    const denseInk = new Int32Array(2000);
    for (let k = 0; k < 25; k++) {
      for (let x = 30 + k * 60; x < 60 + k * 60; x++) denseInk[x] = 20;
    }
    expect(detectUnconsumedInkIslands({ text: '', confidence: 0, steps: 200, chars: [] }, denseInk, 2000)).toHaveLength(
      MAX_ARABIC_DIGIT_ISLANDS_PER_LINE
    );
  });

  it('orders borderless table blocks row-wise in sortLineBlocksTopological while preserving 2-column prose order', () => {
    const makeCell = (x: number, y: number, w: number, text: string): OcrLineBlock => ({
      text,
      bbox: { x, y, width: w, height: 22 },
      words: text.split(' ').map((word, idx) => ({
        text: word,
        bbox: { x: x + idx * 45, y, width: 40, height: 22 },
      })),
    });
    // Column-grouped input mimicking Tesseract PSM 3 output on a borderless 4-column table.
    const colGroupedTable: OcrLineBlock[] = [
      makeCell(40, 80, 120, 'Item'),
      makeCell(40, 120, 140, 'Copper pipe'),
      makeCell(40, 160, 130, 'Valve DN50'),
      makeCell(40, 200, 140, 'Gasket set'),
      makeCell(280, 80, 50, 'Qty'),
      makeCell(280, 120, 50, '120'),
      makeCell(280, 160, 40, '16'),
      makeCell(280, 200, 40, '40'),
      makeCell(420, 80, 110, 'Unit price'),
      makeCell(420, 120, 70, '4.50'),
      makeCell(420, 160, 70, '38.20'),
      makeCell(420, 200, 70, '6.75'),
      makeCell(600, 80, 80, 'Total'),
      makeCell(600, 120, 80, '540.00'),
      makeCell(600, 160, 80, '611.20'),
      makeCell(600, 200, 80, '270.00'),
    ];
    const orderedTable = sortLineBlocksTopological(colGroupedTable, 800, 400);
    expect(orderedTable.slice(0, 8).map((b) => b.text)).toEqual([
      'Item',
      'Qty',
      'Unit price',
      'Total',
      'Copper pipe',
      '120',
      '4.50',
      '540.00',
    ]);
  });

  it('updates page /Rotate delta in createLosslessSandwichPdfFromPdf when ocrDetectOrientation is true', async () => {
    const doc = await PDFDocument.create();
    const p1 = doc.addPage([400, 600]);
    const p2 = doc.addPage([400, 600]);
    p2.setRotation(degrees(90));
    const basePdf = Buffer.from(await doc.save());

    const mkResult = (rotationApplied: 0 | 90 | 180 | 270) => ({
      text: 'Hello World',
      confidence: 0.96,
      wordCount: 2,
      lines: ['Hello World'],
      imageWidth: 400,
      imageHeight: 600,
      orientation: { status: 'applied' as const, rotationApplied },
      lineBlocks: [
        {
          text: 'Hello World',
          bbox: { x: 40, y: 40, width: 160, height: 24 },
          words: [
            { text: 'Hello', confidence: 0.96, bbox: { x: 40, y: 40, width: 70, height: 24 } },
            { text: 'World', confidence: 0.96, bbox: { x: 120, y: 40, width: 80, height: 24 } },
          ],
        },
      ],
    });
    const map = new Map([
      [1, mkResult(90)],
      [2, mkResult(180)],
    ]);

    const rotatedPdf = await createLosslessSandwichPdfFromPdf(basePdf, map, { ocrDetectOrientation: true });
    const loaded = await PDFDocument.load(rotatedPdf);
    expect(loaded.getPage(0).getRotation().angle).toBe(90);
    expect(loaded.getPage(1).getRotation().angle).toBe(270);

    // Without ocrDetectOrientation, /Rotate stays unchanged.
    const unchangedPdf = await createLosslessSandwichPdfFromPdf(basePdf, map, { ocrDetectOrientation: false });
    const loadedUnchanged = await PDFDocument.load(unchangedPdf);
    expect(loadedUnchanged.getPage(0).getRotation().angle).toBe(0);
    expect(loadedUnchanged.getPage(1).getRotation().angle).toBe(90);
  });
});

describe.skipIf(multilingualModelsMissing)('real-engine multilingual ONNX OCR suite on verified permissive fixtures', () => {
  it('reads real Apache-2.0 multilingual samples across Arabic, Cyrillic/East Slavic, CJK, Korean, Japanese, Latin, Table, Transparent, EXIF, and 180-deg crops', async () => {
    const cases: Array<{
      file: string;
      recognizer: 'arabic' | 'eslav' | 'cjk' | 'kor' | 'latin' | 'eng';
      language: string;
      expected: string[];
    }> = [
      { file: 'arabic.png', recognizer: 'arabic', language: 'ara', expected: ['امروز', 'هوا'] },
      { file: 'cyrillic.png', recognizer: 'eslav', language: 'rus', expected: ['Време', 'лепо', 'данас'] },
      { file: 'eslav.jpg', recognizer: 'eslav', language: 'rus', expected: ['Славянские', 'языки', 'семья'] },
      { file: 'ch_en_num.jpg', recognizer: 'cjk', language: 'chi_sim', expected: ['大桶装更划算', '40', '10.0'] },
      { file: 'chinese_cht_1.png', recognizer: 'cjk', language: 'chi_tra', expected: ['始終如壹'] },
      { file: 'korean.jpg', recognizer: 'kor', language: 'kor', expected: ['베이징', '디지털', '농업'] },
      { file: 'japan.jpg', recognizer: 'cjk', language: 'jpn', expected: ['春分', '大阪', '万博'] },
      { file: 'latin.jpg', recognizer: 'latin', language: 'fra', expected: ['Alphabetum', 'mundo', 'Latinum'] },
      { file: 'table.jpg', recognizer: 'eng', language: 'eng', expected: ['$709', '$744.78', '2.72'] },
      { file: 'white_font_color_transparent.png', recognizer: 'cjk', language: 'chi_sim', expected: ['我是中国人'] },
      { file: 'img_exif_orientation.jpg', recognizer: 'cjk', language: 'chi_sim', expected: ['我是中国人'] },
      { file: 'textline_rot180.jpg', recognizer: 'eng', language: 'eng', expected: ['ZHOUZHU'] },
    ];

    for (const c of cases) {
      const res = await recognizePageOnnx(readRealworld(c.file), {
        modelDir,
        recognizer: c.recognizer,
        language: c.language,
        detectorMaxSide: 1280,
      });
      for (const token of c.expected) {
        expect(res.text, `${c.file} (${c.recognizer}) -> "${res.text}"`).toContain(token);
      }
    }
  }, TIMEOUT_MS);

  it('reads eurotext.tif accented multilingual Latin text with low CER against eurotext.txt ground truth', async () => {
    const truth = readRealworld('eurotext.txt').toString('utf8');
    const res = await recognizePageOnnx(readRealworld('eurotext.tif'), {
      modelDir,
      recognizer: 'latin',
      language: 'deu+fra+spa+eng',
      detectorMaxSide: 1280,
    });
    expect(characterErrorRatePercent(truth, res.text)).toBeLessThan(8);
    expect(res.text).toContain('$43,456.78');
    expect(res.text).toContain('aspammer@website.com');
  }, TIMEOUT_MS);

  it('recovers all 4 lines of mixed Arabic RTL + Western numbers/hyphenated dates on both spaced and tight-leading renders', async () => {
    const renderArabic = async (lineStep: number, dateToken: string): Promise<Buffer> => {
      const h = 40 + lineStep * 4 + 40;
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="880" height="${h}">
        <rect width="100%" height="100%" fill="#ffffff"/>
        <g font-family="DejaVu Sans, Arial" font-size="38" fill="#000000" text-anchor="middle">
          <text x="440" y="${40 + lineStep}">المبلغ 12,500.50 دولار</text>
          <text x="440" y="${40 + lineStep * 2}">الرقم 1,234,567.89 ممتاز</text>
          <text x="440" y="${40 + lineStep * 3}">التاريخ ${dateToken} نهائي</text>
          <text x="440" y="${40 + lineStep * 4}">النسبة 95% ناجح</text>
        </g>
      </svg>`;
      return sharp(Buffer.from(svg)).png().toBuffer();
    };

    const spacedPng = await renderArabic(90, '2026-12-27');
    const spacedRes = await recognizePageOnnx(spacedPng, {
      modelDir,
      recognizer: 'arabic',
      language: 'ara',
      detectorMaxSide: 1280,
    });
    expect(spacedRes.text).toContain('12,500.50');
    expect(spacedRes.text).toContain('1,234,567.89');
    expect(spacedRes.text).toMatch(/2026-12-27|27-12-2026/);
    expect(spacedRes.text).toContain('95%');
    expect(spacedRes.text).toContain('نهائي');

    const tightPng = await renderArabic(52, '27-12-2026');
    const tightRes = await recognizePageOnnx(tightPng, {
      modelDir,
      recognizer: 'arabic',
      language: 'ara',
      detectorMaxSide: 1280,
    });
    expect((tightRes.lineBlocks ?? []).every((b) => Math.abs(b.angleDegrees ?? 0) < 45)).toBe(true);
    expect(tightRes.text).toContain('12,500.50');
    expect(tightRes.text).toContain('1,234,567.89');
    expect(tightRes.text).toMatch(/2026-12-27|27-12-2026/);
    expect(tightRes.text).toContain('95%');
  }, TIMEOUT_MS);

  it('recovers opaque white-on-black dark-mode text, rus+eng via eslav, and all lines of a 600x2600 tall receipt', async () => {
    const darkSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="200">
      <rect width="100%" height="100%" fill="#111111"/>
      <text x="40" y="85" font-family="DejaVu Sans, Arial" font-size="36" fill="#f5f5f5">Quarterly Report 2026</text>
      <text x="40" y="145" font-family="DejaVu Sans, Arial" font-size="36" fill="#f5f5f5">Total Revenue: $12,500.50</text>
    </svg>`;
    const darkRes = await recognizePageOnnx(await sharp(Buffer.from(darkSvg)).png().toBuffer(), {
      modelDir,
      recognizer: 'eng',
      language: 'eng',
      detectorMaxSide: 1280,
    });
    expect(darkRes.text).toContain('Quarterly Report 2026');
    expect(darkRes.text).toContain('$12,500.50');
    expect(
      characterErrorRatePercent('Quarterly Report 2026\nTotal Revenue: $12,500.50', darkRes.text)
    ).toBeLessThan(3);

    const ruEnSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="760" height="180">
      <rect width="100%" height="100%" fill="#ffffff"/>
      <text x="30" y="75" font-family="DejaVu Sans, Arial" font-size="34" fill="#000000">Отчет PDF Export 2026-12-27 OK</text>
      <text x="30" y="135" font-family="DejaVu Sans, Arial" font-size="34" fill="#000000">Статус: Active Version 1.05</text>
    </svg>`;
    const ruEnRes = await recognizePageOnnx(await sharp(Buffer.from(ruEnSvg)).png().toBuffer(), {
      modelDir,
      recognizer: 'eslav',
      language: 'rus+eng',
      detectorMaxSide: 1280,
    });
    expect(ruEnRes.text).toContain('Отчет');
    expect(ruEnRes.text).toContain('2026-12-27');
    expect(ruEnRes.text).toContain('1.05');
    expect((ruEnRes.lineBlocks ?? []).length).toBe(2);

    // Tall 600x2600 synthetic receipt with lines spanning top, middle, and bottom.
    const receiptLines = [
      'ACME MARKET #402',
      'DATE 2026-12-27',
      'ITEM-01 COFFEE 4.50',
      'ITEM-02 BREAD 3.25',
      'ITEM-03 MILK 2.80',
      'ITEM-04 CHEESE 6.90',
      'ITEM-05 APPLES 5.10',
      'ITEM-06 PASTA 2.40',
      'ITEM-07 OLIVE OIL 11.50',
      'ITEM-08 TOMATOES 3.60',
      'SUBTOTAL 40.05',
      'TAX 8.0% 3.20',
      'TOTAL DUE $43.25',
      'THANK YOU FOR SHOPPING',
    ];
    const receiptTexts = receiptLines
      .map(
        (line, idx) =>
          `<text x="40" y="${120 + idx * 180}" font-family="DejaVu Sans, Arial" font-size="26" fill="#000000">${line}</text>`
      )
      .join('\n');
    const receiptPng = await sharp(
      Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="2600"><rect width="100%" height="100%" fill="#ffffff"/>${receiptTexts}</svg>`)
    )
      .png()
      .toBuffer();
    const receiptRes = await recognizePageOnnx(receiptPng, {
      modelDir,
      recognizer: 'eng',
      language: 'eng',
      detectorMaxSide: 1280,
    });
    expect(receiptRes.text).toContain('ACME MARKET');
    expect(receiptRes.text).toContain('OLIVE OIL');
    expect(receiptRes.text).toContain('$43.25');
    expect(receiptRes.text).toContain('THANK YOU');
    expect((receiptRes.lineBlocks ?? []).length).toBeGreaterThanOrEqual(12);
    expect(characterErrorRatePercent(receiptLines.join('\n'), receiptRes.text)).toBeLessThan(8);
  }, TIMEOUT_MS);
});

describe.skipIf(pdfToolsMissing)('real-engine rotated images, Public Domain scanned PDF, PDF /Rotate, and redo digital-page filter', () => {
  it('detects and corrects 90/180/270 rotated phototest fixtures against phototest.txt ground truth', async () => {
    const truth = readRealworld('phototest.txt').toString('utf8');
    for (const [file, expectedRot] of [
      ['phototest-rotated-180.png', 180],
      ['phototest-rotated-L.png', 90],
      ['phototest-rotated-R.png', 270],
    ] as const) {
      const page = await recognizePage(readRealworld(file), 'eng', { detectOrientation: true });
      expect(page.result.orientation?.rotationApplied, file).toBe(expectedRot);
      expect(characterErrorRatePercent(truth, page.result.text), file).toBeLessThan(3);
    }
  }, TIMEOUT_MS);

  it('OCRs Public Domain scanned c03-29.pdf into searchable PDF, rotates scanned PDF /Rotate, and skips digital pages in redo mode', async () => {
    const pdResult = await performSmartMultiPagePdfOcr(readRealworld('c03-29.pdf'), {
      ocrLanguage: 'eng',
      ocrMode: 'skip_text',
      ocrDetectOrientation: false,
    });
    expect(pdResult.ocrResults.size).toBeGreaterThan(0);
    expect(pdResult.combinedOcrResult.wordCount).toBeGreaterThan(20);

    // Build a 1-page 90-degree rotated scanned PDF from phototest-rotated-L.png and run pdf -> pdf with ocrDetectOrientation: true.
    const rotDoc = await PDFDocument.create();
    const rotImg = await rotDoc.embedPng(readRealworld('phototest-rotated-L.png'));
    const rotPage = rotDoc.addPage([rotImg.width * 0.5, rotImg.height * 0.5]);
    rotPage.drawImage(rotImg, { x: 0, y: 0, width: rotImg.width * 0.5, height: rotImg.height * 0.5 });
    const rotPdfBuf = Buffer.from(await rotDoc.save());

    const conv = await convertDocument(
      rotPdfBuf,
      'pdf',
      'pdf',
      {
        ocrEnabled: true,
        ocrLanguage: 'eng',
        ocrMode: 'force',
        ocrDetectOrientation: true,
      },
      'rotated-scan.pdf'
    );
    const outDoc = await PDFDocument.load(conv.buffer);
    expect(outDoc.getPage(0).getRotation().angle).toBe(90);
    const extractedRotated = await extractTextFromPdf(conv.buffer);
    expect(extractedRotated).toContain('quick brown dog');

    // Build a 2-page mixed PDF: page 1 is purely digital vector text, page 2 is a scanned raster image.
    const mixedDoc = await PDFDocument.create();
    const font = await mixedDoc.embedFont(StandardFonts.Helvetica);
    const digitalPage = mixedDoc.addPage([595, 842]);
    digitalPage.drawText('Pure digital invoice page 1 with visible vector text that redo must skip.', {
      x: 50,
      y: 740,
      size: 14,
      font,
    });
    const scanPng = await sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="360"><rect width="100%" height="100%" fill="#ffffff"/><text x="80" y="200" font-family="DejaVu Sans, Arial" font-size="60" fill="#000000">Scanned page two content 2026</text></svg>`
      )
    )
      .png()
      .toBuffer();
    const scanImg = await mixedDoc.embedPng(scanPng);
    const scannedPage = mixedDoc.addPage([595, 180]);
    scannedPage.drawImage(scanImg, { x: 0, y: 0, width: 595, height: 180 });
    const mixedPdf = Buffer.from(await mixedDoc.save());

    const redoRes = await performSmartMultiPagePdfOcr(mixedPdf, {
      ocrMode: 'redo',
      ocrLanguage: 'eng',
      ocrDetectOrientation: false,
    });
    expect(redoRes.ocrResults.has(1)).toBe(false);
    expect(redoRes.ocrResults.has(2)).toBe(true);
    expect(redoRes.pageDecisions.find((d) => d.pageNumber === 1)?.skipped).toBe(true);
    expect(redoRes.pageDecisions.find((d) => d.pageNumber === 2)?.skipped).toBe(false);
    expect(redoRes.ocrResults.get(2)?.text.toLowerCase()).toContain('scanned page two content 2026');

    // Verify table_borderless TXT CER improved cleanly with zero twocol prose regression.
    const borderless = await performOcr(fs.readFileSync(path.join(__dirname, 'fixtures/ocr/table_borderless.png')), 'eng');
    const borderlessGt = fs.readFileSync(path.join(__dirname, 'fixtures/ocr/table_borderless.gt.txt'), 'utf8');
    expect(characterErrorRatePercent(borderlessGt, borderless.text)).toBeLessThan(10);

    const twocol = await performOcr(fs.readFileSync(path.join(__dirname, 'fixtures/ocr/twocol__clean300.png')), 'eng');
    const twocolGt = fs.readFileSync(path.join(__dirname, 'fixtures/ocr/twocol.gt.txt'), 'utf8');
    expect(characterErrorRatePercent(twocolGt, twocol.text)).toBeLessThan(2);
  }, TIMEOUT_MS);
});
