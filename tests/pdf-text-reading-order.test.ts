import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { oracleTest } from './helpers/oracle-test';
import { characterErrorRatePercent } from './helpers/ocr-cer';
import { convertWithNativePoppler } from '../src/worker/engines';
import { hasSubstantialRtlText } from '../src/worker/poppler-text';
import { createLosslessSandwichPdfFromImage, type OcrLineBlock } from '../src/lib/conversions/ocr-pdf-combiner';
import { shutdownPdfTextThreads } from '../src/lib/conversions/pdf-text-host';
import { UnsupportedOptionError } from '../src/lib/types';

/**
 * pdf -> txt in the worker reads text in reading order by default: a two-column page is read
 * column after column, not line by line across both columns. `layout: true` opts back into
 * physical layout so table rows stay on one line. The expected texts are written by hand below;
 * nothing is taken from the converter's own output.
 */

const PAGE_SIZE: [number, number] = [612, 792];
const FONT_SIZE = 11;
const LINE_HEIGHT = 16;
const TOP_Y = 720;
const LEFT_X = 50;
const RIGHT_X = 330;
const TABLE_COLUMN_X = [50, 200, 350] as const;

const LEFT_COLUMN = [
  'Alpha opens the left column',
  'with a short first sentence.',
  'Bravo continues on the next line',
  'and finishes the first paragraph.',
  'Charlie starts the second paragraph',
  'which keeps going down the page',
  'until the column is full of text.',
];
const RIGHT_COLUMN = [
  'Delta opens the right column',
  'after the left one has ended.',
  'Echo follows on the next line',
  'and closes the first paragraph.',
  'Foxtrot begins the second paragraph',
  'which also runs down the page',
  'until the right column is full.',
];

const SINGLE_COLUMN = [
  'Quarterly Budget Review',
  'The committee met on Monday to review spending.',
  'Revenue grew while costs stayed flat.',
  'The next review is scheduled for spring.',
];

const TABLE_HEADER = ['Item', 'Quantity', 'Price'];
const TABLE_ROWS = [
  ['Widget', '12', '3.50'],
  ['Gadget', '7', '11.25'],
  ['Sprocket', '150', '0.40'],
];

/** Draws each string array as one column, top to bottom, in the order the columns are given. */
async function buildPdf(columns: { x: number; lines: readonly string[] }[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage(PAGE_SIZE);
  for (const column of columns) {
    column.lines.forEach((line, index) => {
      page.drawText(line, { x: column.x, y: TOP_Y - index * LINE_HEIGHT, size: FONT_SIZE, font });
    });
  }
  return Buffer.from(await doc.save());
}

async function pdfToText(pdf: Buffer, options: Record<string, unknown> = {}): Promise<string> {
  const result = await convertWithNativePoppler(pdf, 'pdf', 'txt', { throwOnUnavailable: true, ...options }, 'in.pdf');
  if (!result) throw new Error('pdftotext route returned no result');
  return result.buffer.toString('utf-8');
}

function nonEmptyLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

describe('worker pdf -> txt reading order (#557)', () => {
  oracleTest('reads a two-column page column after column with zero character errors', ['pdftotext'], async () => {
    const pdf = await buildPdf([
      { x: LEFT_X, lines: LEFT_COLUMN },
      { x: RIGHT_X, lines: RIGHT_COLUMN },
    ]);
    const text = await pdfToText(pdf);
    const expected = [...LEFT_COLUMN, ...RIGHT_COLUMN].join('\n');

    expect(characterErrorRatePercent(expected, text)).toBe(0);
    expect(nonEmptyLines(text)).toEqual([...LEFT_COLUMN, ...RIGHT_COLUMN]);
  });

  oracleTest('keeps single-column output identical to the source lines', ['pdftotext'], async () => {
    const pdf = await buildPdf([{ x: LEFT_X, lines: SINGLE_COLUMN }]);

    expect(nonEmptyLines(await pdfToText(pdf))).toEqual(SINGLE_COLUMN);
    expect(nonEmptyLines(await pdfToText(pdf, { layout: true }))).toEqual(SINGLE_COLUMN);
  });

  oracleTest('keeps table rows on one line with layout: true', ['pdftotext'], async () => {
    // Cells are drawn column by column, the order many generators use, so only physical layout
    // can put a row back together.
    const table = [TABLE_HEADER, ...TABLE_ROWS];
    const pdf = await buildPdf(
      TABLE_COLUMN_X.map((x, columnIndex) => ({ x, lines: table.map((row) => row[columnIndex]) }))
    );
    const lines = nonEmptyLines(await pdfToText(pdf, { layout: true }));

    expect(lines.map((line) => line.split(/\s+/))).toEqual(table);
  });

  oracleTest('rejects a layout option that is not a boolean', ['pdftotext'], async () => {
    const pdf = await buildPdf([{ x: LEFT_X, lines: SINGLE_COLUMN }]);

    await expect(pdfToText(pdf, { layout: 'yes' })).rejects.toThrow(UnsupportedOptionError);
  });
});

function makeRtlOcrLine(
  y: number,
  height: number,
  wordsRightToLeft: ReadonlyArray<{ text: string; x: number; w: number }>
): OcrLineBlock {
  const words = wordsRightToLeft.map((item) => ({
    text: item.text,
    confidence: 0.96,
    bbox: { x: item.x, y, width: item.w, height },
  }));
  const xMin = Math.min(...words.map((word) => word.bbox.x));
  const xMax = Math.max(...words.map((word) => word.bbox.x + word.bbox.width));
  return {
    text: words.map((word) => word.text).join(' '),
    bbox: { x: xMin, y, width: xMax - xMin, height },
    words,
    baseline: { x0: xMin, y0: y + height * 0.85, x1: xMax, y1: y + height * 0.85 },
    rowHeight: height,
  };
}

describe('worker pdf -> txt RTL logical order (P1-3)', () => {
  afterAll(() => {
    shutdownPdfTextThreads();
  });

  it('detects substantial Arabic and Hebrew text without tripping on pure or mostly LTR pages', () => {
    expect(hasSubstantialRtlText('')).toBe(false);
    expect(hasSubstantialRtlText('Alpha opens the left column with a short first sentence.')).toBe(false);
    expect(hasSubstantialRtlText('Math notation uses א as a cardinal symbol in English prose.')).toBe(false);
    expect(
      hasSubstantialRtlText(
        'This English report spans multiple columns and mentions one greeting مرحبا inside a long paragraph of Latin text.'
      )
    ).toBe(false);
    expect(hasSubstantialRtlText('مرحبا 2026')).toBe(true);
    expect(hasSubstantialRtlText('تقرير الجودة الشامل عام 2026')).toBe(true);
    expect(hasSubstantialRtlText('דוח הרבעון השני מראה צמיחה יציבה באזור')).toBe(true);
  });

  oracleTest('extracts OCR-embedded Arabic PDF in exact logical order without Poppler line scrambling', ['pdftotext'], async () => {
    const lineBlocks: OcrLineBlock[] = [
      makeRtlOcrLine(60, 34, [
        { text: 'تقرير', x: 520, w: 60 },
        { text: 'الجودة', x: 440, w: 68 },
        { text: 'الشامل', x: 356, w: 72 },
        { text: 'عام', x: 300, w: 44 },
        { text: '2026', x: 230, w: 56 },
      ]),
      makeRtlOcrLine(125, 34, [
        { text: 'يحتوي', x: 500, w: 80 },
        { text: 'هذا', x: 448, w: 40 },
        { text: 'المستند', x: 358, w: 78 },
        { text: 'على', x: 240, w: 46 },
        { text: 'نصوص', x: 150, w: 72 },
        { text: 'عربية', x: 60, w: 68 },
      ]),
      makeRtlOcrLine(170, 34, [
        { text: 'التعرف', x: 505, w: 75 },
        { text: 'الضوئي', x: 410, w: 82 },
        { text: 'على', x: 355, w: 44 },
        { text: 'الحروف', x: 268, w: 76 },
      ]),
    ];
    const expectedLines = lineBlocks.map((line) => line.text);
    const truth = expectedLines.join('\n');
    const scanPng = await sharp({
      create: { width: 640, height: 300, channels: 3, background: '#ffffff' },
    })
      .png()
      .toBuffer();
    const sandwichPdf = await createLosslessSandwichPdfFromImage(scanPng, {
      text: truth,
      confidence: 0.96,
      wordCount: lineBlocks.reduce((sum, line) => sum + line.words.length, 0),
      lines: expectedLines,
      lineBlocks,
      imageWidth: 640,
      imageHeight: 300,
      language: 'ara',
    });

    // Reverse check: raw Poppler output degrades CER via visual-block splitting and BiDi control wrappers.
    const rawPoppler = await pdfToText(sandwichPdf, { engine: 'poppler' });
    expect(characterErrorRatePercent(truth, rawPoppler)).toBeGreaterThan(5);

    // Default worker route re-extracts substantial RTL pages in logical Unicode order.
    const logicalText = await pdfToText(sandwichPdf);
    expect(characterErrorRatePercent(truth, logicalText)).toBeLessThanOrEqual(5);
    expect(nonEmptyLines(logicalText)).toEqual(expectedLines);
    expect(logicalText).not.toMatch(/[\u202A-\u202E]/);

    // Explicit layout: true preserves Poppler physical layout mode.
    const layoutText = await pdfToText(sandwichPdf, { layout: true });
    expect(layoutText).toMatch(/[\u202A-\u202E]/);
  });

  oracleTest('preserves exact logical order on mixed Arabic, Hebrew, digits, and Latin fixture', ['pdftotext'], async () => {
    const rtlPdf = fs.readFileSync(path.join(__dirname, 'fixtures', 'pdf-text', 'rtl.pdf'));
    const rtlTruth = fs.readFileSync(path.join(__dirname, 'fixtures', 'pdf-text', 'rtl.truth.txt'), 'utf-8');
    const text = await pdfToText(rtlPdf);

    expect(characterErrorRatePercent(rtlTruth, text)).toBe(0);
    expect(nonEmptyLines(text)).toEqual(nonEmptyLines(rtlTruth));
    expect(text).not.toMatch(/[\u202A-\u202E]/);
  });

  oracleTest('keeps LTR two-column fixture reading order untouched', ['pdftotext'], async () => {
    const twoColPdf = fs.readFileSync(path.join(__dirname, 'fixtures', 'pdf-text', 'two-column.pdf'));
    const twoColTruth = fs.readFileSync(path.join(__dirname, 'fixtures', 'pdf-text', 'two-column.truth.txt'), 'utf-8');
    const text = await pdfToText(twoColPdf);

    expect(characterErrorRatePercent(twoColTruth, text)).toBe(0);
  });
});
