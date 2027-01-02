import {
  boxCorners,
  enclosing,
  GAP_INK_COLUMN_PIXELS,
  GAP_INK_LEVEL,
  ONNX_LINE_END_MARGIN_SHARE,
  ONNX_VERTICAL_BOX_ASPECT_RATIO,
  orientCropBox,
  pointAlong,
  unionBox,
  type OnnxRecognizer,
  type RotatedBox,
} from './ocr-onnx-boxes';
import {
  cropLineArc,
  cropLineCurve,
  cropLineQuad,
  writeBilinearPixel,
} from './ocr-onnx-warp';
import type { OcrLineBlock, OcrWord } from './ocr-pdf-combiner';

export const RECOGNIZER_HEIGHT = 48;
const RECOGNIZER_MIN_WIDTH = 8;
const RECOGNIZER_MAX_WIDTH = 6400;
/** Upper bound on crops grouped into one recognizer batch, bounded further by `RECOGNIZER_MAX_PADDING_COLS` so short lines are not padded to a long line's width. Four keeps arm64 L2 activation working sets compact and bounds recognizer arena RSS so four script sessions stay resident. */
export const RECOGNIZER_MAX_BATCH = 4;
export const RECOGNIZER_MAX_PADDING_COLS = 320;
const RECOGNIZER_TIME_PER_PIXEL = 8;
/** A gap between words is also at least this many times the median blank run of the strip (typefaces with wide syllable spacing). */
const GAP_MEDIAN_FACTOR = 2.4;
/** The recognizer's own space probability between two characters that settles a space by itself ... */
const SPACE_PROBABILITY = 0.1;
/** ... and the lower one that settles it when the strip also shows a gap there. */
const SPACE_PROBABILITY_WITH_GAP = 0.003;
/** A run of ink-free columns at least this share of the strip height wide is a gap between words. */
const GAP_MIN_HEIGHT_SHARE = 0.25;

export interface DecodedLine {
  text: string;
  /** Mean probability of the emitted characters, 0..1. */
  confidence: number;
  /** One entry per character: the time step it was emitted at, and its probability. */
  chars: { char: string; step: number; probability: number; spaceBefore?: number }[];
  steps: number;
}

// --- recognizer input and CTC decode ----------------------------------------------------------------------------

/**
 * The text line under a rotated box, straightened and scaled to RECOGNIZER_HEIGHT, as planar floats in [-1, 1]
 * (bilinear sampling). `width` is the sampled width; a box whose length would be beyond the model's range is squeezed.
 */
export function cropLine(
  rgb: Uint8Array,
  imageWidth: number,
  imageHeight: number,
  box: Omit<RotatedBox, 'score'>,
  allowVertical: boolean = true,
  channels: 1 | 3 = 3
): { data: Float32Array; width: number } {
  const warpBounds = { recHeight: RECOGNIZER_HEIGHT, minWidth: RECOGNIZER_MIN_WIDTH, maxWidth: RECOGNIZER_MAX_WIDTH };
  if (box.arc) {
    const unrolled = cropLineArc(rgb, imageWidth, imageHeight, box.arc, warpBounds, channels);
    if (unrolled) return unrolled;
  }
  const isVertical = allowVertical && box.height > box.width * ONNX_VERTICAL_BOX_ASPECT_RATIO;
  if (!isVertical) {
    if (box.curve) {
      const unbent = cropLineCurve(rgb, imageWidth, imageHeight, box.curve, warpBounds, channels);
      if (unbent) return unbent;
    } else if (box.quad) {
      const warped = cropLineQuad(rgb, imageWidth, imageHeight, box.quad, warpBounds, channels);
      if (warped) return warped;
    }
  }
  const oriented = orientCropBox(box, allowVertical);
  const width = Math.min(RECOGNIZER_MAX_WIDTH, Math.max(RECOGNIZER_MIN_WIDTH, Math.ceil((RECOGNIZER_HEIGHT * oriented.width) / oriented.height)));
  const plane = RECOGNIZER_HEIGHT * width;
  const data = new Float32Array(3 * plane);
  const cos = Math.cos(oriented.angle);
  const sin = Math.sin(oriented.angle);
  const src = { rgb, imageWidth, maxX: imageWidth - 1, maxY: imageHeight - 1, channels };
  const target = { data, plane };
  const stepX = oriented.width / width;
  const stepUx = stepX * cos;
  const stepUy = stepX * sin;
  const lx0 = (0.5 / width - 0.5) * oriented.width;
  const baseX = oriented.cx + lx0 * cos - 0.5;
  const baseY = oriented.cy + lx0 * sin - 0.5;
  for (let v = 0; v < RECOGNIZER_HEIGHT; v++) {
    const ly = ((v + 0.5) / RECOGNIZER_HEIGHT - 0.5) * oriented.height;
    let rawSx = baseX - ly * sin;
    let rawSy = baseY + ly * cos;
    const rowDst = v * width;
    for (let u = 0; u < width; u++) {
      writeBilinearPixel(src, rawSx, rawSy, target, rowDst + u);
      rawSx += stepUx;
      rawSy += stepUy;
    }
  }
  return { data, width };
}

/** Greedy CTC decoding of one line's `steps` x `classes` softmax probabilities; class 0 is the blank, `characters[i - 1]` is class i. */
export function decodeCtc(
  probabilities: ArrayLike<number>,
  offset: number,
  steps: number,
  classes: number,
  characters: readonly string[],
  precomputedSpaceClass?: number
): DecodedLine {
  const chars: DecodedLine['chars'] = [];
  const spaceClass = precomputedSpaceClass ?? characters.lastIndexOf(' ') + 1;
  let previous = 0;
  let space = 0;
  let probSum = 0;
  for (let t = 0; t < steps; t++) {
    const row = offset + t * classes;
    const blankProb = probabilities[row];
    let best = 0;
    let bestValue = blankProb;
    // Softmax rows are non-negative and sum to 1: any class strictly above 0.5 is guaranteed to be the unique argmax.
    if (blankProb <= 0.5) {
      const rowEnd = row + classes;
      for (let idx = row + 1; idx < rowEnd; idx++) {
        const value = probabilities[idx];
        if (value > bestValue) {
          bestValue = value;
          best = idx - row;
          if (bestValue > 0.5) break;
        }
      }
    }
    if (best !== 0 && best !== previous) {
      chars.push({ char: characters[best - 1] ?? '', step: t, probability: bestValue, spaceBefore: space });
      probSum += bestValue;
      space = 0;
    } else if (spaceClass > 0 && best !== spaceClass) {
      const spaceProb = probabilities[row + spaceClass];
      if (spaceProb > space) space = spaceProb;
    }
    previous = best;
  }
  const confidence = chars.length === 0 ? 0 : probSum / chars.length;
  return { text: chars.map((c) => c.char).join(''), confidence, chars, steps };
}

/** Number of ink pixels in each column of a planar strip, adapting automatically to dark-on-light and light-on-dark polarity. */
export function darkPixelsPerColumn(strip: Float32Array, width: number): Int32Array {
  const plane = RECOGNIZER_HEIGHT * width;
  const plane2 = plane * 2;
  const grey = new Float32Array(plane);
  const sampleLen = Math.ceil(plane / 7);
  const sample = new Float32Array(sampleLen);
  let low = Infinity;
  let high = -Infinity;
  let sIdx = 0;
  for (let i = 0; i < plane; i++) {
    const value = (strip[i] + strip[plane + i] + strip[plane2 + i]) * (1 / 3);
    grey[i] = value;
    if (value < low) low = value;
    if (value > high) high = value;
    if (i % 7 === 0) sample[sIdx++] = value;
  }
  sample.subarray(0, sIdx).sort();
  const paperMedian = sIdx > 0 ? sample[sIdx >> 1] : high;
  const isDarkBackground = paperMedian < (low + high) * 0.5;
  const threshold = isDarkBackground ? low + GAP_INK_LEVEL * (high - low) : high - GAP_INK_LEVEL * (high - low);
  const counts = new Int32Array(width);
  if (isDarkBackground) {
    for (let y = 0; y < RECOGNIZER_HEIGHT; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        if (grey[row + x] > threshold) counts[x]++;
      }
    }
  } else {
    for (let y = 0; y < RECOGNIZER_HEIGHT; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        if (grey[row + x] < threshold) counts[x]++;
      }
    }
  }
  return counts;
}

/** A column of the strip is a rule (the border of a table cell, the edge of a box) when this share of its pixels is ink. */
const RULE_COLUMN_SHARE = 0.8;

/**
 * Blanks the strip in place beyond any margin rules and returns the column ink counts when the strip was not modified,
 * allowing `recoverSpaces` to reuse the exact column profile without a second pass over the strip.
 */
export function blankBeyondRulesAndMeasure(strip: Float32Array, width: number): Int32Array | null {
  const margin = Math.round(ONNX_LINE_END_MARGIN_SHARE * RECOGNIZER_HEIGHT);
  if (margin < 1 || width <= 2 * margin) return null;
  const counts = darkPixelsPerColumn(strip, width);
  const ruleThreshold = RULE_COLUMN_SHARE * RECOGNIZER_HEIGHT;
  let leftRule = -1;
  for (let x = margin - 1; x >= 0 && leftRule < 0; x--) if (counts[x] >= ruleThreshold) leftRule = x;
  let rightRule = -1;
  for (let x = width - margin; x < width && rightRule < 0; x++) if (counts[x] >= ruleThreshold) rightRule = x;
  if (leftRule < 0 && rightRule < 0) return counts;
  const plane = RECOGNIZER_HEIGHT * width;
  const sampleLen = Math.ceil(plane / 7);
  const sample = new Float32Array(sampleLen);
  for (let channel = 0; channel < 3; channel++) {
    const chBase = channel * plane;
    let sIdx = 0;
    for (let i = 0; i < plane; i += 7) sample[sIdx++] = strip[chBase + i];
    sample.subarray(0, sIdx).sort();
    const paper = sample[sIdx >> 1];
    for (let y = 0; y < RECOGNIZER_HEIGHT; y++) {
      const row = chBase + y * width;
      if (leftRule >= 0) strip.fill(paper, row, row + leftRule + 1);
      if (rightRule >= 0) strip.fill(paper, row + rightRule, row + width);
    }
  }
  return null;
}

/**
 * Blanks the strip, in place, from the first rule in each of its two end margins (the ONNX_LINE_END_MARGIN_SHARE of the strip height that
 * `widenLineEnds` added) to the strip's end, to the strip's paper level. The margin exists to show the recognizer the background after a full stop;
 * where the neighbouring cell's border stands in it the recognizer read the border as a character (`|`), and a bordered table lost 13% on one page.
 * A full stop, a comma or a bracket is not a rule: a rule is ink over four fifths of the strip's height.
 */
export function blankBeyondRules(strip: Float32Array, width: number): void {
  blankBeyondRulesAndMeasure(strip, width);
}

/**
 * Inserts a space between two characters when the recognizer put a tenth of its probability on a space between them, or
 * a thirtieth of that and the strip also has an ink-free gap there (at least a quarter of the strip height and 2.4 times
 * the strip's median blank run, since a typeface that spaces its syllables widely has wide gaps inside words too).
 * `strip` is the planar strip `cropLine` made; a column is ink when two of its pixels are, so a lone speckle does not
 * close a gap. The two levels were chosen on the measurement set (see the policy entry), not on the test pages.
 */
export function recoverSpaces(line: DecodedLine, strip: Float32Array, width: number, precomputedCounts?: Int32Array | null): DecodedLine {
  if (line.chars.length < 2) return line;
  const counts = precomputedCounts ?? darkPixelsPerColumn(strip, width);
  const runs: { start: number; end: number }[] = [];
  for (let x = 0, start = -1; x <= width; x++) {
    const blank = x < width && counts[x] < GAP_INK_COLUMN_PIXELS;
    if (blank && start < 0) start = x;
    if (!blank && start >= 0) {
      if (start > 0 && x < width) runs.push({ start, end: x });
      start = -1;
    }
  }
  if (runs.length === 0) return line;
  const widths = runs.map((r) => r.end - r.start).sort((a, b) => a - b);
  const minGap = Math.max(GAP_MIN_HEIGHT_SHARE * RECOGNIZER_HEIGHT, GAP_MEDIAN_FACTOR * widths[widths.length >> 1]);
  const gaps = runs.filter((r) => r.end - r.start >= minGap).map((r) => (r.start + r.end) / 2);
  const centre = (step: number): number => ((step + 0.5) / line.steps) * width;
  const chars: DecodedLine['chars'] = [];
  let g = 0;
  for (let i = 0; i < line.chars.length; i++) {
    chars.push(line.chars[i]);
    const next = line.chars[i + 1];
    if (!next) break;
    while (g < gaps.length && gaps[g] <= centre(line.chars[i].step)) g++;
    const inside = g < gaps.length && gaps[g] < centre(next.step);
    const heard = next.spaceBefore ?? 0;
    if ((heard >= SPACE_PROBABILITY || (inside && heard >= SPACE_PROBABILITY_WITH_GAP)) && line.chars[i].char !== ' ' && next.char !== ' ') {
      chars.push({ char: ' ', step: Math.round((line.chars[i].step + next.step) / 2), probability: Math.min(line.chars[i].probability, next.probability) });
    }
  }
  return { ...line, text: chars.map((c) => c.char).join(''), chars };
}

/** How far a word's box may reach toward the next word, as a share of the distance between the two characters on either side of the space. */
const WORD_REACH_SHARE = 0.35;

/**
 * Words of a decoded line as ranges along the line's length (0..1). A character is emitted at one time step near its
 * centre, so a word spans from half a character pitch before its first character to half a pitch after its last one,
 * except toward a neighbouring word: there it reaches only 35% of the way to that word's nearest character, so the space
 * between two words stays a gap in the boxes (a full half pitch after a full stop, which is narrow, would close it, and a
 * text extractor then joins the two words in the searchable PDF).
 */
export function wordSpans(line: DecodedLine): { text: string; start: number; end: number; confidence: number }[] {
  const pitches: number[] = [];
  for (let i = 1; i < line.chars.length; i++) {
    if (line.chars[i].char !== ' ' && line.chars[i - 1].char !== ' ') pitches.push(line.chars[i].step - line.chars[i - 1].step);
  }
  pitches.sort((a, b) => a - b);
  const pitch = pitches.length > 0 ? pitches[pitches.length >> 1] : Math.max(1, Math.min(line.steps, RECOGNIZER_HEIGHT / RECOGNIZER_TIME_PER_PIXEL));
  const groups: DecodedLine['chars'][] = [];
  let current: DecodedLine['chars'] = [];
  for (const c of line.chars) {
    if (/^\s*$/.test(c.char)) {
      if (current.length > 0) groups.push(current);
      current = [];
    } else current.push(c);
  }
  if (current.length > 0) groups.push(current);
  return groups.map((group, index) => {
    const first = group[0];
    const last = group[group.length - 1];
    const before = index > 0 ? first.step - groups[index - 1][groups[index - 1].length - 1].step : Infinity;
    const after = index < groups.length - 1 ? groups[index + 1][0].step - last.step : Infinity;
    return {
      text: group.map((c) => c.char).join(''),
      start: Math.max(0, first.step + 0.5 - Math.min(pitch / 2, WORD_REACH_SHARE * before)) / line.steps,
      end: Math.min(line.steps, last.step + 0.5 + Math.min(pitch / 2, WORD_REACH_SHARE * after)) / line.steps,
      confidence: group.reduce((sum, c) => sum + c.probability, 0) / group.length,
    };
  });
}


const RTL_SCRIPT_CHAR = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const STRONG_LTR_WORD_CHAR = /[A-Za-z\u00C0-\u024F\u0400-\u04FF\uAC00-\uD7AF\u3040-\u30FF\u4E00-\u9FFF]/;
const DIGIT_CHAR = /[0-9\u0660-\u0669\u06F0-\u06F9]/;
const LTR_RUN_CHAR = /[0-9A-Za-z\u0660-\u0669\u06F0-\u06F9]/;
const LTR_INNER_PUNCT = /[.,:/\-@?=&_#~+]/;
const CURRENCY_PREFIX_CHAR = /^[$€£¥₹₩]$/;
const BIDI_MIRROR_PAIRS: Readonly<Record<string, string>> = {
  '(': ')',
  ')': '(',
  '[': ']',
  ']': '[',
  '{': '}',
  '}': '{',
  '<': '>',
  '>': '<',
  '«': '»',
  '»': '«',
  '‹': '›',
  '›': '‹',
};

/** Whether `recognizer` emits RTL script tokens in visual left-to-right order (PaddleOCR `pred_reverse`). */
export function onnxRecognizerIsRtl(recognizer: OnnxRecognizer): boolean {
  return recognizer === 'arabic';
}

function advanceLtrRun(chars: readonly string[], start: number): number {
  let end = start + 1;
  while (end < chars.length) {
    if (LTR_RUN_CHAR.test(chars[end])) {
      end++;
      continue;
    }
    if (LTR_INNER_PUNCT.test(chars[end])) {
      let probe = end;
      while (probe < chars.length && LTR_INNER_PUNCT.test(chars[probe])) probe++;
      if (probe < chars.length && LTR_RUN_CHAR.test(chars[probe])) {
        end = probe + 1;
        continue;
      }
    }
    break;
  }
  if (end < chars.length && chars[end] === '%' && /[0-9]/.test(chars[end - 1])) {
    end++;
  }
  return end;
}

/**
 * Reverses a visual left-to-right token emitted by an RTL CTC recognizer into logical RTL order,
 * keeping contiguous Latin/digit/email/URL/currency runs in forward LTR order and mirroring paired
 * brackets per UAX #9. Follows PaddleOCR `CTCLabelDecode.pred_reverse` (Apache-2.0).
 */
export function normalizeVisualRtlWord(token: string): string {
  const chars = [...token];
  const units: string[] = [];
  for (let i = 0; i < chars.length; ) {
    const startsCurrencyNumber =
      CURRENCY_PREFIX_CHAR.test(chars[i]) && i + 1 < chars.length && DIGIT_CHAR.test(chars[i + 1]);
    if (LTR_RUN_CHAR.test(chars[i]) || startsCurrencyNumber) {
      const end = advanceLtrRun(chars, startsCurrencyNumber ? i + 1 : i);
      units.push(chars.slice(i, end).join(''));
      i = end;
    } else {
      units.push(BIDI_MIRROR_PAIRS[chars[i]] ?? chars[i]);
      i++;
    }
  }
  return units.reverse().join('');
}

function preserveEmbeddedLtrRuns(words: OcrWord[]): OcrWord[] {
  const result: OcrWord[] = [];
  for (let i = 0; i < words.length; ) {
    const text = words[i].text;
    const isLtrOrDigit = !RTL_SCRIPT_CHAR.test(text) && (STRONG_LTR_WORD_CHAR.test(text) || DIGIT_CHAR.test(text));
    if (!isLtrOrDigit) {
      result.push(words[i]);
      i++;
      continue;
    }
    const start = i;
    let hasStrongLtr = false;
    while (i < words.length) {
      const t = words[i].text;
      if (RTL_SCRIPT_CHAR.test(t) || (!STRONG_LTR_WORD_CHAR.test(t) && !DIGIT_CHAR.test(t))) break;
      if (STRONG_LTR_WORD_CHAR.test(t)) hasStrongLtr = true;
      i++;
    }
    const slice = words.slice(start, i);
    result.push(...(hasStrongLtr && slice.length > 1 ? slice.reverse() : slice));
  }
  return result;
}

/**
 * Converts a line block emitted in visual left-to-right order by an RTL recognizer into logical RTL order:
 * each word keeps its visual `bbox`, its characters are reversed with LTR/digit runs preserved, `words` is
 * reversed so `words[0]` is the rightmost (first logical) word while embedded LTR+digit runs stay forward,
 * and `text` is joined in logical order. Purely LTR lines (containing no RTL code points) are returned unchanged.
 */
export function normalizeVisualRtlLineBlock(block: OcrLineBlock): OcrLineBlock {
  if (!RTL_SCRIPT_CHAR.test(block.text)) return block;
  const reversed: OcrWord[] = block.words
    .map((word) => ({ ...word, text: normalizeVisualRtlWord(word.text) }))
    .reverse();
  const words = preserveEmbeddedLtrRuns(reversed);
  return {
    ...block,
    text: words.map((w) => w.text).join(' '),
    words,
  };
}

export function joinRowLineBlocks(parts: readonly OcrLineBlock[], isRtlRecognizer: boolean, allFlipped180: boolean = false): OcrLineBlock {
  if (parts.length === 1) return parts[0];
  const isRtlRow = isRtlRecognizer && parts.some((p) => RTL_SCRIPT_CHAR.test(p.text));
  const logicalParts = isRtlRow !== allFlipped180 ? parts.slice().reverse() : parts;
  const startBase = (allFlipped180 ? parts[parts.length - 1] : parts[0]).baseline as NonNullable<OcrLineBlock['baseline']>;
  const endBase = (allFlipped180 ? parts[0] : parts[parts.length - 1]).baseline as NonNullable<OcrLineBlock['baseline']>;
  return {
    ...parts[0],
    text: logicalParts.map((p) => p.text).join(' '),
    words: logicalParts.flatMap((p) => p.words),
    bbox: unionBox(parts.map((p) => p.bbox)),
    baseline: {
      x0: startBase.x0,
      y0: startBase.y0,
      x1: endBase.x1,
      y1: endBase.y1,
    },
  };
}

function normalizeAngleRadians(angle: number): number {
  let normalized = angle;
  while (normalized > Math.PI) normalized -= 2 * Math.PI;
  while (normalized <= -Math.PI) normalized += 2 * Math.PI;
  return normalized;
}

/**
 * Builds the line block of one recognized box: words with their own boxes, the baseline along the box's lower edge. `box` is the strip the
 * line was read from, which `widenLineEnds` made longer than the detector's box; the line's own box, baseline and row height are those of
 * `layoutBox` (the detector's), so that the reading order does not depend on the margin. When `flipped180` is true, the strip was rotated
 * 180 degrees before recognition so word spans, baseline, and angle rotate by `Math.PI` to stay pixel-accurate on the page.
 */
export interface BuildLineBlockOrientation {
  flipped180?: boolean;
  allowVertical?: boolean;
}

export function buildLineBlock(
  box: RotatedBox,
  line: DecodedLine,
  imageWidth: number,
  imageHeight: number,
  layoutBox: RotatedBox = box,
  orientation: boolean | BuildLineBlockOrientation = false
): OcrLineBlock | null {
  const flipped180 = typeof orientation === 'boolean' ? orientation : (orientation.flipped180 ?? false);
  const allowVertical = typeof orientation === 'boolean' ? true : (orientation.allowVertical ?? true);
  const spans = wordSpans(line).filter((w) => w.text.length > 0);
  if (spans.length === 0) return null;
  const baseOrientedBox = orientCropBox(box, allowVertical);
  const baseOrientedLayout = orientCropBox(layoutBox, allowVertical);
  const orientedBox = flipped180
    ? { ...baseOrientedBox, angle: normalizeAngleRadians(baseOrientedBox.angle + Math.PI) }
    : baseOrientedBox;
  const orientedLayout = flipped180
    ? { ...baseOrientedLayout, angle: normalizeAngleRadians(baseOrientedLayout.angle + Math.PI) }
    : baseOrientedLayout;
  const clampBox = (b: { x: number; y: number; width: number; height: number }) => {
    const x = Math.max(0, Math.min(imageWidth, b.x));
    const y = Math.max(0, Math.min(imageHeight, b.y));
    return { x, y, width: Math.max(1, Math.min(imageWidth, b.x + b.width) - x), height: Math.max(1, Math.min(imageHeight, b.y + b.height) - y) };
  };
  const words: OcrWord[] = spans.map((span) => ({
    text: span.text,
    confidence: span.confidence,
    bbox: clampBox(
      enclosing([
        pointAlong(orientedBox, span.start, -0.5),
        pointAlong(orientedBox, span.end, -0.5),
        pointAlong(orientedBox, span.end, 0.5),
        pointAlong(orientedBox, span.start, 0.5),
      ])
    ),
  }));
  const [x0, y0] = pointAlong(orientedLayout, 0, 0.5);
  const [x1, y1] = pointAlong(orientedLayout, 1, 0.5);
  const lineBox = clampBox(enclosing(boxCorners(layoutBox)));
  const block: OcrLineBlock = {
    text: words.map((w) => w.text).join(' '),
    bbox: lineBox,
    words,
    baseline: { x0, y0, x1, y1 },
    rowHeight: orientedLayout.height,
  };
  const degrees = (orientedLayout.angle * 180) / Math.PI;
  if (Math.abs(degrees) > 0.05) block.angleDegrees = degrees;
  return block;
}

/**
 * Groups crop indices sorted by width into mini-batches of at most `maxBatch` crops, starting a new batch whenever
 * adding the next wider crop would add more than `maxPaddingCols` columns of zero padding to the crops already in the batch.
 */
export function groupRecognizerBatches(
  crops: readonly { width: number }[],
  maxBatch: number = RECOGNIZER_MAX_BATCH,
  maxPaddingCols: number = RECOGNIZER_MAX_PADDING_COLS
): number[][] {
  if (crops.length === 0) return [];
  const order = crops.map((_, i) => i).sort((a, b) => crops[a].width - crops[b].width);
  const batches: number[][] = [];
  let current: number[] = [];
  for (const idx of order) {
    if (current.length === 0) {
      current.push(idx);
      continue;
    }
    const currentMax = crops[current[current.length - 1]].width;
    const nextWidth = crops[idx].width;
    if (current.length >= maxBatch || current.length * (nextWidth - currentMax) > maxPaddingCols) {
      batches.push(current);
      current = [idx];
    } else {
      current.push(idx);
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
