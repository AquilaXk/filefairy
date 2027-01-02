import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  blankBeyondRules,
  buildLineBlock,
  cropLine,
  decodeCtc,
  detectProseRowGutters,
  extractTextBoxes,
  groupRecognizerBatches,
  groupRows,
  mergeHorizontalRowFragments,
  minAreaBox,
  normalizeVisualRtlLineBlock,
  normalizeVisualRtlWord,
  ONNX_MAX_LOADED_RECOGNIZERS,
  ONNX_OCR_CLS_FILE,
  ONNX_OCR_HTR_DICT_FILE,
  ONNX_OCR_HTR_FILE,
  ONNX_OCR_MODEL_DIR_ENV,
  ONNX_RECOGNIZER_FILES,
  onnxOcrAvailable,
  onnxRecognizerIsRtl,
  planDetectorSize,
  RECOGNIZER_HEIGHT,
  RECOGNIZER_MAX_BATCH,
  RECOGNIZER_MAX_PADDING_COLS,
  recoverSpaces,
  setInColumns,
  releaseOnnxOcr,
  solveProjectiveHomography,
  ONNX_LINE_END_MARGIN_SHARE,
  unclipBox,
  warmOnnxOcr,
  widenLineEnds,
  wordSpans,
  type DecodedLine,
  type OnnxRuntime,
  type QuadPoints,
  type RotatedBox,
} from '../src/lib/conversions/ocr-onnx';
import {
  CLS_FLANK_MARGIN_PX,
  CLS_INPUT_HEIGHT,
  CLS_INPUT_WIDTH,
  CLS_MAX_BATCH,
  CLS_MAX_CENTER_CROP_WIDTH,
  CLS_MAX_LINES_PER_PAGE,
  clsFlankWindowStarts,
  collectClsSuspectIndices,
  isFragmentedAsciiGibberish,
  isSuspectLineForCls,
  isVerticalLineBox,
  parseClsProb180,
  prepareClsInput,
  prepareClsWindowInto,
  reverseColumnInkInPlace,
  rotateStrip180InPlace,
  shouldAcceptRotatedLine,
} from '../src/lib/conversions/ocr-onnx-cls';
import {
  ARABIC_DIGIT_SLICE_PAD_PX,
  detectUnconsumedInkIslands,
  isAcceptedWesternNumericRescue,
  MAX_ARABIC_DIGIT_ISLANDS_PER_LINE,
  slicePlanarStrip,
  spliceRescuedDigitsIntoLine,
} from '../src/lib/conversions/ocr-onnx-arabic-digits';
import {
  buildLatinHtrClassMask,
  cropLineForHtr,
  decodeHtrCtc,
  HTR_INPUT_HEIGHT,
  HTR_SIDE_PADDING_PX,
  HTR_WIDTH_ALIGN_PX,
  isEligibleLineForHtr,
  isNeutralLightPaperPage,
  parseHtrCodecJson,
  shouldAcceptHtrLine,
} from '../src/lib/conversions/ocr-onnx-htr';
import { prepareOnnxInput, recognizePageOnnx } from '../src/lib/conversions/ocr-onnx-input';
import { createLosslessSandwichPdfFromImage } from '../src/lib/conversions/ocr-pdf-combiner';
import { placeWords } from '../src/lib/conversions/ocr-text-layer';
import { extractTextFromPdf } from '../src/lib/conversions/document';
import { OcrEngineUnavailableError } from '../src/lib/types';

function rotatedRectPoints(cx: number, cy: number, width: number, height: number, angle: number): [number, number][] {
  const points: [number, number][] = [];
  for (let i = 0; i <= 20; i++) {
    for (const v of [-height / 2, height / 2]) {
      const u = -width / 2 + (width * i) / 20;
      points.push([cx + u * Math.cos(angle) - v * Math.sin(angle), cy + u * Math.sin(angle) + v * Math.cos(angle)]);
    }
  }
  return points;
}

/** A box of a text line of 42 pixel text (a box height of 46, as the detector's boxes measure on a page) whose text runs from `x0` to `x1`. */
function lineBox(x0: number, x1: number, y: number, angle = 0): RotatedBox {
  const height = 46;
  const width = x1 - x0 + 2 * 0.3 * height;
  const cx = (x0 + x1) / 2;
  return { cx: cx - y * Math.sin(angle), cy: y + cx * Math.sin(angle), width, height, angle, score: 0.9 };
}

describe('pages set in columns', () => {
  const rows = (count: number) => Array.from({ length: count }, (_, i) => 200 + i * 70);

  it('recognizes two columns of running text with a gutter between them', () => {
    const boxes = rows(10).flatMap((y) => [lineBox(140, 1150, y), lineBox(1240, 2340, y)]);
    expect(setInColumns(boxes, 2480)).toBe(true);
  });

  it('recognizes columns on a page turned by 3 degrees and with a title across them', () => {
    const angle = (3 * Math.PI) / 180;
    const boxes = [lineBox(140, 2340, 100, angle), ...rows(10).flatMap((y) => [lineBox(140, 1150, y, angle), lineBox(1240, 2340, y, angle)])];
    expect(setInColumns(boxes, 2480)).toBe(true);
  });

  it('does not take the cells of a table for columns', () => {
    const cells = rows(8).flatMap((y) => [lineBox(140, 330, y), lineBox(600, 1000, y), lineBox(1400, 1900, y), lineBox(2100, 2300, y)]);
    expect(setInColumns(cells, 2480)).toBe(false);
  });

  it('does not take one column of text, or a few lines, for columns', () => {
    expect(setInColumns(rows(14).map((y) => lineBox(140, 2340, y)), 2480)).toBe(false);
    expect(setInColumns(rows(3).flatMap((y) => [lineBox(140, 1150, y), lineBox(1240, 2340, y)]), 2480)).toBe(false);
  });

  it('needs a gutter, not just two columns that touch', () => {
    const touching = rows(10).flatMap((y) => [lineBox(140, 1190, y), lineBox(1200, 2340, y)]);
    expect(setInColumns(touching, 2480)).toBe(false);
  });

  it('stays robust to tiny noise specks via area weighting and guards groupRows across detected prose gutters (policy 647)', () => {
    const cleanCols = rows(10).flatMap((y) => [lineBox(140, 1150, y), lineBox(1260, 2340, y)]);
    // Add 35 tiny noise boxes (15x14 px) that would drop raw box count below 60% yet carry <1% of text area.
    const specks: RotatedBox[] = Array.from({ length: 35 }, (_, i) => ({
      cx: 180 + (i % 7) * 300,
      cy: 150 + Math.floor(i / 7) * 140,
      width: 15,
      height: 14,
      angle: 0,
      score: 0.65,
    }));
    expect(setInColumns([...cleanCols, ...specks], 2480)).toBe(true);

    // Fragmented two-column prose where each line is split into shorter pieces still keeps a clean middle gutter in groupRows.
    const fragmentedCols = rows(8).flatMap((y) => [
      lineBox(120, 480, y),
      lineBox(520, 1080, y),
      lineBox(1320, 1740, y),
      lineBox(1780, 2320, y),
    ]);
    const proseGutters = detectProseRowGutters(fragmentedCols, 2480);
    expect(proseGutters).toHaveLength(1);
    expect(proseGutters[0].mid).toBeGreaterThan(1080);
    expect(proseGutters[0].mid).toBeLessThan(1320);

    const grouped = groupRows(fragmentedCols.map((box, idx) => ({ box, idx })), proseGutters);
    expect(grouped).toHaveLength(16);
    for (const row of grouped) {
      expect(row).toHaveLength(2);
      const allLeft = row.every((entry) => entry.box.cx < proseGutters[0].mid);
      const allRight = row.every((entry) => entry.box.cx > proseGutters[0].mid);
      expect(allLeft || allRight).toBe(true);
    }

    // Multi-column data table (4 columns, 3 gutters) and 3-column ledger must stay unguarded so cells on the same row still group together.
    const tableCells = rows(6).flatMap((y) => [
      lineBox(100, 320, y),
      lineBox(480, 620, y),
      lineBox(820, 1020, y),
      lineBox(1220, 1420, y),
    ]);
    expect(detectProseRowGutters(tableCells, 1600)).toEqual([]);

    const ledgerCells = rows(6).flatMap((y) => [
      lineBox(80, 560, y),
      lineBox(820, 1140, y),
      lineBox(1320, 1640, y),
    ]);
    expect(detectProseRowGutters(ledgerCells, 1800)).toEqual([]);
  });

  it('bridges Arabic inter-box gaps only when raw RGB ink occupies the gap, never across empty gutters or thin rules (policy 647)', () => {
    const imgW = 900;
    const imgH = 160;
    const leftBox: RotatedBox = { cx: 140, cy: 80, width: 160, height: 48, angle: 0, score: 0.95 };
    const rightBox: RotatedBox = { cx: 520, cy: 80, width: 160, height: 48, angle: 0, score: 0.95 };
    // Gap is [220, 440] (220 px = 4.58 * 48 px, inside (0.55..6.0] * minH).

    // 1. Empty white gutter -> must NOT bridge.
    const emptyRgb = new Uint8Array(imgW * imgH * 3).fill(255);
    expect(mergeHorizontalRowFragments([leftBox, rightBox], 'arabic', imgW, { rgb: emptyRgb, width: imgW, height: imgH })).toHaveLength(2);

    // 2. Single 2 px vertical table border line in gap -> <25% ink columns -> must NOT bridge.
    const ruledRgb = new Uint8Array(imgW * imgH * 3).fill(255);
    for (let y = 56; y < 104; y++) {
      for (let x = 330; x < 332; x++) {
        const p = (y * imgW + x) * 3;
        ruledRgb[p] = 0;
        ruledRgb[p + 1] = 0;
        ruledRgb[p + 2] = 0;
      }
    }
    expect(mergeHorizontalRowFragments([leftBox, rightBox], 'arabic', imgW, { rgb: ruledRgb, width: imgW, height: imgH })).toHaveLength(2);

    // 3. Dense date-like ink (`2026-12-27`) occupying ~55% of gap width and ~58% of height -> MUST bridge into 1 strip.
    const dateRgb = new Uint8Array(imgW * imgH * 3).fill(255);
    for (let digit = 0; digit < 8; digit++) {
      const xStart = 235 + digit * 24;
      for (let y = 66; y < 94; y++) {
        for (let x = xStart; x < xStart + 15; x++) {
          const p = (y * imgW + x) * 3;
          dateRgb[p] = 15;
          dateRgb[p + 1] = 15;
          dateRgb[p + 2] = 15;
        }
      }
    }
    const bridged = mergeHorizontalRowFragments([leftBox, rightBox], 'arabic', imgW, { rgb: dateRgb, width: imgW, height: imgH });
    expect(bridged).toHaveLength(1);
    expect(bridged[0].width).toBeCloseTo(540, 1);

    // 4. Non-Arabic recognizer ignores the Arabic inter-box bridge even when ink sits in the gap.
    expect(mergeHorizontalRowFragments([leftBox, rightBox], 'eng', imgW, { rgb: dateRgb, width: imgW, height: imgH })).toHaveLength(2);
  });
});

describe('ONNX OCR geometry', () => {
  it('scales the detector input into the side range and rounds each side to 32', () => {
    expect(planDetectorSize(2000, 1460)).toEqual({ width: 2016, height: 1472 });
    // a small scan is enlarged until its short side reaches the minimum
    expect(planDetectorSize(600, 400, 736, 2000)).toEqual({ width: 1120, height: 736 });
    // a large page is reduced to the long side maximum
    const big = planDetectorSize(6000, 4000, 736, 2000);
    expect(big.width).toBe(2016);
    expect(big.width % 32).toBe(0);
    expect(big.height % 32).toBe(0);
  });

  it('finds the smallest rectangle of a turned bar, with its length along x', () => {
    const angle = (3 * Math.PI) / 180;
    const box = minAreaBox(rotatedRectPoints(100, 50, 80, 10, angle));
    expect(box).not.toBeNull();
    expect(box!.width).toBeCloseTo(80, 0);
    expect(box!.height).toBeCloseTo(10, 0);
    expect(box!.angle).toBeCloseTo(angle, 2);
    expect(box!.cx).toBeCloseTo(100, 0);
    expect(box!.cy).toBeCloseTo(50, 0);
    // the same bar described the other way round comes back with the long side on x
    const tall = minAreaBox(rotatedRectPoints(0, 0, 10, 80, 0));
    expect(Math.abs(tall!.angle)).toBeLessThanOrEqual(Math.PI / 4 + 1e-9);
  });

  it('enlarges a rectangle by area * ratio / perimeter on every side', () => {
    const grown = unclipBox({ cx: 0, cy: 0, width: 100, height: 20, angle: 0 }, 1.5);
    const distance = (100 * 20 * 1.5) / (2 * 120);
    expect(grown.width).toBeCloseTo(100 + 2 * distance, 6);
    expect(grown.height).toBeCloseTo(20 + 2 * distance, 6);
  });

  it('keeps regions above the threshold with enough score and drops weak or tiny ones', () => {
    const width = 120;
    const height = 60;
    const map = new Float32Array(width * height);
    const paint = (x0: number, y0: number, x1: number, y1: number, value: number): void => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) map[y * width + x] = value;
    };
    paint(10, 10, 100, 20, 0.9); // a text line
    paint(10, 35, 100, 45, 0.4); // above the binary threshold, below the score threshold
    paint(110, 50, 112, 52, 0.95); // a speck
    const boxes = extractTextBoxes(map, width, height);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].width).toBeGreaterThan(90);
    expect(boxes[0].cy).toBeCloseTo(15, 0);
    expect(boxes[0].score).toBeGreaterThan(0.85);
  });

  it('straightens a turned line into a 48 pixel high strip', () => {
    const width = 200;
    const height = 120;
    const rgb = new Uint8Array(width * height * 3).fill(255);
    const angle = (5 * Math.PI) / 180;
    // a black bar along the rotated axis
    for (const [x, y] of rotatedRectPoints(100, 60, 120, 16, angle).concat(rotatedRectPoints(100, 60, 120, 12, angle))) {
      for (let c = 0; c < 3; c++) rgb[(Math.round(y) * width + Math.round(x)) * 3 + c] = 0;
    }
    const crop = cropLine(rgb, width, height, { cx: 100, cy: 60, width: 120, height: 16, angle });
    expect(crop.data.length).toBe(3 * 48 * crop.width);
    expect(crop.width).toBe(360);
    // every value stays in [-1, 1]
    expect(Math.min(...crop.data)).toBeGreaterThanOrEqual(-1);
    expect(Math.max(...crop.data)).toBeLessThanOrEqual(1);
  });
});

describe('ONNX OCR line end margin', () => {
  it('lengthens a box at both ends by a share of its height and leaves its centre, height, angle and score alone', () => {
    const box: RotatedBox = { cx: 400, cy: 200, width: 600, height: 50, angle: 0.02, score: 0.9 };
    const wide = widenLineEnds(box);
    expect(wide.width).toBeCloseTo(600 + 2 * ONNX_LINE_END_MARGIN_SHARE * 50, 9);
    expect({ ...wide, width: 0 }).toEqual({ ...box, width: 0 });
  });

  it('gives the strip the recognizer reads room after the last mark of the line, where a full stop sits', () => {
    // The detector's box ends where the text region ends, which is at or before the full stop of a line; a strip cut there has no
    // ink after the last syllable and the recognizer emits no full stop (the periods production dropped, entry 246).
    const box: RotatedBox = { cx: 100, cy: 30, width: 160, height: 40, angle: 0, score: 0.9 };
    const page = new Uint8Array(400 * 60 * 3).fill(255);
    const bare = cropLine(page, 400, 60, box);
    const wide = cropLine(page, 400, 60, widenLineEnds(box));
    expect(wide.width - bare.width).toBeGreaterThanOrEqual(Math.floor(2 * ONNX_LINE_END_MARGIN_SHARE * 48));
  });
});

describe('ONNX OCR line block of a widened strip', () => {
  it('takes the box, baseline and row height of the detector\'s box and the words from the strip it was read from', () => {
    const detected: RotatedBox = { cx: 300, cy: 100, width: 400, height: 50, angle: 0.01, score: 0.9 };
    const strip = widenLineEnds(detected);
    const line = { text: '가나', confidence: 0.9, chars: [{ char: '가', step: 10, probability: 0.9 }, { char: '나', step: 20, probability: 0.9 }], steps: 60 };
    const widened = buildLineBlock(strip, line, 1000, 400)!;
    const own = buildLineBlock(detected, line, 1000, 400)!;
    const laid = buildLineBlock(strip, line, 1000, 400, detected)!;
    expect(laid.bbox).toEqual(own.bbox);
    expect(laid.baseline).toEqual(own.baseline);
    expect(laid.rowHeight).toBe(detected.height);
    expect(laid.angleDegrees).toBe(own.angleDegrees);
    expect(laid.words).toEqual(widened.words);
    expect(widened.bbox.width).toBeGreaterThan(own.bbox.width);
  });
});

describe('ONNX OCR rules in the line end margin', () => {
  const HEIGHT = 48;
  const WIDTH = 240;
  const margin = Math.round(ONNX_LINE_END_MARGIN_SHARE * HEIGHT);
  /** A planar strip of paper (1) with the given ink (-1) pixels set: `[x, y]` pairs. */
  function strip(ink: [number, number][]): Float32Array {
    const plane = HEIGHT * WIDTH;
    const data = new Float32Array(3 * plane).fill(1);
    for (const [x, y] of ink) for (let c = 0; c < 3; c++) data[c * plane + y * WIDTH + x] = -1;
    return data;
  }
  const inkAt = (data: Float32Array, x: number, y: number): boolean => data[y * WIDTH + x] < 0;
  const column = (x: number): [number, number][] => Array.from({ length: HEIGHT }, (_, y) => [x, y]);

  it('blanks a table border in the margin and everything beyond it, at either end', () => {
    const data = strip([...column(4), ...column(WIDTH - 7), [WIDTH - 3, 20], [100, 24], [100, 25]]);
    blankBeyondRules(data, WIDTH);
    expect([...Array(WIDTH).keys()].some((x) => inkAt(data, x, 10))).toBe(false);
    expect(inkAt(data, WIDTH - 3, 20)).toBe(false);
    expect(inkAt(data, 100, 24)).toBe(true);
  });

  it('keeps a full stop in the margin, which is a few pixels of ink and not a rule', () => {
    const stop: [number, number][] = [[WIDTH - margin + 3, 40], [WIDTH - margin + 4, 40], [WIDTH - margin + 3, 41], [WIDTH - margin + 4, 41]];
    const data = strip(stop);
    blankBeyondRules(data, WIDTH);
    expect(inkAt(data, WIDTH - margin + 3, 40)).toBe(true);
  });

  it('leaves a tall stroke of the text itself alone: only the end margins are looked at', () => {
    const data = strip(column(WIDTH / 2));
    blankBeyondRules(data, WIDTH);
    expect(inkAt(data, WIDTH / 2, 10)).toBe(true);
  });
});

describe('ONNX OCR decoding', () => {
  const characters = ['가', '나', ' '];
  function distribution(classes: number, best: number[]): Float32Array {
    const out = new Float32Array(best.length * classes).fill(0.02);
    best.forEach((cls, t) => {
      out[t * classes + cls] = 0.94;
    });
    return out;
  }

  it('collapses repeats, drops blanks and averages the emitted probabilities', () => {
    const decoded = decodeCtc(distribution(4, [0, 1, 1, 0, 1, 2, 2, 0]), 0, 8, 4, characters);
    expect(decoded.text).toBe('가가나');
    expect(decoded.chars.map((c) => c.step)).toEqual([1, 4, 5]);
    expect(decoded.confidence).toBeCloseTo(0.94, 6);
    expect(decodeCtc(distribution(4, [0, 0, 0]), 0, 3, 4, characters)).toMatchObject({ text: '', confidence: 0 });
  });

  it('splits a decoded line into words at its spaces, each with a range inside the line', () => {
    const decoded = decodeCtc(distribution(4, [1, 0, 2, 0, 3, 0, 1, 0, 2, 0]), 0, 10, 4, characters);
    expect(decoded.text).toBe('가나 가나');
    const spans = wordSpans(decoded);
    expect(spans.map((s) => s.text)).toEqual(['가나', '가나']);
    expect(spans[0].start).toBeGreaterThanOrEqual(0);
    expect(spans[0].end).toBeLessThanOrEqual(spans[1].start + 0.2);
    expect(spans[1].end).toBeLessThanOrEqual(1);
  });

  it('keeps a gap between two words, also after a narrow character such as a full stop', () => {
    const at = (char: string, step: number) => ({ char, step, probability: 0.9 });
    // "다." then "북부": characters ten steps apart, and the first character of the second word 13 steps after the full stop
    const decoded = { text: '다. 북부', confidence: 0.9, steps: 40, chars: [at('다', 0), at('.', 10), at(' ', 16), at('북', 23), at('부', 33)] };
    const [first, second] = wordSpans(decoded);
    // Each word reaches 35% of 13 steps toward the other (4.55), not half a pitch (5): the gap is 3.9 steps, where half pitches left 3.
    expect((second.start - first.end) * 40).toBeCloseTo(23.5 - 4.55 - (10.5 + 4.55), 6);
    expect(first.end * 40).toBeCloseTo(10.5 + 4.55, 6);
  });

  it('builds a line block with word boxes on the line and a baseline along its lower edge', () => {
    const decoded = decodeCtc(distribution(4, [1, 0, 2, 0, 3, 0, 1, 0, 2, 0]), 0, 10, 4, characters);
    const box: RotatedBox = { cx: 200, cy: 100, width: 300, height: 40, angle: 0, score: 0.9 };
    const block = buildLineBlock(box, decoded, 1000, 500)!;
    expect(block.text).toBe('가나 가나');
    expect(block.words).toHaveLength(2);
    expect(block.bbox).toMatchObject({ x: 50, y: 80, width: 300, height: 40 });
    for (const word of block.words) {
      expect(word.bbox.x).toBeGreaterThanOrEqual(50);
      expect(word.bbox.x + word.bbox.width).toBeLessThanOrEqual(350);
      expect(word.bbox.y).toBe(80);
      expect(word.bbox.height).toBe(40);
    }
    expect(block.words[0].bbox.x).toBeLessThan(block.words[1].bbox.x);
    expect(block.baseline).toEqual({ x0: 50, y0: 120, x1: 350, y1: 120 });
    expect(buildLineBlock(box, { text: '', confidence: 0, chars: [], steps: 10 }, 1000, 500)).toBeNull();
  });

  it('joins the pieces of one row left to right and keeps separate rows apart', () => {
    const piece = (cx: number, cy: number): { box: RotatedBox } => ({ box: { cx, cy, width: 100, height: 30, angle: 0, score: 1 } });
    const rows = groupRows([piece(400, 102), piece(100, 100), piece(100, 200)]);
    expect(rows).toHaveLength(2);
    expect(rows[0].map((i) => i.box.cx)).toEqual([100, 400]);
    expect(groupRows([])).toEqual([]);
  });
});

describe('ONNX OCR space recovery', () => {
  const width = 300;
  /** A white strip with dark blocks (rows 10..38) at the given column ranges. */
  function strip(blocks: [number, number][]): Float32Array {
    const plane = 48 * width;
    const data = new Float32Array(3 * plane).fill(1);
    for (const [from, to] of blocks) {
      for (let c = 0; c < 3; c++) for (let y = 10; y < 38; y++) for (let x = from; x < to; x++) data[c * plane + y * width + x] = -1;
    }
    return data;
  }
  const blocks: [number, number][] = [[10, 40], [46, 76], [82, 112], [118, 148], [210, 240]];
  const emitted = (spaceBefore: number[]) => ({
    text: '가나다라마',
    confidence: 0.9,
    steps: 40,
    chars: [3, 8, 12, 17, 30].map((step, i) => ({ char: '가나다라마'[i], step, probability: 0.9, spaceBefore: spaceBefore[i] })),
  });

  it('puts a space at a wide ink-free gap the recognizer also gave some probability, and nowhere else', () => {
    expect(recoverSpaces(emitted([0.01, 0.01, 0.01, 0.01, 0.01]), strip(blocks), width).text).toBe('가나다라 마');
  });

  it('needs both: a wide gap alone, with no probability on a space, leaves the text as read', () => {
    expect(recoverSpaces(emitted([0, 0, 0, 0, 0]), strip(blocks), width).text).toBe('가나다라마');
  });

  it('keeps a gap that is no wider than the strip\'s ordinary spacing closed', () => {
    const even: [number, number][] = [[10, 40], [46, 76], [82, 112], [118, 148], [154, 184]];
    const line = { ...emitted([0, 0, 0, 0, 0]), chars: [3, 8, 12, 17, 22].map((step, i) => ({ char: '가나다라마'[i], step, probability: 0.9, spaceBefore: 0.01 })) };
    expect(recoverSpaces(line, strip(even), width).text).toBe('가나다라마');
  });

  it('trusts a space the recognizer put real probability on, even where the strip shows no gap', () => {
    const even: [number, number][] = [[10, 40], [46, 76], [82, 112], [118, 148], [154, 184]];
    const line = { ...emitted([0, 0, 0.4, 0, 0]), chars: [3, 8, 12, 17, 22].map((step, i) => ({ char: '가나다라마'[i], step, probability: 0.9, spaceBefore: i === 2 ? 0.4 : 0 })) };
    expect(recoverSpaces(line, strip(even), width).text).toBe('가나 다라마');
  });

  it('does not put a space beside one the recognizer already wrote', () => {
    const line = emitted([0.01, 0.01, 0.01, 0.01, 0.01]);
    line.chars.splice(4, 0, { char: ' ', step: 24, probability: 0.9, spaceBefore: 0 });
    expect(recoverSpaces({ ...line, text: '가나다라 마' }, strip(blocks), width).text).toBe('가나다라 마');
  });

  it('records the space probability the recognizer held back between two characters', () => {
    const classes = 4;
    const probabilities = new Float32Array(6 * classes).fill(0);
    const set = (t: number, k: number, v: number): void => {
      probabilities[t * classes + k] = v;
    };
    set(0, 1, 0.9);
    set(1, 0, 0.6);
    set(1, 3, 0.3);
    set(2, 0, 0.9);
    set(3, 2, 0.9);
    const decoded = decodeCtc(probabilities, 0, 4, classes, ['가', '나', ' ']);
    expect(decoded.text).toBe('가나');
    expect(decoded.chars[0].spaceBefore).toBe(0);
    expect(decoded.chars[1].spaceBefore).toBeCloseTo(0.3, 6);
  });
});

describe('ONNX OCR engine availability', () => {
  it('is refused with a typed error when no model directory or an incomplete one is given', async () => {
    const saved = process.env[ONNX_OCR_MODEL_DIR_ENV];
    delete process.env[ONNX_OCR_MODEL_DIR_ENV];
    try {
      const page = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#fff' } }).png().toBuffer();
      const missingDirErr = await recognizePageOnnx(page).catch((err: unknown) => err);
      expect(missingDirErr).toBeInstanceOf(OcrEngineUnavailableError);
      expect((missingDirErr as Error).message).not.toContain(ONNX_OCR_MODEL_DIR_ENV);
      expect((missingDirErr as Error).message).not.toContain('EASYCONVERT_');
      await expect(recognizePageOnnx(page, { modelDir: os.tmpdir() })).rejects.toThrow(/missing/);
      expect(await onnxOcrAvailable(undefined)).toBe(false);
    } finally {
      if (saved !== undefined) process.env[ONNX_OCR_MODEL_DIR_ENV] = saved;
    }
  });
});

describe('ONNX OCR pipeline with stand-in models', () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-onnx-ocr-'));
    for (const name of ['det.onnx', 'rec.onnx']) fs.writeFileSync(path.join(dir, name), 'stand-in');
    fs.writeFileSync(path.join(dir, 'dict.txt'), '가\n나\n');
    fs.writeFileSync(path.join(dir, 'rec-eng.onnx'), 'stand-in');
    fs.writeFileSync(path.join(dir, 'dict-eng.txt'), 'a\nb\n');
  });
  afterAll(async () => {
    await releaseOnnxOcr();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  class Tensor {
    constructor(
      readonly type: string,
      readonly data: Float32Array,
      readonly dims: number[]
    ) {}
  }
  const recognizerWidths: number[] = [];
  const runtime: OnnxRuntime = {
    Tensor: Tensor as unknown as OnnxRuntime['Tensor'],
    InferenceSession: {
      async create(file: string) {
        const detector = path.basename(file) === 'det.onnx';
        return {
          inputNames: ['x'],
          async run(feeds: Record<string, { dims: readonly number[] }>) {
            const dims = feeds.x.dims;
            if (detector) {
              const [, , h, w] = dims;
              const map = new Float32Array(h * w);
              for (let y = 24; y < 40; y++) for (let x = 8; x < 100; x++) map[y * w + x] = 0.9;
              return { out: new Tensor('float32', map, [1, 1, h, w]) };
            }
            const [n, , , w] = dims;
            recognizerWidths.push(w);
            const steps = Math.ceil(w / 8);
            const classes = 4;
            const out = new Float32Array(n * steps * classes).fill(0.02);
            for (let b = 0; b < n; b++) {
              for (let t = 0; t < steps; t++) out[(b * steps + t) * classes] = 0.94;
              out[(b * steps + 3) * classes] = 0.02;
              out[(b * steps + 3) * classes + 1] = 0.94;
              out[(b * steps + 9) * classes] = 0.02;
              out[(b * steps + 9) * classes + 2] = 0.94;
            }
            return { out: new Tensor('float32', out, [n, steps, classes]) };
          },
        };
      },
    },
  };

  it('reads a page into one line block whose word boxes lie on the detected bar', async () => {
    const page = await sharp({ create: { width: 128, height: 64, channels: 3, background: '#fff' } }).png().toBuffer();
    const result = await recognizePageOnnx(page, { modelDir: dir, runtime, threads: 1, detectorMinSide: 32, detectorMaxSide: 128 });
    expect(result.text).toBe('가나');
    expect(result.lines).toEqual(['가나']);
    expect(result.wordCount).toBe(1);
    expect(result.imageWidth).toBe(128);
    expect(result.confidenceCalibrated).toBe(false);
    expect(result.confidence).toBeCloseTo(0.94, 6);
    const [line] = result.lineBlocks!;
    expect(line.words[0].bbox.y).toBeGreaterThanOrEqual(12);
    expect(line.words[0].bbox.y + line.words[0].bbox.height).toBeLessThanOrEqual(52);
    expect(line.words[0].bbox.x + line.words[0].bbox.width).toBeLessThanOrEqual(128);
  });

  it('hands the recognizer the detected line with the margin at its ends, not the bare box', async () => {
    const page = await sharp({ create: { width: 128, height: 64, channels: 3, background: '#fff' } }).png().toBuffer();
    const map = new Float32Array(64 * 128);
    for (let y = 24; y < 40; y++) for (let x = 8; x < 100; x++) map[y * 128 + x] = 0.9;
    const [box] = extractTextBoxes(map, 128, 64);
    recognizerWidths.length = 0;
    await recognizePageOnnx(page, { modelDir: dir, runtime, threads: 1, detectorMinSide: 32, detectorMaxSide: 128 });
    expect(recognizerWidths).toEqual([cropLine(new Uint8Array(128 * 64 * 3), 128, 64, widenLineEnds(box)).width]);
    expect(recognizerWidths[0]).toBeGreaterThan(Math.ceil((48 * box.width) / box.height));
  });

  it('reads with the recognizer and the character list the request names, and keeps both loaded', async () => {
    const page = await sharp({ create: { width: 128, height: 64, channels: 3, background: '#fff' } }).png().toBuffer();
    const options = { modelDir: dir, runtime, threads: 1, detectorMinSide: 32, detectorMaxSide: 128 };
    expect((await recognizePageOnnx(page, { ...options, recognizer: 'eng' })).text).toBe('ab');
    expect((await recognizePageOnnx(page, options)).text).toBe('가나');
    expect((await recognizePageOnnx(page, { ...options, recognizer: 'eng' })).text).toBe('ab');
  });

  it('refuses a recognizer whose files are not in the directory, and still reads with the others', async () => {
    const partial = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-onnx-ocr-partial-'));
    try {
      for (const name of ['det.onnx', 'rec.onnx']) fs.writeFileSync(path.join(partial, name), 'stand-in');
      fs.writeFileSync(path.join(partial, 'dict.txt'), '가\n나\n');
      const page = await sharp({ create: { width: 128, height: 64, channels: 3, background: '#fff' } }).png().toBuffer();
      const options = { modelDir: partial, runtime, threads: 1, detectorMinSide: 32, detectorMaxSide: 128 };
      await expect(recognizePageOnnx(page, { ...options, recognizer: 'eng' })).rejects.toThrow(/rec-eng\.onnx.*missing/);
      expect((await recognizePageOnnx(page, options)).text).toBe('가나');
    } finally {
      await releaseOnnxOcr();
      fs.rmSync(partial, { recursive: true, force: true });
    }
  });

  it('stops before the first stage when the signal is already aborted', async () => {
    const page = await sharp({ create: { width: 128, height: 64, channels: 3, background: '#fff' } }).png().toBuffer();
    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    await expect(recognizePageOnnx(page, { modelDir: dir, runtime, signal: controller.signal })).rejects.toThrow('stopped');
  });

  it('refuses bytes that are not an image', async () => {
    await expect(recognizePageOnnx(Buffer.from('not an image'), { modelDir: dir, runtime })).rejects.toThrow(/Invalid image/);
  });

  it('lazy-loads script recognizers so warming and English-only pages never load Korean rec.onnx', async () => {
    await releaseOnnxOcr();
    const created: string[] = [];
    const trackingRuntime: OnnxRuntime = {
      Tensor: runtime.Tensor,
      InferenceSession: {
        async create(file: string, opts: Record<string, unknown>) {
          created.push(path.basename(file));
          return runtime.InferenceSession.create(file, opts);
        },
      },
    };
    await warmOnnxOcr(dir, 1, trackingRuntime);
    expect(created).toEqual(['det.onnx']);
    const page = await sharp({ create: { width: 128, height: 64, channels: 3, background: '#fff' } }).png().toBuffer();
    const res = await recognizePageOnnx(page, { modelDir: dir, runtime: trackingRuntime, threads: 1, recognizer: 'eng', detectorMinSide: 32, detectorMaxSide: 128 });
    expect(res.text).toBe('ab');
    expect(created).toEqual(['det.onnx', 'rec-eng.onnx']);
    await releaseOnnxOcr();
  });

  it('maps ONNX boxes and page size back to source pixels through quarterTurn and maxPixels downscale', async () => {
    // Source 128x64 -> quarterTurn 90 -> oriented 64x128 -> maxPixels 2048 downscales to 32x64.
    const page = await sharp({ create: { width: 128, height: 64, channels: 3, background: '#fff' } }).png().toBuffer();
    const localRuntime: OnnxRuntime = {
      Tensor: runtime.Tensor,
      InferenceSession: {
        async create(file: string, opts: Record<string, unknown>) {
          if (path.basename(file) !== 'det.onnx') return runtime.InferenceSession.create(file, opts);
          return {
            inputNames: ['x'],
            async run(feeds: Record<string, { dims: readonly number[] }>) {
              const [, , h, w] = feeds.x.dims;
              const map = new Float32Array(h * w);
              // Bar in top half of the 32x64 oriented+downscaled page.
              for (let y = Math.floor(h * 0.25); y < Math.floor(h * 0.45); y++) {
                for (let x = Math.floor(w * 0.15); x < Math.floor(w * 0.85); x++) map[y * w + x] = 0.9;
              }
              return { out: new Tensor('float32', map, [1, 1, h, w]) };
            },
          };
        },
      },
    };
    await releaseOnnxOcr();
    const result = await recognizePageOnnx(page, {
      modelDir: dir,
      runtime: localRuntime,
      threads: 1,
      quarterTurn: 90,
      maxPixels: 2048,
      detectorMinSide: 32,
      detectorMaxSide: 64,
    });
    expect(result.imageWidth).toBe(128);
    expect(result.imageHeight).toBe(64);
    const [line] = result.lineBlocks!;
    expect(line.bbox.x).toBeGreaterThanOrEqual(0);
    expect(line.bbox.x + line.bbox.width).toBeLessThanOrEqual(128);
    expect(line.bbox.y).toBeGreaterThanOrEqual(0);
    expect(line.bbox.y + line.bbox.height).toBeLessThanOrEqual(64);
    // A 90-degree clockwise turn maps horizontal reading direction back to -90 degrees in source space.
    expect(line.angleDegrees).toBeCloseTo(-90, 0);
    await releaseOnnxOcr();
  });
});

describe('ONNX dark-mode polarity, transparent light ink, vertical crop rotation, and multilingual model registry', () => {
  it('registers all six canonical PP-OCRv5 recognizer file pairs', () => {
    expect(ONNX_RECOGNIZER_FILES).toEqual({
      kor: { model: 'rec.onnx', dictionary: 'dict.txt' },
      eng: { model: 'rec-eng.onnx', dictionary: 'dict-eng.txt' },
      cjk: { model: 'rec-cjk.onnx', dictionary: 'dict-cjk.txt' },
      latin: { model: 'rec-latin.onnx', dictionary: 'dict-latin.txt' },
      arabic: { model: 'rec-arabic.onnx', dictionary: 'dict-arabic.txt' },
      eslav: { model: 'rec-eslav.onnx', dictionary: 'dict-eslav.txt' },
    });
  });

  it('handles dark-mode strips (white ink on black paper) in blankBeyondRules and recoverSpaces without false blanking', () => {
    const width = 300;
    const height = 48;
    const plane = height * width;
    const darkStrip = new Float32Array(3 * plane).fill(-1);
    const paint = (x0: number, x1: number, y0: number, y1: number) => {
      for (let c = 0; c < 3; c++) for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) darkStrip[c * plane + y * width + x] = 1;
    };
    // White table rule in left margin (x=4), four narrow-spaced blocks + wide black gap + fifth block, plus dot in right margin.
    paint(4, 5, 0, height);
    paint(20, 44, 10, 38);
    paint(50, 74, 10, 38);
    paint(80, 104, 10, 38);
    paint(110, 134, 10, 38);
    paint(200, 224, 10, 38);
    paint(width - 6, width - 4, 38, 40);
    blankBeyondRules(darkStrip, width);
    // White rule in left margin is blanked to dark paper (-1), while interior white ink and right-margin dot stay bright (+1).
    expect(darkStrip[10 * width + 4]).toBe(-1);
    expect(darkStrip[20 * width + 30]).toBe(1);
    expect(darkStrip[39 * width + (width - 5)]).toBe(1);

    const decoded = {
      text: '가나다라마',
      confidence: 0.9,
      steps: 40,
      chars: [4, 8, 12, 16, 28].map((step, i) => ({
        char: '가나다라마'[i],
        step,
        probability: 0.9,
        spaceBefore: 0.01,
      })),
    };
    expect(recoverSpaces(decoded, darkStrip, width).text).toBe('가나다라 마');
  });

  it('flattens transparent light-ink PNGs onto black to preserve stroke contrast', async () => {
    const raw = Buffer.alloc(64 * 32 * 4, 0);
    // Draw bright white opaque text pixels (alpha=255) on fully transparent background (alpha=0).
    for (let y = 10; y < 22; y++) {
      for (let x = 16; x < 48; x++) {
        const idx = (y * 64 + x) * 4;
        raw[idx] = 255;
        raw[idx + 1] = 255;
        raw[idx + 2] = 255;
        raw[idx + 3] = 255;
      }
    }
    const png = await sharp(raw, { raw: { width: 64, height: 32, channels: 4 } }).png().toBuffer();
    const prepared = await prepareOnnxInput(png, { detectorMinSide: 32, detectorMaxSide: 64 });
    // Transparent corner flattens to black (0), white foreground stays white (255).
    expect(prepared.rgb[0]).toBe(0);
    expect(prepared.rgb[(15 * 64 + 24) * 3]).toBe(255);
  });

  it('rotates tall vertical boxes (height > 1.5 * width) 90 degrees counterclockwise in cropLine', () => {
    const width = 100;
    const height = 240;
    const rgb = new Uint8Array(width * height * 3).fill(255);
    // Paint a dark marker near the TOP of the vertical box (y=30..45) -> should map to the LEFT side of the rotated strip.
    for (let y = 30; y < 45; y++) {
      for (let x = 40; x < 60; x++) {
        for (let c = 0; c < 3; c++) rgb[(y * width + x) * 3 + c] = 0;
      }
    }
    const verticalBox: RotatedBox = { cx: 50, cy: 120, width: 24, height: 180, angle: 0, score: 0.95 };
    const crop = cropLine(rgb, width, height, verticalBox);
    // Rotated strip width follows box.height / box.width * 48 = 360 (not squeezed 8 px).
    expect(crop.width).toBe(360);
    // Left side of strip (u = 10) samples the dark top marker (-1); right side (u = 340) samples white bottom (+1).
    expect(crop.data[24 * crop.width + 10]).toBeLessThan(-0.5);
    expect(crop.data[24 * crop.width + 340]).toBeGreaterThan(0.5);
  });
});

describe('ONNX Arabic RTL visual-to-logical normalization (pred_reverse)', () => {
  function decodedVisualLine(text: string): { text: string; confidence: number; steps: number; chars: { char: string; step: number; probability: number }[] } {
    const chars = [...text];
    const stepPitch = 4;
    return {
      text,
      confidence: 0.96,
      steps: Math.max(10, (chars.length + 2) * stepPitch),
      chars: chars.map((char, index) => ({ char, step: (index + 1) * stepPitch, probability: 0.96 })),
    };
  }

  it('flags only the arabic recognizer as visual-RTL', () => {
    expect(onnxRecognizerIsRtl('arabic')).toBe(true);
    for (const ltr of ['kor', 'eng', 'cjk', 'latin', 'eslav'] as const) {
      expect(onnxRecognizerIsRtl(ltr)).toBe(false);
    }
  });

  it('normalizes a visual left-to-right Arabic line to logical RTL order with rightmost bbox on words[0]', () => {
    const box: RotatedBox = { cx: 400, cy: 100, width: 600, height: 40, angle: 0, score: 0.95 };
    const visual = buildLineBlock(box, decodedVisualLine('فورحلا ىلع ملاعلاب ابحرم'), 1000, 400)!;
    const logical = normalizeVisualRtlLineBlock(visual);

    expect(logical.text).toBe('مرحبا بالعالم على الحروف');
    expect(logical.words.map((w) => w.text)).toEqual(['مرحبا', 'بالعالم', 'على', 'الحروف']);
    // Visual left-to-right word boxes stay pinned to each word's scan coordinates, so words[0] is rightmost.
    expect(logical.words[0].bbox.x).toBeGreaterThan(logical.words[1].bbox.x);
    expect(logical.words[1].bbox.x).toBeGreaterThan(logical.words[2].bbox.x);
    expect(logical.words[2].bbox.x).toBeGreaterThan(logical.words[3].bbox.x);
  });

  it('keeps contiguous LTR digits and Latin tokens forward inside mixed Arabic lines', () => {
    const box: RotatedBox = { cx: 400, cy: 100, width: 600, height: 40, angle: 0, score: 0.95 };
    const visual = buildLineBlock(box, decodedVisualLine('2026 ماع لماشلا ةدوجلا ريرقت'), 1000, 400)!;
    const logical = normalizeVisualRtlLineBlock(visual);

    expect(logical.text).toBe('تقرير الجودة الشامل عام 2026');
    expect(logical.words.map((w) => w.text)).toEqual(['تقرير', 'الجودة', 'الشامل', 'عام', '2026']);
    expect(logical.words[0].bbox.x).toBeGreaterThan(logical.words[4].bbox.x);
    // Digit word "2026" sits on the far left of the visual line and stays un-reversed.
    expect(logical.words[4].text).toBe('2026');
    expect(logical.words[4].bbox.x).toBe(Math.min(...logical.words.map((w) => w.bbox.x)));
    expect(normalizeVisualRtlWord('3.14')).toBe('3.14');
    expect(normalizeVisualRtlWord('.ابحرم')).toBe('مرحبا.');
  });

  it('leaves purely LTR lines untouched under the arabic recognizer', () => {
    const box: RotatedBox = { cx: 300, cy: 100, width: 400, height: 40, angle: 0, score: 0.95 };
    const ltrBlock = buildLineBlock(box, decodedVisualLine('Invoice 2026'), 1000, 400)!;
    const unchanged = normalizeVisualRtlLineBlock(ltrBlock);

    expect(unchanged.text).toBe('Invoice 2026');
    expect(unchanged.words.map((w) => w.text)).toEqual(['Invoice', '2026']);
    expect(unchanged.words[0].bbox.x).toBeLessThan(unchanged.words[1].bbox.x);
  });

  it('produces logical Arabic text in ocr-text-layer and lossless searchable PDF round-trip', async () => {
    const box: RotatedBox = { cx: 300, cy: 80, width: 500, height: 36, angle: 0, score: 0.95 };
    const visual = buildLineBlock(box, decodedVisualLine('2026 ماع لماشلا ةدوجلا ريرقت'), 600, 200)!;
    const logical = normalizeVisualRtlLineBlock(visual);

    const ocrResult = {
      text: logical.text,
      confidence: 0.96,
      wordCount: logical.words.length,
      lines: [logical.text],
      lineBlocks: [logical],
      imageWidth: 600,
      imageHeight: 200,
      language: 'ara',
    };
    const placed = placeWords(ocrResult, 1, 1, 200);
    expect(placed[0].text).toBe('تقرير');
    expect(placed[0].visualText).toBe('ريرقت');
    expect(placed[0].x).toBeGreaterThan(placed[4].x);
    expect(placed[4].text).toBe('2026');
    expect(placed[4].visualText).toBeUndefined();

    const scanPng = await sharp({ create: { width: 600, height: 200, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const searchablePdf = await createLosslessSandwichPdfFromImage(scanPng, ocrResult);
    const extracted = await extractTextFromPdf(searchablePdf);
    for (const word of ['تقرير', 'الجودة', 'الشامل', 'عام', '2026']) {
      expect(extracted).toContain(word);
    }
  });

  it('applies RTL normalization automatically inside recognizePageOnnx for recognizer: arabic', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-onnx-arabic-'));
    const alphabet = ['ا', 'ب', 'ح', 'ر', 'م', '2', '0', '6', ' '];
    fs.writeFileSync(path.join(tmpDir, 'det.onnx'), 'stand-in');
    fs.writeFileSync(path.join(tmpDir, 'rec-arabic.onnx'), 'stand-in');
    fs.writeFileSync(path.join(tmpDir, 'dict-arabic.txt'), 'ا\nب\nح\nر\nم\n2\n0\n6\n');
    class Tensor {
      constructor(
        readonly type: string,
        readonly data: Float32Array,
        readonly dims: number[]
      ) {}
    }
    const arabicRuntime: OnnxRuntime = {
      Tensor: Tensor as unknown as OnnxRuntime['Tensor'],
      InferenceSession: {
        async create(file: string) {
          const isDet = path.basename(file) === 'det.onnx';
          return {
            inputNames: ['x'],
            async run(feeds: Record<string, { dims: readonly number[] }>) {
              const dims = feeds.x.dims;
              if (isDet) {
                const [, , h, w] = dims;
                const map = new Float32Array(h * w);
                for (let y = 20; y < 44; y++) for (let x = 8; x < 120; x++) map[y * w + x] = 0.9;
                return { out: new Tensor('float32', map, [1, 1, h, w]) };
              }
              const [n, , , w] = dims;
              const steps = Math.max(24, Math.ceil(w / 8));
              const classes = alphabet.length + 1;
              const out = new Float32Array(n * steps * classes).fill(0.01);
              // Visual left-to-right tokens: "2026 ابحرم" -> logical "مرحبا 2026"
              const emitted = ['2', '0', '2', '6', ' ', 'ا', 'ب', 'ح', 'ر', 'م'];
              for (let b = 0; b < n; b++) {
                for (let t = 0; t < steps; t++) out[(b * steps + t) * classes] = 0.95;
                emitted.forEach((ch, idx) => {
                  const step = idx * 2 + 1;
                  const cls = alphabet.indexOf(ch) + 1;
                  out[(b * steps + step) * classes] = 0.01;
                  out[(b * steps + step) * classes + cls] = 0.95;
                });
              }
              return { out: new Tensor('float32', out, [n, steps, classes]) };
            },
          };
        },
      },
    };
    try {
      await releaseOnnxOcr();
      const page = await sharp({ create: { width: 128, height: 64, channels: 3, background: '#fff' } }).png().toBuffer();
      const res = await recognizePageOnnx(page, {
        modelDir: tmpDir,
        runtime: arabicRuntime,
        recognizer: 'arabic',
        language: 'ara',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 128,
        recoverSpaces: false,
      });
      expect(res.text).toBe('مرحبا 2026');
      expect(res.lineBlocks![0].words.map((w) => w.text)).toEqual(['مرحبا', '2026']);
      expect(res.lineBlocks![0].words[0].bbox.x).toBeGreaterThan(res.lineBlocks![0].words[1].bbox.x);
    } finally {
      await releaseOnnxOcr();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('padding-bounded recognizer batching, deferred recognizer loading, and LRU eviction', () => {
  it('splits short crops away from long crops when padding exceeds the budget and caps batches at RECOGNIZER_MAX_BATCH', () => {
    expect(groupRecognizerBatches([])).toEqual([]);
    const mixed = [1238, 97, 1341, 98, 278, 97, 688, 1265, 1350].map((width) => ({ width }));
    const batches = groupRecognizerBatches(mixed, RECOGNIZER_MAX_BATCH, RECOGNIZER_MAX_PADDING_COLS);
    expect(batches.flat().sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // Short crops (~97 px) must not be padded up to the 1238 px lines.
    expect(Math.max(...batches[0].map((i) => mixed[i].width))).toBeLessThan(300);
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(RECOGNIZER_MAX_BATCH);
    }
    const uniform = Array.from({ length: 18 }, () => ({ width: 900 }));
    const uniformBatches = groupRecognizerBatches(uniform, RECOGNIZER_MAX_BATCH, RECOGNIZER_MAX_PADDING_COLS);
    expect(RECOGNIZER_MAX_BATCH).toBe(4);
    expect(uniformBatches.map((b) => b.length)).toEqual([4, 4, 4, 4, 2]);
  });

  it('matches full-scan argmax across blank > 0.5, confident > 0.5, and ambiguous <= 0.5 softmax steps', () => {
    const characters = ['가', '나', '다', ' '];
    const classes = characters.length + 1;
    const probabilities = new Float32Array(5 * classes);
    const set = (t: number, cls: number, p: number) => {
      probabilities[t * classes + cls] = p;
    };
    set(0, 1, 0.85);
    set(0, 0, 0.1);
    set(0, 4, 0.05);
    set(1, 1, 0.6);
    set(1, 4, 0.25);
    set(2, 0, 0.65);
    set(2, 4, 0.3);
    set(3, 0, 0.2);
    set(3, 1, 0.25);
    set(3, 3, 0.45);
    set(3, 4, 0.1);
    set(4, 0, 0.99);

    const decoded = decodeCtc(probabilities, 0, 5, classes, characters);
    expect(decoded.text).toBe('가다');
    expect(decoded.chars).toHaveLength(2);
    expect(decoded.chars[0]).toMatchObject({ char: '가', step: 0 });
    expect(decoded.chars[1]).toMatchObject({ char: '다', step: 3 });
    expect(decoded.chars[1].spaceBefore).toBeCloseTo(0.3, 6);
    expect(decoded.confidence).toBeCloseTo((0.85 + 0.45) / 2, 6);
  });

  it('skips loading the recognizer session when detection finds zero boxes on a full-size page', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onnx-zero-box-'));
    const loadedFiles: string[] = [];
    const seenSessionOptions: Record<string, Record<string, unknown>> = {};
    try {
      fs.writeFileSync(path.join(tmpDir, 'det.onnx'), 'stub');
      fs.writeFileSync(path.join(tmpDir, 'rec.onnx'), 'stub');
      fs.writeFileSync(path.join(tmpDir, 'dict.txt'), 'a\n');
      const runtime: OnnxRuntime = {
        Tensor: class {
          constructor(
            _type: 'float32',
            readonly data: Float32Array,
            readonly dims: number[]
          ) {}
        },
        InferenceSession: {
          async create(file: string, opts: Record<string, unknown>) {
            const base = path.basename(file);
            loadedFiles.push(base);
            seenSessionOptions[base] = opts;
            return {
              inputNames: ['x'],
              async run(feeds) {
                const dims = feeds.x.dims;
                return { y: { data: new Float32Array(dims[2] * dims[3]), dims: [1, 1, dims[2], dims[3]] } };
              },
            };
          },
        },
      };
      await releaseOnnxOcr();
      const page = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#fff' } }).png().toBuffer();
      const res = await recognizePageOnnx(page, { modelDir: tmpDir, runtime, recognizer: 'kor', threads: 2, detectorMinSide: 32, detectorMaxSide: 256 });
      expect(res.text).toBe('');
      expect(res.lineBlocks).toEqual([]);
      expect(loadedFiles).toEqual(['det.onnx']);
      expect(seenSessionOptions['det.onnx']?.enableCpuMemArena).toBe(true);
      expect(seenSessionOptions['det.onnx']?.enableMemPattern).toBe(false);
    } finally {
      await releaseOnnxOcr();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enables CPU memory arena on detector and recognizer sessions and evicts the least-recently-used recognizer past the cache limit', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onnx-lru-'));
    const released: string[] = [];
    const createdOpts: Record<string, Record<string, unknown>> = {};
    try {
      fs.writeFileSync(path.join(tmpDir, 'det.onnx'), 'stub');
      for (const rec of ['kor', 'eng', 'latin', 'cjk', 'arabic'] as const) {
        fs.writeFileSync(path.join(tmpDir, ONNX_RECOGNIZER_FILES[rec].model), 'stub');
        fs.writeFileSync(path.join(tmpDir, ONNX_RECOGNIZER_FILES[rec].dictionary), 'A\n');
      }
      const runtime: OnnxRuntime = {
        Tensor: class {
          constructor(
            _type: 'float32',
            readonly data: Float32Array,
            readonly dims: number[]
          ) {}
        },
        InferenceSession: {
          async create(file: string, opts: Record<string, unknown>) {
            const base = path.basename(file);
            createdOpts[base] = opts;
            return {
              inputNames: ['x'],
              async run(feeds) {
                if (base === 'det.onnx') {
                  const [, , h, w] = feeds.x.dims;
                  const map = new Float32Array(h * w);
                  for (let y = 10; y < 24; y++) for (let x = 10; x < 60; x++) map[y * w + x] = 0.95;
                  return { y: { data: map, dims: [1, 1, h, w] } };
                }
                const batch = feeds.x.dims[0];
                const logits = new Float32Array(batch * 2 * 3);
                for (let b = 0; b < batch; b++) {
                  logits[b * 6 + 1] = 0.99;
                  logits[b * 6 + 3] = 0.99;
                }
                return { y: { data: logits, dims: [batch, 2, 3] } };
              },
              async release() {
                released.push(base);
              },
            };
          },
        },
      };
      await releaseOnnxOcr();
      const page = await sharp({ create: { width: 128, height: 128, channels: 3, background: '#fff' } }).png().toBuffer();
      const opts = { modelDir: tmpDir, runtime, threads: 2, detectorMinSide: 32, detectorMaxSide: 128 };
      expect(ONNX_MAX_LOADED_RECOGNIZERS).toBe(4);
      await recognizePageOnnx(page, { ...opts, recognizer: 'kor' });
      await recognizePageOnnx(page, { ...opts, recognizer: 'eng' });
      await recognizePageOnnx(page, { ...opts, recognizer: 'latin' });
      await recognizePageOnnx(page, { ...opts, recognizer: 'cjk' });
      expect(createdOpts['det.onnx']?.enableCpuMemArena).toBe(true);
      expect(createdOpts['det.onnx']?.enableMemPattern).toBe(false);
      expect(createdOpts['rec.onnx']?.enableCpuMemArena).toBe(true);
      expect(createdOpts['rec.onnx']?.enableMemPattern).toBe(false);
      expect(released).toEqual([]);
      await recognizePageOnnx(page, { ...opts, recognizer: 'arabic' });
      // Allow microtask release promise to settle.
      await new Promise((resolve) => setImmediate(resolve));
      expect(released).toEqual(['rec.onnx']);
    } finally {
      await releaseOnnxOcr();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('ONNX suspect-line 180-degree orientation classifier (#5A)', () => {
  const horizBox: RotatedBox = { cx: 200, cy: 100, width: 300, height: 40, angle: 0, score: 0.95 };
  const vertBox: RotatedBox = { cx: 60, cy: 150, width: 24, height: 180, angle: 0, score: 0.95 };
  const makeLine = (text: string, confidence: number): DecodedLine => ({
    text,
    confidence,
    steps: 40,
    chars: [...text].map((char, i) => ({ char, step: i * 4 + 2, probability: confidence })),
  });

  it('flags empty lines, low-confidence multi-char lines, and uncertain vertical boxes while skipping clean upright lines', () => {
    expect(isVerticalLineBox(horizBox)).toBe(false);
    expect(isVerticalLineBox(vertBox)).toBe(true);
    expect(isSuspectLineForCls(makeLine('', 0), horizBox)).toBe(true);
    expect(isSuspectLineForCls(makeLine('ab', 0.77), horizBox)).toBe(true);
    expect(isSuspectLineForCls(makeLine('ab', 0.78), horizBox)).toBe(false);
    expect(isSuspectLineForCls(makeLine('a', 0.5), horizBox)).toBe(false);
    expect(isSuspectLineForCls(makeLine('ab', 0.87), vertBox)).toBe(true);
    expect(isSuspectLineForCls(makeLine('ab', 0.88), vertBox)).toBe(false);

    const manyBoxes = Array.from({ length: CLS_MAX_LINES_PER_PAGE + 20 }, () => horizBox);
    const manyLines = new Map<number, DecodedLine>(manyBoxes.map((_, i) => [i, makeLine('', 0)]));
    expect(collectClsSuspectIndices(manyLines, manyBoxes)).toHaveLength(CLS_MAX_LINES_PER_PAGE);
  });

  it('flags fragmented uppercase ASCII gibberish below 0.90 confidence while leaving clean upright lines untouched', () => {
    expect(isFragmentedAsciiGibberish(makeLine('CU C T', 0.84))).toBe(true);
    expect(isFragmentedAsciiGibberish(makeLine('SD N EC NCUGV U', 0.85))).toBe(true);
    expect(isSuspectLineForCls(makeLine('CU C T', 0.84), horizBox)).toBe(true);
    expect(isSuspectLineForCls(makeLine('CU C T', 0.91), horizBox)).toBe(false);
    // Real upright sentences, Korean lines, and short normal English words stay non-suspect (0 ms overhead).
    expect(isSuspectLineForCls(makeLine('UPRIGHT DOCUMENT TITLE TEST', 0.85), horizBox)).toBe(false);
    expect(isSuspectLineForCls(makeLine('I AM A CAT', 0.85), horizBox)).toBe(false);
    expect(isSuspectLineForCls(makeLine('정방향 문서 제목 테스트', 0.85), horizBox)).toBe(false);
    expect(isSuspectLineForCls(makeLine('PDF OCR API', 0.85), horizBox)).toBe(false);
  });

  it('computes inset flank windows only for wide strips and resamples the requested horizontal window', () => {
    expect(clsFlankWindowStarts(160)).toBeNull();
    expect(clsFlankWindowStarts(CLS_MAX_CENTER_CROP_WIDTH)).toBeNull();
    expect(clsFlankWindowStarts(600)).toEqual([CLS_FLANK_MARGIN_PX, 600 - CLS_MAX_CENTER_CROP_WIDTH - CLS_FLANK_MARGIN_PX]);

    const width = 420;
    const plane = RECOGNIZER_HEIGHT * width;
    const strip = new Float32Array(3 * plane).fill(-1);
    const [leftX0] = clsFlankWindowStarts(width)!;
    for (let c = 0; c < 3; c++) {
      for (let y = 0; y < RECOGNIZER_HEIGHT; y++) {
        for (let x = leftX0; x < leftX0 + CLS_MAX_CENTER_CROP_WIDTH; x++) strip[c * plane + y * width + x] = 1;
      }
    }
    const target = new Float32Array(3 * CLS_INPUT_HEIGHT * CLS_INPUT_WIDTH);
    prepareClsWindowInto(strip, width, leftX0, CLS_MAX_CENTER_CROP_WIDTH, target, 0);
    expect(target[0]).toBeCloseTo((1 - 0.485) / 0.229, 4);
  });

  it('center-crops wide 48 px strips to <= 192 cols and normalizes to [3, 80, 160] ImageNet values', () => {
    const width = 400;
    const plane = RECOGNIZER_HEIGHT * width;
    const strip = new Float32Array(3 * plane).fill(-1);
    const centerStart = (width - CLS_MAX_CENTER_CROP_WIDTH) >> 1;
    const centerEnd = centerStart + CLS_MAX_CENTER_CROP_WIDTH;
    // Paint center window white (+1) while outer flanks stay black (-1): center-crop must see pure white only.
    for (let c = 0; c < 3; c++) {
      for (let y = 0; y < RECOGNIZER_HEIGHT; y++) {
        for (let x = centerStart; x < centerEnd; x++) strip[c * plane + y * width + x] = 1;
      }
    }
    const clsInput = prepareClsInput(strip, width);
    const dstPlane = CLS_INPUT_HEIGHT * CLS_INPUT_WIDTH;
    expect(clsInput.length).toBe(3 * dstPlane);
    expect(clsInput[0]).toBeCloseTo((1 - 0.485) / 0.229, 4);
    expect(clsInput[dstPlane]).toBeCloseTo((1 - 0.456) / 0.224, 4);
    expect(clsInput[2 * dstPlane]).toBeCloseTo((1 - 0.406) / 0.225, 4);

    // Pure black strip (-1) maps to -mean / std.
    const blackCls = prepareClsInput(new Float32Array(3 * RECOGNIZER_HEIGHT * 80).fill(-1), 80);
    expect(blackCls[0]).toBeCloseTo(-0.485 / 0.229, 4);
    expect(blackCls[dstPlane]).toBeCloseTo(-0.456 / 0.224, 4);
    expect(blackCls[2 * dstPlane]).toBeCloseTo(-0.406 / 0.225, 4);
  });

  it('parses softmax probabilities and raw logits safely and fails closed on non-finite outputs', () => {
    expect(parseClsProb180([0.04, 0.96], 0)).toBeCloseTo(0.96, 6);
    expect(parseClsProb180([0.99, 0.01], 0)).toBeCloseTo(0.01, 6);
    expect(parseClsProb180([-2, 2], 0)).toBeCloseTo(1 / (1 + Math.exp(-4)), 6);
    expect(parseClsProb180([Number.NaN, 1], 0)).toBe(0);
    expect(parseClsProb180([0, Number.POSITIVE_INFINITY], 0)).toBe(0);
  });

  it('rotates planar strips and column ink 180 degrees in place with zero reallocation', () => {
    const width = 10;
    const height = 4;
    const plane = width * height;
    const strip = new Float32Array(3 * plane);
    for (let i = 0; i < strip.length; i++) strip[i] = i;
    const before = strip.slice();
    rotateStrip180InPlace(strip, width, height);
    for (let c = 0; c < 3; c++) {
      for (let v = 0; v < height; v++) {
        for (let u = 0; u < width; u++) {
          const dst = c * plane + (height - 1 - v) * width + (width - 1 - u);
          const src = c * plane + v * width + u;
          expect(strip[dst]).toBe(before[src]);
        }
      }
    }
    rotateStrip180InPlace(strip, width, height);
    expect(Array.from(strip)).toEqual(Array.from(before));

    const ink = Int32Array.from([1, 2, 3, 4, 5]);
    reverseColumnInkInPlace(ink);
    expect(Array.from(ink)).toEqual([5, 4, 3, 2, 1]);
  });

  it('enforces the anti-regression accept guard on rotated lines', () => {
    expect(shouldAcceptRotatedLine(makeLine('', 0), makeLine('ok', 0.5))).toBe(true);
    expect(shouldAcceptRotatedLine(makeLine('', 0), makeLine('ok', 0.49))).toBe(false);
    expect(shouldAcceptRotatedLine(makeLine('bad', 0.6), makeLine('good', 0.65))).toBe(true);
    expect(shouldAcceptRotatedLine(makeLine('bad', 0.6), makeLine('same', 0.64))).toBe(false);
    expect(shouldAcceptRotatedLine(makeLine('bad', 0.6), makeLine('', 0))).toBe(false);
  });

  it('mirrors word bboxes, baseline, and angleDegrees by 180 degrees when buildLineBlock receives flipped180=true', () => {
    const decoded: DecodedLine = {
      text: 'FIRST SECOND',
      confidence: 0.95,
      steps: 40,
      chars: [
        { char: 'F', step: 2, probability: 0.95 },
        { char: 'I', step: 5, probability: 0.95 },
        { char: 'R', step: 8, probability: 0.95 },
        { char: 'S', step: 11, probability: 0.95 },
        { char: 'T', step: 14, probability: 0.95 },
        { char: ' ', step: 18, probability: 0.95 },
        { char: 'S', step: 22, probability: 0.95 },
        { char: 'E', step: 25, probability: 0.95 },
        { char: 'C', step: 28, probability: 0.95 },
        { char: 'O', step: 31, probability: 0.95 },
        { char: 'N', step: 34, probability: 0.95 },
        { char: 'D', step: 37, probability: 0.95 },
      ],
    };
    const upright = buildLineBlock(horizBox, decoded, 1000, 500, horizBox, false)!;
    const flipped = buildLineBlock(horizBox, decoded, 1000, 500, horizBox, true)!;
    expect(upright.words[0].bbox.x).toBeLessThan(upright.words[1].bbox.x);
    expect(flipped.words[0].bbox.x).toBeGreaterThan(flipped.words[1].bbox.x);
    // Word centers mirror symmetrically across box.cx = 200.
    const uprightFirstCenter = upright.words[0].bbox.x + upright.words[0].bbox.width / 2;
    const flippedFirstCenter = flipped.words[0].bbox.x + flipped.words[0].bbox.width / 2;
    expect(uprightFirstCenter + flippedFirstCenter).toBeCloseTo(2 * horizBox.cx, 4);
    expect(flipped.angleDegrees).toBeCloseTo(180, 4);
    expect(flipped.baseline!.x0).toBeCloseTo(350, 6);
    expect(flipped.baseline!.y0).toBeCloseTo(80, 6);
    expect(flipped.baseline!.x1).toBeCloseTo(50, 6);
    expect(flipped.baseline!.y1).toBeCloseTo(80, 6);

    // Vertical box: upright (+90 deg) reads top-to-bottom; flipped (-90 deg) reads bottom-to-top.
    const vertUpright = buildLineBlock(vertBox, decoded, 500, 500, vertBox, false)!;
    const vertFlipped = buildLineBlock(vertBox, decoded, 500, 500, vertBox, true)!;
    expect(vertUpright.angleDegrees).toBeCloseTo(90, 4);
    expect(vertFlipped.angleDegrees).toBeCloseTo(-90, 4);
    expect(vertUpright.words[0].bbox.y).toBeLessThan(vertUpright.words[1].bbox.y);
    expect(vertFlipped.words[0].bbox.y).toBeGreaterThan(vertFlipped.words[1].bbox.y);
  });

  it('runs zero-overhead lazy cls.onnx only on suspect lines, batches flips, preserves geometry, and degrades gracefully when cls.onnx is absent', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-onnx-cls-'));
    const alphabet = ['A', 'B', 'C', 'D', ' '];
    fs.writeFileSync(path.join(tmpDir, 'det.onnx'), 'stub');
    fs.writeFileSync(path.join(tmpDir, 'rec-eng.onnx'), 'stub');
    fs.writeFileSync(path.join(tmpDir, 'dict-eng.txt'), 'A\nB\nC\nD\n');
    fs.writeFileSync(path.join(tmpDir, ONNX_OCR_CLS_FILE), 'stub');

    const created: string[] = [];
    const released: string[] = [];
    const clsBatches: number[] = [];
    let forceLowConf = false;
    let rejectFlipGain = false;
    let boxLayout: 'single' | 'mixed' | 'vertical' | 'many' = 'single';

    class Tensor {
      constructor(
        readonly type: string,
        readonly data: Float32Array,
        readonly dims: number[]
      ) {}
    }

    const emitWordTensor = (n: number, steps: number, emit: (b: number) => { chars: string[]; prob: number }) => {
      const classes = alphabet.length + 1;
      const out = new Float32Array(n * steps * classes).fill(0.005);
      for (let b = 0; b < n; b++) {
        for (let t = 0; t < steps; t++) out[(b * steps + t) * classes] = 0.95;
        const { chars, prob } = emit(b);
        chars.forEach((ch, idx) => {
          const step = Math.min(steps - 1, idx * 3 + 2);
          const cls = alphabet.indexOf(ch) + 1;
          out[(b * steps + step) * classes] = Math.min(0.3, 1 - prob);
          out[(b * steps + step) * classes + cls] = prob;
        });
      }
      return new Tensor('float32', out, [n, steps, classes]);
    };

    const runtime: OnnxRuntime = {
      Tensor: Tensor as unknown as OnnxRuntime['Tensor'],
      InferenceSession: {
        async create(file: string) {
          const base = path.basename(file);
          created.push(base);
          return {
            inputNames: ['x'],
            async run(feeds: Record<string, { data: ArrayLike<number>; dims: readonly number[] }>) {
              const { data, dims } = feeds.x;
              if (base === 'det.onnx') {
                const [, , h, w] = dims;
                const map = new Float32Array(h * w);
                const paint = (x0: number, y0: number, x1: number, y1: number) => {
                  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) map[y * w + x] = 0.95;
                };
                if (boxLayout === 'single') {
                  paint(16, 20, 140, 36);
                } else if (boxLayout === 'mixed') {
                  paint(16, 16, 140, 30); // top upright line
                  paint(16, 68, 140, 82); // bottom upside-down line (dark marker on left when upright, right when upside-down)
                } else if (boxLayout === 'vertical') {
                  paint(50, 10, 62, 114); // tall vertical box (height > 1.5 * width)
                } else if (boxLayout === 'many') {
                  for (let row = 0; row < 10; row++) {
                    paint(10, 6 + row * 12, 140, 11 + row * 12);
                  }
                }
                return { out: new Tensor('float32', map, [1, 1, h, w]) };
              }
              if (base === ONNX_OCR_CLS_FILE) {
                const [n, c, h, w] = dims;
                expect([c, h, w]).toEqual([3, CLS_INPUT_HEIGHT, CLS_INPUT_WIDTH]);
                clsBatches.push(n);
                const probs = new Float32Array(n * 2);
                for (let i = 0; i < n; i++) {
                  probs[i * 2] = 0.02;
                  probs[i * 2 + 1] = 0.98;
                }
                return { out: new Tensor('float32', probs, [n, 2]) };
              }
              // Recognizer distinguishes strip orientation via dark marker in top-left vs bottom-right of strip!
              const [n, , h, w] = dims;
              const plane = h * w;
              const steps = Math.max(24, Math.ceil(w / 8));
              return {
                out: emitWordTensor(n, steps, (b) => {
                  const baseOff = b * 3 * plane;
                  // Check whether top-left quadrant of strip is dark (upright after 180 flip) vs bottom-right dark (upside-down).
                  let topLeftDark = 0;
                  let bottomRightDark = 0;
                  const halfH = h >> 1;
                  const leftEnd = Math.floor(w * 0.4);
                  const rightStart = Math.floor(w * 0.6);
                  for (let y = 0; y < halfH; y++) {
                    for (let x = 0; x < leftEnd; x++) {
                      if (data[baseOff + y * w + x] < 0) topLeftDark++;
                    }
                  }
                  for (let y = halfH; y < h; y++) {
                    for (let x = rightStart; x < w; x++) {
                      if (data[baseOff + y * w + x] < 0) bottomRightDark++;
                    }
                  }
                  if (boxLayout === 'many') {
                    return { chars: ['A', 'B'], prob: forceLowConf ? 0.5 : 0.95 };
                  }
                  if (boxLayout === 'vertical') {
                    // Top-left dark means vertical strip was oriented bottom-to-top after 180 flip.
                    return topLeftDark > bottomRightDark
                      ? { chars: ['A', 'B', ' ', 'C', 'D'], prob: 0.96 }
                      : { chars: ['D', 'C'], prob: 0.84 };
                  }
                  if (bottomRightDark > topLeftDark) {
                    return { chars: ['D', 'C'], prob: 0.45 };
                  }
                  if (topLeftDark > bottomRightDark) {
                    return { chars: ['A', 'B', ' ', 'C', 'D'], prob: rejectFlipGain ? 0.47 : 0.95 };
                  }
                  return { chars: ['A', 'B'], prob: forceLowConf ? 0.45 : 0.95 };
                }),
              };
            },
            async release() {
              released.push(base);
            },
          };
        },
      },
    };

    try {
      // 1. Clean upright page: cls.onnx MUST NOT be loaded (0 ms / 0 B overhead).
      await releaseOnnxOcr();
      const cleanPage = await sharp({ create: { width: 160, height: 128, channels: 3, background: '#fff' } }).png().toBuffer();
      const cleanRes = await recognizePageOnnx(cleanPage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'eng',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 160,
        recoverSpaces: false,
      });
      expect(cleanRes.text).toBe('AB');
      expect(created).toEqual(['det.onnx', 'rec-eng.onnx']);
      expect(clsBatches).toEqual([]);

      // 2. Mixed page: top line clean upright, bottom line has dark marker in bottom-right quadrant (upside-down -> flips to top-left).
      boxLayout = 'mixed';
      const mixedPage = await sharp({ create: { width: 160, height: 128, channels: 3, background: '#fff' } })
        .composite([{ input: { create: { width: 20, height: 8, channels: 3, background: '#000' } }, left: 120, top: 82 }])
        .png()
        .toBuffer();
      const mixedRes = await recognizePageOnnx(mixedPage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'eng',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 160,
        recoverSpaces: false,
      });
      expect(created).toEqual(['det.onnx', 'rec-eng.onnx', ONNX_OCR_CLS_FILE]);
      expect(clsBatches).toEqual([1]);
      expect(mixedRes.lines).toEqual(['AB', 'AB CD']);
      const flippedBlock = mixedRes.lineBlocks![1];
      expect(flippedBlock.angleDegrees).toBeCloseTo(180, 1);
      expect(flippedBlock.words[0].text).toBe('AB');
      expect(flippedBlock.words[1].text).toBe('CD');
      expect(flippedBlock.words[0].bbox.x).toBeGreaterThan(flippedBlock.words[1].bbox.x);

      // 3. Anti-regression accept guard: reject flipped line when gain < 0.05.
      rejectFlipGain = true;
      clsBatches.length = 0;
      const rejectedRes = await recognizePageOnnx(mixedPage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'eng',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 160,
        recoverSpaces: false,
      });
      expect(clsBatches).toEqual([1]);
      expect(rejectedRes.lines).toEqual(['AB', 'DC']);
      expect(rejectedRes.lineBlocks![1].angleDegrees).toBeUndefined();
      rejectFlipGain = false;

      // 4. Vertical box with confidence 0.84 (< 0.88): triggers cls.onnx, flips to -90 deg (bottom-to-top word bboxes).
      boxLayout = 'vertical';
      clsBatches.length = 0;
      // orientCropBox rotates +90 CCW, so bottom-left of vertical box becomes bottom-right of strip -> after 180 flip becomes top-left!
      const vertPage = await sharp({ create: { width: 128, height: 128, channels: 3, background: '#fff' } })
        .composite([{ input: { create: { width: 10, height: 22, channels: 3, background: '#000' } }, left: 44, top: 92 }])
        .png()
        .toBuffer();
      const vertRes = await recognizePageOnnx(vertPage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'eng',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 128,
        recoverSpaces: false,
      });
      expect(clsBatches).toEqual([1]);
      expect(vertRes.text).toBe('AB CD');
      expect(vertRes.lineBlocks![0].angleDegrees).toBeCloseTo(-90, 1);
      expect(vertRes.lineBlocks![0].words[0].bbox.y).toBeGreaterThan(vertRes.lineBlocks![0].words[1].bbox.y);

      // 5. Batched cls inference splits 10 suspect lines into batches of [CLS_MAX_BATCH=8, 2].
      boxLayout = 'many';
      forceLowConf = true;
      clsBatches.length = 0;
      await recognizePageOnnx(cleanPage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'eng',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 160,
        recoverSpaces: false,
      });
      expect(clsBatches).toEqual([CLS_MAX_BATCH, 2]);

      // 6. releaseOnnxOcr releases cls.onnx cleanly.
      await releaseOnnxOcr();
      expect(released).toContain(ONNX_OCR_CLS_FILE);

      // 7. Missing cls.onnx is a graceful no-op even when suspect lines are present.
      fs.unlinkSync(path.join(tmpDir, ONNX_OCR_CLS_FILE));
      created.length = 0;
      clsBatches.length = 0;
      boxLayout = 'mixed';
      const noClsRes = await recognizePageOnnx(mixedPage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'eng',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 160,
        recoverSpaces: false,
      });
      expect(created).not.toContain(ONNX_OCR_CLS_FILE);
      expect(noClsRes.lines).toEqual(['AB', 'DC']);
    } finally {
      await releaseOnnxOcr();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('falls back to flank windows on wide upside-down lines when center cls is inconclusive and reverses multi-box flipped rows', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-onnx-cls-flank-'));
    const alphabet = ['U', 'P', 'S', 'I', 'D', 'E', 'C', 'T', '2', '0', '6', ' '];
    fs.writeFileSync(path.join(tmpDir, 'det.onnx'), 'stub');
    fs.writeFileSync(path.join(tmpDir, 'rec.onnx'), 'stub');
    fs.writeFileSync(path.join(tmpDir, 'dict.txt'), `${alphabet.slice(0, -1).join('\n')}\n`);
    fs.writeFileSync(path.join(tmpDir, ONNX_OCR_CLS_FILE), 'stub');

    let scenario: 'wide_flank' | 'split_row' = 'wide_flank';
    const clsCalls: number[] = [];

    class Tensor {
      constructor(
        readonly type: string,
        readonly data: Float32Array,
        readonly dims: number[]
      ) {}
    }

    const emitText = (n: number, steps: number, fn: (b: number) => { text: string; prob: number }) => {
      const classes = alphabet.length + 1;
      const out = new Float32Array(n * steps * classes).fill(0.002);
      for (let b = 0; b < n; b++) {
        for (let t = 0; t < steps; t++) out[(b * steps + t) * classes] = 0.96;
        const { text, prob } = fn(b);
        [...text].forEach((ch, idx) => {
          const step = Math.min(steps - 1, idx * 3 + 2);
          const cls = alphabet.indexOf(ch) + 1;
          out[(b * steps + step) * classes] = Math.min(0.3, 1 - prob);
          out[(b * steps + step) * classes + cls] = prob;
        });
      }
      return new Tensor('float32', out, [n, steps, classes]);
    };

    const runtime: OnnxRuntime = {
      Tensor: Tensor as unknown as OnnxRuntime['Tensor'],
      InferenceSession: {
        async create(file: string) {
          const base = path.basename(file);
          return {
            inputNames: ['x'],
            async run(feeds: Record<string, { data: ArrayLike<number>; dims: readonly number[] }>) {
              const { data, dims } = feeds.x;
              if (base === 'det.onnx') {
                const [, , h, w] = dims;
                const map = new Float32Array(h * w);
                const paint = (x0: number, y0: number, x1: number, y1: number) => {
                  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) map[y * w + x] = 0.95;
                };
                if (scenario === 'wide_flank') {
                  // Single wide strip (aspect ~12:1 -> stripWidth > 500 > CLS_MAX_CENTER_CROP_WIDTH).
                  paint(16, 40, 304, 52);
                } else {
                  // Two boxes on the same row representing an upside-down line split by DBNet: left='2026', right='UPSIDE'.
                  paint(16, 40, 120, 60);
                  paint(180, 40, 296, 60);
                }
                return { out: new Tensor('float32', map, [1, 1, h, w]) };
              }
              if (base === ONNX_OCR_CLS_FILE) {
                const [n] = dims;
                clsCalls.push(n);
                const probs = new Float32Array(n * 2);
                const slotSize = 3 * CLS_INPUT_HEIGHT * CLS_INPUT_WIDTH;
                for (let i = 0; i < n; i++) {
                  if (scenario === 'wide_flank') {
                    // Center window has bright pixels (mean > 0), flank windows have dark ink (mean < 0).
                    let sum = 0;
                    const off = i * slotSize;
                    for (let k = 0; k < CLS_INPUT_HEIGHT * CLS_INPUT_WIDTH; k++) sum += data[off + k];
                    const hasFlankInk = sum / (CLS_INPUT_HEIGHT * CLS_INPUT_WIDTH) < 1.5;
                    probs[i * 2] = hasFlankInk ? 0.01 : 0.73;
                    probs[i * 2 + 1] = hasFlankInk ? 0.99 : 0.27;
                  } else {
                    probs[i * 2] = 0.01;
                    probs[i * 2 + 1] = 0.99;
                  }
                }
                return { out: new Tensor('float32', probs, [n, 2]) };
              }
              const [n, , h, w] = dims;
              const plane = h * w;
              const steps = Math.max(30, Math.ceil(w / 8));
              return {
                out: emitText(n, steps, (b) => {
                  const baseOff = b * 3 * plane;
                  let topLeftDark = 0;
                  let bottomRightDark = 0;
                  let topLeftRed = 0;
                  let topLeftBlue = 0;
                  const halfH = h >> 1;
                  const thirdW = Math.floor(w * 0.35);
                  for (let y = 0; y < halfH; y++) {
                    for (let x = 0; x < thirdW; x++) {
                      const px = y * w + x;
                      if (data[baseOff + plane + px] < 0) topLeftDark++;
                      if (data[baseOff + px] > data[baseOff + 2 * plane + px] + 0.2) topLeftRed++;
                      if (data[baseOff + 2 * plane + px] > data[baseOff + px] + 0.2) topLeftBlue++;
                    }
                  }
                  for (let y = halfH; y < h; y++) {
                    for (let x = w - thirdW; x < w; x++) if (data[baseOff + plane + y * w + x] < 0) bottomRightDark++;
                  }
                  if (scenario === 'wide_flank') {
                    return topLeftDark > bottomRightDark
                      ? { text: 'UPSIDE 2026', prob: 0.98 }
                      : { text: 'CU C T', prob: 0.82 };
                  }
                  if (bottomRightDark > topLeftDark) {
                    return { text: 'CT', prob: 0.45 };
                  }
                  return topLeftBlue > topLeftRed ? { text: 'UPSIDE', prob: 0.99 } : { text: '2026', prob: 0.99 };
                }),
              };
            },
          };
        },
      },
    };

    try {
      await releaseOnnxOcr();
      // 1. Wide strip with dark ink near right flank bottom -> center cls returns 0.27, flank cls returns 0.99 -> flips!
      const widePage = await sharp({ create: { width: 320, height: 96, channels: 3, background: '#fff' } })
        .composite([{ input: { create: { width: 60, height: 10, channels: 3, background: '#000' } }, left: 230, top: 48 }])
        .png()
        .toBuffer();
      const wideRes = await recognizePageOnnx(widePage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'kor',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 320,
        recoverSpaces: false,
      });
      // Center batch (1) returned 0.27 -> flank fallback batch (2) returned 0.99 -> flipped!
      expect(clsCalls).toEqual([1, 2]);
      expect(wideRes.text).toBe('UPSIDE 2026');
      expect(wideRes.lineBlocks![0].angleDegrees).toBeCloseTo(180, 1);

      // 2. Multi-box upside-down row: DBNet splits into left '2026' + right 'UPSIDE', both flipped -> joined as 'UPSIDE 2026'!
      scenario = 'split_row';
      clsCalls.length = 0;
      const splitPage = await sharp({ create: { width: 320, height: 96, channels: 3, background: '#fff' } })
        .composite([
          { input: { create: { width: 20, height: 10, channels: 3, background: '#800000' } }, left: 96, top: 52 },
          { input: { create: { width: 20, height: 10, channels: 3, background: '#000080' } }, left: 268, top: 52 },
        ])
        .png()
        .toBuffer();
      const splitRes = await recognizePageOnnx(splitPage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'kor',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 320,
        recoverSpaces: false,
      });
      expect(splitRes.text).toBe('UPSIDE 2026');
      expect(splitRes.lineBlocks![0].words.map((w) => w.text)).toEqual(['UPSIDE', '2026']);
      expect(splitRes.lineBlocks![0].baseline!.x0).toBeGreaterThan(splitRes.lineBlocks![0].baseline!.x1);
    } finally {
      await releaseOnnxOcr();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('ONNX clean-room Arabic embedded Western digit rescue (#5B)', () => {
  const makeDecoded = (text: string, steps: number, charSteps: number[], probs?: number[]): DecodedLine => {
    const chars = [...text].map((char, idx) => ({
      char,
      step: charSteps[idx],
      probability: probs ? probs[idx] : 0.96,
    }));
    const confidence = chars.length === 0 ? 0 : chars.reduce((sum, c) => sum + c.probability, 0) / chars.length;
    return { text, confidence, steps, chars };
  };

  it('detects dense unconsumed ink islands while ignoring consumed Arabic columns, diacritics, and thin rules', () => {
    const width = 320;
    const columnInk = new Int32Array(width);
    // Suppressed Western number island at columns 30..78 with a 10 px intra-number micro-gap (e.g. '1' before ',', bridged <= 12 px).
    for (let x = 30; x < 50; x++) columnInk[x] = 18;
    for (let x = 60; x < 78; x++) columnInk[x] = 20;
    // Small diacritic dot (width 10 < 21.6) at 110..120 -> ignored.
    for (let x = 110; x < 120; x++) columnInk[x] = 16;
    // Thin horizontal underline (max ink 6 < 12) at 140..180 -> ignored.
    for (let x = 140; x < 180; x++) columnInk[x] = 6;
    // Consumed Arabic text columns at 210..290 -> protected by emitted chars.
    for (let x = 210; x < 290; x++) columnInk[x] = 22;

    const line = makeDecoded('ابحرم', 64, [44, 47, 50, 53, 56]);
    const islands = detectUnconsumedInkIslands(line, columnInk, width);
    expect(islands).toEqual([{ start: 30, end: 78 }]);

    // Enforces MAX_ARABIC_DIGIT_ISLANDS_PER_LINE = 8 cap.
    const wideInk = new Int32Array(900);
    for (let k = 0; k < 12; k++) {
      const s = 30 + k * 60;
      for (let x = s; x < s + 30; x++) wideInk[x] = 20;
    }
    const capped = detectUnconsumedInkIslands({ text: '', confidence: 0, steps: 100, chars: [] }, wideInk, 900);
    expect(capped).toHaveLength(MAX_ARABIC_DIGIT_ISLANDS_PER_LINE);
  });

  it('slices planar sub-strips with padding and enforces the strict fail-closed numeric accept guard', () => {
    const width = 120;
    const plane = RECOGNIZER_HEIGHT * width;
    const strip = new Float32Array(3 * plane).fill(1);
    for (let c = 0; c < 3; c++) {
      for (let y = 0; y < RECOGNIZER_HEIGHT; y++) {
        for (let x = 30; x < 60; x++) strip[c * plane + y * width + x] = -0.5 + c * 0.25;
      }
    }
    const sliced = slicePlanarStrip(strip, width, 30, 60);
    expect(sliced.sliceStart).toBe(30 - ARABIC_DIGIT_SLICE_PAD_PX);
    expect(sliced.width).toBe(30 + 2 * ARABIC_DIGIT_SLICE_PAD_PX);
    const sPlane = RECOGNIZER_HEIGHT * sliced.width;
    expect(sliced.data[10 * sliced.width + ARABIC_DIGIT_SLICE_PAD_PX]).toBeCloseTo(-0.5, 6);
    expect(sliced.data[sPlane + 10 * sliced.width + ARABIC_DIGIT_SLICE_PAD_PX]).toBeCloseTo(-0.25, 6);
    expect(sliced.data[2 * sPlane + 10 * sliced.width + ARABIC_DIGIT_SLICE_PAD_PX]).toBeCloseTo(0, 6);

    const mk = (text: string, probs: number[]): DecodedLine => makeDecoded(text, 20, probs.map((_, i) => i + 1), probs);
    expect(isAcceptedWesternNumericRescue(mk('2026', [0.95, 0.96, 0.94, 0.97]))).toBe(true);
    expect(isAcceptedWesternNumericRescue(mk('12,500.50', Array(9).fill(0.92)))).toBe(true);
    expect(isAcceptedWesternNumericRescue(mk('2026-12-27', Array(10).fill(0.91)))).toBe(true);
    expect(isAcceptedWesternNumericRescue(mk('95%', [0.9, 0.9, 0.85]))).toBe(true);
    expect(isAcceptedWesternNumericRescue(mk('%95', [0.95, 0.96, 0.97]))).toBe(true);
    expect(isAcceptedWesternNumericRescue(mk(' 2026 ', [0.9, 0.95, 0.95, 0.95, 0.95, 0.9]))).toBe(true);
    // Reject letters, internal spaces, double %, bare %, empty, >24 chars, low mean confidence, or low min char probability.
    expect(isAcceptedWesternNumericRescue(mk('%95%', Array(4).fill(0.99)))).toBe(false);
    expect(isAcceptedWesternNumericRescue(mk('%', [0.99]))).toBe(false);
    expect(isAcceptedWesternNumericRescue(mk('2026a', Array(5).fill(0.99)))).toBe(false);
    expect(isAcceptedWesternNumericRescue(mk('12 34', Array(5).fill(0.99)))).toBe(false);
    expect(isAcceptedWesternNumericRescue(mk('', []))).toBe(false);
    expect(isAcceptedWesternNumericRescue(mk('1'.repeat(25), Array(25).fill(0.99)))).toBe(false);
    expect(isAcceptedWesternNumericRescue(mk('2026', [0.84, 0.84, 0.84, 0.84]))).toBe(false);
    expect(isAcceptedWesternNumericRescue(mk('2026', [0.99, 0.99, 0.99, 0.69]))).toBe(false);
  });

  it('splices rescued Western numeric tokens before RTL normalization, preserving forward digits and percent signs', () => {
    const parent = makeDecoded('ماع ريرقت', 60, [24, 27, 30, 34, 38, 42, 46, 50, 54]);
    const islandDecoded = makeDecoded('12,500.50', 18, [2, 4, 6, 8, 10, 12, 14, 16, 17]);
    const spliced = spliceRescuedDigitsIntoLine(parent, 300, [{ sliceStart: 20, sliceWidth: 90, decoded: islandDecoded }]);
    expect(spliced.text).toBe('12,500.50 ماع ريرقت');
    const box: RotatedBox = { cx: 300, cy: 100, width: 500, height: 40, angle: 0, score: 0.95 };
    const logical = normalizeVisualRtlLineBlock(buildLineBlock(box, spliced, 800, 300)!);
    expect(logical.text).toBe('تقرير عام 12,500.50');
    expect(logical.words.map((w) => w.text)).toEqual(['تقرير', 'عام', '12,500.50']);
    expect(logical.words[0].bbox.x).toBeGreaterThan(logical.words[2].bbox.x);
    expect(normalizeVisualRtlWord('95%')).toBe('95%');
    expect(normalizeVisualRtlWord('%95')).toBe('95%');
  });

  it('drops leftover parent spaces inside rescued numeric spans so 12,500.50 never splits into 12,5 00.50 in OCR or searchable PDF', async () => {
    // Reproduces the exact v0.16.3 bug: recoverSpaces inserted a synthetic space at step 21 right in the middle of the
    // suppressed 12,500.50 island (steps 12..30) between visual Arabic words 'رالود' and 'غلبملا'.
    const parent = makeDecoded('رالود غلبملا', 43, [3, 4, 5, 7, 9, 21, 33, 34, 36, 37, 38, 40]);
    const islandDecoded = makeDecoded('12,500.50', 22, [2, 4, 6, 8, 10, 13, 15, 17, 19]);
    const spliced = spliceRescuedDigitsIntoLine(parent, 348, [{ sliceStart: 88, sliceWidth: 171, decoded: islandDecoded }]);
    expect(spliced.text).toBe('رالود 12,500.50 غلبملا');

    const box: RotatedBox = { cx: 300, cy: 100, width: 500, height: 40, angle: 0, score: 0.95 };
    const logical = normalizeVisualRtlLineBlock(buildLineBlock(box, spliced, 600, 200)!);
    expect(logical.text).toBe('المبلغ 12,500.50 دولار');
    expect(logical.words.map((w) => w.text)).toEqual(['المبلغ', '12,500.50', 'دولار']);

    const ocrResult = {
      text: logical.text,
      confidence: 0.97,
      wordCount: logical.words.length,
      lines: [logical.text],
      lineBlocks: [logical],
      imageWidth: 600,
      imageHeight: 200,
      language: 'ara',
    };
    const placed = placeWords(ocrResult, 1, 1, 200);
    expect(placed.map((w) => w.text)).toEqual(['المبلغ', '12,500.50', 'دولار']);

    const scanPng = await sharp({ create: { width: 600, height: 200, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const searchablePdf = await createLosslessSandwichPdfFromImage(scanPng, ocrResult);
    const extracted = await extractTextFromPdf(searchablePdf);
    expect(extracted).toContain('12,500.50');
    expect(extracted).not.toContain('12,5 00.50');

    // Adjacent partial numeric continuation ('12,500.' + rescued '50') joins without space, while Arabic sentence period keeps space.
    const partialParent = makeDecoded('رالود 12,500. غلبملا', 44, [3, 4, 5, 7, 9, 11, 13, 15, 17, 19, 21, 24, 25, 32, 33, 35, 36, 38, 39, 40]);
    const fracDecoded = makeDecoded('50', 6, [1, 4]);
    const joined = spliceRescuedDigitsIntoLine(partialParent, 355, [{ sliceStart: 206, sliceWidth: 53, decoded: fracDecoded }]);
    expect(joined.text).toBe('رالود 12,500.50 غلبملا');

    const sentencePeriodParent = makeDecoded('رالود. غلبملا', 44, [3, 4, 5, 7, 9, 11, 22, 33, 35, 36, 38, 39, 40]);
    const yearDecoded = makeDecoded('2026', 10, [1, 3, 6, 8]);
    const separated = spliceRescuedDigitsIntoLine(sentencePeriodParent, 355, [{ sliceStart: 105, sliceWidth: 80, decoded: yearDecoded }]);
    expect(separated.text).toBe('رالود. 2026 غلبملا');
  });

  it('rescues embedded Western digits on Arabic pages while imposing zero overhead on pure Arabic and Arabic-Indic lines', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-onnx-ara-digits-'));
    const araAlphabet = ['ا', 'ب', 'ح', 'ر', 'م', 'ع', '٢', '٠', '٦', ' '];
    const engAlphabet = ['0', '1', '2', '5', '6', '7', ',', '.', '-', '%', ' '];
    fs.writeFileSync(path.join(tmpDir, 'det.onnx'), 'stub');
    fs.writeFileSync(path.join(tmpDir, 'rec-arabic.onnx'), 'stub');
    fs.writeFileSync(path.join(tmpDir, 'dict-arabic.txt'), `${araAlphabet.slice(0, -1).join('\n')}\n`);
    fs.writeFileSync(path.join(tmpDir, 'rec-eng.onnx'), 'stub');
    fs.writeFileSync(path.join(tmpDir, 'dict-eng.txt'), `${engAlphabet.slice(0, -1).join('\n')}\n`);

    const created: string[] = [];
    let mode: 'pure' | 'indic' | 'mixed_year' | 'mixed_amount' | 'mixed_date' = 'pure';

    class Tensor {
      constructor(
        readonly type: string,
        readonly data: Float32Array,
        readonly dims: number[]
      ) {}
    }

    const emitChars = (n: number, steps: number, alphabet: string[], tokens: { ch: string; step: number; prob?: number }[]) => {
      const classes = alphabet.length + 1;
      const out = new Float32Array(n * steps * classes).fill(0.002);
      for (let b = 0; b < n; b++) {
        for (let t = 0; t < steps; t++) out[(b * steps + t) * classes] = 0.96;
        for (const tok of tokens) {
          const step = Math.min(steps - 1, tok.step);
          const cls = alphabet.indexOf(tok.ch) + 1;
          const prob = tok.prob ?? 0.96;
          out[(b * steps + step) * classes] = Math.min(0.3, 1 - prob);
          out[(b * steps + step) * classes + cls] = prob;
        }
      }
      return new Tensor('float32', out, [n, steps, classes]);
    };

    const runtime: OnnxRuntime = {
      Tensor: Tensor as unknown as OnnxRuntime['Tensor'],
      InferenceSession: {
        async create(file: string) {
          const base = path.basename(file);
          created.push(base);
          return {
            inputNames: ['x'],
            async run(feeds: Record<string, { dims: readonly number[] }>) {
              const { dims } = feeds.x;
              if (base === 'det.onnx') {
                const [, , h, w] = dims;
                const map = new Float32Array(h * w);
                for (let y = 20; y < 44; y++) for (let x = 20; x < 300; x++) map[y * w + x] = 0.95;
                return { out: new Tensor('float32', map, [1, 1, h, w]) };
              }
              const [n, , , w] = dims;
              const steps = Math.max(30, Math.ceil(w / 8));
              if (base === 'rec-arabic.onnx') {
                if (mode === 'pure') {
                  // Arabic word covering the ink region on the right (no unconsumed islands).
                  const word = ['ا', 'ب', 'ح', 'ر', 'م'];
                  return { out: emitChars(n, steps, araAlphabet, word.map((ch, i) => ({ ch, step: Math.round(steps * (0.62 + i * 0.06)) }))) };
                }
                if (mode === 'indic') {
                  // Arabic-Indic '٢٠٢٦' + Arabic word 'ماع' — all ink columns consumed by Arabic recognizer.
                  const tokens = [
                    { ch: '٢', step: Math.round(steps * 0.14) },
                    { ch: '٠', step: Math.round(steps * 0.19) },
                    { ch: '٢', step: Math.round(steps * 0.24) },
                    { ch: '٦', step: Math.round(steps * 0.29) },
                    { ch: ' ', step: Math.round(steps * 0.4) },
                    { ch: 'م', step: Math.round(steps * 0.62) },
                    { ch: 'ا', step: Math.round(steps * 0.72) },
                    { ch: 'ع', step: Math.round(steps * 0.82) },
                  ];
                  return { out: emitChars(n, steps, araAlphabet, tokens) };
                }
                // Mixed modes: Arabic recognizer suppresses the Western digit block on the left, emitting only 'ماع' on the right.
                const tokens = [
                  { ch: 'م', step: Math.round(steps * 0.64) },
                  { ch: 'ا', step: Math.round(steps * 0.74) },
                  { ch: 'ع', step: Math.round(steps * 0.84) },
                ];
                return { out: emitChars(n, steps, araAlphabet, tokens) };
              }
              // rec-eng.onnx decodes the sliced Western digit island!
              const target =
                mode === 'mixed_year' ? '2026' : mode === 'mixed_amount' ? '12,500.50' : '2026-12-27';
              const engTokens = [...target].map((ch, i) => ({
                ch,
                step: Math.max(1, Math.round(((i + 1) / (target.length + 1)) * (steps - 1))),
                prob: 0.97,
              }));
              return { out: emitChars(n, steps, engAlphabet, engTokens) };
            },
          };
        },
      },
    };

    try {
      // 1. Pure Arabic page (ink only on right where Arabic chars were emitted) -> 0 islands -> NEVER loads rec-eng.onnx!
      await releaseOnnxOcr();
      const purePage = await sharp({ create: { width: 320, height: 64, channels: 3, background: '#fff' } })
        .composite([{ input: { create: { width: 85, height: 18, channels: 3, background: '#000' } }, left: 195, top: 23 }])
        .png()
        .toBuffer();
      const pureRes = await recognizePageOnnx(purePage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'arabic',
        language: 'ara',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 320,
        recoverSpaces: false,
      });
      expect(pureRes.text).toBe('مرحبا');
      expect(created).toEqual(['det.onnx', 'rec-arabic.onnx']);

      // 2. Arabic-Indic '٢٠٢٦' line -> all ink consumed -> rec-eng.onnx STILL never loaded, output unchanged!
      mode = 'indic';
      const indicPage = await sharp({ create: { width: 320, height: 64, channels: 3, background: '#fff' } })
        .composite([
          { input: { create: { width: 48, height: 18, channels: 3, background: '#000' } }, left: 42, top: 23 },
          { input: { create: { width: 70, height: 18, channels: 3, background: '#000' } }, left: 200, top: 23 },
        ])
        .png()
        .toBuffer();
      const indicRes = await recognizePageOnnx(indicPage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'arabic',
        language: 'ara',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 320,
        recoverSpaces: false,
      });
      expect(indicRes.text).toBe('عام ٢٠٢٦');
      expect(created).toEqual(['det.onnx', 'rec-arabic.onnx']);

      // 3. Mixed Arabic + Western digits ('2026', '12,500.50', '2026-12-27'): left dark ink block is unconsumed -> rescued!
      const mixedPage = indicPage;
      for (const [m, expectedDigit] of [
        ['mixed_year', '2026'],
        ['mixed_amount', '12,500.50'],
        ['mixed_date', '2026-12-27'],
      ] as const) {
        mode = m;
        const res = await recognizePageOnnx(mixedPage, {
          modelDir: tmpDir,
          runtime,
          recognizer: 'arabic',
          language: 'ara',
          threads: 1,
          detectorMinSide: 32,
          detectorMaxSide: 320,
          recoverSpaces: false,
        });
        expect(res.text).toBe(`عام ${expectedDigit}`);
        expect(res.lineBlocks![0].words.map((w) => w.text)).toEqual(['عام', expectedDigit]);
        // Arabic word sits on the right; rescued Western digit word sits on the left.
        expect(res.lineBlocks![0].words[0].bbox.x).toBeGreaterThan(res.lineBlocks![0].words[1].bbox.x);
      }
      expect(created).toEqual(['det.onnx', 'rec-arabic.onnx', 'rec-eng.onnx']);
    } finally {
      await releaseOnnxOcr();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('solves 4-point projective homographies, unbends 5-slice curved boxes, and keeps flat scans on the affine fast path (policy 649)', () => {
    // 1. Exact corner mapping of 3x3 projective homography on a trapezoidal perspective quad.
    const quad: QuadPoints = [
      [40, 30],
      [240, 12],
      [240, 82],
      [40, 62],
    ];
    const h = solveProjectiveHomography(quad);
    expect(h).not.toBeNull();
    const project = (u: number, v: number): [number, number] => {
      const d = h![6] * u + h![7] * v + 1;
      return [(h![0] * u + h![1] * v + h![2]) / d, (h![3] * u + h![4] * v + h![5]) / d];
    };
    const unitCorners: readonly [number, number][] = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ];
    unitCorners.forEach(([u, v], idx) => {
      const [px, py] = project(u, v);
      expect(px).toBeCloseTo(quad[idx][0], 6);
      expect(py).toBeCloseTo(quad[idx][1], 6);
    });

    // 2. Flat rectangle probability map stays strictly on affine fast path (quad === undefined && curve === undefined).
    const flatW = 240;
    const flatH = 100;
    const flatMap = new Float32Array(flatW * flatH);
    for (let y = 36; y < 56; y++) {
      for (let x = 20; x < 200; x++) flatMap[y * flatW + x] = 0.92;
    }
    const flatBoxes = extractTextBoxes(flatMap, flatW, flatH);
    expect(flatBoxes).toHaveLength(1);
    expect(flatBoxes[0].quad).toBeUndefined();
    expect(flatBoxes[0].curve).toBeUndefined();

    // 3. Trapezoidal perspective probability map attaches an unclipped 4-point quad and rectifies a center stripe.
    const trapMap = new Float32Array(flatW * flatH);
    const trapRgb = new Uint8Array(flatW * flatH * 3).fill(255);
    for (let x = 20; x < 210; x++) {
      const t = (x - 20) / 189;
      const yTop = Math.round(40 - 14 * t);
      const yBot = Math.round(56 + 18 * t);
      const mid = Math.round(0.5 * (yTop + yBot));
      for (let y = yTop; y <= yBot; y++) {
        trapMap[y * flatW + x] = 0.92;
        if (Math.abs(y - mid) <= 2) {
          const p = (y * flatW + x) * 3;
          trapRgb[p] = 0;
          trapRgb[p + 1] = 0;
          trapRgb[p + 2] = 0;
        }
      }
    }
    const trapBoxes = extractTextBoxes(trapMap, flatW, flatH);
    expect(trapBoxes).toHaveLength(1);
    expect(trapBoxes[0].quad).toBeDefined();
    expect(trapBoxes[0].curve).toBeUndefined();
    const trapCrop = cropLine(trapRgb, flatW, flatH, trapBoxes[0]);
    const midRow = Math.floor(RECOGNIZER_HEIGHT / 2);
    // Rectified centerline stripe stays dark across the middle row from left quarter to right quarter.
    const leftSample = trapCrop.data[midRow * trapCrop.width + Math.floor(trapCrop.width * 0.25)];
    const rightSample = trapCrop.data[midRow * trapCrop.width + Math.floor(trapCrop.width * 0.75)];
    expect(leftSample).toBeLessThan(0.2);
    expect(rightSample).toBeLessThan(0.2);

    // 4. Arched text line (unimodal sag > 0.22 * boxH, width/height >= 2.5) attaches a 5-slice curve and unbends the arc.
    const arcW = 320;
    const arcH = 140;
    const arcMap = new Float32Array(arcW * arcH);
    const arcRgb = new Uint8Array(arcW * arcH * 3).fill(255);
    for (let x = 20; x < 300; x++) {
      const u = (x - 20) / 279;
      const arch = Math.sin(Math.PI * u) * 20;
      const yCenter = Math.round(85 - arch);
      for (let y = yCenter - 11; y <= yCenter + 11; y++) {
        arcMap[y * arcW + x] = 0.95;
        if (Math.abs(y - yCenter) <= 2) {
          const p = (y * arcW + x) * 3;
          arcRgb[p] = 0;
          arcRgb[p + 1] = 0;
          arcRgb[p + 2] = 0;
        }
      }
    }
    const arcBoxes = extractTextBoxes(arcMap, arcW, arcH, { scoreThreshold: 0.45 });
    expect(arcBoxes).toHaveLength(1);
    expect(arcBoxes[0].curve).toHaveLength(5);
    const arcCrop = cropLine(arcRgb, arcW, arcH, arcBoxes[0]);
    // Unbent centerline stripe lands consistently on the middle row at left, apex, and right.
    for (const frac of [0.2, 0.5, 0.8]) {
      const val = arcCrop.data[midRow * arcCrop.width + Math.floor(arcCrop.width * frac)];
      expect(val).toBeLessThan(0.2);
    }

    // 5. Extreme >180-deg circular seal arc (low bbox fill, high component probability) fits PolarArc and unrolls radially,
    // while a closed 360-deg seal border ring is rejected cleanly (Policy 650).
    const sealW = 300;
    const sealH = 300;
    const sealMap = new Float32Array(sealW * sealH);
    const sealRgb = new Uint8Array(sealW * sealH * 3).fill(255);
    const cx = 150;
    const cy = 150;
    const rMid = 95;
    for (let y = 0; y < sealH; y++) {
      for (let x = 0; x < sealW; x++) {
        const dx = x + 0.5 - cx;
        const dy = y + 0.5 - cy;
        const r = Math.hypot(dx, dy);
        const theta = Math.atan2(dy, dx); // top arch is [-pi, 0] -> extend slightly below horizontal
        const inTopArc = theta <= 0.25 && theta >= -Math.PI - 0.25;
        if (inTopArc && Math.abs(r - rMid) <= 9) {
          sealMap[y * sealW + x] = 0.96;
          if (Math.abs(r - rMid) <= 2) {
            const p = (y * sealW + x) * 3;
            sealRgb[p] = 0;
            sealRgb[p + 1] = 0;
            sealRgb[p + 2] = 0;
          }
        }
      }
    }
    const sealBoxes = extractTextBoxes(sealMap, sealW, sealH);
    expect(sealBoxes).toHaveLength(1);
    expect(sealBoxes[0].arc).toBeDefined();
    expect(sealBoxes[0].arc!.topAtOuter).toBe(true);
    const sealCrop = cropLine(sealRgb, sealW, sealH, sealBoxes[0]);
    for (const frac of [0.15, 0.5, 0.85]) {
      const val = sealCrop.data[midRow * sealCrop.width + Math.floor(sealCrop.width * frac)];
      expect(val).toBeLessThan(0.2);
    }

    // Closed 360-deg ring has span ~ 2*pi > ARC_MAX_SPAN_RAD and must not produce a PolarArc.
    const ringMap = new Float32Array(sealW * sealH);
    for (let y = 0; y < sealH; y++) {
      for (let x = 0; x < sealW; x++) {
        const r = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (Math.abs(r - rMid) <= 8) ringMap[y * sealW + x] = 0.96;
      }
    }
    expect(extractTextBoxes(ringMap, sealW, sealH)).toEqual([]);
  });

  it('masks non-Latin HTR CTC classes, enforces neutral light-paper & <0.80 guards, and loads rec-htr.onnx lazily (policy 651)', async () => {
    // 1. Codec parsing (valid + fail-closed invalid) and Latin-only CTC class mask blocking Hebrew/Arabic/Cyrillic/CJK.
    const codecJson = JSON.stringify({
      versao: 1,
      brancoIndice: 0,
      classes: 10,
      caracteres: {
        ' ': 1,
        '1': 2,
        '3': 3,
        '4': 4,
        'ר': 5, // Hebrew resh that leaked in unmasked Kraken on handwritten_pd_h96566k.jpg
        'Ж': 6, // Cyrillic
        '中': 7, // CJK
        a: 8,
        '-': 9,
      },
    });
    const codec = parseHtrCodecJson(codecJson);
    expect(codec).not.toBeNull();
    expect(codec!.latinMask).toEqual(new Uint8Array([1, 1, 1, 1, 1, 0, 0, 0, 1, 1]));
    expect(buildLatinHtrClassMask(['', ' ', 'a', 'ר', 'أ', '中', '.'], 0)).toEqual(new Uint8Array([1, 1, 1, 0, 0, 0, 1]));
    expect(parseHtrCodecJson('')).toBeNull();
    expect(parseHtrCodecJson('{bad')).toBeNull();
    expect(parseHtrCodecJson(JSON.stringify({ classes: 1, brancoIndice: 0, caracteres: {} }))).toBeNull();
    expect(parseHtrCodecJson(JSON.stringify({ classes: 100_000, brancoIndice: 0, caracteres: {} }))).toBeNull();

    // Decode [1, 10, 8] where step 3 gives Hebrew 'ר' (class 5) highest prob 0.72 and ASCII '-' (class 9) 0.25 -> masked out to '-'.
    const steps = 8;
    const classes = 10;
    const probs = new Float32Array(classes * steps);
    for (let t = 0; t < steps; t++) probs[0 * steps + t] = 0.01;
    probs[2 * steps + 1] = 0.95; // '1'
    probs[3 * steps + 2] = 0.94; // '3'
    probs[5 * steps + 3] = 0.72; // 'ר' (masked out!)
    probs[9 * steps + 3] = 0.25; // '-' (allowed!)
    probs[4 * steps + 5] = 0.96; // '4'
    probs[0 * steps + 0] = 0.99;
    probs[0 * steps + 4] = 0.99;
    probs[0 * steps + 6] = 0.99;
    probs[0 * steps + 7] = 0.99;
    const decoded = decodeHtrCtc(probs, classes, steps, codec!, { contentWidth: 96, padPx: HTR_SIDE_PADDING_PX });
    expect(decoded.text).toBe('13-4');
    expect(decoded.text).not.toContain('ר');

    // 2. Neutral light-paper page guard accepts white/aged paper and rejects dark-mode & colorful outdoor scene pages.
    const fillRgb = (w: number, h: number, r: number, g: number, b: number): Uint8Array => {
      const buf = new Uint8Array(w * h * 3);
      for (let i = 0; i < buf.length; i += 3) {
        buf[i] = r;
        buf[i + 1] = g;
        buf[i + 2] = b;
      }
      return buf;
    };
    expect(isNeutralLightPaperPage(fillRgb(64, 64, 240, 236, 224), 64, 64)).toBe(true); // aged cream paper
    expect(isNeutralLightPaperPage(fillRgb(64, 64, 20, 20, 22), 64, 64)).toBe(false); // dark-mode
    expect(isNeutralLightPaperPage(fillRgb(64, 64, 90, 145, 55), 64, 64)).toBe(false); // colorful olive sign
    expect(isNeutralLightPaperPage(fillRgb(64, 64, 210, 110, 40), 64, 64)).toBe(false); // vivid orange poster

    // 3. Per-line eligibility & acceptance guards.
    const horizBox: RotatedBox = { cx: 120, cy: 50, width: 200, height: 32, angle: 0, score: 0.9 };
    const lowLine: DecodedLine = { text: 'fromthehtetoafam', confidence: 0.68, chars: [...'fromthehtetoafam'].map((char, i) => ({ char, step: i, probability: 0.68 })), steps: 32 };
    const highLine: DecodedLine = { text: 'Printed clean line', confidence: 0.94, chars: [...'Printed clean line'].map((char, i) => ({ char, step: i, probability: 0.94 })), steps: 32 };
    expect(isEligibleLineForHtr(horizBox, lowLine, false)).toBe(true);
    expect(isEligibleLineForHtr(horizBox, highLine, false)).toBe(false);
    expect(isEligibleLineForHtr(horizBox, lowLine, true)).toBe(false); // vertical
    expect(isEligibleLineForHtr({ ...horizBox, width: 24 }, lowLine, false)).toBe(false); // tiny speck
    expect(isEligibleLineForHtr({ ...horizBox, quad: [[0, 0], [100, 0], [100, 30], [0, 30]] }, lowLine, false)).toBe(false);
    expect(isEligibleLineForHtr({ ...horizBox, curve: [{ x: 0, yTop: 0, yBot: 20 }] }, lowLine, false)).toBe(false);
    expect(
      isEligibleLineForHtr(
        { ...horizBox, arc: { ox: 0, oy: 0, rInnerX: 80, rInnerY: 80, rOuterX: 100, rOuterY: 100, thetaStart: -2, thetaEnd: -1, topAtOuter: true } },
        lowLine,
        false
      )
    ).toBe(false);

    const htrGood: DecodedLine = { text: 'from the hotel', confidence: 0.88, chars: [...'from the hotel'].map((char, i) => ({ char, step: i, probability: 0.88 })), steps: 32 };
    const htrEmpty: DecodedLine = { text: '   ', confidence: 0, chars: [], steps: 32 };
    const htrWeak: DecodedLine = { text: 'abc', confidence: 0.55, chars: [...'abc'].map((char, i) => ({ char, step: i, probability: 0.55 })), steps: 32 };
    expect(shouldAcceptHtrLine(lowLine, htrGood)).toBe(true);
    expect(shouldAcceptHtrLine(lowLine, htrEmpty)).toBe(false);
    expect(shouldAcceptHtrLine(lowLine, htrWeak)).toBe(false);

    // 4. HTR crop shape: height 96, 16 px zero-valued side margins, inverted ink > 0.
    const cropRgb = fillRgb(200, 80, 240, 240, 240);
    for (let y = 30; y < 50; y++) {
      for (let x = 60; x < 140; x++) {
        const p = (y * 200 + x) * 3;
        cropRgb[p] = 20;
        cropRgb[p + 1] = 20;
        cropRgb[p + 2] = 20;
      }
    }
    const htrCrop = cropLineForHtr(cropRgb, 200, 80, { cx: 100, cy: 40, width: 120, height: 30, angle: 0 });
    expect(htrCrop.padPx).toBe(HTR_SIDE_PADDING_PX);
    expect(htrCrop.totalWidth).toBe(
      Math.ceil((htrCrop.contentWidth + 2 * HTR_SIDE_PADDING_PX) / HTR_WIDTH_ALIGN_PX) * HTR_WIDTH_ALIGN_PX
    );
    expect(htrCrop.totalWidth % HTR_WIDTH_ALIGN_PX).toBe(0);
    expect(htrCrop.data.length).toBe(3 * HTR_INPUT_HEIGHT * htrCrop.totalWidth);
    // Left and right padding margins stay exact 0.0; center content ink pixel is strongly positive (> 0.7).
    expect(htrCrop.data[48 * htrCrop.totalWidth + 2]).toBe(0);
    expect(htrCrop.data[48 * htrCrop.totalWidth + htrCrop.totalWidth - 2]).toBe(0);
    expect(htrCrop.data[48 * htrCrop.totalWidth + htrCrop.padPx + (htrCrop.contentWidth >> 1)]).toBeGreaterThan(0.7);

    // 5. End-to-end lazy-loading, missing-file no-op, printed-page 0-call guard, and rescue + release with mock runtime.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onnx-htr-test-'));
    const created: string[] = [];
    const released: string[] = [];
    let htrRuns = 0;
    let engConf = 0.95;
    try {
      fs.writeFileSync(path.join(tmpDir, 'det.onnx'), 'stub');
      fs.writeFileSync(path.join(tmpDir, 'rec-eng.onnx'), 'stub');
      fs.writeFileSync(path.join(tmpDir, 'dict-eng.txt'), 'a\nb\nc\n');
      const whitePage = await sharp({ create: { width: 320, height: 120, channels: 3, background: { r: 248, g: 246, b: 240 } } })
        .png()
        .toBuffer();
      const colorfulPage = await sharp({ create: { width: 320, height: 120, channels: 3, background: { r: 60, g: 140, b: 40 } } })
        .png()
        .toBuffer();

      const runtime: OnnxRuntime = {
        Tensor: class {
          constructor(
            public readonly type: 'float32',
            public readonly data: Float32Array,
            public readonly dims: number[]
          ) {}
        },
        InferenceSession: {
          async create(file: string) {
            const base = path.basename(file);
            created.push(base);
            if (base === 'det.onnx') {
              return {
                inputNames: ['x'],
                async run(feeds) {
                  const [, , h, w] = Object.values(feeds)[0].dims;
                  const map = new Float32Array(w * h);
                  for (let y = Math.floor(h * 0.35); y < Math.floor(h * 0.65); y++) {
                    for (let x = Math.floor(w * 0.1); x < Math.floor(w * 0.9); x++) map[y * w + x] = 0.95;
                  }
                  return { y: { data: map, dims: [1, 1, h, w] } };
                },
                async release() {
                  released.push(base);
                },
              };
            }
            if (base === 'rec-eng.onnx') {
              return {
                inputNames: ['x'],
                async run() {
                  // classes = 5 (0: blank, 1: 'a', 2: 'b', 3: 'c', 4: ' '), steps = 6 -> emits "abc" at engConf
                  const s = 6;
                  const c = 5;
                  const out = new Float32Array(s * c);
                  for (let t = 0; t < s; t++) out[t * c + 0] = 0.99;
                  out[1 * c + 0] = 1 - engConf;
                  out[1 * c + 1] = engConf;
                  out[3 * c + 0] = 1 - engConf;
                  out[3 * c + 2] = engConf;
                  out[5 * c + 0] = 1 - engConf;
                  out[5 * c + 3] = engConf;
                  return { y: { data: out, dims: [1, s, c] } };
                },
                async release() {
                  released.push(base);
                },
              };
            }
            // rec-htr.onnx -> emits "13 4" (and tries to emit Hebrew 'ר' at step 3 which Latin mask blocks!)
            return {
              inputNames: ['imagem'],
              async run() {
                htrRuns++;
                const s = 10;
                const c = 10;
                const out = new Float32Array(c * s);
                for (let t = 0; t < s; t++) out[0 * s + t] = 0.99;
                out[0 * s + 2] = 0.02;
                out[2 * s + 2] = 0.95; // '1'
                out[0 * s + 4] = 0.02;
                out[3 * s + 4] = 0.95; // '3'
                out[0 * s + 5] = 0.01;
                out[5 * s + 5] = 0.7; // 'ר' -> masked!
                out[1 * s + 5] = 0.28; // ' ' -> wins!
                out[0 * s + 7] = 0.02;
                out[4 * s + 7] = 0.96; // '4'
                return { probs: { data: out, dims: [1, c, s] } };
              },
              async release() {
                released.push(base);
              },
            };
          },
        },
      };

      // (a) High-confidence printed page -> 0 HTR loads even when rec-htr.onnx exists.
      fs.writeFileSync(path.join(tmpDir, ONNX_OCR_HTR_FILE), 'stub');
      fs.writeFileSync(path.join(tmpDir, ONNX_OCR_HTR_DICT_FILE), codecJson);
      engConf = 0.94;
      const printedRes = await recognizePageOnnx(whitePage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'eng',
        language: 'eng',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 320,
        recoverSpaces: false,
      });
      expect(printedRes.text).toBe('abc');
      expect(created).toEqual(['det.onnx', 'rec-eng.onnx']);
      expect(htrRuns).toBe(0);

      // (b) Low-confidence line on colorful outdoor scene -> page guard blocks HTR (0 loads, 0 runs).
      engConf = 0.62;
      const sceneRes = await recognizePageOnnx(colorfulPage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'eng',
        language: 'eng',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 320,
        recoverSpaces: false,
      });
      expect(sceneRes.text).toBe('abc');
      expect(created).toEqual(['det.onnx', 'rec-eng.onnx']);
      expect(htrRuns).toBe(0);

      // (c) Missing rec-htr.onnx on disk -> graceful silent no-op even on low-confidence light-paper page.
      fs.rmSync(path.join(tmpDir, ONNX_OCR_HTR_FILE));
      const missingHtrRes = await recognizePageOnnx(whitePage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'eng',
        language: 'eng',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 320,
        recoverSpaces: false,
      });
      expect(missingHtrRes.text).toBe('abc');
      expect(htrRuns).toBe(0);

      // (d) Present rec-htr.onnx + low-confidence light-paper line -> lazy-loads HTR, rescues line, masks Hebrew, releases cleanly.
      fs.writeFileSync(path.join(tmpDir, ONNX_OCR_HTR_FILE), 'stub');
      const rescuedRes = await recognizePageOnnx(whitePage, {
        modelDir: tmpDir,
        runtime,
        recognizer: 'eng',
        language: 'eng',
        threads: 1,
        detectorMinSide: 32,
        detectorMaxSide: 320,
        recoverSpaces: false,
      });
      expect(rescuedRes.text).toBe('13 4');
      expect(rescuedRes.text).not.toContain('ר');
      expect(rescuedRes.lineBlocks![0].words.map((w) => w.text)).toEqual(['13', '4']);
      expect(rescuedRes.lineBlocks![0].words[0].bbox.x).toBeLessThan(rescuedRes.lineBlocks![0].words[1].bbox.x);
      expect(created).toEqual(['det.onnx', 'rec-eng.onnx', ONNX_OCR_HTR_FILE]);
      expect(htrRuns).toBe(1);

      await releaseOnnxOcr();
      expect(released).toContain(ONNX_OCR_HTR_FILE);
    } finally {
      await releaseOnnxOcr();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps 1-channel grayscale ONNX inputs compact (channels: 1) with bit-identical crops and validates protocol bounds (policy 654)', async () => {
    const { prepareOnnxInput } = await import('../src/lib/conversions/ocr-onnx-input');
    const { validateRunRequest } = await import('../src/lib/conversions/ocr-onnx-protocol');
    const { cropLineForHtr, isNeutralLightPaperPage } = await import('../src/lib/conversions/ocr-onnx-htr');

    const w = 160;
    const h = 64;
    const grayPixels = Buffer.alloc(w * h, 240);
    for (let y = 20; y < 44; y++) {
      for (let x = 20; x < 140; x++) {
        grayPixels[y * w + x] = ((x + y) % 5 === 0) ? 24 : 235;
      }
    }
    const rgbPixels = new Uint8Array(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      const v = grayPixels[i];
      rgbPixels[i * 3] = v;
      rgbPixels[i * 3 + 1] = v;
      rgbPixels[i * 3 + 2] = v;
    }

    // 1. RawGrayPage -> channels: 1 (1/3 payload bytes)
    const rawPrepared = await prepareOnnxInput(
      { kind: 'raw-gray', pixels: grayPixels, width: w, height: h, dpi: 300 },
      { detectorMinSide: 32, detectorMaxSide: 160 }
    );
    expect(rawPrepared.channels).toBe(1);
    expect(rawPrepared.rgb.length).toBe(rawPrepared.width * rawPrepared.height);
    expect(rawPrepared.detector.rgb.length).toBe(rawPrepared.detector.width * rawPrepared.detector.height);

    // 2. Encoded 8-bit grayscale PNG -> channels: 1
    const grayPng = await sharp(grayPixels, { raw: { width: w, height: h, channels: 1 } })
      .toColourspace('b-w')
      .png()
      .toBuffer();
    const pngPrepared = await prepareOnnxInput(grayPng, { detectorMinSide: 32, detectorMaxSide: 160 });
    expect(pngPrepared.channels).toBe(1);
    expect(pngPrepared.rgb.length).toBe(w * h);

    // 3. Protocol validation accepts channels: 1 and rejects invalid channel counts or mismatched byte sizes
    const validReq = {
      type: 'run' as const,
      id: 1,
      width: rawPrepared.width,
      height: rawPrepared.height,
      channels: 1 as const,
      detector: { width: rawPrepared.detector.width, height: rawPrepared.detector.height },
      language: 'eng',
      recognizer: 'eng' as const,
      recoverSpaces: false,
    };
    const expectedBytes = rawPrepared.rgb.length + rawPrepared.detector.rgb.length;
    expect(validateRunRequest(validReq, expectedBytes)).toBeNull();
    expect(validateRunRequest(validReq, expectedBytes * 3)).not.toBeNull();
    expect(validateRunRequest({ ...validReq, channels: 2 as unknown as 1 }, expectedBytes * 2)).not.toBeNull();

    // 4. Bit-identical crops and paper guard between channels: 1 and 3-channel RGB expansion
    const box = { cx: 80, cy: 32, width: 120, height: 24, angle: 0.05 };
    const crop1 = cropLine(grayPixels, w, h, box, false, 1);
    const crop3 = cropLine(rgbPixels, w, h, box, false, 3);
    expect(crop1.width).toBe(crop3.width);
    expect(crop1.data).toEqual(crop3.data);

    const htr1 = cropLineForHtr(grayPixels, w, h, box, 1);
    const htr3 = cropLineForHtr(rgbPixels, w, h, box, 3);
    expect(htr1.totalWidth).toBe(htr3.totalWidth);
    expect(htr1.data).toEqual(htr3.data);

    expect(isNeutralLightPaperPage(grayPixels, w, h, 1)).toBe(true);
    expect(isNeutralLightPaperPage(rgbPixels, w, h, 3)).toBe(true);
  });

  it('enables lazy Kraken HTR European Latin rescue with latinExtendedMask while blocking non-Latin scripts (policy 654)', async () => {
    const {
      isAllowedLatinExtendedHtrChar,
      parseHtrCodecJson,
      rescueCursiveLinesWithHtr,
    } = await import('../src/lib/conversions/ocr-onnx-htr');

    expect(isAllowedLatinExtendedHtrChar('é')).toBe(true);
    expect(isAllowedLatinExtendedHtrChar('ü')).toBe(true);
    expect(isAllowedLatinExtendedHtrChar('ñ')).toBe(true);
    expect(isAllowedLatinExtendedHtrChar('ç')).toBe(true);
    expect(isAllowedLatinExtendedHtrChar('ł')).toBe(true);
    expect(isAllowedLatinExtendedHtrChar('«')).toBe(true);
    expect(isAllowedLatinExtendedHtrChar('€')).toBe(true);
    expect(isAllowedLatinExtendedHtrChar('Д')).toBe(false);
    expect(isAllowedLatinExtendedHtrChar('ר')).toBe(false);
    expect(isAllowedLatinExtendedHtrChar('漢')).toBe(false);

    // Codec with ASCII, European accented 'é', 'ç', and Cyrillic 'Д'
    const codec = parseHtrCodecJson(
      JSON.stringify({
        classes: 7,
        brancoIndice: 0,
        caracteres: { c: 1, a: 2, f: 3, 'é': 4, 'ç': 5, 'Д': 6 },
      })
    )!;
    expect(codec.latinMask[4]).toBe(0); // English ASCII mask excludes accented 'é'
    expect(codec.latinExtendedMask[4]).toBe(1); // European Latin mask includes 'é'
    expect(codec.latinExtendedMask[5]).toBe(1); // includes 'ç'
    expect(codec.latinExtendedMask[6]).toBe(0); // excludes Cyrillic 'Д'

    const w = 160;
    const h = 48;
    const paperGray = new Uint8Array(w * h).fill(235);
    const boxes = [{ cx: 80, cy: 24, width: 120, height: 24, angle: 0, score: 0.9 }];
    const lines = new Map([
      [0, { text: 'caf', confidence: 0.55, chars: [{ char: 'c', step: 0, probability: 0.55 }, { char: 'a', step: 1, probability: 0.55 }, { char: 'f', step: 2, probability: 0.55 }], steps: 4 }],
    ]);

    const fakeOrt = {
      InferenceSession: { create: async () => { throw new Error('unused'); } },
      Tensor: class {
        constructor(readonly type: 'float32', readonly data: Float32Array, readonly dims: number[]) {}
      },
    };
    // Emit softmax [1, 7, 4] for "café", with Cyrillic 'Д' scoring higher at t=3 (must be masked out!)
    const steps = 4;
    const probs = new Float32Array(7 * steps);
    probs[1 * steps + 0] = 0.94; // c
    probs[2 * steps + 1] = 0.94; // a
    probs[3 * steps + 2] = 0.94; // f
    probs[6 * steps + 3] = 0.55; // Д (disallowed Cyrillic)
    probs[4 * steps + 3] = 0.44; // é (allowed European Latin)
    const fakeSession = {
      inputNames: ['input'],
      async run() {
        return { out: { data: probs, dims: [1, 7, steps] } };
      },
    };

    const replaced = await rescueCursiveLinesWithHtr({
      ort: fakeOrt,
      loadHtrRecognizer: async () => ({ session: fakeSession, codec }),
      rgb: paperGray,
      width: w,
      height: h,
      channels: 1,
      language: 'fra',
      recognizerKind: 'latin',
      boxes,
      allowVerticals: [false],
      lines,
    });
    expect(replaced).toBe(1);
    expect(lines.get(0)!.text).toBe('café');
    expect(lines.get(0)!.text).not.toContain('Д');
  });
});

// The real models are read by tests/ocr-onnx-real.test.ts, through the helper process.
