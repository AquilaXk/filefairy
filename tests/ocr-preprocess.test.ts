import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { decodePnm, pnmGray } from './helpers/pnm-decode';
import { OcrEngineUnavailableError, OcrPreprocessError } from '../src/lib/types';
import {
  oddWindow,
  sauvolaBinarize,
  SAUVOLA_INK,
  SAUVOLA_MAX_PIXELS,
  SAUVOLA_MAX_WINDOW,
  SAUVOLA_MIN_WINDOW,
  SAUVOLA_PAPER,
} from '../src/lib/conversions/ocr-sauvola';
import {
  estimateLineHeight,
  estimateSkew,
  lineHeightFromProfile,
  OCR_DESKEW_MAX_DEGREES,
} from '../src/lib/conversions/ocr-text-metrics';
import {
  countTextRows,
  isDarkBackgroundGray,
} from '../src/lib/conversions/ocr-config';
import { readDeclaredDpi } from '../src/lib/conversions/ocr-dpi';
import {
  flattenUnevenIlluminationGray,
  flattenUnevenIlluminationRgb,
  OCR_MAX_UPSCALE,
  type OcrPreprocessCache,
  OCR_PREPROCESS_MAX_CONCURRENCY,
  OCR_PREPROCESS_MAX_PIXELS,
  OCR_PREPROCESS_MAX_QUEUED,
  planRescale,
  preprocessOcrImage,
} from '../src/lib/conversions/ocr-preprocess';
import { identityGeometry, mapBoxToSource, mapOcrResultToSource } from '../src/lib/conversions/ocr-geometry';
import type { OcrResult } from '../src/lib/conversions/ocr-pdf-combiner';

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'ocr');
const PAPER_LEVEL = 235;
/** Line heights the recognizer reads best, from the issue. */
const MIN_LINE_HEIGHT_PX = 30;
const MAX_LINE_HEIGHT_PX = 40;
/** tests/fixtures/ocr/generate_golden.py: FONT_PT 11 at RENDER_DPI 300 gives round(11 * 300 / 72) px. */
const GENERATOR_EM_PX_AT_300_DPI = 46;
const GENERATOR_RENDER_DPI = 300;
const GENERATOR_LOW_DPI = 72;

/** Deterministic generator so every run sees the same pixels. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Reference Sauvola written straight from the paper's formula: every window is summed pixel by
 * pixel. It shares nothing with the integral-image implementation under test.
 */
function referenceSauvola(
  gray: Uint8Array,
  width: number,
  height: number,
  windowSize: number,
  k: number,
  range: number
): Uint8Array {
  const half = (windowSize - 1) / 2;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let count = 0;
      let total = 0;
      let squares = 0;
      for (let yy = Math.max(0, y - half); yy <= Math.min(height - 1, y + half); yy++) {
        for (let xx = Math.max(0, x - half); xx <= Math.min(width - 1, x + half); xx++) {
          const value = gray[yy * width + xx];
          count++;
          total += value;
          squares += value * value;
        }
      }
      const mean = total / count;
      const deviation = Math.sqrt(Math.max(0, squares / count - mean * mean));
      const threshold = mean * (1 + k * (deviation / range - 1));
      out[y * width + x] = gray[y * width + x] <= threshold ? 0 : 255;
    }
  }
  return out;
}

describe('Sauvola binarization', () => {
  it('matches a hand-computed 3x3 window (k=0.5, R=128)', async () => {
    // Centre: mean 183.33, deviation 47.14, threshold 125.4 -> ink. Corner (0,0) sees the clipped
    // 2x2 window {200,200,200,50}: mean 162.5, deviation 64.95, threshold 122.5 -> paper.
    const gray = Uint8Array.from([200, 200, 200, 200, 50, 200, 200, 200, 200]);
    const out = await sauvolaBinarize(gray, 3, 3, { windowSize: 3, k: 0.5, dynamicRange: 128 });
    expect(Array.from(out)).toEqual([255, 255, 255, 255, 0, 255, 255, 255, 255]);
  });

  it('treats a uniform page as paper and a uniform black page as ink', async () => {
    const white = await sauvolaBinarize(new Uint8Array(40 * 30).fill(255), 40, 30, { windowSize: 9 });
    expect(new Set(white)).toEqual(new Set([SAUVOLA_PAPER]));
    const black = await sauvolaBinarize(new Uint8Array(40 * 30), 40, 30, { windowSize: 9 });
    expect(new Set(black)).toEqual(new Set([SAUVOLA_INK]));
  });

  for (const windowSize of [7, 15, 31]) {
    it(`equals the per-window reference on random pixels (window ${windowSize}, ring buffer wraps many times)`, async () => {
      const width = 53;
      const height = 47;
      const next = mulberry32(windowSize);
      const gray = new Uint8Array(width * height).map(() => Math.floor(next() * 256));
      const k = 0.34;
      const range = 128;
      const expected = referenceSauvola(gray, width, height, windowSize, k, range);
      // The 47-row page is many times the ring of 2 * half + 2 integral rows, so rows are reused.
      const actual = await sauvolaBinarize(gray, width, height, { windowSize, k, dynamicRange: range, yieldEveryPixels: 1 });
      expect(Buffer.from(actual).equals(Buffer.from(expected))).toBe(true);
    });
  }

  it('keeps strokes on a ramp that darkens the background to 35% (shaded page)', async () => {
    const width = 200;
    const height = 60;
    const gray = new Uint8Array(width * height);
    const strokes = new Set<number>();
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const background = (0.35 + 0.65 * (x / width)) * PAPER_LEVEL;
        const isStroke = y >= 20 && y < 40 && x % 12 < 3 && x > 6;
        if (isStroke) strokes.add(y * width + x);
        gray[y * width + x] = Math.round(isStroke ? background * 0.45 : background);
      }
    }
    const out = await sauvolaBinarize(gray, width, height, { windowSize: 25 });
    let wrong = 0;
    for (let i = 0; i < out.length; i++) {
      const expectedInk = strokes.has(i);
      if ((out[i] === SAUVOLA_INK) !== expectedInk) wrong++;
    }
    expect(wrong).toBeLessThanOrEqual(width * height * 0.01);
  });

  it('rounds windows up to an odd size inside the allowed range', () => {
    expect(oddWindow(10)).toBe(11);
    expect(oddWindow(11)).toBe(11);
    expect(oddWindow(1)).toBe(SAUVOLA_MIN_WINDOW);
    expect(oddWindow(10_000)).toBe(SAUVOLA_MAX_WINDOW);
  });

  it('rejects a buffer whose length does not match the size, with a typed error', async () => {
    await expect(sauvolaBinarize(new Uint8Array(10), 4, 4, { windowSize: 5 })).rejects.toThrow(OcrPreprocessError);
    await expect(sauvolaBinarize(new Uint8Array(10), 4, 4, { windowSize: 5 })).rejects.toThrow(
      /holds 10 bytes but a 4x4 image needs 16/
    );
  });

  it('rejects invalid sizes and images above the pixel limit before allocating', async () => {
    await expect(sauvolaBinarize(new Uint8Array(0), 0, 0, { windowSize: 5 })).rejects.toThrow(/Invalid image size/);
    await expect(sauvolaBinarize(new Uint8Array(4), 1.5, 2, { windowSize: 5 })).rejects.toThrow(OcrPreprocessError);
    const side = Math.ceil(Math.sqrt(SAUVOLA_MAX_PIXELS)) + 1;
    await expect(sauvolaBinarize(new Uint8Array(4), side, side, { windowSize: 5 })).rejects.toThrow(
      /exceeds the \d+ pixel binarization limit/
    );
  });

  it('rejects a non-positive dynamic range', async () => {
    await expect(
      sauvolaBinarize(new Uint8Array(9), 3, 3, { windowSize: 3, dynamicRange: 0 })
    ).rejects.toThrow(OcrPreprocessError);
  });

  it('returns control to the event loop while binarizing', async () => {
    const width = 300;
    const height = 400;
    const gray = new Uint8Array(width * height).fill(200);
    let ticks = 0;
    let running = true;
    const spin = (): void => {
      if (!running) return;
      ticks++;
      setImmediate(spin);
    };
    setImmediate(spin);
    // One hand-off per row built and per row thresholded, at least 400.
    await sauvolaBinarize(gray, width, height, { windowSize: 5, yieldEveryPixels: 1 });
    running = false;
    expect(ticks).toBeGreaterThanOrEqual(height);
  });

  it('hands control back every quarter of a million pixels by default', async () => {
    const width = 1500;
    const height = 1500;
    const gray = new Uint8Array(width * height).fill(200);
    let ticks = 0;
    let running = true;
    const spin = (): void => {
      if (!running) return;
      ticks++;
      setImmediate(spin);
    };
    setImmediate(spin);
    await sauvolaBinarize(gray, width, height, { windowSize: 31 });
    running = false;
    // 2.25 million pixels are integrated and 2.25 million thresholded: 4.5 million / 262144 = 17.
    expect(ticks).toBeGreaterThanOrEqual(16);
  });

  it('stays exact on a page whose cumulative sums exceed 32 bits', async () => {
    // 5000 x 4400 = 22 million pixels of level 230 sum to 5.06e9, beyond a Uint32.
    const width = 5000;
    const height = 4400;
    const paper = 230;
    const stroke = 40;
    const gray = new Uint8Array(width * height).fill(paper);
    const strokeColumn = (x: number): boolean => x % 500 >= 250 && x % 500 < 256;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) if (strokeColumn(x)) gray[y * width + x] = stroke;
    }
    const out = await sauvolaBinarize(gray, width, height, { windowSize: 21 });
    let wrong = 0;
    // Rows from the last quarter, where the running sums have wrapped, plus the first rows.
    for (const y of [0, 1, 2, 3300, 3301, 4000, 4398, 4399]) {
      for (let x = 0; x < width; x++) {
        if ((out[y * width + x] === SAUVOLA_INK) !== strokeColumn(x)) wrong++;
      }
    }
    expect(wrong).toBe(0);
  }, 60_000);
});

/** A page of `lines` dark bands of `bandHeight` rows, `pitch` rows apart, on paper. */
function bandPage(
  width: number,
  height: number,
  lines: number,
  bandHeight: number,
  pitch: number
): Uint8Array {
  const page = new Uint8Array(width * height).fill(SAUVOLA_PAPER);
  for (let line = 0; line < lines; line++) {
    const top = 20 + line * pitch;
    for (let y = top; y < top + bandHeight; y++) {
      for (let x = 10; x < width - 10; x++) {
        // Alternate ink and gaps like words, so a row holds about three quarters ink.
        if (x % 8 < 6) page[y * width + x] = SAUVOLA_INK;
      }
    }
  }
  return page;
}

describe('line height measurement', () => {
  it('returns the band height of the text lines', () => {
    expect(estimateLineHeight(bandPage(300, 240, 6, 13, 35), 300, 240)).toBe(13);
  });

  it('ignores speckles and thin rules between lines', () => {
    const page = bandPage(300, 240, 6, 13, 35);
    const next = mulberry32(5);
    for (let i = 0; i < 300; i++) page[Math.floor(next() * page.length)] = SAUVOLA_INK;
    for (let x = 0; x < 300; x++) page[(20 + 13 + 8) * 300 + x] = SAUVOLA_INK; // a 1 px rule in a gap
    expect(estimateLineHeight(page, 300, 240)).toBe(13);
  });

  it('returns null for a blank page', () => {
    expect(estimateLineHeight(new Uint8Array(100 * 80).fill(SAUVOLA_PAPER), 100, 80)).toBeNull();
  });

  it('rejects a buffer whose length does not match the size', () => {
    expect(() => estimateLineHeight(new Uint8Array(10), 4, 4)).toThrow(OcrPreprocessError);
  });
});

/** A text-like page turned by sharp (an independent rotation) and thresholded back to ink and paper. */
async function rotatedBandPage(
  angleClockwise: number
): Promise<{ binary: Uint8Array; width: number; height: number }> {
  const width = 700;
  const height = 420;
  const page = bandPage(width, height, 8, 14, 46);
  const { data, info } = await sharp(Buffer.from(page), { raw: { width, height, channels: 1 } })
    .rotate(angleClockwise, { background: '#ffffff' })
    .toColourspace('b-w')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const binary = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) binary[i] = data[i] < 128 ? SAUVOLA_INK : SAUVOLA_PAPER;
  return { binary, width: info.width, height: info.height };
}

const SKEW_TOLERANCE_DEGREES = 0.15;

describe('skew estimation', () => {
  // Text turned clockwise by A needs a clockwise correction of -A, so the estimate is -A.
  for (const angle of [-14.5, -12, -7, -3, -0.4, 0.4, 2, 4, 6.5, 9.5, 12, 14.5]) {
    it(`finds a page turned ${angle} degrees clockwise`, async () => {
      const { binary, width, height } = await rotatedBandPage(angle);
      const { degrees } = await estimateSkew(binary, width, height);
      expect(Math.abs(degrees - -angle)).toBeLessThanOrEqual(SKEW_TOLERANCE_DEGREES);
    });
  }

  it('expands deskew search range to ±15 degrees and straightens a 12-degree tilted page end-to-end', async () => {
    expect(OCR_DESKEW_MAX_DEGREES).toBe(15);
    const { binary, width, height } = await rotatedBandPage(12);
    const png = await sharp(Buffer.from(binary), { raw: { width, height, channels: 1 } }).png().toBuffer();
    const result = await preprocessOcrImage(png, { rescale: false, deskew: true, binarize: false });
    expect(result.applied.deskew).toBe(true);
    expect(Math.abs(result.skewDegrees + 12)).toBeLessThanOrEqual(1);
    expect(Math.abs(result.geometry.rotationDegrees + 12)).toBeLessThanOrEqual(1);
  });

  it('reports no skew for straight text', async () => {
    const page = bandPage(700, 420, 8, 14, 46);
    const { degrees } = await estimateSkew(page, 700, 420);
    expect(Math.abs(degrees)).toBeLessThanOrEqual(0.05);
  });

  it('never reports more than the search range', async () => {
    const { binary, width, height } = await rotatedBandPage(18);
    const { degrees } = await estimateSkew(binary, width, height);
    expect(Math.abs(degrees)).toBeLessThanOrEqual(OCR_DESKEW_MAX_DEGREES);
  });

  it('reports no skew, and no gain, for a blank page', async () => {
    const result = await estimateSkew(new Uint8Array(200 * 100).fill(SAUVOLA_PAPER), 200, 100);
    expect(result.degrees).toBe(0);
    expect(result.improvement).toBe(1);
  });

  it('measures the line height along the detected direction of a skewed page', async () => {
    const { binary, width, height } = await rotatedBandPage(4);
    // Straight along the page the 4 degree lines run into each other.
    expect(estimateLineHeight(binary, width, height) as number).toBeGreaterThan(30);
    const { profile } = await estimateSkew(binary, width, height);
    const measured = lineHeightFromProfile(profile) as number;
    expect(measured).toBeGreaterThanOrEqual(12);
    expect(measured).toBeLessThanOrEqual(16);
  });

  it('stays bounded on a page that is all ink', async () => {
    const result = await estimateSkew(new Uint8Array(1500 * 1500).fill(SAUVOLA_INK), 1500, 1500);
    expect(Math.abs(result.degrees)).toBeLessThanOrEqual(OCR_DESKEW_MAX_DEGREES);
  });

  it('rejects a buffer whose length does not match the size', async () => {
    await expect(estimateSkew(new Uint8Array(10), 4, 4)).rejects.toThrow(OcrPreprocessError);
  });
});

describe('rescale planning', () => {
  it('aims 10 px lines at 35 px (a factor of 3.5)', () => {
    expect(planRescale(10, 480, 117)).toBeCloseTo(3.5, 10);
    expect(planRescale(20, 1000, 800)).toBeCloseTo(1.75, 10);
  });

  it('never shrinks: lines of 30 px or more, and unmeasured pages, keep their size', () => {
    expect(planRescale(30, 1000, 800)).toBe(1);
    expect(planRescale(42.5, 2000, 490)).toBe(1);
    expect(planRescale(300, 2000, 490)).toBe(1);
    expect(planRescale(null, 1000, 800)).toBe(1);
    expect(planRescale(0, 1000, 800)).toBe(1);
  });

  it('caps the enlargement at OCR_MAX_UPSCALE', () => {
    expect(planRescale(2, 400, 300)).toBe(OCR_MAX_UPSCALE);
    expect(OCR_MAX_UPSCALE).toBe(4);
  });

  it('keeps the enlarged page inside the pixel budget', () => {
    const scale = planRescale(8, 6000, 5000);
    expect(scale).toBeGreaterThan(1);
    expect(Math.round(6000 * scale) * Math.round(5000 * scale)).toBeLessThanOrEqual(OCR_PREPROCESS_MAX_PIXELS * 1.001);
    // A page already at the budget cannot grow at all.
    expect(planRescale(8, 10_000, 5_000)).toBe(1);
  });
});

describe('mapping boxes back to the source image', () => {
  const doubled = {
    sourceWidth: 100,
    sourceHeight: 50,
    scaledWidth: 200,
    scaledHeight: 100,
    outputWidth: 200,
    outputHeight: 100,
    rotationDegrees: 0,
  };

  it('divides a box of the enlarged image by the scale', () => {
    expect(mapBoxToSource({ x: 20, y: 10, width: 40, height: 20 }, doubled)).toEqual({
      x: 10,
      y: 5,
      width: 20,
      height: 10,
    });
  });

  it('keeps boxes inside the source and at least one pixel wide', () => {
    expect(mapBoxToSource({ x: 190, y: 90, width: 40, height: 40 }, doubled)).toEqual({ x: 95, y: 45, width: 5, height: 5 });
    expect(mapBoxToSource({ x: 199, y: 99, width: 0, height: 0 }, doubled)).toEqual({ x: 99, y: 49, width: 1, height: 1 });
  });

  it('maps line and word boxes, reports the source size and leaves the text alone', () => {
    const result: OcrResult = {
      text: 'ab cd',
      confidence: 0.9,
      wordCount: 2,
      lines: ['ab cd'],
      lineBlocks: [
        {
          text: 'ab cd',
          bbox: { x: 20, y: 10, width: 100, height: 20 },
          words: [
            { text: 'ab', confidence: 91, bbox: { x: 20, y: 10, width: 40, height: 20 } },
            { text: 'cd', bbox: { x: 80, y: 10, width: 40, height: 20 } },
          ],
        },
      ],
      imageWidth: 200,
      imageHeight: 100,
    };
    const mapped = mapOcrResultToSource(result, doubled);
    expect(mapped.imageWidth).toBe(100);
    expect(mapped.imageHeight).toBe(50);
    expect(mapped.text).toBe('ab cd');
    expect(mapped.confidence).toBe(0.9);
    expect(mapped.lineBlocks?.[0].bbox).toEqual({ x: 10, y: 5, width: 50, height: 10 });
    expect(mapped.lineBlocks?.[0].words.map((w) => w.bbox)).toEqual([
      { x: 10, y: 5, width: 20, height: 10 },
      { x: 40, y: 5, width: 20, height: 10 },
    ]);
    expect(mapped.lineBlocks?.[0].words[0].confidence).toBe(91);
    // The input is not modified.
    expect(result.lineBlocks?.[0].bbox).toEqual({ x: 20, y: 10, width: 100, height: 20 });
  });

  describe('through the turned image', () => {
    const MARKER = { x: 100, y: 250, width: 40, height: 30 };
    const SOURCE = { width: 600, height: 400 };
    const MAX_CENTRE_ERROR_PX = 1.5;

    /** A page with one black marker, scaled and turned by sharp, and the marker's box in the result. */
    async function turnedMarker(scale: number, angleClockwise: number) {
      const raw = Buffer.alloc(SOURCE.width * SOURCE.height, 255);
      for (let y = MARKER.y; y < MARKER.y + MARKER.height; y++) {
        for (let x = MARKER.x; x < MARKER.x + MARKER.width; x++) raw[y * SOURCE.width + x] = 0;
      }
      const scaledWidth = Math.round(SOURCE.width * scale);
      const scaledHeight = Math.round(SOURCE.height * scale);
      const { data, info } = await sharp(raw, { raw: { width: SOURCE.width, height: SOURCE.height, channels: 1 } })
        .resize({ width: scaledWidth, height: scaledHeight, fit: 'fill' })
        .rotate(angleClockwise, { background: '#ffffff' })
        .toColourspace('b-w')
        .raw()
        .toBuffer({ resolveWithObject: true });
      let x0 = info.width;
      let y0 = info.height;
      let x1 = -1;
      let y1 = -1;
      for (let y = 0; y < info.height; y++) {
        for (let x = 0; x < info.width; x++) {
          if (data[y * info.width + x] >= 128) continue;
          x0 = Math.min(x0, x);
          y0 = Math.min(y0, y);
          x1 = Math.max(x1, x + 1);
          y1 = Math.max(y1, y + 1);
        }
      }
      return {
        box: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
        geometry: {
          sourceWidth: SOURCE.width,
          sourceHeight: SOURCE.height,
          scaledWidth,
          scaledHeight,
          outputWidth: info.width,
          outputHeight: info.height,
          rotationDegrees: angleClockwise,
        },
      };
    }

    for (const [scale, angle] of [
      [1, 3],
      [1, -4.5],
      [1, 9],
      [2, 3],
      [3.5, -7],
    ]) {
      it(`maps a marker back from scale ${scale} and a ${angle} degree clockwise turn`, async () => {
        const { box, geometry } = await turnedMarker(scale, angle);
        const mapped = mapBoxToSource(box, geometry);
        const centreX = mapped.x + mapped.width / 2;
        const centreY = mapped.y + mapped.height / 2;
        expect(Math.abs(centreX - (MARKER.x + MARKER.width / 2))).toBeLessThanOrEqual(MAX_CENTRE_ERROR_PX);
        expect(Math.abs(centreY - (MARKER.y + MARKER.height / 2))).toBeLessThanOrEqual(MAX_CENTRE_ERROR_PX);
        // The box of a turned box covers the marker.
        expect(mapped.x).toBeLessThanOrEqual(MARKER.x + 1);
        expect(mapped.y).toBeLessThanOrEqual(MARKER.y + 1);
        expect(mapped.x + mapped.width).toBeGreaterThanOrEqual(MARKER.x + MARKER.width - 1);
        expect(mapped.y + mapped.height).toBeGreaterThanOrEqual(MARKER.y + MARKER.height - 1);
      });
    }
  });

  it('is the identity when the image was not resized', () => {
    const box = { x: 3, y: 4, width: 5, height: 6 };
    expect(mapBoxToSource(box, identityGeometry(100, 50))).toEqual(box);
  });
});

/** The gray pixels of a prepared page, read with the independent Netpbm reader. */
async function grayPixels(image: Buffer): Promise<{ data: Buffer; width: number; height: number }> {
  const decoded = decodePnm(image);
  return { data: Buffer.from(pnmGray(decoded)), width: decoded.width, height: decoded.height };
}

describe('preprocessOcrImage', () => {
  const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURE_DIR, `${name}.png`));

  it('binarizes the shaded 300 dpi page to pure ink and paper at the source size', async () => {
    const result = await preprocessOcrImage(fixture('en_a__shade'));
    expect(result.applied.binarize).toBe(true);
    expect(result.geometry).toEqual({
      sourceWidth: 2000,
      sourceHeight: 490,
      scaledWidth: 2000,
      scaledHeight: 490,
      outputWidth: 2000,
      outputHeight: 490,
      rotationDegrees: 0,
    });
    const { data, width, height } = await grayPixels(result.image);
    expect([width, height]).toEqual([2000, 490]);
    expect(new Set(data)).toEqual(new Set([SAUVOLA_INK, SAUVOLA_PAPER]));
    // Five text lines of 11 pt Liberation Serif at 300 dpi are about 42 px tall.
    expect(result.lineHeightPx).toBeGreaterThan(38);
    expect(result.lineHeightPx).toBeLessThan(48);
  });

  it('removes the brightness ramp: the left and right halves are equally inked', async () => {
    const { data, width, height } = await grayPixels((await preprocessOcrImage(fixture('en_a__shade'))).image);
    const inkIn = (x0: number, x1: number): number => {
      let ink = 0;
      for (let y = 0; y < height; y++) for (let x = x0; x < x1; x++) if (data[y * width + x] === SAUVOLA_INK) ink++;
      return ink;
    };
    const left = inkIn(0, width / 2);
    const right = inkIn(width / 2, width);
    expect(left / right).toBeGreaterThan(0.8);
    expect(left / right).toBeLessThan(1.25);
  });

  it('does not rescale a 300 dpi page whose lines are already tall enough', async () => {
    const result = await preprocessOcrImage(fixture('en_a__clean300'));
    expect(result.applied).toEqual({ rescale: false, deskew: false, binarize: true });
    expect(result.geometry.outputWidth).toBe(result.geometry.sourceWidth);
  });

  it('enlarges a 72 dpi page (about 10 px lines) until its lines are 30 to 40 px, then binarizes', async () => {
    const result = await preprocessOcrImage(fixture('en_a__dpi72'));
    expect(result.applied).toEqual({ rescale: true, deskew: false, binarize: true });
    expect(result.lineHeightPx).toBeGreaterThan(8);
    expect(result.lineHeightPx).toBeLessThan(13);
    const { sourceWidth, sourceHeight, outputWidth, outputHeight } = result.geometry;
    expect([sourceWidth, sourceHeight]).toEqual([480, 117]);
    expect(outputWidth / sourceWidth).toBeCloseTo(outputHeight / sourceHeight, 1);
    // Measure the prepared image itself, not the value the step used to decide.
    const { data, width, height } = await grayPixels(result.image);
    expect([width, height]).toEqual([outputWidth, outputHeight]);
    expect(new Set(data)).toEqual(new Set([SAUVOLA_INK, SAUVOLA_PAPER]));
    // Independent of the estimator: the generator draws 11 pt text at 300 dpi (46 px em) and the
    // 72 dpi variant scales it by 72/300, so the em size after the rescale is known.
    const emAt72Dpi = (GENERATOR_EM_PX_AT_300_DPI * GENERATOR_LOW_DPI) / GENERATOR_RENDER_DPI;
    const emAfterRescale = emAt72Dpi * (outputHeight / sourceHeight);
    expect(emAfterRescale).toBeGreaterThanOrEqual(MIN_LINE_HEIGHT_PX);
    expect(emAfterRescale).toBeLessThanOrEqual(MAX_LINE_HEIGHT_PX);
    const outputLine = estimateLineHeight(new Uint8Array(data), width, height) as number;
    expect(outputLine).toBeGreaterThanOrEqual(MIN_LINE_HEIGHT_PX);
    expect(outputLine).toBeLessThanOrEqual(MAX_LINE_HEIGHT_PX);
  });

  it('prepares images far thinner than the analysis copy can shrink to (5000x1 and 1x5000)', async () => {
    for (const [width, height] of [[5000, 1], [1, 5000]]) {
      const thin = await sharp({ create: { width, height, channels: 3, background: '#ffffff' } }).png().toBuffer();
      const result = await preprocessOcrImage(thin);
      expect([result.geometry.sourceWidth, result.geometry.sourceHeight]).toEqual([width, height]);
      const decoded = decodePnm(result.image);
      expect([decoded.width, decoded.height]).toEqual([result.geometry.outputWidth, result.geometry.outputHeight]);
    }
  });

  it('only re-encodes a page above the pixel bound, with identity geometry', async () => {
    const width = 10_000;
    const height = Math.floor(OCR_PREPROCESS_MAX_PIXELS / width) + 1;
    expect(width * height).toBeGreaterThan(OCR_PREPROCESS_MAX_PIXELS);
    const page = await sharp({ create: { width, height, channels: 3, background: '#ffffff' } })
      .png({ compressionLevel: 1 })
      .toBuffer();
    const result = await preprocessOcrImage(page);
    expect(result.applied).toEqual({ rescale: false, deskew: false, binarize: false });
    expect(result.geometry).toEqual(identityGeometry(width, height));
    // Same pixels as the decoder gives for the source, written uncompressed.
    const decoded = decodePnm(result.image);
    expect([decoded.format, decoded.width, decoded.height]).toEqual(['P6', width, height]);
    const source = await sharp(page).rotate().raw().toBuffer();
    expect(Buffer.compare(Buffer.from(decoded.samples), source)).toBe(0);
  }, 60_000);

  it('records no resolution in the prepared image: a 300 dpi hint made the Korean pages read worse', async () => {
    for (const name of ['en_a__dpi72', 'en_a__shade', 'en_a__skew3']) {
      const { image } = await preprocessOcrImage(fixture(name));
      const { headerBytes, width, height, format } = decodePnm(image);
      // The whole header is the magic number and the size (and the sample range for gray), nothing else.
      const expected = format === 'P4' ? `P4\n${width} ${height}\n` : `${format}\n${width} ${height}\n255\n`;
      expect(image.subarray(0, headerBytes).toString('ascii'), name).toBe(expected);
    }
  });

  it('writes a binarized page as a bitonal P4 and a page left in gray levels as P5', async () => {
    const binarized = await preprocessOcrImage(fixture('en_a__shade'));
    expect(decodePnm(binarized.image).format).toBe('P4');
    const gray = await preprocessOcrImage(fixture('en_a__dpi72'), { rescale: true, deskew: false, binarize: false });
    expect(decodePnm(gray.image).format).toBe('P5');
  });

  it('enlarges without binarizing when only the rescale step is on', async () => {
    const result = await preprocessOcrImage(fixture('en_a__dpi72'), { rescale: true, deskew: false, binarize: false });
    expect(result.applied).toEqual({ rescale: true, deskew: false, binarize: false });
    const { data } = await grayPixels(result.image);
    expect(new Set(data).size).toBeGreaterThan(2);
  });

  it('straightens the page rendered with a 3 degree skew (the generator rotated it by 3)', async () => {
    const result = await preprocessOcrImage(fixture('en_a__skew3'));
    expect(result.applied.deskew).toBe(true);
    expect(Math.abs(result.geometry.rotationDegrees - 3)).toBeLessThanOrEqual(0.2);
    // The line height is measured along the text, not along the page: 5 lines of about 42 px.
    expect(result.lineHeightPx).toBeGreaterThan(36);
    expect(result.lineHeightPx).toBeLessThan(48);
    // The page grows to hold the turned image, and the source size is kept for mapping boxes back.
    expect([result.geometry.sourceWidth, result.geometry.sourceHeight]).toEqual([2024, 596]);
    expect(result.geometry.outputWidth).toBeGreaterThan(2024);
    expect(result.geometry.outputHeight).toBeGreaterThan(596);
  });

  it('does not turn a page whose text is already straight', async () => {
    const result = await preprocessOcrImage(fixture('en_a__clean300'));
    expect(result.applied.deskew).toBe(false);
    expect(result.geometry.rotationDegrees).toBe(0);
  });

  it('keeps a skewed page as it is when the deskew step is off', async () => {
    const result = await preprocessOcrImage(fixture('en_a__skew3'), { rescale: false, deskew: false, binarize: true });
    expect(result.applied.deskew).toBe(false);
    expect(result.geometry.rotationDegrees).toBe(0);
    expect([result.geometry.outputWidth, result.geometry.outputHeight]).toEqual([2024, 596]);
  });

  it('does not turn a page when the turned image would exceed the pixel budget', async () => {
    // 16000 x 2900 is 46 million pixels, inside the budget, but turned by 5 degrees it needs
    // about 16190 x 4283 = 69 million, which is not.
    const width = 16_000;
    const height = 2_900;
    const slope = Math.tan((5 * Math.PI) / 180);
    const page = new Uint8Array(width * height).fill(SAUVOLA_PAPER);
    for (let line = 0; line < 3; line++) {
      for (let x = 10; x < width - 10; x++) {
        if (x % 80 >= 60) continue;
        const top = 40 + line * 500 + Math.round(x * slope);
        for (let y = top; y < top + 100 && y < height; y++) page[y * width + x] = SAUVOLA_INK;
      }
    }
    const skewed = await sharp(Buffer.from(page), { raw: { width, height, channels: 1 } })
      .png({ compressionLevel: 1 })
      .toBuffer();
    expect(width * height).toBeLessThan(OCR_PREPROCESS_MAX_PIXELS);
    const result = await preprocessOcrImage(skewed, { rescale: false, deskew: true, binarize: false });
    expect(result.applied.deskew).toBe(false);
    expect(Math.abs(result.skewDegrees + 5)).toBeLessThanOrEqual(0.3);
    expect(result.geometry.rotationDegrees).toBe(0);
  }, 60_000);

  it('does not touch the page when every step is switched off', async () => {
    const source = fixture('en_a__shade');
    const result = await preprocessOcrImage(source, { rescale: false, deskew: false, binarize: false });
    expect(result.applied).toEqual({ rescale: false, deskew: false, binarize: false });
    // The pixels are the decoder's own (the fixture is 8-bit gray), uncompressed.
    const decoded = decodePnm(result.image);
    const expected = await sharp(source).rotate().greyscale().raw().toBuffer({ resolveWithObject: true });
    expect([decoded.format, decoded.width, decoded.height]).toEqual(['P5', expected.info.width, expected.info.height]);
    expect(Buffer.from(decoded.samples).equals(expected.data)).toBe(true);
  });

  it('reads text on a transparent background (alpha is flattened onto white)', async () => {
    const width = 700;
    const height = 420;
    const bands = bandPage(width, height, 8, 14, 46);
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const ink = bands[i] === SAUVOLA_INK;
      // Ink is opaque black; the paper is fully transparent black, which would read as ink if the
      // alpha channel were ignored.
      rgba[i * 4 + 3] = ink ? 255 : 0;
    }
    const png = await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
    const result = await preprocessOcrImage(png);
    expect(result.lineHeightPx).toBe(14);
    const { data } = await grayPixels(result.image);
    const inkShare = Array.from(data).filter((value) => value === SAUVOLA_INK).length / data.length;
    expect(inkShare).toBeGreaterThan(0.1);
    expect(inkShare).toBeLessThan(0.35);
  });

  it('reads a 16-bit gray page', async () => {
    const width = 700;
    const height = 420;
    const bands = bandPage(width, height, 8, 14, 46);
    const png = await sharp(Buffer.from(bands), { raw: { width, height, channels: 1 } })
      .toColourspace('grey16')
      .png()
      .toBuffer();
    expect((await sharp(png).metadata()).depth).toBe('ushort');
    const result = await preprocessOcrImage(png);
    expect(result.lineHeightPx).toBe(14);
    expect([result.geometry.sourceWidth, result.geometry.sourceHeight]).toEqual([width, height]);
    const { data } = await grayPixels(result.image);
    expect(data.length).toBe(result.geometry.outputWidth * result.geometry.outputHeight);
  });

  it('prepares at most OCR_PREPROCESS_MAX_CONCURRENCY pages at once and rejects beyond the queue', async () => {
    const blank = await sharp({ create: { width: 64, height: 32, channels: 3, background: '#ffffff' } })
      .png()
      .toBuffer();
    const extra = 3;
    const total = OCR_PREPROCESS_MAX_CONCURRENCY + OCR_PREPROCESS_MAX_QUEUED + extra;
    // All requests start in the same tick, so the first fill the slots, the next fill the queue
    // and the remaining ones are refused at once.
    const settled = await Promise.allSettled(Array.from({ length: total }, () => preprocessOcrImage(blank)));
    const refused = settled.filter((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
    expect(refused).toHaveLength(extra);
    for (const entry of refused) {
      expect(entry.reason).toBeInstanceOf(OcrEngineUnavailableError);
      expect((entry.reason as Error).message).toBe(
        `OCR is saturated: ${OCR_PREPROCESS_MAX_QUEUED} page preparations are already waiting.`
      );
    }
    expect(settled.filter((entry) => entry.status === 'fulfilled')).toHaveLength(total - extra);
  });

  it('rejects bytes that are not an image', async () => {
    await expect(preprocessOcrImage(Buffer.from('not an image'))).rejects.toThrow(/unsupported image format/);
  });

  it('composites light ink on transparent background onto black and inverts to dark ink on white', async () => {
    const width = 700;
    const height = 420;
    const bands = bandPage(width, height, 8, 14, 46);
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const ink = bands[i] === SAUVOLA_INK;
      // White ink (250, 250, 250, alpha 255) over fully transparent background (0, 0, 0, alpha 0).
      rgba[i * 4] = ink ? 250 : 0;
      rgba[i * 4 + 1] = ink ? 250 : 0;
      rgba[i * 4 + 2] = ink ? 250 : 0;
      rgba[i * 4 + 3] = ink ? 255 : 0;
    }
    const png = await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
    const result = await preprocessOcrImage(png);
    expect(result.lineHeightPx).toBe(14);
    const { data } = await grayPixels(result.image);
    const inkShare = Array.from(data).filter((value) => value === SAUVOLA_INK).length / data.length;
    expect(inkShare).toBeGreaterThan(0.1);
    expect(inkShare).toBeLessThan(0.35);
  });

  it('inverts opaque dark-mode pages cleanly for binarization, line height, and countTextRows', async () => {
    const width = 700;
    const height = 420;
    const lightOnWhite = bandPage(width, height, 6, 16, 56);
    // Convert to dark mode: dark background (20), bright light ink (235).
    const darkMode = new Uint8Array(lightOnWhite.length);
    for (let i = 0; i < lightOnWhite.length; i++) {
      darkMode[i] = lightOnWhite[i] === SAUVOLA_INK ? 235 : 20;
    }
    expect(isDarkBackgroundGray(darkMode, width, height)).toBe(true);
    expect(countTextRows(darkMode, width, height)).toBe(6);

    // Uniform black page and light page with a thin dark scanner border must not trigger inversion.
    expect(isDarkBackgroundGray(new Uint8Array(width * height).fill(10), width, height)).toBe(false);
    const whiteWithDarkFrame = new Uint8Array(width * height).fill(240);
    for (let x = 0; x < width; x++) {
      whiteWithDarkFrame[x] = 5;
      whiteWithDarkFrame[(height - 1) * width + x] = 5;
    }
    expect(isDarkBackgroundGray(whiteWithDarkFrame, width, height)).toBe(false);

    const darkPng = await sharp(Buffer.from(darkMode), { raw: { width, height, channels: 1 } }).png().toBuffer();
    const result = await preprocessOcrImage(darkPng);
    expect(result.lineHeightPx).toBeGreaterThanOrEqual(14);
    expect(result.lineHeightPx).toBeLessThanOrEqual(18);
    const { data } = await grayPixels(result.image);
    const inkShare = Array.from(data).filter((value) => value === SAUVOLA_INK).length / data.length;
    expect(inkShare).toBeGreaterThan(0.08);
    expect(inkShare).toBeLessThan(0.35);

    // Unbinarized pass also reuses inverted dark-mode gray cleanly (dark ink on light paper).
    const unbinarized = await preprocessOcrImage(darkPng, { rescale: false, deskew: true, binarize: false });
    const unbinGray = await grayPixels(unbinarized.image);
    expect(unbinGray.data[0]).toBeGreaterThan(200);
  });

  it('reads declared DPI from TIFF headers and WebP EXIF chunks while failing closed on malformed inputs', () => {
    const buildTiff = (little: boolean, numerator: number, denominator: number, unit: number): Buffer => {
      const u16 = (v: number) => {
        const b = Buffer.alloc(2);
        if (little) b.writeUInt16LE(v);
        else b.writeUInt16BE(v);
        return b;
      };
      const u32 = (v: number) => {
        const b = Buffer.alloc(4);
        if (little) b.writeUInt32LE(v);
        else b.writeUInt32BE(v);
        return b;
      };
      const directoryAt = 8;
      const entryCount = 2;
      const valueAt = directoryAt + 2 + entryCount * 12 + 4;
      return Buffer.concat([
        Buffer.from(little ? 'II' : 'MM', 'ascii'),
        u16(42),
        u32(directoryAt),
        u16(entryCount),
        u16(0x011a), u16(5), u32(1), u32(valueAt),
        u16(0x0128), u16(3), u32(1), Buffer.concat([u16(unit), Buffer.alloc(2)]),
        u32(0),
        u32(numerator), u32(denominator),
      ]);
    };
    const buildWebp = (exifPayload: Buffer): Buffer => {
      const vp8x = Buffer.alloc(10);
      const chunk = (fourcc: string, payload: Buffer): Buffer => {
        const size = Buffer.alloc(4);
        size.writeUInt32LE(payload.length);
        const pad = payload.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0);
        return Buffer.concat([Buffer.from(fourcc, 'ascii'), size, payload, pad]);
      };
      const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunk('VP8X', vp8x), chunk('EXIF', exifPayload)]);
      const riffSize = Buffer.alloc(4);
      riffSize.writeUInt32LE(body.length);
      return Buffer.concat([Buffer.from('RIFF', 'ascii'), riffSize, body]);
    };

    const tiffLe300 = buildTiff(true, 300, 1, 2);
    const tiffBe200 = buildTiff(false, 400, 2, 2);
    const tiffCm = buildTiff(true, 118, 1, 3);
    expect(readDeclaredDpi(tiffLe300)).toBe(300);
    expect(readDeclaredDpi(tiffBe200)).toBe(200);
    expect(readDeclaredDpi(tiffCm)).toBeCloseTo(299.7, 1);

    expect(readDeclaredDpi(buildWebp(tiffLe300))).toBe(300);
    expect(readDeclaredDpi(buildWebp(Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiffBe200])))).toBe(200);
    // Truncated RIFF/WEBP chunk must fail closed to null.
    expect(readDeclaredDpi(Buffer.from('RIFF\xff\x00\x00\x00WEBPEXIF\xff\xff\x00\x00', 'binary'))).toBeNull();
  });

  it('keeps bitonal halftone pages at unevenBackground=0 without false skew/rescale while still deskewing truly skewed bitonal scans (policy 648)', async () => {
    const width = 1200;
    const height = 900;
    const rand = mulberry32(648);
    // Left half: dense 1-bit dithered halftone + solid photo block; right half: upright 36 px text bands.
    const halftonePage = new Uint8Array(width * height).fill(SAUVOLA_PAPER);
    for (let y = 40; y < height - 40; y++) {
      for (let x = 20; x < 540; x++) {
        if (rand() < 0.45 || (y > 680 && x < 500)) halftonePage[y * width + x] = SAUVOLA_INK;
      }
    }
    for (let line = 0; line < 10; line++) {
      const top = 60 + line * 75;
      for (let y = top; y < top + 36; y++) {
        for (let x = 600; x < 1140; x++) {
          if (x % 14 < 10) halftonePage[y * width + x] = SAUVOLA_INK;
        }
      }
    }
    const bitonalPng = await sharp(Buffer.from(halftonePage), { raw: { width, height, channels: 1 } })
      .toColourspace('b-w')
      .png()
      .toBuffer();
    const res = await preprocessOcrImage(bitonalPng, { rescale: true, deskew: true, binarize: false });
    expect(res.sourceBitonal).toBe(true);
    expect(res.unevenBackground).toBe(0);
    expect(res.applied.deskew).toBe(false);
    expect(res.applied.rescale).toBe(false);
    expect([res.geometry.outputWidth, res.geometry.outputHeight]).toEqual([width, height]);

    // When no rotated projection beats 0 deg, estimateSkew reverts to 0 deg with improvement === 1.
    const skewCheck = await estimateSkew(halftonePage, width, height);
    expect(skewCheck.degrees).toBe(0);
    expect(skewCheck.improvement).toBe(1);

    // A genuinely 3-degree skewed 1-bit scan still detects and corrects skew cleanly.
    const { binary: skewedBin, width: sw, height: sh } = await rotatedBandPage(3);
    const skewedBitonalPng = await sharp(Buffer.from(skewedBin), { raw: { width: sw, height: sh, channels: 1 } })
      .toColourspace('b-w')
      .png()
      .toBuffer();
    const skewedRes = await preprocessOcrImage(skewedBitonalPng, { rescale: false, deskew: true, binarize: false });
    expect(skewedRes.sourceBitonal).toBe(true);
    expect(skewedRes.applied.deskew).toBe(true);
    expect(Math.abs(skewedRes.geometry.rotationDegrees + 3)).toBeLessThanOrEqual(0.3);
  });

  it('flattens shadowed light-paper scans via Leptonica tile normalization while leaving flat and colorful scenes untouched (policy 649)', () => {
    const w = 512;
    const h = 256;
    // 1. Uniform flat page stays untouched.
    const flat = new Uint8Array(w * h).fill(236);
    for (let y = 100; y < 120; y++) flat.fill(20, y * w + 60, y * w + 200);
    expect(flattenUnevenIlluminationGray(flat, w, h)).toBe(false);
    expect(flat[0]).toBe(236);

    // 2. Shaded light-paper ramp (115 -> 240) with dark text strokes flattens smoothly near 240 while keeping ink dark.
    const shaded = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        shaded[y * w + x] = Math.round(115 + (125 * x) / (w - 1));
      }
    }
    for (let y = 100; y < 120; y++) shaded.fill(15, y * w + 60, y * w + 200);
    expect(flattenUnevenIlluminationGray(shaded, w, h)).toBe(true);
    // Dark left edge background (~119) lifts smoothly above 200 toward 240, bright right edge stays > 225, ink stays dark (< 45).
    expect(shaded[10 * w + 16]).toBeGreaterThan(200);
    expect(shaded[10 * w + (w - 16)]).toBeGreaterThan(225);
    expect(shaded[110 * w + 100]).toBeLessThan(45);

    // 3. Colorful outdoor scene photo with high chroma gradient is rejected by the neutral light-paper guard.
    const colorfulRgb = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 3;
        colorfulRgb[p] = Math.round(40 + (180 * x) / (w - 1));
        colorfulRgb[p + 1] = 190;
        colorfulRgb[p + 2] = 30;
      }
    }
    const copyBefore = colorfulRgb.slice();
    expect(flattenUnevenIlluminationRgb(colorfulRgb, w, h)).toBe(false);
    expect(Buffer.from(colorfulRgb).equals(Buffer.from(copyBefore))).toBe(true);
  });

  it('caches decoded gray, skew analysis, and rescaled+deskewed pixels across alternative passes with bit-identical output (policy 653)', async () => {
    // 2.5-degree skewed grayscale page with 18 px bands so both rescale (>1) and deskew activate, and binarization is eligible.
    const raw = bandPage(320, 260, 6, 18, 34);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = raw[i] === SAUVOLA_INK ? 28 : 234;
    }
    const png = await sharp(Buffer.from(raw), { raw: { width: 320, height: 260, channels: 1 } })
      .rotate(2.5, { background: { r: 234, g: 234, b: 234, alpha: 1 } })
      .toColourspace('b-w')
      .png()
      .toBuffer();

    const plainSteps = { rescale: true, deskew: true, binarize: false };
    const binarizeSteps = { rescale: true, deskew: true, binarize: true };
    const noRescaleSteps = { rescale: false, deskew: true, binarize: false };

    const cache: OcrPreprocessCache = { stats: { decodes: 0, analyses: 0, transforms: 0 } };
    const plain = await preprocessOcrImage(png, plainSteps, 0, undefined, cache);
    expect(plain.applied.binarize).toBe(false);
    expect(plain.binarizable).toBe(true);
    expect(cache.stats).toEqual({ decodes: 1, analyses: 1, transforms: 1 });

    // Binarize alternative pass must skip decode, skew analysis, rescale, and rotation, running only Sauvola binarization.
    const cachedBinarized = await preprocessOcrImage(png, binarizeSteps, 0, undefined, cache);
    expect(cache.stats).toEqual({ decodes: 1, analyses: 1, transforms: 1 });

    const uncachedBinarized = await preprocessOcrImage(png, binarizeSteps, 0);
    expect(cachedBinarized.image.equals(uncachedBinarized.image)).toBe(true);
    expect(cachedBinarized.geometry).toEqual(uncachedBinarized.geometry);
    expect(cachedBinarized.lineHeightPx).toBe(uncachedBinarized.lineHeightPx);
    expect(cachedBinarized.skewDegrees).toBe(uncachedBinarized.skewDegrees);
    expect(cachedBinarized.unevenBackground).toBe(uncachedBinarized.unevenBackground);
    expect(cachedBinarized.applied).toEqual(uncachedBinarized.applied);

    // Unscaled alternative pass reuses decoded gray + skew analysis and only recomputes transform.
    const cachedNoRescale = await preprocessOcrImage(png, noRescaleSteps, 0, undefined, cache);
    expect(cache.stats).toEqual({ decodes: 1, analyses: 1, transforms: 2 });
    const uncachedNoRescale = await preprocessOcrImage(png, noRescaleSteps, 0);
    expect(cachedNoRescale.image.equals(uncachedNoRescale.image)).toBe(true);
    expect(cachedNoRescale.geometry).toEqual(uncachedNoRescale.geometry);

    // Quarter-turned cache must stay bit-identical to uncached quarter-turn preparation.
    const turnedCache: OcrPreprocessCache = { stats: { decodes: 0, analyses: 0, transforms: 0 } };
    await preprocessOcrImage(png, plainSteps, 90, undefined, turnedCache);
    const cachedTurnedBin = await preprocessOcrImage(png, binarizeSteps, 90, undefined, turnedCache);
    const uncachedTurnedBin = await preprocessOcrImage(png, binarizeSteps, 90);
    expect(turnedCache.stats).toEqual({ decodes: 1, analyses: 1, transforms: 1 });
    expect(cachedTurnedBin.image.equals(uncachedTurnedBin.image)).toBe(true);
    expect(cachedTurnedBin.geometry).toEqual(uncachedTurnedBin.geometry);
  });
});
