import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { readManifest } from '../bench/realworld/manifest';
import { recognizePage, shutdownOcrWorkerPool } from '../src/lib/conversions/ocr';
import { locateLanguageData } from '../src/lib/conversions/ocr-language-data';
import { onnxOcrUnavailableReason } from '../src/lib/conversions/ocr-onnx-helper';
import { hasUncoveredRuledTableInk } from '../src/lib/conversions/ocr-ruled-table';
import { wordRecall } from './helpers/ocr-cer';
import { requireRealworldSample } from './helpers/realworld-sample';
import { skipUnless, skipWithoutTools } from './helpers/strict-skip';

/**
 * Real bordered-table corpus with human-corrected cell transcriptions from the ICDAR 2013 Table Competition
 * (bsmock/ICDAR-2013-Table-Competition-Corrected, CDLA-Permissive-2.0). Policy decision 394 previously measured
 * the dropped-cell ruled-table trigger only on 16 synthetic tables and 3 un-transcribed scans; this suite pins
 * 12 real US Government and EU bordered-table pages by archive and entry SHA-256 (prefetched via
 * bench/realworld/rare-samples-manifest.json) and evaluates both the ruled-table detector (ocr-ruled-table.ts)
 * and the product OCR pipeline against the human XML transcriptions.
 */

interface RealTableArtifact {
  entry: string;
  bytes: number;
  sha256: string;
}

interface RealTablePage {
  id: string;
  subset: 'us-gov' | 'eu';
  page: number;
  cellCount: number;
  expectRuledTrigger: boolean;
  pdf: RealTableArtifact;
  groundTruthXml: RealTableArtifact;
}

interface RealTablesManifest {
  schemaVersion: number;
  source: {
    id: string;
    title: string;
    url: string;
    terms: string;
    licence: string;
    revision: string;
    bytes: number;
    sha256: string;
  };
  pages: RealTablePage[];
}

// Quoted manifest ID so `npm run prefetch:test-samples` fetches and caches the archive before CI runs the suite.
const ARCHIVE_ID = 'icdar-2013-table-competition-corrected.tar.gz';
const MANIFEST_PATH = path.join(__dirname, 'fixtures', 'ocr-tables', 'real-manifest.json');
const RARE_MANIFEST_PATH = path.join(__dirname, '..', 'bench', 'realworld', 'rare-samples-manifest.json');
const TIMEOUT_MS = 180_000;

const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as RealTablesManifest;
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

const toolsMissing = skipWithoutTools('pdftoppm', 'tar');
const engMissing = skipUnless('eng.traineddata (Tesseract English data)', locateLanguageData('eng') !== null);
const onnxAvailable = onnxOcrUnavailableReason(undefined, 'eng') === null;

let extractedRoot: string | null = null;

function extractPinnedEntries(archivePath: string): string {
  if (extractedRoot && fs.existsSync(extractedRoot)) return extractedRoot;
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-icdar13-'));
  const entriesToExtract = Array.from(new Set(manifest.pages.flatMap((p) => [p.pdf.entry, p.groundTruthXml.entry])));
  execFileSync('tar', ['-xzf', archivePath, '-C', dest, ...entriesToExtract], { stdio: 'pipe' });
  extractedRoot = dest;
  return dest;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function extractPageGroundTruth(xml: string, page: number): string[] {
  const regionRe = new RegExp(`<region[^>]*page=['"]${page}['"][\\s\\S]*?<\\/region>`, 'g');
  const cells: string[] = [];
  for (const region of xml.matchAll(regionRe)) {
    for (const cell of region[0].matchAll(/<content>([\s\S]*?)<\/content>/g)) {
      const cleaned = decodeXmlEntities(cell[1]);
      if (cleaned) cells.push(cleaned);
    }
  }
  return cells;
}

const execFileAsync = promisify(execFile);

async function renderPageGray(pdfPath: string, page: number, dir: string, id: string): Promise<{ png: Buffer; pgm: Buffer }> {
  const pngStem = path.join(dir, `${id}-png`);
  const pgmStem = path.join(dir, `${id}-pgm`);
  const range = ['-f', String(page), '-l', String(page), pdfPath];
  // The PNG and the Netpbm image of one page are independent renders; running them together avoids blocking the event loop twice.
  await Promise.all([
    execFileAsync('pdftoppm', ['-r', '200', '-gray', '-png', '-singlefile', ...range, pngStem]),
    execFileAsync('pdftoppm', ['-r', '200', '-gray', '-singlefile', ...range, pgmStem]),
  ]);
  return { png: fs.readFileSync(`${pngStem}.png`), pgm: fs.readFileSync(`${pgmStem}.pgm`) };
}

afterAll(async () => {
  await shutdownOcrWorkerPool();
  if (extractedRoot && fs.existsSync(extractedRoot)) {
    fs.rmSync(extractedRoot, { recursive: true, force: true });
    extractedRoot = null;
  }
});

describe('real bordered-table corpus manifest (ICDAR 2013 Corrected)', () => {
  it('pins the CDLA-Permissive-2.0 archive in sync with rare-samples-manifest.json and 12 real US and EU bordered-table pages by SHA-256', () => {
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.source.licence).toBe('CDLA-Permissive-2.0');
    expect(manifest.source.url).toMatch(/^https:\/\//);
    expect(manifest.source.terms).toMatch(/^https:\/\//);
    expect(manifest.source.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.source.bytes).toBeGreaterThan(0);

    const prefetchEntry = readManifest(RARE_MANIFEST_PATH).files.find((file) => file.id === ARCHIVE_ID);
    expect(prefetchEntry).toBeDefined();
    expect(prefetchEntry?.origin).toEqual({ kind: 'file', url: manifest.source.url });
    expect(prefetchEntry?.size).toBe(manifest.source.bytes);
    expect(prefetchEntry?.sha256).toBe(manifest.source.sha256);

    expect(manifest.pages).toHaveLength(12);
    expect(manifest.pages.filter((p) => p.subset === 'us-gov').length).toBeGreaterThanOrEqual(8);
    expect(manifest.pages.filter((p) => p.subset === 'eu').length).toBeGreaterThanOrEqual(4);
    for (const page of manifest.pages) {
      expect(page.cellCount, page.id).toBeGreaterThanOrEqual(14);
      expect(page.pdf.sha256, `${page.id} pdf`).toMatch(/^[0-9a-f]{64}$/);
      expect(page.groundTruthXml.sha256, `${page.id} xml`).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe.skipIf(toolsMissing || engMissing)('real bordered-table OCR evaluation', () => {
  it(
    'detects every real bordered table where Tesseract drops cells while leaving clean pages untriggered',
    async (ctx) => {
      const archive = await requireRealworldSample(ctx, ARCHIVE_ID);
      const root = extractPinnedEntries(archive.path);

      const renderDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-icdar13-render-'));
      let severeDropPages = 0;
      let severeDropCaught = 0;
      let cleanUntriggeredPages = 0;
      let tessRecallSum = 0;
      let productRecallSum = 0;
      let tessSevereRecallSum = 0;
      let productSevereRecallSum = 0;

      try {
        for (const page of manifest.pages) {
          const pdfPath = path.join(root, page.pdf.entry);
          const xmlPath = path.join(root, page.groundTruthXml.entry);
          const pdfBytes = fs.readFileSync(pdfPath);
          const xmlBytes = fs.readFileSync(xmlPath);
          expect(pdfBytes.length, `${page.id} pdf size`).toBe(page.pdf.bytes);
          expect(sha256(pdfBytes), `${page.id} pdf sha256`).toBe(page.pdf.sha256);
          expect(xmlBytes.length, `${page.id} xml size`).toBe(page.groundTruthXml.bytes);
          expect(sha256(xmlBytes), `${page.id} xml sha256`).toBe(page.groundTruthXml.sha256);

          const cells = extractPageGroundTruth(xmlBytes.toString('utf8'), page.page);
          expect(cells.length, `${page.id} cell count`).toBe(page.cellCount);
          const truth = cells.join('\n');

          const { png, pgm } = await renderPageGray(pdfPath, page.page, renderDir, page.id);
          // Every page in the manifest must contain a real ruled table grid when no words cover it.
          expect(hasUncoveredRuledTableInk(pgm, []), `${page.id} has ruled table grid`).toBe(true);

          // The product call reads the page with Tesseract and, when the ruled-table trigger or the score asks for it, reads it
          // again with ONNX. The Tesseract reading is kept on the page, so the Tesseract-only measurement does not run it twice.
          const prod = await recognizePage(png, 'eng', { detectOrientation: false });
          const tesseract = prod.tesseractResult ?? prod.result;
          const recall = wordRecall(truth, tesseract.text);
          const triggered = hasUncoveredRuledTableInk(pgm, tesseract.lineBlocks ?? []);
          tessRecallSum += recall;

          const isSevereDrop = recall < 0.75;
          if (isSevereDrop) {
            severeDropPages++;
            tessSevereRecallSum += recall;
            if (triggered) severeDropCaught++;
          } else if (!triggered) {
            cleanUntriggeredPages++;
          }

          expect(
            triggered,
            `${page.id}: expected ruled-table detector=${String(page.expectRuledTrigger)} (tessRecall=${(recall * 100).toFixed(1)}%)`
          ).toBe(page.expectRuledTrigger);

          if (onnxAvailable) {
            const prodRecall = wordRecall(truth, prod.result.text);
            productRecallSum += prodRecall;
            if (isSevereDrop) productSevereRecallSum += prodRecall;
          }
        }
      } finally {
        fs.rmSync(renderDir, { recursive: true, force: true });
      }

      // At least 5 real tables suffer >=25% word loss under Tesseract alone, the detector catches 100% of them,
      // and at least 4 clean high-recall pages remain untriggered (zero false-positive triggers on clean tables).
      expect(severeDropPages).toBeGreaterThanOrEqual(5);
      expect(severeDropCaught).toBe(severeDropPages);
      expect(cleanUntriggeredPages).toBeGreaterThanOrEqual(4);
      if (onnxAvailable) {
        expect(productSevereRecallSum / severeDropPages).toBeGreaterThan(tessSevereRecallSum / severeDropPages + 0.15);
        expect(productRecallSum / manifest.pages.length).toBeGreaterThan(tessRecallSum / manifest.pages.length);
      }
    },
    TIMEOUT_MS
  );
});
