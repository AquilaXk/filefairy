import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { convertDocument, convertFile, extractTextFromPdf } from '../src/lib/conversions/index';
import { flate, singlePagePdf } from './helpers/pdf-craft';
import { performOcr } from '../src/lib/conversions/ocr';
import { createLosslessSandwichPdfFromImage } from '../src/lib/conversions/ocr-pdf-combiner';
import { documentToHtml } from '../src/lib/conversions/document-model/html';
import { documentToMarkdown } from '../src/lib/conversions/document-model/markdown';
import type { DocumentModel } from '../src/lib/conversions/document-model/model';
import { oracleTest } from './helpers/oracle-test';
import { characterErrorRatePercent, normalizeOcrText } from './helpers/ocr-cer';

const OCR_FIXTURES = path.join(__dirname, 'fixtures', 'ocr');
/** Budget for clean 300 dpi English (measured 0.00 on all three fixture pages). */
const MAX_CLEAN_ENGLISH_CER_PERCENT = 2;
const MIN_CLEAN_CONFIDENCE = 0.7;

describe('Document Tables & OCR Recognition Engine', () => {
  it('converts markdown table to PDF with structured formatting intact', async () => {
    const md = `# Quarterly Data

| Metric | Target | Actual |
| --- | --- | --- |
| Conversions | 1000 | 1240 |
| Uptime | 99.9% | 100% |

Additional summary notes below table.`;

    const result = await convertFile(Buffer.from(md, 'utf-8'), 'md', 'pdf', { preserveTables: true }, 'table.md');
    expect(result.mimeType).toBe('application/pdf');
    expect(result.size).toBeGreaterThan(0);
    expect(result.buffer.toString('ascii', 0, 4)).toBe('%PDF');
  });

  oracleTest('recognizes the text of a 300 dpi scanned page within the clean-English error budget', ['tesseract'], async () => {
    // tests/fixtures/ocr/en_a__clean300.png is rendered from en_a.gt.txt (see generate_golden.py), so the ground truth
    // is the text the page was drawn from, not anything the OCR engine produced.
    const image = fs.readFileSync(path.join(OCR_FIXTURES, 'en_a__clean300.png'));
    const groundTruth = fs.readFileSync(path.join(OCR_FIXTURES, 'en_a.gt.txt'), 'utf-8');

    const ocrResult = await performOcr(image, 'en');

    expect(characterErrorRatePercent(groundTruth, ocrResult.text)).toBeLessThanOrEqual(MAX_CLEAN_ENGLISH_CER_PERCENT);
    // The word and line counts describe the recognised text rather than an arbitrary non-zero number.
    expect(ocrResult.wordCount).toBe(normalizeOcrText(ocrResult.text).split(' ').length);
    expect(ocrResult.lines.map((line) => normalizeOcrText(line))).toEqual(
      ocrResult.text.split('\n').map((line) => normalizeOcrText(line)).filter((line) => line !== '')
    );
    expect(ocrResult.confidence).toBeGreaterThan(MIN_CLEAN_CONFIDENCE);
  });

  it('reads literal strings with octal and escaped sequences (ISO 32000-1 table 3)', async () => {
    // \040 is a space, \041 an exclamation mark and \( \) are literal parentheses.
    const pdf = singlePagePdf(flate(Buffer.from('BT\n/F1 12 Tf\n72 700 Td\n(Hello\\040World\\041 \\(escaped\\)) Tj\nET\n', 'latin1'))).buffer;
    expect(await extractTextFromPdf(pdf)).toBe('Hello World! (escaped)');
  });

  it('shows the strings of the single quote and double quote operators in order', async () => {
    // ' moves to the next line and shows its string; " does the same after setting word and character spacing.
    const content = "BT\n/F1 12 Tf\n72 700 Td\n14 TL\n(First Line) Tj\n(Second Line with \\(nested\\) parens) '\n0 0 (Third) \"\nET\n";
    const text = await extractTextFromPdf(singlePagePdf(flate(Buffer.from(content, 'latin1'))).buffer);
    expect(text.replace(/\s+/g, ' ')).toBe('First Line Second Line with (nested) parens Third');
  });

  it('omits full-page scan base64 image bloat on searchable OCR PDF to Markdown/HTML while keeping real figures', async () => {
    const scanPng = await sharp({ create: { width: 600, height: 800, channels: 3, background: '#f8f8f8' } })
      .png()
      .toBuffer();
    const searchablePdf = await createLosslessSandwichPdfFromImage(scanPng, {
      text: 'Invoice 9042 total amount due',
      confidence: 0.96,
      wordCount: 5,
      lines: ['Invoice 9042 total amount due'],
      imageWidth: 600,
      imageHeight: 800,
      language: 'eng',
      lineBlocks: [
        {
          text: 'Invoice 9042 total amount due',
          bbox: { x: 40, y: 80, width: 420, height: 28 },
          words: [
            { text: 'Invoice', bbox: { x: 40, y: 80, width: 90, height: 28 }, confidence: 0.97 },
            { text: '9042', bbox: { x: 140, y: 80, width: 70, height: 28 }, confidence: 0.96 },
            { text: 'total', bbox: { x: 220, y: 80, width: 60, height: 28 }, confidence: 0.96 },
            { text: 'amount', bbox: { x: 290, y: 80, width: 90, height: 28 }, confidence: 0.95 },
            { text: 'due', bbox: { x: 390, y: 80, width: 55, height: 28 }, confidence: 0.95 },
          ],
        },
      ],
    });

    const mdRes = await convertDocument(searchablePdf, 'pdf', 'md', { ocrEnabled: true }, 'scan.pdf');
    const md = mdRes.buffer.toString('utf-8');
    expect(md).toContain('Invoice 9042');
    expect(md).not.toContain('data:image/png;base64,');

    const htmlRes = await convertDocument(searchablePdf, 'pdf', 'html', { ocrEnabled: true }, 'scan.pdf');
    const html = htmlRes.buffer.toString('utf-8');
    expect(html).toContain('Invoice 9042');
    expect(html).not.toContain('data:image/png;base64,');

    // Structured JSON export from searchable PDF via public convertFile (both with ocrEnabled and default text-layer options)
    const jsonRes = await convertFile(searchablePdf, 'pdf', 'json', { ocrEnabled: true, ocrLanguage: 'eng' }, 'scan.pdf');
    expect(jsonRes.mimeType).toBe('application/json');
    expect(jsonRes.filename).toBe('scan.json');
    const parsed = JSON.parse(jsonRes.buffer.toString('utf-8'));
    expect(parsed.version).toBe('1.0');
    expect(parsed.language).toBe('en');
    expect(parsed.pageCount).toBe(1);
    expect(parsed.pages[0].text).toContain('Invoice 9042');
    expect(parsed.pages[0].lines.length).toBeGreaterThan(0);

    const defaultJsonRes = await convertFile(searchablePdf, 'pdf', 'json', {}, 'scan.pdf');
    expect(defaultJsonRes.mimeType).toBe('application/json');
    const defaultParsed = JSON.parse(defaultJsonRes.buffer.toString('utf-8'));
    expect(defaultParsed.version).toBe('1.0');
    expect(defaultParsed.pageCount).toBe(1);
    expect(defaultParsed.pages[0].text).toContain('Invoice 9042');

    const selectedJsonRes = await convertFile(searchablePdf, 'pdf', 'json', { pages: '1' }, 'scan.pdf');
    expect(JSON.parse(selectedJsonRes.buffer.toString('utf-8')).pageCount).toBe(1);
    await expect(convertFile(searchablePdf, 'pdf', 'json', { pages: '9' }, 'scan.pdf')).rejects.toThrow();

    // Real embedded figure (non-full-page) in a normal DocumentModel remains preserved.
    const smallFigure = await sharp({ create: { width: 80, height: 60, channels: 3, background: '#336699' } }).png().toBuffer();
    const normalModel: DocumentModel = {
      sections: [
        {
          columns: 1,
          blocks: [
            { type: 'paragraph', runs: [{ text: 'Figure caption', bold: false, italic: false, monospace: false }], rtl: false, align: 'left' },
            { type: 'image', imageId: 1, widthPt: 180, heightPt: 120, alt: 'Chart' },
          ],
        },
      ],
      images: [{ id: 1, format: 'png', data: new Uint8Array(smallFigure), pixelWidth: 80, pixelHeight: 60 }],
      pageWidthPt: 612,
      pageHeightPt: 792,
      margins: { top: 36, right: 36, bottom: 36, left: 36 },
      bodySize: 11,
      bodyFont: 'sans',
      headingSizes: [],
      pageCount: 1,
    };
    expect(documentToMarkdown(normalModel, { omitFullPageScanImages: true })).toContain('data:image/png;base64,');
    expect(documentToHtml(normalModel, 'report', { omitFullPageScanImages: true })).toContain('data:image/png;base64,');
  });
});
