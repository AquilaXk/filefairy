import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type TestContext } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recognizePage, shutdownOcrWorkerPool } from '../src/lib/conversions/ocr';
import { convertImage } from '../src/lib/conversions/image';
import { convertDocument } from '../src/lib/conversions/document';
import { execFileSync, spawnSync } from 'node:child_process';
import { OCR_BAND_MAX_BANDS } from '../src/lib/conversions/ocr-bands';
import { getSharedOcrWorkerPool, OCR_POOL_MAX_WORKERS_PER_KEY, type OcrWorkerSpec } from '../src/lib/conversions/ocr-worker-pool';
import {
  stopTesseractRunner,
  TESSERACT_RUNNER_ENV,
  TESSERACT_RUNNER_LIB_ENV,
  TESSERACT_RUNNER_PATH_ENV,
  tesseractRunnerPoolSize,
  tesseractRunnerState,
} from '../src/lib/conversions/ocr-tesseract-runner';
import { locateLanguageData } from '../src/lib/conversions/ocr-language-data';
import { OracleToolMissingError, requireOracleTool } from './helpers/differential-oracle';
import { requireTessdata } from './helpers/ocr-fixtures';
import { oracleTest } from './helpers/oracle-test';
import { skipUnless } from './helpers/strict-skip';

/**
 * hOCR and ALTO carry the paragraph and block structure of a page, which reading it in bands can change, so the
 * two exports read the page whole. The searchable PDF carries only words and lines, so it still reads in bands.
 * The page is the nine-line single-column scan of the benchmark corpus. What is asserted is the number of engine
 * runs the pool was asked for.
 */

const scan = fs.readFileSync(path.join(__dirname, '..', 'bench', 'corpus', 'scan.png'));
const TEST_TIMEOUT_MS = 120_000;
const WORKERS_READY_TIMEOUT_MS = 60_000;
const POLL_MS = 50;

function engineSpec(): OcrWorkerSpec {
  requireTessdata('eng');
  const data = locateLanguageData('eng');
  if (!data) throw new OracleToolMissingError('eng.traineddata', 'eng.traineddata is not installed where the pipeline reads it');
  return { langs: 'eng', langPath: data.dir, gzip: data.gzip, engineMode: 1, parameters: { tessedit_pageseg_mode: '3' } };
}

async function warmedWorkers(): Promise<number> {
  const spec = engineSpec();
  const pool = getSharedOcrWorkerPool();
  const wanted = Math.min(OCR_BAND_MAX_BANDS, os.availableParallelism(), OCR_POOL_MAX_WORKERS_PER_KEY, 9 / 3);
  await recognizePage(scan, 'eng');
  const deadline = Date.now() + WORKERS_READY_TIMEOUT_MS;
  while (pool.idleWorkers(spec) < wanted && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return pool.idleWorkers(spec);
}

function needsSeveralCpus(ctx: TestContext): boolean {
  if (os.availableParallelism() >= 2) return false;
  // skip-ok: bands need at least two CPUs to be planned at all (os.availableParallelism() < 2).
  ctx.skip();
  return true;
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await shutdownOcrWorkerPool();
});

describe('the OCR exports of an image page that could be read in bands', () => {
  let idle = 0;
  let savedRunnerEnv: string | undefined;
  beforeAll(async () => {
    // Pin WASM pool for deterministic spy counts even when tesseract-runner is installed.
    savedRunnerEnv = process.env[TESSERACT_RUNNER_ENV];
    process.env[TESSERACT_RUNNER_ENV] = 'off';
    stopTesseractRunner();
    try {
      idle = await warmedWorkers();
    } catch {
      idle = 0;
    }
  }, TEST_TIMEOUT_MS);

  afterAll(() => {
    if (savedRunnerEnv === undefined) delete process.env[TESSERACT_RUNNER_ENV];
    else process.env[TESSERACT_RUNNER_ENV] = savedRunnerEnv;
  });

  for (const [format, marker] of [
    ['hocr', 'ocr_page'],
    ['alto', '<alto'],
  ] as const) {
    oracleTest(
      `reads the page whole for ${format}`,
      ['tesseract'],
      async (ctx) => {
        if (needsSeveralCpus(ctx)) return;
        engineSpec();
        expect(idle).toBeGreaterThanOrEqual(2);
        const run = vi.spyOn(getSharedOcrWorkerPool(), 'run');
        const result = await convertImage(scan, format, {}, 'scan.png');
        expect(run).toHaveBeenCalledTimes(1);
        expect(result.buffer.toString('utf-8')).toContain(marker);
        expect(result.ocrExtractedText ?? '').toContain('the');
      },
      TEST_TIMEOUT_MS
    );
  }

  oracleTest(
    'still reads the page in bands for the searchable PDF',
    ['tesseract'],
    async (ctx) => {
      if (needsSeveralCpus(ctx)) return;
      engineSpec();
      expect(idle).toBeGreaterThanOrEqual(2);
      const run = vi.spyOn(getSharedOcrWorkerPool(), 'run');
      const result = await convertImage(scan, 'pdf', { ocrEnabled: true }, 'scan.png');
      expect(run).toHaveBeenCalledTimes(Math.min(idle, OCR_BAND_MAX_BANDS, 9 / 3));
      expect(result.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    },
    TEST_TIMEOUT_MS
  );

  for (const [format, marker] of [
    ['hocr', 'ocr_page'],
    ['alto', '<alto'],
  ] as const) {
    oracleTest(
      `reads each page of a PDF whole for ${format}`,
      ['tesseract', 'pdftoppm'],
      async (ctx) => {
        if (needsSeveralCpus(ctx)) return;
        engineSpec();
        expect(idle).toBeGreaterThanOrEqual(2);
        // The PDF is made by ImageMagick, not by the converter under test.
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-band-pdf-'));
        try {
          const pdfPath = path.join(dir, 'scan.pdf');
          execFileSync(requireOracleTool(['magick', 'convert']), [path.join(__dirname, '..', 'bench', 'corpus', 'scan.png'), '-density', '150', pdfPath]);
          const pdf = fs.readFileSync(pdfPath);
          const run = vi.spyOn(getSharedOcrWorkerPool(), 'run');
          const result = await convertDocument(pdf, 'pdf', format, { ocrEnabled: true }, 'scan.pdf');
          expect(run).toHaveBeenCalledTimes(1);
          expect(result.buffer.toString('utf-8')).toContain(marker);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      },
      TEST_TIMEOUT_MS
    );
  }

  function pdfOfPages(count: number): Buffer {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-band-pdf-'));
    try {
      const pdfPath = path.join(dir, 'scan.pdf');
      const png = path.join(__dirname, '..', 'bench', 'corpus', 'scan.png');
      execFileSync(requireOracleTool(['magick', 'convert']), [...Array<string>(count).fill(png), '-density', '150', pdfPath]);
      return fs.readFileSync(pdfPath);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  oracleTest(
    'reads the pages of a 3-page PDF whole and side by side for the searchable PDF',
    ['tesseract', 'pdftoppm'],
    async (ctx) => {
      if (needsSeveralCpus(ctx)) return;
      engineSpec();
      expect(idle).toBeGreaterThanOrEqual(2);
      const pdf = pdfOfPages(3);
      const pool = getSharedOcrWorkerPool();
      const original = pool.run.bind(pool);
      let inFlight = 0;
      let peak = 0;
      const run = vi.spyOn(pool, 'run').mockImplementation(async (...args: Parameters<typeof pool.run>) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          return await original(...args);
        } finally {
          inFlight -= 1;
        }
      });
      const result = await convertDocument(pdf, 'pdf', 'pdf', { ocrEnabled: true }, 'scan.pdf');
      expect(run).toHaveBeenCalledTimes(3);
      expect(peak).toBeGreaterThanOrEqual(2);
      expect(result.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    },
    TEST_TIMEOUT_MS
  );

  oracleTest(
    'still reads a 1-page PDF in bands for the searchable PDF',
    ['tesseract', 'pdftoppm'],
    async (ctx) => {
      if (needsSeveralCpus(ctx)) return;
      engineSpec();
      expect(idle).toBeGreaterThanOrEqual(2);
      const run = vi.spyOn(getSharedOcrWorkerPool(), 'run');
      await convertDocument(pdfOfPages(1), 'pdf', 'pdf', { ocrEnabled: true }, 'scan.pdf');
      expect(run).toHaveBeenCalledTimes(Math.min(idle, OCR_BAND_MAX_BANDS, 9 / 3));
    },
    TEST_TIMEOUT_MS
  );
});

describe('native tesseract-runner horizontal band slicing', () => {
  const libCandidates =
    process.platform === 'darwin'
      ? ['/opt/homebrew/opt/tesseract/lib/libtesseract.5.dylib', '/usr/local/opt/tesseract/lib/libtesseract.5.dylib']
      : ['/usr/lib/x86_64-linux-gnu/libtesseract.so.5', '/usr/lib/aarch64-linux-gnu/libtesseract.so.5', '/usr/lib/libtesseract.so.5'];
  const tesseractLib = libCandidates.find((p) => fs.existsSync(p));
  const hasCompiler = spawnSync(process.env.CC ?? 'cc', ['--version'], { stdio: 'ignore' }).status === 0;
  const hasEng = Boolean(locateLanguageData('eng'));
  const runnerPrerequisitesMissing = skipUnless(
    'C compiler + libtesseract + eng.traineddata',
    Boolean(hasCompiler && tesseractLib && hasEng)
  );

  let scratchDir: string | undefined;
  let savedEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    if (runnerPrerequisitesMissing) return;
    savedEnv = {
      [TESSERACT_RUNNER_ENV]: process.env[TESSERACT_RUNNER_ENV],
      [TESSERACT_RUNNER_PATH_ENV]: process.env[TESSERACT_RUNNER_PATH_ENV],
      [TESSERACT_RUNNER_LIB_ENV]: process.env[TESSERACT_RUNNER_LIB_ENV],
    };
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-runner-bands-'));
    const runnerBin = path.join(scratchDir, 'tesseract-runner');
    execFileSync(path.join(__dirname, '..', 'native', 'tesseract-runner', 'build.sh'), [runnerBin], { stdio: 'pipe' });
    process.env[TESSERACT_RUNNER_ENV] = 'auto';
    process.env[TESSERACT_RUNNER_PATH_ENV] = runnerBin;
    if (tesseractLib) process.env[TESSERACT_RUNNER_LIB_ENV] = tesseractLib;
    stopTesseractRunner();
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await shutdownOcrWorkerPool();
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    if (scratchDir) fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  it.skipIf(runnerPrerequisitesMissing)(
    'slices plain text scans into parallel runner bands for PDF while reading hOCR whole',
    async (ctx) => {
      if (needsSeveralCpus(ctx) || tesseractRunnerPoolSize() < 2) {
        // skip-ok: requires at least 2 CPUs and 2 runner pool slots to plan bands.
        ctx.skip();
        return;
      }
      const beforeWhole = tesseractRunnerState().ran;
      const whole = await recognizePage(scan, 'eng', { parallelBands: false });
      const wholeRuns = tesseractRunnerState().ran - beforeWhole;
      expect(whole.enginePath).toBe('cli');
      expect(whole.preparation?.bands).toBe(1);
      expect(wholeRuns).toBe(1);

      const beforeBanded = tesseractRunnerState().ran;
      const banded = await recognizePage(scan, 'eng');
      const bandedRuns = tesseractRunnerState().ran - beforeBanded;
      const expectedBands = Math.min(OCR_BAND_MAX_BANDS, os.availableParallelism(), tesseractRunnerPoolSize(), 3);
      expect(banded.enginePath).toBe('cli');
      expect(banded.preparation?.bands).toBe(expectedBands);
      expect(bandedRuns).toBe(expectedBands);
      expect(banded.result.text.replace(/\s+/g, ' ').trim()).toBe(whole.result.text.replace(/\s+/g, ' ').trim());

      const beforeHocr = tesseractRunnerState().ran;
      const hocr = await convertImage(scan, 'hocr', {}, 'scan.png');
      expect(tesseractRunnerState().ran - beforeHocr).toBe(1);
      expect(hocr.buffer.toString('utf-8')).toContain('ocr_page');
    },
    TEST_TIMEOUT_MS
  );
});
