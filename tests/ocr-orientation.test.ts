import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
  generateSearchablePdf,
  inferDominantQuarterTurn,
  isPredominantlySideways,
  performOcr,
  recognizePage,
  shutdownOcrWorkerPool,
} from '../src/lib/conversions/ocr';
import { mapBoxToSource, type OcrGeometry } from '../src/lib/conversions/ocr-geometry';
import * as ocrLanguageData from '../src/lib/conversions/ocr-language-data';
import * as ocrOnnxHelper from '../src/lib/conversions/ocr-onnx-helper';
import * as ocrOsd from '../src/lib/conversions/ocr-osd';
import {
  decideOrientation,
  densestTextWindow,
  languageForScript,
  OSD_MIN_CONFIDENCE,
  parseOsdOutput,
  readOrientation,
  type OsdReading,
} from '../src/lib/conversions/ocr-osd';
import { getSharedOcrWorkerPool } from '../src/lib/conversions/ocr-worker-pool';
import type { OcrBBox, OcrResult } from '../src/lib/conversions/ocr-pdf-combiner';
import { OcrEngineUnavailableError } from '../src/lib/types';
import { oracleTest } from './helpers/oracle-test';
import { getOracleToolPath } from './helpers/differential-oracle';
import { characterErrorRatePercent } from './helpers/ocr-cer';
import {
  fixtureImage,
  groundTruth,
  requireTessdata,
  requireTesseract,
} from './helpers/ocr-fixtures';

/**
 * Pages scanned sideways or upside down are turned upright before they are read, and the word boxes
 * come back in the orientation the page was scanned in. Expected text is the text drawn onto the
 * golden pages; expected turns are the turns the test itself applied to them; the reference engine
 * is the native tool's own `--psm 0`.
 */

const TEST_TIMEOUT_MS = 300_000;
const MAX_CER_GAP_POINTS = 1;
const MIN_MEAN_IOU = 0.8;
const TURNS = [90, 180, 270] as const;
type Turn = (typeof TURNS)[number];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseOsdOutput', () => {
  // Printed by `tesseract page.png stdout --psm 0` for a page scanned 90 degrees clockwise.
  const REPORT = [
    'Page number: 0',
    'Orientation in degrees: 90',
    'Rotate: 270',
    'Orientation confidence: 22.92',
    'Script: Latin',
    'Script confidence: 11.94',
    '',
  ].join('\n');

  it('reads the turn that makes the page upright, the script and both confidences', () => {
    expect(parseOsdOutput(REPORT)).toEqual({
      rotateDegrees: 270,
      orientationConfidence: 22.92,
      script: 'Latin',
      scriptConfidence: 11.94,
    });
  });

  it('refuses a report that is incomplete, out of range or contradicts itself', () => {
    const failures = [
      REPORT.replace('Rotate: 270\n', ''),
      REPORT.replace('Script: Latin\n', ''),
      REPORT.replace('Rotate: 270', 'Rotate: 45'),
      REPORT.replace('Orientation in degrees: 90', 'Orientation in degrees: 180'),
      REPORT.replace('Orientation confidence: 22.92', 'Orientation confidence: -1'),
      REPORT.replace('Script confidence: 11.94', 'Script confidence: lots'),
      'Too few characters. Skipping this page',
      '',
    ];
    for (const report of failures) {
      expect(() => parseOsdOutput(report), report).toThrow(OcrEngineUnavailableError);
    }
  });
});

describe('deciding what to do with a reading', () => {
  const reading = (rotateDegrees: OsdReading['rotateDegrees'], orientationConfidence: number, script = 'Latin', scriptConfidence = 5): OsdReading => ({
    rotateDegrees,
    orientationConfidence,
    script,
    scriptConfidence,
  });

  it('turns a page the engine is sure about and records the reading', () => {
    expect(decideOrientation(reading(270, OSD_MIN_CONFIDENCE))).toEqual({
      orientation: {
        status: 'applied',
        rotationApplied: 270,
        confidence: OSD_MIN_CONFIDENCE,
        suggestedRotation: 270,
        script: 'Latin',
        scriptConfidence: 5,
      },
      quarterTurn: 270,
    });
  });

  it('leaves a page alone when the engine wants a turn but is not sure enough', () => {
    const { orientation, quarterTurn } = decideOrientation(reading(90, OSD_MIN_CONFIDENCE - 0.01));
    expect(quarterTurn).toBe(0);
    expect(orientation).toMatchObject({ status: 'low-confidence', rotationApplied: 0, suggestedRotation: 90 });
  });

  it('records an upright page and a page with too little text', () => {
    expect(decideOrientation(reading(0, 30)).orientation).toMatchObject({ status: 'upright', rotationApplied: 0 });
    expect(decideOrientation(null)).toEqual({ orientation: { status: 'too-little-text', rotationApplied: 0 }, quarterTurn: 0 });
  });

  it('picks a language from the script only for a trusted reading of a script that has one', () => {
    const korean = decideOrientation(reading(0, 6, 'Korean', 1)).orientation;
    expect(languageForScript(korean)).toBe('kor');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Hangul', 1)).orientation)).toBe('kor');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Japanese', 0.2)).orientation)).toBe('jpn');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Hiragana', 0.2)).orientation)).toBe('jpn');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Katakana', 0.2)).orientation)).toBe('jpn');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Han', 0.2)).orientation)).toBe('chi_sim');
    expect(languageForScript(decideOrientation(reading(0, 6, 'HanS', 0.2)).orientation)).toBe('chi_sim');
    expect(languageForScript(decideOrientation(reading(0, 6, 'HanT', 0.2)).orientation)).toBe('chi_tra');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Arabic', 1)).orientation)).toBe('ara');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Cyrillic', 1)).orientation)).toBe('rus');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Hebrew', 1)).orientation)).toBe('heb');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Devanagari', 1)).orientation)).toBe('hin');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Greek', 1)).orientation)).toBe('ell');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Thai', 1)).orientation)).toBe('tha');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Tamil', 1)).orientation)).toBe('tam');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Bengali', 1)).orientation)).toBe('ben');
    expect(languageForScript(decideOrientation(reading(0, 6, 'Latin', 9)).orientation)).toBe('eng');
    expect(languageForScript(decideOrientation(reading(0, 6, 'UnknownScript', 9)).orientation)).toBeNull();
    expect(languageForScript(decideOrientation(reading(0, 6, 'Korean', 0.05)).orientation)).toBeNull();
    expect(languageForScript(decideOrientation(reading(90, 1, 'Korean', 1)).orientation)).toBeNull();
    expect(languageForScript(decideOrientation(null).orientation)).toBeNull();
  });

  it('extracts a dark-on-light OSD window for dark-mode pages instead of returning too-little-text', async () => {
    const width = 400;
    const height = 240;
    const pixels = Buffer.alloc(width * height, 18);
    // Draw light text-like bands on dark background.
    for (let band = 0; band < 4; band++) {
      const y0 = 30 + band * 45;
      for (let y = y0; y < y0 + 14; y++) {
        for (let x = 30; x < 370; x++) {
          if (x % 12 < 8) pixels[y * width + x] = 235;
        }
      }
    }
    const darkPng = await sharp(pixels, { raw: { width, height, channels: 1 } }).png().toBuffer();
    const win = await densestTextWindow(darkPng);
    expect(win).not.toBeNull();
    expect(win!.inkRatio).toBeGreaterThan(0.01);
    // PGM header followed by inverted background pixels (~237, light paper).
    const headerEnd = win!.pgm.indexOf('\n255\n') + 5;
    expect(win!.pgm[headerEnd]).toBeGreaterThan(200);
  });

  it('forwards AbortSignal to the WASM worker pool and stops without CLI fallback when aborted', async () => {
    const savedRunnerEnv = process.env.TESSERACT_RUNNER;
    process.env.TESSERACT_RUNNER = 'off';
    try {
      const width = 200;
      const height = 120;
      const pixels = Buffer.alloc(width * height, 250);
      for (let y = 20; y < 100; y += 20) {
        for (let dy = 0; dy < 10; dy++) {
          for (let x = 20; x < 180; x++) pixels[(y + dy) * width + x] = 15;
        }
      }
      const png = await sharp(pixels, { raw: { width, height, channels: 1 } }).png().toBuffer();
      const controller = new AbortController();
      const abortErr = new Error('osd cancelled');
      const pool = getSharedOcrWorkerPool();
      const runSpy = vi.spyOn(pool, 'run').mockImplementation((_spec, _job, signal) => {
        expect(signal).toBe(controller.signal);
        controller.abort(abortErr);
        return Promise.reject(abortErr);
      });
      await expect(
        readOrientation(png, { tessdataDir: '/nonexistent', gzip: false, cliPath: '/usr/bin/tesseract' }, controller.signal)
      ).rejects.toBe(abortErr);
      expect(runSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (savedRunnerEnv === undefined) delete process.env.TESSERACT_RUNNER;
      else process.env.TESSERACT_RUNNER = savedRunnerEnv;
    }
  });
});

describe('mapping boxes back through a quarter turn', () => {
  // A 100 x 50 page. Turned 90 degrees clockwise it is 50 x 100. The box below is in the turned page.
  const turnedBox: OcrBBox = { x: 10, y: 20, width: 5, height: 8 };
  const geometry = (quarterTurnDegrees: 90 | 180 | 270, scale = 1): OcrGeometry => {
    const sideways = quarterTurnDegrees !== 180;
    const orientedWidth = sideways ? 50 : 100;
    const orientedHeight = sideways ? 100 : 50;
    return {
      sourceWidth: 100,
      sourceHeight: 50,
      quarterTurnDegrees,
      scaledWidth: orientedWidth * scale,
      scaledHeight: orientedHeight * scale,
      outputWidth: orientedWidth * scale,
      outputHeight: orientedHeight * scale,
      rotationDegrees: 0,
    };
  };

  // Hand-worked: a point (x, y) of the turned page is (y, 50 - x) on the page as scanned for 90,
  // (100 - x, 50 - y) for 180 and (100 - y, x) for 270.
  it.each([
    [90, { x: 20, y: 35, width: 8, height: 5 }],
    [180, { x: 85, y: 22, width: 5, height: 8 }],
    [270, { x: 72, y: 10, width: 8, height: 5 }],
  ] as const)('puts a box of the page turned %i degrees where it was scanned', (turn, expected) => {
    expect(mapBoxToSource(turnedBox, geometry(turn))).toMatchObject(expected);
  });

  it('undoes the rescale before the turn', () => {
    const scaled: OcrBBox = { x: 20, y: 40, width: 10, height: 16 };
    expect(mapBoxToSource(scaled, geometry(90, 2))).toMatchObject({ x: 20, y: 35, width: 8, height: 5 });
  });
});

/** Where a box of the upright page lies after the page is turned clockwise by `turn` degrees. */
function turnedBox(box: OcrBBox, turn: Turn, uprightWidth: number, uprightHeight: number): OcrBBox {
  const { x, y, width, height } = box;
  if (turn === 180) return { x: uprightWidth - x - width, y: uprightHeight - y - height, width, height };
  if (turn === 90) return { x: uprightHeight - y - height, y: x, width: height, height: width };
  return { x: y, y: uprightWidth - x - width, width: height, height: width };
}

function iou(a: OcrBBox, b: OcrBBox): number {
  const overlapX = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const overlapY = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const intersection = overlapX * overlapY;
  return intersection / (a.width * a.height + b.width * b.height - intersection);
}

async function turned(page: string, variant: string, turn: Turn): Promise<Buffer> {
  return sharp(fixtureImage(page, variant)).rotate(turn).png().toBuffer();
}

const withoutSpaces = (text: string): string => text.normalize('NFKC').replace(/\s+/g, '');

describe('reading a page scanned sideways or upside down', () => {
  const pages: Array<[string, string, string]> = [
    ['en_a', 'clean300', 'eng'],
    ['ko_a', 'clean300', 'kor'],
    ['ja_b', 'clean300', 'jpn'],
  ];

  for (const [page, variant, lang] of pages) {
    oracleTest(
      `${page}__${variant} turned 90, 180 and 270 degrees reads within ${MAX_CER_GAP_POINTS} point of the upright page`,
      ['tesseract'],
      async () => {
        requireTessdata(lang);
        requireTessdata('osd');
        const truth = withoutSpaces(groundTruth(page));
        const upright = await performOcr(fixtureImage(page, variant), lang);
        const uprightCer = characterErrorRatePercent(truth, withoutSpaces(upright.text));
        expect(upright.orientation).toMatchObject({ rotationApplied: 0 });
        for (const turn of TURNS) {
          const result = await performOcr(await turned(page, variant, turn), lang);
          const cer = characterErrorRatePercent(truth, withoutSpaces(result.text));
          expect(cer, `turned ${turn}`).toBeLessThanOrEqual(uprightCer + MAX_CER_GAP_POINTS);
        }
      },
      TEST_TIMEOUT_MS
    );
  }

  oracleTest(
    'switching detection off leaves an upside-down page unreadable, which is what it cost before',
    ['tesseract'],
    async () => {
      requireTessdata('eng');
      const truth = groundTruth('en_a');
      const result = await performOcr(await turned('en_a', 'clean300', 180), 'eng', undefined, false);
      expect(result.orientation).toEqual({ status: 'disabled', rotationApplied: 0 });
      expect(characterErrorRatePercent(truth, result.text)).toBeGreaterThan(50);
    },
    TEST_TIMEOUT_MS
  );

  oracleTest(
    'records the turn that was applied, the engine\'s confidence and the script',
    ['tesseract'],
    async () => {
      requireTessdata('eng');
      requireTessdata('osd');
      const result = await performOcr(await turned('en_a', 'clean300', 180), 'eng');
      expect(result.orientation).toMatchObject({ status: 'applied', rotationApplied: 180, suggestedRotation: 180, script: 'Latin' });
      expect(result.orientation?.confidence).toBeGreaterThanOrEqual(OSD_MIN_CONFIDENCE);
    },
    TEST_TIMEOUT_MS
  );

  oracleTest(
    'maps the word boxes of a turned page back to the orientation it was scanned in (mean IoU >= 0.8)',
    ['tesseract'],
    async () => {
      requireTessdata('eng');
      requireTessdata('osd');
      const upright = await performOcr(fixtureImage('en_a', 'clean300'), 'eng');
      const uprightWords = (upright.lineBlocks ?? []).flatMap((block) => block.words);
      const uprightWidth = upright.imageWidth as number;
      const uprightHeight = upright.imageHeight as number;
      for (const turn of [180, 270] as const) {
        const result = await performOcr(await turned('en_a', 'clean300', turn), 'eng');
        expect(result.orientation?.rotationApplied).toBe(turn === 180 ? 180 : 90);
        const words = (result.lineBlocks ?? []).flatMap((block) => block.words);
        expect(words.map((w) => w.text)).toEqual(uprightWords.map((w) => w.text));
        const overlaps = words.map((word, index) =>
          iou(word.bbox, turnedBox(uprightWords[index].bbox, turn, uprightWidth, uprightHeight))
        );
        const mean = overlaps.reduce((sum, value) => sum + value, 0) / overlaps.length;
        expect(mean, `turned ${turn}`).toBeGreaterThanOrEqual(MIN_MEAN_IOU);
        // The page the boxes are on is the page as scanned.
        expect([result.imageWidth, result.imageHeight]).toEqual(
          turn === 180 ? [uprightWidth, uprightHeight] : [uprightHeight, uprightWidth]
        );
      }
    },
    TEST_TIMEOUT_MS
  );
});

describe('against the reference engine', () => {
  const pages: Array<[string, string, string]> = [
    ['en_a', 'clean300', 'eng'],
    ['ko_a', 'clean300', 'kor'],
  ];

  for (const [page, variant] of pages) {
    oracleTest(
      `${page}__${variant}: the turn read from the densest window is the turn \`tesseract --psm 0\` reads from the whole page`,
      ['tesseract'],
      async () => {
        const tessdataDir = requireTessdata('osd');
        const cli = requireTesseract();
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-osd-'));
        try {
          for (const turn of TURNS) {
            const file = path.join(dir, `page-${turn}.png`);
            fs.writeFileSync(file, await turned(page, variant, turn));
            const reference = execFileSync(cli, [file, 'stdout', '--tessdata-dir', tessdataDir, '--psm', '0', '-l', 'osd'], {
              encoding: 'utf-8',
              env: { ...process.env, OMP_THREAD_LIMIT: '1' },
              stdio: ['ignore', 'pipe', 'ignore'],
            });
            const referenceRotate = Number(/^Rotate: (\d+)$/m.exec(reference)?.[1]);
            const reading = await readOrientation(fs.readFileSync(file), { tessdataDir, gzip: false, cliPath: cli });
            expect(reading?.rotateDegrees, `turned ${turn}`).toBe(referenceRotate);
            expect(referenceRotate).toBe((360 - turn) % 360);
          }
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
          await shutdownOcrWorkerPool();
        }
      },
      TEST_TIMEOUT_MS
    );
  }

  oracleTest(
    'a page with no text is reported as having too little to read',
    ['tesseract'],
    async () => {
      const tessdataDir = requireTessdata('osd');
      const blank = await sharp({ create: { width: 1200, height: 900, channels: 3, background: '#ffffff' } }).png().toBuffer();
      expect(await readOrientation(blank, { tessdataDir, gzip: false })).toBeNull();
    },
    TEST_TIMEOUT_MS
  );
});

describe('upright pages are never turned', () => {
  // Every degradation of the English and Korean golden pages, including the 72 dpi pages whose
  // text is too small for the engine to read an orientation from.
  const pages: Array<[string, string]> = [
    ['en_a', 'clean300'],
    ['en_a', 'dpi72'],
    ['en_a', 'noise'],
    ['en_b', 'dpi72'],
    ['ko_a', 'clean300'],
    ['ko_a', 'dpi72'],
    ['ko_a', 'noise'],
    ['ko_a', 'skew3'],
    ['twocol', 'dpi150'],
  ];

  for (const [page, variant] of pages) {
    oracleTest(
      `${page}__${variant} keeps its orientation (the 72 dpi pages are the ones the engine misreads)`,
      ['tesseract'],
      async () => {
        const lang = page.startsWith('ko') ? 'kor' : 'eng';
        requireTessdata(lang);
        const detected = await performOcr(fixtureImage(page, variant), lang);
        expect(detected.orientation?.rotationApplied).toBe(0);
        if (variant === 'dpi72') {
          const plain = await performOcr(fixtureImage(page, variant), lang, undefined, false);
          expect(detected.text).toBe(plain.text);
        }
      },
      TEST_TIMEOUT_MS
    );
  }
});

describe('script and the language of a request that named none', () => {
  oracleTest(
    'a Korean page read as `auto` is read in Korean',
    ['tesseract'],
    async () => {
      requireTessdata('kor');
      requireTessdata('osd');
      const result = await performOcr(fixtureImage('ko_a', 'clean300'), 'auto');
      expect(result.language).toBe('kor');
      expect(result.orientation).toMatchObject({ script: 'Korean', languageFromScript: 'kor' });
      expect(characterErrorRatePercent(groundTruth('ko_a'), result.text)).toBeLessThanOrEqual(2);
    },
    TEST_TIMEOUT_MS
  );

  oracleTest(
    'a request that names a language keeps it whatever the script says',
    ['tesseract'],
    async () => {
      requireTessdata('eng');
      requireTessdata('osd');
      const result = await performOcr(fixtureImage('ko_a', 'clean300'), 'eng');
      expect(result.language).toBe('eng');
      expect(result.orientation?.languageFromScript).toBeUndefined();
    },
    TEST_TIMEOUT_MS
  );
});

describe('when the detection data is missing', () => {
  /** Hides osd.traineddata from the data lookup, as on an image without it. */
  function withoutOsdData(): void {
    const exists = fs.existsSync.bind(fs);
    vi.spyOn(fs, 'existsSync').mockImplementation((file) => !/osd\.traineddata/.test(String(file)) && exists(file));
  }

  oracleTest(
    'asking for detection fails with a 503-class error instead of skipping it',
    ['tesseract'],
    async () => {
      requireTessdata('eng');
      withoutOsdData();
      const failure = await performOcr(fixtureImage('en_a', 'clean300'), 'eng', undefined, true).then(
        () => null,
        (err: unknown) => err as Error
      );
      expect(failure).toBeInstanceOf(OcrEngineUnavailableError);
      expect(failure?.message).toBe(
        "Orientation detection needs the 'osd' OCR data (osd.traineddata), which is not available locally."
      );
    },
    TEST_TIMEOUT_MS
  );

  oracleTest(
    'by default the page is read as it is and the skip is recorded',
    ['tesseract'],
    async () => {
      requireTessdata('eng');
      withoutOsdData();
      const result = await performOcr(await turned('en_a', 'clean300', 180), 'eng');
      expect(result.orientation).toEqual({ status: 'unavailable', rotationApplied: 0 });
    },
    TEST_TIMEOUT_MS
  );
});

describe('isPredominantlySideways', () => {
  const makeLine = (angleDegrees?: number) => ({
    text: 'sample',
    bbox: { x: 0, y: 0, width: 20, height: 100 },
    words: [{ text: 'sample', bbox: { x: 0, y: 0, width: 20, height: 100 }, confidence: 0.95 }],
    ...(angleDegrees !== undefined ? { angleDegrees } : {}),
  });

  it('flags multi-line horizontal-script results whose blocks are predominantly rotated sideways', () => {
    const result = {
      text: 'sample\nsample\nsample',
      confidence: 0.95,
      wordCount: 3,
      lines: ['sample', 'sample', 'sample'],
      language: 'kor',
      lineBlocks: [makeLine(90), makeLine(89.5), makeLine(90.2)],
    };
    expect(isPredominantlySideways(result, 'kor')).toBe(true);
    expect(isPredominantlySideways(result, 'jpn_vert')).toBe(false);
    expect(isPredominantlySideways(result, 'kor+jpn_vert')).toBe(false);
  });

  it('does not flag upright pages or pages with only a minority of vertical labels', () => {
    const mostlyHorizontal = {
      text: 'a\nb\nc\nd',
      confidence: 0.95,
      wordCount: 4,
      lines: ['a', 'b', 'c', 'd'],
      language: 'kor',
      lineBlocks: [makeLine(0), makeLine(0.3), makeLine(undefined), makeLine(90)],
    };
    expect(isPredominantlySideways(mostlyHorizontal, 'kor')).toBe(false);
    expect(
      isPredominantlySideways(
        { text: 'a', confidence: 0.95, wordCount: 1, lines: ['a'], language: 'kor', lineBlocks: [makeLine(90)] },
        'kor'
      )
    ).toBe(false);
  });
});

describe('inferDominantQuarterTurn and explicit rotated-line fallback', () => {
  const makeLine = (text: string, angleDegrees?: number) => ({
    text,
    bbox: { x: 10, y: 10, width: 100, height: 20 },
    words: [{ text, bbox: { x: 10, y: 10, width: 100, height: 20 }, confidence: 0.95 }],
    ...(angleDegrees !== undefined ? { angleDegrees } : {}),
  });

  it('maps dominant line angles to the clockwise quarter turn that restores upright text', () => {
    const resultOf = (angles: Array<number | undefined>, language = 'eng'): OcrResult => ({
      text: angles.map(() => 'line').join('\n'),
      confidence: 0.95,
      wordCount: angles.length,
      lines: angles.map(() => 'line'),
      language,
      lineBlocks: angles.map((angle, i) => makeLine(`line${i}`, angle)),
    });

    expect(inferDominantQuarterTurn(resultOf([180, -179.6, 179.4]), 'eng')).toBe(180);
    expect(inferDominantQuarterTurn(resultOf([90, 89.5, 90.2]), 'eng')).toBe(270);
    expect(inferDominantQuarterTurn(resultOf([-90, -89.7, -90.3]), 'eng')).toBe(90);
    expect(inferDominantQuarterTurn(resultOf([0, 0.2, undefined, 90]), 'eng')).toBeNull();
    expect(inferDominantQuarterTurn(resultOf([90, -90]), 'eng')).toBeNull();
    expect(inferDominantQuarterTurn(resultOf([90, 90, 90], 'jpn_vert'), 'jpn_vert')).toBeNull();
  });

  it('retries with the inferred 180-degree turn when explicit upfront OSD finds too little text but attempt(0) returns flipped lines', async () => {
    const page = await sharp({ create: { width: 320, height: 120, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const realLocate = ocrLanguageData.locateLanguageData;
    vi.spyOn(ocrLanguageData, 'locateLanguageData').mockImplementation((lang) =>
      lang === 'osd' ? { dir: '/tmp', gzip: false } : realLocate(lang)
    );
    vi.spyOn(ocrOsd, 'readOrientation').mockResolvedValue(null);
    const recognizeSpy = vi.spyOn(ocrOnnxHelper, 'recognizePageWithOnnxHelper').mockImplementation(async (_buf, opts) => {
      if (opts.quarterTurn === 0) {
        return {
          text: 'Bottom line\nTop line',
          confidence: 0.94,
          wordCount: 4,
          lines: ['Bottom line', 'Top line'],
          language: 'kor',
          imageWidth: 320,
          imageHeight: 120,
          lineBlocks: [makeLine('Bottom line', 180), makeLine('Top line', -179.8)],
        };
      }
      return {
        text: 'Top line\nBottom line',
        confidence: 0.96,
        wordCount: 4,
        lines: ['Top line', 'Bottom line'],
        language: 'kor',
        imageWidth: 320,
        imageHeight: 120,
        lineBlocks: [makeLine('Top line', 180), makeLine('Bottom line', 180)],
      };
    });

    const recognized = await recognizePage(page, 'kor', { detectOrientation: true });
    expect(recognizeSpy).toHaveBeenCalledTimes(2);
    expect(recognizeSpy.mock.calls[0][1]).toMatchObject({ quarterTurn: 0 });
    expect(recognizeSpy.mock.calls[1][1]).toMatchObject({ quarterTurn: 180 });
    expect(recognized.result.orientation).toMatchObject({
      status: 'applied',
      rotationApplied: 180,
      suggestedRotation: 180,
    });
    expect(recognized.result.text).toBe('Top line\nBottom line');
  });
});

describe('low-resolution rotated scan orientation and PDF /Rotate', () => {
  oracleTest(
    'detects 90, 180, and 270 degree rotations on low-res bench/corpus/scan.png with ocrDetectOrientation: true and CER <= 1%',
    ['tesseract', 'pdfinfo', 'pdftotext'],
    async () => {
      requireTessdata('eng');
      requireTessdata('osd');
      const pdfinfo = getOracleToolPath('pdfinfo') as string;
      const pdftotext = getOracleToolPath('pdftotext') as string;
      const scanPath = path.resolve(process.cwd(), 'bench/corpus/scan.png');
      const truthPath = path.resolve(process.cwd(), 'bench/corpus/scan.gt.txt');
      const scan = fs.readFileSync(scanPath);
      const truth = fs.readFileSync(truthPath, 'utf8');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-lowres-rot-'));
      try {
        for (const turn of TURNS) {
          const expectedRot = (360 - turn) % 360;
          const rotated = await sharp(scan).rotate(turn).png().toBuffer();
          const ocr = await performOcr(rotated, 'eng', undefined, true);
          expect(ocr.orientation?.status, `status turn ${turn}`).toBe('applied');
          expect(ocr.orientation?.rotationApplied, `rotationApplied turn ${turn}`).toBe(expectedRot);
          expect(characterErrorRatePercent(truth, ocr.text), `OCR CER turn ${turn}`).toBeLessThanOrEqual(1);

          const pdf = await generateSearchablePdf(rotated, ocr, { ocrDetectOrientation: true });
          const pdfFile = path.join(dir, `scan-${turn}.pdf`);
          fs.writeFileSync(pdfFile, pdf);
          const info = execFileSync(pdfinfo, [pdfFile], { encoding: 'utf8' });
          expect(info, `pdfinfo turn ${turn}`).toMatch(new RegExp(`Page rot:\\s+${expectedRot}\\b`));
          const extracted = execFileSync(pdftotext, ['-enc', 'UTF-8', pdfFile, '-'], { encoding: 'utf8' });
          expect(characterErrorRatePercent(truth, extracted), `PDF CER turn ${turn}`).toBeLessThanOrEqual(1);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        await shutdownOcrWorkerPool();
      }
    },
    TEST_TIMEOUT_MS
  );
});
