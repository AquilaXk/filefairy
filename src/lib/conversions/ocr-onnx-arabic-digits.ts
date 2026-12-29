import type { DecodedLine, OnnxCropStrip, OnnxRuntime, OrtSession } from './ocr-onnx';

/**
 * Clean-room Arabic embedded Western digit rescue via the already-shipped English recognizer (`rec-eng.onnx`).
 *
 * The PP-OCRv5 mobile Arabic recognizer (`arabic_PP-OCRv5_rec_mobile.onnx`) suppresses Western ASCII digits (`0-9`) inside
 * mixed Arabic RTL lines to CTC blank due to contextual sequence bias, while decoding standalone numbers cleanly.
 *
 * Algorithm:
 * 1. Reuse each line's per-column ink profile (`columnInk`) to detect dense, contiguous unconsumed ink islands outside the
 *    step coverage of emitted Arabic characters (pure Arabic and Arabic-Indic lines yield 0 islands -> 0 ms overhead and
 *    never load `rec-eng.onnx`).
 * 2. Slice each island `[start - 8, end + 8]` directly from the existing planar `Float32Array` strip (no RGB re-crop) and
 *    run all page islands in batched inference through `rec-eng.onnx`.
 * 3. Apply a strict fail-closed numeric accept guard (`/^[0-9]+(?:[.,:/-][0-9]+)*%?$/`, length 1..24, confidence >= 0.85,
 *    minimum per-character probability >= 0.70) so diacritics, punctuation, Arabic-Indic numerals, or noise are silently
 *    discarded with zero hallucinated insertions.
 * 4. Map accepted sub-strip steps back to parent line steps and splice them with explicit word-boundary spaces BEFORE
 *    `wordSpans` and `normalizeVisualRtlLineBlock`, preserving forward LTR digit order and pixel-accurate word bboxes.
 */

const STRIP_HEIGHT = 48;
const LINE_END_MARGIN_SHARE = 0.3;
const INK_COLUMN_MIN_PIXELS = 2;

/** Maximum blank micro-gap (as a share of strip height) bridged inside a single numeric island (~12 px). */
export const ARABIC_DIGIT_BRIDGE_GAP_SHARE = 0.25;
/** Maximum gap bridged when the gap carries thin horizontal punctuation ink such as an anti-aliased hyphen (~19 px). */
export const ARABIC_DIGIT_THIN_BRIDGE_GAP_SHARE = 0.4;
/** Minimum island width (as a share of strip height, ~21.6 px) to exclude lone diacritics and dots. */
export const ARABIC_DIGIT_MIN_WIDTH_SHARE = 0.45;
/** Minimum ink pixels in a column to count as a dense column inside an island. */
export const ARABIC_DIGIT_MIN_COLUMN_INK = 3;
/** Minimum fraction of columns in an island that must satisfy `ARABIC_DIGIT_MIN_COLUMN_INK`. */
export const ARABIC_DIGIT_MIN_DENSE_COLUMN_SHARE = 0.5;
/** Relaxed dense-column floor for wide multi-segment hyphenated numeric spans (`>= 1.2 * stripHeight`) that still satisfy thin-ink and peak-ink gates. */
export const ARABIC_DIGIT_MIN_HYPHEN_DENSE_SHARE = 0.35;
/** Minimum peak column ink height (as a share of strip height, 12 px) to exclude horizontal rules/underscores. */
export const ARABIC_DIGIT_MIN_PEAK_INK_SHARE = 0.25;
/** Horizontal context padding (in strip columns) added around each sliced island for `rec-eng.onnx`. */
export const ARABIC_DIGIT_SLICE_PAD_PX = 8;
/** Minimum mean confidence required to accept a rescued Western numeric token. */
export const ARABIC_DIGIT_MIN_CONFIDENCE = 0.85;
/** Minimum per-character CTC probability required for every digit character in a rescued token. */
export const ARABIC_DIGIT_MIN_CHAR_PROB = 0.7;
/** Minimum per-character CTC probability required for separator or percent punctuation (`[.,:/-%]`) in a rescued token. */
export const ARABIC_DIGIT_MIN_SEPARATOR_PROB = 0.45;
/** Maximum character length of an accepted numeric rescue token. */
export const ARABIC_DIGIT_MAX_LENGTH = 24;
/** Upper bound on candidate ink islands inspected per line. */
export const MAX_ARABIC_DIGIT_ISLANDS_PER_LINE = 8;
/** Upper bound on candidate ink islands batched across an entire page. */
export const MAX_ARABIC_DIGIT_ISLANDS_PER_PAGE = 64;
/** Strict Western numeric token grammar (integers, decimals, grouped thousands, dates, ratios, optional trailing or visual-RTL leading `%`). */
export const STRICT_WESTERN_NUMERIC_PATTERN = /^(?:%?[0-9]+(?:[.,:/-][0-9]+)*|[0-9]+(?:[.,:/-][0-9]+)*%?)$/;

const MIN_PROTECT_RADIUS_PX = 4;
const MAX_PROTECT_RADIUS_PX = 14;
const PITCH_RADIUS_SHARE = 0.35;
/** Maximum columns to expand a consumed character mask along contiguous ink (`columnInk >= 1`) to cover overhanging Arabic glyph strokes without crossing whitespace gaps. */
const MAX_CONSUMED_INK_EXPAND_PX = 16;

export interface InkIsland {
  /** Inclusive left strip column of the unconsumed ink island. */
  start: number;
  /** Exclusive right strip column of the unconsumed ink island. */
  end: number;
}

export interface SlicedStrip {
  data: Float32Array;
  width: number;
  sliceStart: number;
}

export interface RescuedDigitIsland {
  sliceStart: number;
  sliceWidth: number;
  decoded: DecodedLine;
}

function estimateProtectionRadiusPx(line: DecodedLine, stripWidth: number): number {
  const pitches: number[] = [];
  for (let i = 1; i < line.chars.length; i++) {
    const prev = line.chars[i - 1];
    const curr = line.chars[i];
    if (prev.char !== ' ' && curr.char !== ' ') {
      const gapPx = ((curr.step - prev.step) / line.steps) * stripWidth;
      if (gapPx > 0 && gapPx <= STRIP_HEIGHT * 1.2) pitches.push(gapPx);
    }
  }
  pitches.sort((a, b) => a - b);
  const pitchPx = pitches.length > 0 ? pitches[(pitches.length - 1) >> 1] : STRIP_HEIGHT * 0.5;
  return Math.min(MAX_PROTECT_RADIUS_PX, Math.max(MIN_PROTECT_RADIUS_PX, PITCH_RADIUS_SHARE * pitchPx));
}

function buildConsumedColumnMask(line: DecodedLine, stripWidth: number, columnInk?: Int32Array): Uint8Array {
  const consumed = new Uint8Array(stripWidth);
  if (line.chars.length === 0 || line.steps <= 0) return consumed;
  const radius = estimateProtectionRadiusPx(line, stripWidth);
  for (const ch of line.chars) {
    if (/^\s*$/.test(ch.char)) continue;
    const cx = ((ch.step + 0.5) / line.steps) * stripWidth;
    const x0 = Math.max(0, Math.floor(cx - radius));
    const x1 = Math.min(stripWidth - 1, Math.ceil(cx + radius));
    for (let x = x0; x <= x1; x++) consumed[x] = 1;
    // Expand into contiguous ink columns belonging to the same recognized Arabic glyph (stopping at any zero-ink gap)
    // so overhanging glyph tips are never severed and bridged into an adjacent numeric island.
    if (columnInk && columnInk.length >= stripWidth) {
      let lx = x0 - 1;
      for (let steps = 0; lx >= 0 && steps < MAX_CONSUMED_INK_EXPAND_PX && columnInk[lx] >= 1; lx--, steps++) {
        consumed[lx] = 1;
      }
      let rx = x1 + 1;
      for (let steps = 0; rx < stripWidth && steps < MAX_CONSUMED_INK_EXPAND_PX && columnInk[rx] >= 1; rx++, steps++) {
        consumed[rx] = 1;
      }
    }
  }
  return consumed;
}

function passesIslandDensityGate(columnInk: Int32Array, start: number, end: number): boolean {
  const spanWidth = end - start;
  if (spanWidth < ARABIC_DIGIT_MIN_WIDTH_SHARE * STRIP_HEIGHT) return false;
  let denseCols = 0;
  let inkCols = 0;
  let maxInk = 0;
  for (let x = start; x < end; x++) {
    const ink = columnInk[x];
    if (ink >= 1) inkCols++;
    if (ink >= ARABIC_DIGIT_MIN_COLUMN_INK) denseCols++;
    if (ink > maxInk) maxInk = ink;
  }
  if (maxInk < ARABIC_DIGIT_MIN_PEAK_INK_SHARE * STRIP_HEIGHT) return false;
  if (denseCols >= ARABIC_DIGIT_MIN_DENSE_COLUMN_SHARE * spanWidth) return true;
  // Wide hyphenated dates (`2026-12-27`) carry thin 1–2 px hyphen strokes and sidebearings that lower dense share.
  return (
    spanWidth >= 1.2 * STRIP_HEIGHT &&
    denseCols >= ARABIC_DIGIT_MIN_HYPHEN_DENSE_SHARE * spanWidth &&
    inkCols >= ARABIC_DIGIT_MIN_DENSE_COLUMN_SHARE * spanWidth
  );
}

/**
 * Scans unconsumed columns inside `[margin, stripWidth - margin)` for dense, contiguous ink islands that may represent
 * Western digits suppressed to CTC blank by the Arabic recognizer.
 */
export function detectUnconsumedInkIslands(
  line: DecodedLine,
  columnInk: Int32Array,
  stripWidth: number,
  maxIslands: number = MAX_ARABIC_DIGIT_ISLANDS_PER_LINE,
  precomputedConsumed?: Uint8Array
): InkIsland[] {
  if (stripWidth <= 0 || line.steps <= 0 || maxIslands <= 0) return [];
  const margin = Math.round(LINE_END_MARGIN_SHARE * STRIP_HEIGHT);
  const lo = Math.max(0, Math.min(stripWidth, margin));
  const hi = Math.max(lo, stripWidth - margin);
  if (hi - lo < ARABIC_DIGIT_MIN_WIDTH_SHARE * STRIP_HEIGHT) return [];

  const consumed = precomputedConsumed ?? buildConsumedColumnMask(line, stripWidth, columnInk);
  const bridgeGap = Math.floor(ARABIC_DIGIT_BRIDGE_GAP_SHARE * STRIP_HEIGHT);
  const thinBridgeGap = Math.floor(ARABIC_DIGIT_THIN_BRIDGE_GAP_SHARE * STRIP_HEIGHT);
  const islands: InkIsland[] = [];

  let x = lo;
  while (x < hi && islands.length < maxIslands) {
    if (consumed[x] !== 0 || columnInk[x] < INK_COLUMN_MIN_PIXELS) {
      x++;
      continue;
    }
    const start = x;
    let end = x + 1;
    let gap = 0;
    let gapHasThinInk = false;
    x++;
    while (x < hi && consumed[x] === 0) {
      if (columnInk[x] >= INK_COLUMN_MIN_PIXELS) {
        end = x + 1;
        gap = 0;
        gapHasThinInk = false;
      } else {
        if (columnInk[x] >= 1) gapHasThinInk = true;
        gap++;
        const allowedGap = gapHasThinInk ? thinBridgeGap : bridgeGap;
        if (gap > allowedGap) break;
      }
      x++;
    }
    if (passesIslandDensityGate(columnInk, start, end)) {
      islands.push({ start, end });
    }
  }
  return islands;
}

function estimateStripPaperLevels(strip: Float32Array, stripWidth: number): [number, number, number] {
  const plane = STRIP_HEIGHT * stripWidth;
  const sampleLen = Math.ceil(plane / 7);
  const sample = new Float32Array(sampleLen);
  const levels: [number, number, number] = [1, 1, 1];
  for (let c = 0; c < 3; c++) {
    const chBase = c * plane;
    let sIdx = 0;
    for (let i = 0; i < plane; i += 7) sample[sIdx++] = strip[chBase + i];
    sample.subarray(0, sIdx).sort();
    levels[c] = sIdx > 0 ? sample[sIdx >> 1] : 1;
  }
  return levels;
}

/**
 * Slices columns `[start - pad, end + pad]` directly from an existing planar `3 x 48 x stripWidth` strip.
 * When `consumed` is provided, columns marked consumed (`consumed[x] !== 0`) inside the slice padding are blanked
 * to the strip's paper level so adjacent Arabic strokes never bleed into `rec-eng.onnx`.
 */
export function slicePlanarStrip(
  strip: Float32Array,
  stripWidth: number,
  start: number,
  end: number,
  padPx: number = ARABIC_DIGIT_SLICE_PAD_PX,
  consumed?: Uint8Array
): SlicedStrip {
  const sliceStart = Math.max(0, start - padPx);
  const sliceEnd = Math.min(stripWidth, end + padPx);
  const width = Math.max(1, sliceEnd - sliceStart);
  const srcPlane = STRIP_HEIGHT * stripWidth;
  const dstPlane = STRIP_HEIGHT * width;
  const data = new Float32Array(3 * dstPlane);
  for (let c = 0; c < 3; c++) {
    const srcCh = c * srcPlane;
    const dstCh = c * dstPlane;
    for (let y = 0; y < STRIP_HEIGHT; y++) {
      const srcRow = srcCh + y * stripWidth + sliceStart;
      data.set(strip.subarray(srcRow, srcRow + width), dstCh + y * width);
    }
  }
  if (consumed && consumed.length >= sliceEnd) {
    let hasConsumed = false;
    for (let x = sliceStart; x < sliceEnd; x++) {
      if (consumed[x] !== 0) {
        hasConsumed = true;
        break;
      }
    }
    if (hasConsumed) {
      const paper = estimateStripPaperLevels(strip, stripWidth);
      for (let c = 0; c < 3; c++) {
        const dstCh = c * dstPlane;
        const fill = paper[c];
        for (let x = sliceStart; x < sliceEnd; x++) {
          if (consumed[x] === 0) continue;
          const dx = x - sliceStart;
          for (let y = 0; y < STRIP_HEIGHT; y++) {
            data[dstCh + y * width + dx] = fill;
          }
        }
      }
    }
  }
  return { data, width, sliceStart };
}

const UNICODE_DASH_RE = /[\u2010-\u2015\u2212]/g;
const SEPARATOR_ADJACENT_SPACE_RE = /\s*([.,:/-])\s*/g;
const RESCUE_SEPARATOR_OR_PERCENT = /^[.,:/%-]$/;

/** Normalizes Unicode dashes to ASCII `-` and collapses spurious whitespace directly adjacent to numeric separators. */
export function normalizeWesternNumericText(text: string): string {
  return text.trim().replace(UNICODE_DASH_RE, '-').replace(SEPARATOR_ADJACENT_SPACE_RE, '$1');
}

function normalizeRescuedNumericLine(decoded: DecodedLine): DecodedLine {
  const normalizedText = normalizeWesternNumericText(decoded.text);
  const chars = decoded.chars
    .filter((c) => !/^\s*$/.test(c.char))
    .map((c) => {
      const ch = c.char.replace(UNICODE_DASH_RE, '-');
      return ch === c.char ? c : { ...c, char: ch };
    });
  return { ...decoded, text: normalizedText, chars };
}

/** Fail-closed numeric accept guard rejecting non-numeric tokens, Arabic bleed, or uncertain decodings. */
export function isAcceptedWesternNumericRescue(decoded: DecodedLine): boolean {
  const normalized = normalizeWesternNumericText(decoded.text);
  if (normalized.length === 0 || normalized.length > ARABIC_DIGIT_MAX_LENGTH) return false;
  if (!STRICT_WESTERN_NUMERIC_PATTERN.test(normalized)) return false;
  const nonSpace = decoded.chars.filter((c) => !/^\s*$/.test(c.char));
  if (nonSpace.length === 0) return false;
  let probSum = 0;
  for (const ch of nonSpace) {
    const canonical = ch.char.replace(UNICODE_DASH_RE, '-');
    const floor = RESCUE_SEPARATOR_OR_PERCENT.test(canonical)
      ? ARABIC_DIGIT_MIN_SEPARATOR_PROB
      : ARABIC_DIGIT_MIN_CHAR_PROB;
    if (ch.probability < floor) return false;
    probSum += ch.probability;
  }
  return probSum / nonSpace.length >= ARABIC_DIGIT_MIN_CONFIDENCE;
}

const NUMERIC_SEPARATOR_CHAR = /^[.,:/-]$/;
const WESTERN_DIGIT_CHAR = /^[0-9]$/;
const MAX_NUMERIC_CONTINUATION_STEP_GAP = 6;

interface AtomicSpliceUnit {
  anchorStep: number;
  islandId: number;
  order: number;
  chars: DecodedLine['chars'];
}

interface IslandStepRange {
  minStep: number;
  maxStep: number;
}

function buildAtomicIslandUnits(
  parentSteps: number,
  stripWidth: number,
  rescuedIslands: readonly RescuedDigitIsland[]
): { units: AtomicSpliceUnit[]; ranges: IslandStepRange[] } {
  const units: AtomicSpliceUnit[] = [];
  const ranges: IslandStepRange[] = [];
  for (let islandIdx = 0; islandIdx < rescuedIslands.length; islandIdx++) {
    const { sliceStart, sliceWidth, decoded } = rescuedIslands[islandIdx];
    const nonSpace = decoded.chars.filter((c) => !/^\s*$/.test(c.char));
    if (nonSpace.length === 0) continue;
    const chars: DecodedLine['chars'] = [];
    let lastStep = -1;
    for (let i = 0; i < nonSpace.length; i++) {
      const ch = nonSpace[i];
      const subCol = sliceStart + ((ch.step + 0.5) / Math.max(1, decoded.steps)) * sliceWidth;
      let parentStep = Math.max(0, Math.min(parentSteps - 1, Math.round((subCol / stripWidth) * parentSteps)));
      if (parentStep < lastStep) parentStep = lastStep;
      lastStep = parentStep;
      chars.push({
        char: ch.char,
        step: parentStep,
        probability: ch.probability,
        spaceBefore: i === 0 ? 1.0 : 0,
      });
    }
    const minStep = chars[0].step;
    const maxStep = chars[chars.length - 1].step;
    ranges.push({ minStep, maxStep });
    units.push({
      anchorStep: (minStep + maxStep) * 0.5,
      islandId: islandIdx + 1,
      order: islandIdx,
      chars,
    });
  }
  return { units, ranges };
}

function stepInsideAnyRange(step: number, ranges: readonly IslandStepRange[]): boolean {
  for (const r of ranges) {
    if (step >= r.minStep && step <= r.maxStep) return true;
  }
  return false;
}

function isAdjacentNumericContinuation(
  merged: readonly DecodedLine['chars'][number][],
  prevChar: DecodedLine['chars'][number],
  nextChar: DecodedLine['chars'][number]
): boolean {
  if (nextChar.step - prevChar.step > MAX_NUMERIC_CONTINUATION_STEP_GAP) return false;
  if (!NUMERIC_SEPARATOR_CHAR.test(prevChar.char) || !WESTERN_DIGIT_CHAR.test(nextChar.char)) return false;
  return merged.length >= 2 && WESTERN_DIGIT_CHAR.test(merged[merged.length - 2].char);
}

/**
 * Splices accepted numeric rescue tokens into `parent.chars` as atomic units at their mapped strip steps, dropping
 * leftover parent spaces that fall inside any rescued island's span and inserting explicit single spaces at boundaries
 * so `wordSpans` and `normalizeVisualRtlLineBlock` emit intact standalone LTR numeric words with zero internal spaces.
 */
export function spliceRescuedDigitsIntoLine(
  parent: DecodedLine,
  stripWidth: number,
  rescuedIslands: readonly RescuedDigitIsland[]
): DecodedLine {
  if (rescuedIslands.length === 0 || parent.steps <= 0 || stripWidth <= 0) return parent;
  const { units: islandUnits, ranges } = buildAtomicIslandUnits(parent.steps, stripWidth, rescuedIslands);
  if (islandUnits.length === 0) return parent;

  const units: AtomicSpliceUnit[] = [];
  for (let order = 0; order < parent.chars.length; order++) {
    const ch = parent.chars[order];
    // Drop synthetic/emitted spaces that span the suppressed island so they never split the rescued number in half.
    if (/^\s*$/.test(ch.char) && stepInsideAnyRange(ch.step, ranges)) continue;
    units.push({ anchorStep: ch.step, islandId: 0, order, chars: [ch] });
  }
  for (const unit of islandUnits) units.push(unit);
  units.sort((a, b) => a.anchorStep - b.anchorStep || a.islandId - b.islandId || a.order - b.order);

  const merged: DecodedLine['chars'] = [];
  let lastIslandId = -1;
  let probSum = 0;
  for (const unit of units) {
    const firstChar = unit.chars[0];
    const firstIsSpace = /^\s*$/.test(firstChar.char);
    if (merged.length > 0) {
      const prevChar = merged[merged.length - 1];
      const prevIsSpace = /^\s*$/.test(prevChar.char);
      if (firstIsSpace && prevIsSpace) continue;
      const crossesIslandBoundary = lastIslandId !== unit.islandId;
      if (
        crossesIslandBoundary &&
        !prevIsSpace &&
        !firstIsSpace &&
        !isAdjacentNumericContinuation(merged, prevChar, firstChar)
      ) {
        const spaceProb = Math.min(prevChar.probability, firstChar.probability);
        merged.push({
          char: ' ',
          step: Math.round((prevChar.step + firstChar.step) / 2),
          probability: spaceProb,
          spaceBefore: 0,
        });
        probSum += spaceProb;
      }
    } else if (firstIsSpace) {
      continue;
    }
    for (const ch of unit.chars) {
      merged.push(ch);
      probSum += ch.probability;
    }
    lastIslandId = unit.islandId;
  }
  const confidence = merged.length === 0 ? 0 : probSum / merged.length;
  return {
    text: merged.map((c) => c.char).join(''),
    confidence,
    chars: merged,
    steps: parent.steps,
  };
}

export interface ArabicDigitRescueRecognizer {
  session: OrtSession;
  characters: readonly string[];
  spaceClass: number;
}

export interface ArabicDigitRescueParams {
  ort: OnnxRuntime;
  crops: readonly OnnxCropStrip[];
  lines: Map<number, DecodedLine>;
  measureColumnInk: (strip: Float32Array, width: number) => Int32Array;
  groupBatches: (crops: readonly { width: number }[]) => number[][];
  decodeCtc: (
    probabilities: ArrayLike<number>,
    offset: number,
    steps: number,
    classes: number,
    characters: readonly string[],
    precomputedSpaceClass?: number
  ) => DecodedLine;
  loadEngRecognizer: () => Promise<ArabicDigitRescueRecognizer | null>;
  signal?: AbortSignal;
}

interface PendingIsland {
  lineIndex: number;
  slice: SlicedStrip;
}

function collectPendingPageIslands(
  crops: readonly OnnxCropStrip[],
  lines: ReadonlyMap<number, DecodedLine>,
  measureColumnInk: (strip: Float32Array, width: number) => Int32Array
): PendingIsland[] {
  const pending: PendingIsland[] = [];
  for (let lineIndex = 0; lineIndex < crops.length && pending.length < MAX_ARABIC_DIGIT_ISLANDS_PER_PAGE; lineIndex++) {
    const line = lines.get(lineIndex);
    if (!line) continue;
    const crop = crops[lineIndex];
    const columnInk = crop.columnInk ?? measureColumnInk(crop.data, crop.width);
    const remaining = MAX_ARABIC_DIGIT_ISLANDS_PER_PAGE - pending.length;
    const perLineCap = Math.min(MAX_ARABIC_DIGIT_ISLANDS_PER_LINE, remaining);
    const consumed = buildConsumedColumnMask(line, crop.width, columnInk);
    const islands = detectUnconsumedInkIslands(line, columnInk, crop.width, perLineCap, consumed);
    for (const island of islands) {
      pending.push({
        lineIndex,
        slice: slicePlanarStrip(crop.data, crop.width, island.start, island.end, ARABIC_DIGIT_SLICE_PAD_PX, consumed),
      });
    }
  }
  return pending;
}

function packIslandBatch(slices: readonly SlicedStrip[], batch: readonly number[], batchWidth: number): Float32Array {
  if (batch.length === 1) return slices[batch[0]].data;
  const plane = STRIP_HEIGHT * batchWidth;
  const data = new Float32Array(batch.length * 3 * plane);
  for (let slot = 0; slot < batch.length; slot++) {
    const slice = slices[batch[slot]];
    const cw = slice.width;
    const cPlane = STRIP_HEIGHT * cw;
    const slotBase = slot * 3 * plane;
    for (let c = 0; c < 3; c++) {
      const srcCh = c * cPlane;
      const dstCh = slotBase + c * plane;
      for (let v = 0; v < STRIP_HEIGHT; v++) {
        data.set(slice.data.subarray(srcCh + v * cw, srcCh + (v + 1) * cw), dstCh + v * batchWidth);
      }
    }
  }
  return data;
}

const MAX_ISLAND_BATCH_PADDING_COLS = 24;
const MAX_ISLAND_BATCH_SIZE = 4;

/**
 * Groups short numeric rescue slices with tight width tolerance (`<= 24 px` padding and `<= 1.25x` width ratio)
 * so short 2-digit islands (e.g. `95%`) are never zero-padded to a 12-digit island's width.
 */
function groupTightIslandBatches(slices: readonly { width: number }[]): number[][] {
  if (slices.length === 0) return [];
  const order = slices.map((_, i) => i).sort((a, b) => slices[a].width - slices[b].width);
  const batches: number[][] = [];
  let current: number[] = [];
  for (const idx of order) {
    if (current.length === 0) {
      current.push(idx);
      continue;
    }
    const minWidth = slices[current[0]].width;
    const nextWidth = slices[idx].width;
    if (
      current.length >= MAX_ISLAND_BATCH_SIZE ||
      nextWidth - minWidth > MAX_ISLAND_BATCH_PADDING_COLS ||
      nextWidth > minWidth * 1.25
    ) {
      batches.push(current);
      current = [idx];
    } else {
      current.push(idx);
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Runs zero-overhead unconsumed-ink-island numeric rescue across all lines of an Arabic page.
 * Pure Arabic and Arabic-Indic pages produce zero islands and never load `rec-eng.onnx`.
 */
export async function rescueArabicEmbeddedDigits(params: ArabicDigitRescueParams): Promise<void> {
  const { ort, crops, lines, measureColumnInk, decodeCtc, loadEngRecognizer, signal } = params;
  const pending = collectPendingPageIslands(crops, lines, measureColumnInk);
  if (pending.length === 0) return;

  const engRecognizer = await loadEngRecognizer();
  if (!engRecognizer) return;

  const slices = pending.map((p) => p.slice);
  const batches = groupTightIslandBatches(slices);
  const acceptedByLine = new Map<number, RescuedDigitIsland[]>();

  for (const batch of batches) {
    signal?.throwIfAborted();
    const batchWidth = slices[batch[batch.length - 1]].width;
    const data = packIslandBatch(slices, batch, batchWidth);
    const output = await engRecognizer.session.run({
      [engRecognizer.session.inputNames[0]]: new ort.Tensor('float32', data, [batch.length, 3, STRIP_HEIGHT, batchWidth]),
    });
    const logits = Object.values(output)[0];
    const [, steps, classes] = logits.dims;
    for (let slot = 0; slot < batch.length; slot++) {
      const pendingIndex = batch[slot];
      const item = pending[pendingIndex];
      const ownSteps = Math.max(1, Math.min(steps, Math.ceil((item.slice.width / batchWidth) * steps)));
      const decoded = decodeCtc(logits.data, slot * steps * classes, ownSteps, classes, engRecognizer.characters, engRecognizer.spaceClass);
      if (!isAcceptedWesternNumericRescue(decoded)) continue;
      let list = acceptedByLine.get(item.lineIndex);
      if (!list) {
        list = [];
        acceptedByLine.set(item.lineIndex, list);
      }
      list.push({ sliceStart: item.slice.sliceStart, sliceWidth: item.slice.width, decoded: normalizeRescuedNumericLine(decoded) });
    }
  }

  for (const [lineIndex, rescued] of acceptedByLine) {
    const parent = lines.get(lineIndex);
    if (!parent) continue;
    lines.set(lineIndex, spliceRescuedDigitsIntoLine(parent, crops[lineIndex].width, rescued));
  }
}
