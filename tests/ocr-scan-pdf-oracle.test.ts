import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect } from 'vitest';
import sharp from 'sharp';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFString } from 'pdf-lib';
import { characterErrorRatePercent, wordF1 } from '../bench/text-metrics';
import { convertFile } from '../src/lib/conversions/index';
import { shutdownOcrWorkerPool } from '../src/lib/conversions/ocr';
import { getOracleToolPath, OracleToolMissingError } from './helpers/differential-oracle';
import { oracleTest } from './helpers/oracle-test';
import { requireTessdata } from './helpers/ocr-fixtures';

/**
 * The bench's OCR row end to end: the scanned page converted to a searchable PDF, read back with the Poppler tools
 * (a text extractor and a PDF reader that share no code with this project) and scored against the text the page was
 * drawn from. A speed change to the OCR path must leave exactly this output intact.
 */

const CORPUS_DIR = path.join(__dirname, '..', 'bench', 'corpus');
/** The reference engine reads this page at 0.16 % character error; the product reads it without an error. */
const MAX_CHARACTER_ERROR_PERCENT = 0.2;
const MIN_WORD_F1 = 0.99;
const SCAN_WIDTH_PX = 840;
const SCAN_HEIGHT_PX = 260;

function tool(name: 'pdftotext' | 'pdfinfo' | 'qpdf'): string {
  const found = getOracleToolPath(name);
  if (!found) throw new OracleToolMissingError(name, `${name} is not installed`);
  return found;
}

const ANNOTATED_WORD = 'HARBOR';
const ANNOTATED_WIDTH = 480;
const ANNOTATED_HEIGHT = 160;
const OUTLINE_TITLE = 'Chapter One Overview';
const LINK_URI = 'https://example.org/ocr-reference';
const META_TITLE = 'Quarterly Archive Report';
const META_AUTHOR = 'Archive Team';
const META_SUBJECT = 'Searchable PDF Preservation';
const META_KEYWORDS = ['archive', 'ocr', 'preservation'];

/** Builds an image-only PDF carrying metadata, a catalog /Outlines bookmark, and a page /Link URI annotation. */
async function buildAnnotatedScannedPdf(): Promise<Buffer> {
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${ANNOTATED_WIDTH}" height="${ANNOTATED_HEIGHT}">` +
      `<rect width="${ANNOTATED_WIDTH}" height="${ANNOTATED_HEIGHT}" fill="#ffffff"/>` +
      `<text x="40" y="105" font-family="DejaVu Sans, sans-serif" font-size="72" fill="#000000">${ANNOTATED_WORD}</text></svg>`,
    'utf-8'
  );
  const png = await sharp(svg).flatten({ background: '#ffffff' }).png().toBuffer();
  const doc = await PDFDocument.create();
  doc.setTitle(META_TITLE);
  doc.setAuthor(META_AUTHOR);
  doc.setSubject(META_SUBJECT);
  doc.setKeywords(META_KEYWORDS);

  const image = await doc.embedPng(png);
  const page = doc.addPage([ANNOTATED_WIDTH, ANNOTATED_HEIGHT]);
  page.drawImage(image, { x: 0, y: 0, width: ANNOTATED_WIDTH, height: ANNOTATED_HEIGHT });

  const { context } = doc;
  const linkAction = context.obj({ S: PDFName.of('URI'), URI: PDFString.of(LINK_URI) });
  const linkAnnotRef = context.register(
    context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Link'),
      Rect: [40, 20, 300, 60],
      Border: [0, 0, 0],
      A: linkAction,
    })
  );
  page.node.set(PDFName.of('Annots'), context.obj([linkAnnotRef]));

  const outlinesRef = context.nextRef();
  const itemRef = context.register(
    context.obj({
      Title: PDFString.of(OUTLINE_TITLE),
      Parent: outlinesRef,
      Dest: [page.ref, PDFName.of('Fit')],
    })
  );
  context.assign(
    outlinesRef,
    context.obj({
      Type: PDFName.of('Outlines'),
      First: itemRef,
      Last: itemRef,
      Count: PDFNumber.of(1),
    })
  );
  doc.catalog.set(PDFName.of('Outlines'), outlinesRef);

  return Buffer.from(await doc.save());
}

describe('searchable PDF of the benchmark scan', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-scan-pdf-'));
  afterAll(async () => {
    await shutdownOcrWorkerPool();
    fs.rmSync(work, { recursive: true, force: true });
  });

  oracleTest(
    'reads back through Poppler as the page text, on one page the size of the scan',
    ['pdftotext', 'pdfinfo'],
    async () => {
      const truth = fs.readFileSync(path.join(CORPUS_DIR, 'scan.gt.txt'), 'utf8');
      const converted = await convertFile(fs.readFileSync(path.join(CORPUS_DIR, 'scan.png')), 'png', 'pdf', { ocrEnabled: true }, 'scan.png');
      const file = path.join(work, 'scan.pdf');
      fs.writeFileSync(file, converted.buffer);

      const text = execFileSync(tool('pdftotext'), ['-enc', 'UTF-8', file, '-'], { encoding: 'utf8' });
      expect(characterErrorRatePercent(truth, text)).toBeLessThanOrEqual(MAX_CHARACTER_ERROR_PERCENT);
      expect(wordF1(truth, text)).toBeGreaterThanOrEqual(MIN_WORD_F1);

      const info = execFileSync(tool('pdfinfo'), [file], { encoding: 'utf8' });
      expect(/Pages:\s+(\d+)/.exec(info)?.[1]).toBe('1');
      expect(/Page size:\s+(\S+) x (\S+) pts/.exec(info)?.slice(1, 3)).toEqual([String(SCAN_WIDTH_PX), String(SCAN_HEIGHT_PX)]);
    },
    120_000
  );

  oracleTest(
    'preserves existing PDF bookmarks (/Outlines), hyperlinks (/Annots /Link), and document metadata through OCR',
    ['pdftotext', 'pdfinfo', 'qpdf'],
    async () => {
      requireTessdata('eng');
      const input = await buildAnnotatedScannedPdf();
      const inputFile = path.join(work, 'annotated-input.pdf');
      fs.writeFileSync(inputFile, input);
      expect(execFileSync(tool('pdftotext'), ['-enc', 'UTF-8', inputFile, '-'], { encoding: 'utf8' }).trim()).toBe('');

      const converted = await convertFile(input, 'pdf', 'pdf', { ocrEnabled: true }, 'annotated-input.pdf');
      const outFile = path.join(work, 'annotated-searchable.pdf');
      fs.writeFileSync(outFile, converted.buffer);

      execFileSync(tool('qpdf'), ['--check', outFile], { stdio: ['ignore', 'pipe', 'pipe'] });
      const extractedText = execFileSync(tool('pdftotext'), ['-enc', 'UTF-8', outFile, '-'], { encoding: 'utf8' });
      expect(extractedText.toUpperCase()).toContain(ANNOTATED_WORD);

      const info = execFileSync(tool('pdfinfo'), [outFile], { encoding: 'utf8' });
      expect(/Title:\s+(.+)/.exec(info)?.[1]?.trim()).toBe(META_TITLE);
      expect(/Author:\s+(.+)/.exec(info)?.[1]?.trim()).toBe(META_AUTHOR);
      expect(/Subject:\s+(.+)/.exec(info)?.[1]?.trim()).toBe(META_SUBJECT);
      expect(/Keywords:\s+(.+)/.exec(info)?.[1]?.trim()).toContain('preservation');

      const reloaded = await PDFDocument.load(converted.buffer);
      expect(reloaded.getTitle()).toBe(META_TITLE);
      expect(reloaded.getAuthor()).toBe(META_AUTHOR);
      expect(reloaded.getSubject()).toBe(META_SUBJECT);

      const outlines = reloaded.catalog.lookup(PDFName.of('Outlines'), PDFDict);
      expect(outlines.lookup(PDFName.of('Count'), PDFNumber).asNumber()).toBe(1);
      const firstOutline = outlines.lookup(PDFName.of('First'), PDFDict);
      expect(firstOutline.lookup(PDFName.of('Title'), PDFString).decodeText()).toBe(OUTLINE_TITLE);

      const annots = reloaded.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
      expect(annots.size()).toBe(1);
      const linkAnnot = annots.lookup(0, PDFDict);
      expect(linkAnnot.lookup(PDFName.of('Subtype'), PDFName).asString()).toBe('/Link');
      const action = linkAnnot.lookup(PDFName.of('A'), PDFDict);
      expect(action.lookup(PDFName.of('S'), PDFName).asString()).toBe('/URI');
      expect(action.lookup(PDFName.of('URI'), PDFString).decodeText()).toBe(LINK_URI);
    },
    120_000
  );
});
