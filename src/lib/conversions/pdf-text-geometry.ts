import './pdfjs-node-compat';
import { ConversionFailedError, type PdfPageAnalysis } from '../types';
import type { OcrBaseline, OcrLayoutGroup, OcrLineBlock, OcrResult, OcrWord } from './ocr-pdf-combiner';
import { runPdfTextJobInThread } from './pdf-text-host';
import { appendAnnotationText } from './pdf-annotation-text';
import { FontTable, readPageContent } from './pdf-text-content';
import { ImageExtractor, awaitOperatorListDependencies } from './pdf-text-images';
import { pdfjsReadableBytes } from './pdf-reader-input';
import { installAdobeCmyk } from './pdf-text-cmyk';
import { pageLimitMessage, pagedJob, requirePages, type PagedJob } from './pdf-text-job-pages';
import { cappedDecoderOptions } from './pdf-wasm-memory';
import { pdfjsDataUrl } from './pdfjs-data';
import {
  PDF_TEXT_MAX_ITEMS_PER_DOCUMENT,
  PDF_TEXT_MAX_CHARS_PER_DOCUMENT,
  PDF_TEXT_MAX_IMAGE_PIXELS,
  PDF_TEXT_NO_IMAGE_PIXELS,
  PDF_TEXT_MAX_CHARS_PER_PAGE,
  PDF_TEXT_MAX_ITEM_CHARS,
  PDF_TEXT_MAX_ITEMS_PER_PAGE,
  PDF_TEXT_MAX_WORDS_PER_PAGE,
  PDF_TEXT_OPERATOR_LIST_MAX_ITEMS,
  PdfTextGeometryError,
  pdfTextFailure,
  type PdfTextJob,
  type PdfTextJobResult,
} from './pdf-text-types';

export {
  PDF_TEXT_MAX_CHARS_PER_PAGE,
  PDF_TEXT_MAX_ITEM_CHARS,
  PDF_TEXT_MAX_ITEMS_PER_PAGE,
  PDF_TEXT_MAX_WORDS_PER_PAGE,
  PDF_TEXT_OPERATOR_LIST_MAX_ITEMS,
  PdfTextGeometryError,
} from './pdf-text-types';
export type { PdfGeometryPages, PdfTextJob, PdfTextJobResult } from './pdf-text-types';
import { ANY_LETTER, RIGHT_TO_LEFT_LETTER, visualOrder } from './pdf-text-bidi';
import { codeAt, collectGlyphs, isWordSpace, matchFromCursor, type Cursor, type Glyph, type OperatorList } from './pdf-text-glyphs';
import { createLogger } from '../logger';

const log = createLogger('conversions/pdf-text-geometry');
export type { Cursor, Glyph } from './pdf-text-glyphs';

/**
 * Word, line, paragraph and block geometry for PDF pages whose text comes from the PDF's own text
 * layer, so hOCR and ALTO can be written for them without inventing boxes.
 *
 * pdfjs reports text as items (one per run of shown text) with a transform that places the run in PDF
 * user space (points, origin bottom-left). Everything is converted with the page viewport (scale 1),
 * which applies /Rotate and flips y, so results are in the page as displayed: top-left origin, points,
 * `viewport.width` x `viewport.height`.
 *
 * Splitting items into words. The page's operator list holds the glyphs in drawing order with their
 * advances; they are matched to each item's text (compatibility-normalized, so ligature glyphs match
 * their letters) and the item's width, which pdfjs reports exactly, is divided between its characters
 * in proportion to the advances (including character and word spacing, horizontal scaling and TJ
 * adjustments, which are tracked through the operator list). Where the glyphs cannot be matched, every
 * UTF-16 unit of the item gets an equal share. A gap pdfjs turned into a space counts as a quarter em.
 * Items that touch on a row without white space between them are one word (ligature glyphs, kerned
 * runs), unless their sizes differ, as for a superscript.
 *
 * Direction. The glyph stream is in drawing (visual) order and the item text in logical order. Text with
 * right-to-left characters is reordered by a compact form of the Unicode bidirectional algorithm (levels
 * by strong type, neutrals by their neighbours, numbers, reversal per level) and the result must equal
 * the drawn glyph sequence exactly; items that mix left-to-right and right-to-left letters and do not
 * match, or cannot be checked, raise PdfTextGeometryError. A right-to-left item without left-to-right
 * letters that does not match keeps equal shares. Words stay in logical order; the first word of a
 * right-to-left line is its rightmost.
 *
 * Vertical writing (style.vertical, dir ttb) runs down the page from the item origin; each glyph's cell
 * is one vertical advance long and as wide as the glyph, centred on the origin. Such lines, like text
 * drawn at an angle, are one line each, with the axis-aligned box of their words and no baseline.
 */

/** Largest rise over run (about 1.7 degrees) at which an item still counts as horizontal. */
const HORIZONTAL_SLOPE_TOLERANCE = 0.03;
/** A run joins a row when its vertical extent overlaps the row's by at least this fraction of the smaller height. */
const ROW_OVERLAP_FRACTION = 0.5;
/** Two touching runs form one word when this close (em) horizontally. */
const WORD_JOIN_GAP_EM = 0.15;
/** ... and when their sizes differ by less than this ratio and their baselines by less than this many em. */
const WORD_JOIN_SIZE_RATIO = 1.25;
const WORD_JOIN_BASELINE_EM = 0.1;
/** A gap on a row is a column break when it exceeds this many times the median gap of the row ... */
const COLUMN_GAP_MEDIAN_FACTOR = 3;
/** ... and this many em, or whatever the median says when it exceeds this many em. */
const COLUMN_GAP_MIN_EM = 2.5;
const COLUMN_GAP_ALWAYS_EM = 8;
/** A baseline step of more than this many em starts a new paragraph. */
const PARAGRAPH_GAP_EM = 1.6;
/** A baseline step of more than this many em starts a new block. */
const BLOCK_GAP_EM = 3;
/** Baselines closer than this many em are the same row when deciding whether a line follows another. */
const SAME_ROW_EM = 0.35;
/** The newest this many open paragraphs are searched for the paragraph a line continues. */
export const PARAGRAPH_CANDIDATE_LIMIT = 256;
/** Ascent and descent in em for a font that reports none: a typical split of the em box. */
const FALLBACK_ASCENT_EM = 0.8;
const FALLBACK_DESCENT_EM = 0.2;
const TRANSFORM_VALUES = 6;

interface Viewport {
  width: number;
  height: number;
  convertToViewportPoint(x: number, y: number): [number, number];
}

interface RawPdfJsViewport {
  width: number;
  height: number;
  convertToViewportPoint(x: number, y: number): number[];
}

interface Point {
  x: number;
  y: number;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface TextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  fontName: string;
  dir: string;
}

interface FontStyle {
  /** The generic family pdfjs derives for the font: `serif`, `sans-serif` or `monospace`. */
  fontFamily?: string;
  ascent?: number;
  descent?: number;
  vertical?: boolean;
}


/** Positioned word pieces of one text item, in logical order. */
export interface ItemRun {
  words: OcrWord[];
  box: Box;
  /** The item's baseline in the displayed page; undefined when it runs steeper than 45 degrees or right to left. */
  baseline?: OcrBaseline;
  horizontal: boolean;
  /** The item has right-to-left letters, so its words are in logical order, right to left on the page. */
  rtl: boolean;
  /** Em size in points. */
  size: number;
  baselineY: number;
  /** The first (last) word starts (ends) at the edge of the item text, so it may continue in a neighbouring item. */
  startsWithWord?: boolean;
  endsWithWord?: boolean;
}


function isTextItem(candidate: unknown): candidate is TextItem {
  const item = candidate as Partial<TextItem> | null;
  return (
    typeof item === 'object' &&
    item !== null &&
    typeof item.str === 'string' &&
    Array.isArray(item.transform) &&
    item.transform.length === TRANSFORM_VALUES &&
    item.transform.every((value) => Number.isFinite(value)) &&
    typeof item.width === 'number' &&
    Number.isFinite(item.width)
  );
}

// ---------------------------------------------------------------------------------------------
// Item to words
// ---------------------------------------------------------------------------------------------

/** How an item's text maps to drawn positions: a weight per visual unit and the visual index of each logical unit. */
export interface Placement {
  advance: number[];
  cross: number[];
  /** Visual index of each logical unit; null when they are the same. */
  toVisual: Int32Array | null;
  rightToLeft: boolean;
}

function equalShares(length: number): { advance: number[]; cross: number[] } {
  return { advance: new Array<number>(length).fill(1), cross: new Array<number>(length).fill(1) };
}

/** Where each unit of the item's text is drawn; exported so the matching rules can be tested with a synthetic glyph stream. */
export function placeItem(item: Pick<TextItem, 'str' | 'dir'>, cursor: Cursor, vertical: boolean, pageNumber: number): Placement {
  const text = item.str;
  const hasRightLetter = !vertical && RIGHT_TO_LEFT_LETTER.test(text);
  if (!hasRightLetter) {
    const matched = matchFromCursor(text, cursor);
    const weights = matched ?? equalShares(text.length);
    return { advance: weights.advance, cross: weights.cross, toVisual: null, rightToLeft: false };
  }
  const { order, hasLeft } = visualOrder(text, item.dir === 'rtl');
  const visual = order.map((logical) => text[logical]).join('');
  const matched = matchFromCursor(visual, cursor);
  if (matched === null && hasLeft) {
    throw new PdfTextGeometryError(`PDF page ${pageNumber} has mixed-direction text whose visual order cannot be resolved exactly.`);
  }
  const toVisual = new Int32Array(text.length);
  order.forEach((logical, visualIndex) => {
    toVisual[logical] = visualIndex;
  });
  const weights = matched ?? equalShares(text.length);
  return { advance: weights.advance, cross: weights.cross, toVisual, rightToLeft: true };
}

interface WordBudget { left: number; pageNumber: number }

function toViewport(viewport: Viewport, x: number, y: number): Point {
  const [vx, vy] = viewport.convertToViewportPoint(x, y);
  return { x: vx, y: vy };
}

function boxOf(points: Point[]): Box {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const point of points) {
    if (point.x < x0) x0 = point.x;
    if (point.y < y0) y0 = point.y;
    if (point.x > x1) x1 = point.x;
    if (point.y > y1) y1 = point.y;
  }
  return { x0, y0, x1, y1 };
}

function toBBox(box: Box): OcrLineBlock['bbox'] {
  return { x: box.x0, y: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0 };
}

/** The item's text-space axes in user space, with its origin and the page viewport. */
interface TextFrame {
  viewport: Viewport;
  e: number;
  f: number;
  /** Unit vector along the baseline. */
  ux: number;
  uy: number;
  /** Unit vector up from the baseline. */
  vx: number;
  vy: number;
}

/** Distances along the item's advance direction. */
interface Span { d0: number; d1: number }
interface WordSpan { start: number; end: number }
interface FontMetrics { ascent: number; descent: number }

function fontMetrics(style: FontStyle | undefined): FontMetrics {
  const ascent = typeof style?.ascent === 'number' && Number.isFinite(style.ascent) ? style.ascent : FALLBACK_ASCENT_EM;
  const descent = typeof style?.descent === 'number' && Number.isFinite(style.descent) ? -style.descent : FALLBACK_DESCENT_EM;
  return { ascent, descent };
}

/** Offset of each unit's start along the item, sharing `length` between the units in proportion to their weights. */
function shareOffsets(placement: Placement, count: number, length: number): Float64Array {
  let total = 0;
  for (let i = 0; i < count; i++) total += placement.advance[i];
  if (!Number.isFinite(total) || total <= 0) {
    // Glyphs with no advance at all: share the item's width equally rather than dropping its text.
    placement.advance.fill(1);
    total = count;
  }
  const offsets = new Float64Array(count + 1);
  for (let i = 0; i < count; i++) offsets[i + 1] = offsets[i] + (placement.advance[i] / total) * length;
  return offsets;
}

/** The words of `text` (runs of non-space units), counted against the page's word budget. */
function wordSpansOf(text: string, budget: WordBudget): WordSpan[] {
  const spans: WordSpan[] = [];
  let start = -1;
  for (let i = 0; i <= text.length; i++) {
    const space = i === text.length || isWordSpace(codeAt(text, i));
    if (!space) {
      if (start === -1) start = i;
      continue;
    }
    if (start === -1) continue;
    if (budget.left-- <= 0) throw new PdfTextGeometryError(`PDF page ${budget.pageNumber} has more than ${PDF_TEXT_MAX_WORDS_PER_PAGE} words.`);
    spans.push({ start, end: i });
    start = -1;
  }
  return spans;
}

interface WordGeometryContext {
  frame: TextFrame;
  vertical: boolean;
  size: number;
  metrics: FontMetrics;
}

/** The corners of one word in the displayed page. */
function wordCorners(span: WordSpan, placement: Placement, offsets: Float64Array, geom: WordGeometryContext): Point[] {
  let d0 = Infinity;
  let d1 = -Infinity;
  let wide = 0;
  for (let k = span.start; k < span.end; k++) {
    const visualIndex = placement.toVisual ? placement.toVisual[k] : k;
    d0 = Math.min(d0, offsets[visualIndex]);
    d1 = Math.max(d1, offsets[visualIndex + 1]);
    wide = Math.max(wide, placement.cross[visualIndex]);
  }
  if (geom.vertical) {
    const cell = wide > 0 ? wide : 1;
    return verticalCorners(geom.frame, { d0, d1 }, (cell * geom.size) / 2);
  }
  return horizontalCorners(geom.frame, { d0, d1 }, { up: geom.metrics.ascent * geom.size, down: geom.metrics.descent * geom.size });
}

/** Splits one item into positioned words, or null when it has none or is invisible (zero scale). */
function splitItem(
  item: TextItem,
  style: FontStyle | undefined,
  viewport: Viewport,
  placement: Placement,
  vertical: boolean,
  budget: WordBudget
): ItemRun | null {
  const [a, b, c, d, e, f] = item.transform;
  const run = Math.hypot(a, b);
  const size = Math.hypot(c, d);
  const length = vertical ? item.height : item.width;
  if (run === 0 || size === 0 || !Number.isFinite(length) || length <= 0) return null;
  const frame: TextFrame = { viewport, e, f, ux: a / run, uy: b / run, vx: c / size, vy: d / size };
  const offsets = shareOffsets(placement, item.str.length, length);
  const spans = wordSpansOf(item.str, budget);
  if (spans.length === 0) return null;

  const metrics = fontMetrics(style);
  const words: OcrWord[] = [];
  const corners: Point[] = [];
  const geom: WordGeometryContext = { frame, vertical, size, metrics };
  for (const span of spans) {
    const spanCorners = wordCorners(span, placement, offsets, geom);
    words.push({ text: item.str.slice(span.start, span.end), bbox: toBBox(boxOf(spanCorners)) });
    corners.push(...spanCorners);
  }
  return itemRun(item, words, boxOf(corners), frame, { vertical, length, size, rtl: placement.rightToLeft });
}

interface RunShape {
  vertical: boolean;
  length: number;
  size: number;
  rtl: boolean;
}

/** The item's run: its words with the box, direction, size and (for horizontal text) baseline in the displayed page. */
function itemRun(item: TextItem, words: OcrWord[], box: Box, frame: TextFrame, shape: RunShape): ItemRun {
  const { viewport, e, f, ux, uy, vx, vy } = frame;
  const first = toViewport(viewport, e, f);
  const last = shape.vertical
    ? toViewport(viewport, e - vx * shape.length, f - vy * shape.length)
    : toViewport(viewport, e + ux * shape.length, f + uy * shape.length);
  const dx = last.x - first.x;
  const dy = last.y - first.y;
  const horizontal = !shape.vertical && dx > 0 && Math.abs(dy) <= HORIZONTAL_SLOPE_TOLERANCE * dx;
  const result: ItemRun = {
    words,
    box,
    horizontal,
    rtl: shape.rtl,
    size: shape.size,
    baselineY: first.y,
    startsWithWord: !isWordSpace(codeAt(item.str, 0)),
    endsWithWord: !isWordSpace(codeAt(item.str, item.str.length - 1)),
  };
  if (!shape.vertical && dx > 0 && Math.abs(dy) <= dx) result.baseline = { x0: first.x, y0: first.y, x1: last.x, y1: last.y };
  return result;
}

/** Corners of a horizontal word: `up` above the baseline and `down` below it, between the distances `span`. */
function horizontalCorners(frame: TextFrame, span: Span, extent: { up: number; down: number }): Point[] {
  const { viewport, e, f, ux, uy, vx, vy } = frame;
  const p0x = e + ux * span.d0;
  const p0y = f + uy * span.d0;
  const p1x = e + ux * span.d1;
  const p1y = f + uy * span.d1;
  return [
    toViewport(viewport, p0x + vx * extent.up, p0y + vy * extent.up),
    toViewport(viewport, p1x + vx * extent.up, p1y + vy * extent.up),
    toViewport(viewport, p1x - vx * extent.down, p1y - vy * extent.down),
    toViewport(viewport, p0x - vx * extent.down, p0y - vy * extent.down),
  ];
}

/** Vertical text runs down from the origin: the cell of a word is `half` either side of the path. */
function verticalCorners(frame: TextFrame, span: Span, half: number): Point[] {
  const { viewport, e, f, ux, uy, vx, vy } = frame;
  const p0x = e - vx * span.d0;
  const p0y = f - vy * span.d0;
  const p1x = e - vx * span.d1;
  const p1y = f - vy * span.d1;
  return [
    toViewport(viewport, p0x + ux * half, p0y + uy * half),
    toViewport(viewport, p0x - ux * half, p0y - uy * half),
    toViewport(viewport, p1x - ux * half, p1y - uy * half),
    toViewport(viewport, p1x + ux * half, p1y + uy * half),
  ];
}

// ---------------------------------------------------------------------------------------------
// Layout: rows, lines, paragraphs, blocks
// ---------------------------------------------------------------------------------------------

/** A word, or a whole right-to-left run, placed on a row. */
interface Unit {
  words: OcrWord[];
  box: Box;
  run: ItemRun;
  rtl: boolean;
  /** The unit starts (ends) a run at a word edge, so it may be joined to the run before (after) it. */
  joinsBefore: boolean;
  joinsAfter: boolean;
}

interface TextLine {
  words: OcrWord[];
  box: Box;
  baseline: OcrBaseline | undefined;
  size: number;
  baselineY: number;
  row: number;
  /** Left edge, to order lines of one row. */
  left: number;
}

function wordBox(word: OcrWord): Box {
  return { x0: word.bbox.x, y0: word.bbox.y, x1: word.bbox.x + word.bbox.width, y1: word.bbox.y + word.bbox.height };
}

function mergeBoxes(a: Box, b: Box): Box {
  return { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
}

function unitsOf(run: ItemRun): Unit[] {
  if (run.rtl) {
    return [{ words: run.words, box: run.box, run, rtl: true, joinsBefore: false, joinsAfter: false }];
  }
  return run.words.map((word, index) => ({
    words: [word],
    box: wordBox(word),
    run,
    rtl: false,
    joinsBefore: index === 0 && run.startsWithWord === true,
    joinsAfter: index === run.words.length - 1 && run.endsWithWord === true,
  }));
}

function canJoin(left: Unit, right: Unit): boolean {
  if (left.rtl || right.rtl || !left.joinsAfter || !right.joinsBefore) return false;
  const size = Math.max(left.run.size, right.run.size);
  const ratio = Math.max(left.run.size, right.run.size) / Math.min(left.run.size, right.run.size);
  return (
    right.box.x0 - left.box.x1 <= WORD_JOIN_GAP_EM * size &&
    ratio <= WORD_JOIN_SIZE_RATIO &&
    Math.abs(left.run.baselineY - right.run.baselineY) <= WORD_JOIN_BASELINE_EM * size
  );
}

function joinTouching(units: Unit[]): Unit[] {
  const joined: Unit[] = [];
  for (const unit of units) {
    const previous = joined.at(-1);
    if (previous && canJoin(previous, unit)) {
      const word: OcrWord = {
        text: previous.words[0].text + unit.words[0].text,
        bbox: toBBox(mergeBoxes(previous.box, unit.box)),
      };
      joined[joined.length - 1] = {
        words: [word],
        box: mergeBoxes(previous.box, unit.box),
        run: previous.run.size >= unit.run.size ? previous.run : unit.run,
        rtl: false,
        joinsBefore: previous.joinsBefore,
        joinsAfter: unit.joinsAfter,
      };
    } else {
      joined.push(unit);
    }
  }
  return joined;
}

/** Counts the comparisons and look-back steps grouping makes, so a test can bound the work without timing it. */
export interface LayoutWork {
  steps: number;
}

function tick(work: LayoutWork | undefined): void {
  if (work) work.steps++;
}

function median(values: number[], work?: LayoutWork): number {
  const sorted = values.slice().sort((p, q) => {
    tick(work);
    return p - q;
  });
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

function baselineAt(baseline: OcrBaseline, x: number): number {
  const slope = (baseline.y1 - baseline.y0) / (baseline.x1 - baseline.x0);
  return baseline.y0 + slope * (x - baseline.x0);
}

/** How many letters of the units' words are right-to-left and how many are other letters. */
function countLetters(units: Unit[]): { rightToLeft: number; leftToRight: number } {
  let rightToLeft = 0, leftToRight = 0;
  for (const unit of units) {
    for (const { text } of unit.words) {
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code <= 0x7f) {
          if ((code | 32) >= 0x61 && (code | 32) <= 0x7a) leftToRight++;
        } else {
          const ch = code >= 0xd800 && code <= 0xdbff ? text.slice(i, ++i + 1) : text[i];
          if (RIGHT_TO_LEFT_LETTER.test(ch)) rightToLeft++;
          else if (ANY_LETTER.test(ch)) leftToRight++;
        }
      }
    }
  }
  return { rightToLeft, leftToRight };
}

function lineFromUnits(units: Unit[], row: number): TextLine {
  let main = units[0].run;
  let box = units[0].box;
  for (const unit of units) {
    if (unit.run.size > main.size) main = unit.run;
    box = mergeBoxes(box, unit.box);
  }
  // Reading order follows the direction most of the line's letters have.
  const letters = countLetters(units);
  const ordered = letters.rightToLeft > letters.leftToRight && letters.rightToLeft > 0 ? units.slice().reverse() : units;
  const words = ordered.flatMap((unit) => unit.words);
  let baseline: OcrBaseline | undefined;
  if (main.baseline) {
    baseline = { x0: box.x0, y0: baselineAt(main.baseline, box.x0), x1: box.x1, y1: baselineAt(main.baseline, box.x1) };
  }
  return { words, box, baseline, size: main.size, baselineY: main.baselineY, row, left: box.x0 };
}

/** Rows of horizontal runs: runs whose vertical extents overlap by at least half the smaller height. */
function clusterRows(runs: ItemRun[], work?: LayoutWork): ItemRun[][] {
  const sorted = runs.slice().sort((p, q) => {
    tick(work);
    return p.box.y0 - q.box.y0 || p.box.x0 - q.box.x0;
  });
  const rows: ItemRun[][] = [];
  let current: ItemRun[] = [];
  let top = 0;
  let bottom = 0;
  for (const run of sorted) {
    if (current.length > 0) {
      const overlap = Math.min(bottom, run.box.y1) - Math.max(top, run.box.y0);
      const smaller = Math.min(bottom - top, run.box.y1 - run.box.y0);
      if (overlap >= ROW_OVERLAP_FRACTION * smaller) {
        current.push(run);
        top = Math.min(top, run.box.y0);
        bottom = Math.max(bottom, run.box.y1);
        continue;
      }
      rows.push(current);
    }
    current = [run];
    top = run.box.y0;
    bottom = run.box.y1;
  }
  if (current.length > 0) rows.push(current);
  return rows;
}

/** Splits one row into lines at gaps that are wide compared with the row's own word gaps. */
function rowToLines(row: ItemRun[], rowIndex: number, work?: LayoutWork): TextLine[] {
  const ordered = row.slice().sort((p, q) => {
    tick(work);
    return p.box.x0 - q.box.x0;
  });
  const units = joinTouching(ordered.flatMap(unitsOf));
  if (units.length === 0) return [];
  let largest = 0;
  for (const unit of units) largest = Math.max(largest, unit.run.size);
  const gaps: number[] = [];
  for (let i = 1; i < units.length; i++) gaps.push(Math.max(0, units[i].box.x0 - units[i - 1].box.x1));
  const typical = gaps.length > 0 ? median(gaps, work) : 0;
  const threshold = Math.min(
    COLUMN_GAP_ALWAYS_EM * largest,
    Math.max(COLUMN_GAP_MEDIAN_FACTOR * typical, COLUMN_GAP_MIN_EM * largest)
  );
  const lines: TextLine[] = [];
  let segment: Unit[] = [units[0]];
  for (let i = 1; i < units.length; i++) {
    if (gaps[i - 1] > threshold) {
      lines.push(lineFromUnits(segment, rowIndex));
      segment = [];
    }
    segment.push(units[i]);
  }
  lines.push(lineFromUnits(segment, rowIndex));
  return lines;
}

interface BlockState {
  group: OcrLayoutGroup;
  paragraphs: ParagraphState[];
}

interface ParagraphState {
  group: OcrLayoutGroup;
  block: BlockState;
  box: Box;
  baselineY: number;
  lines: TextLine[];
}

function horizontalOverlap(a: Box, b: Box): boolean {
  return Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > 0;
}

function lineBlockOf(line: TextLine, block: OcrLayoutGroup, paragraph: OcrLayoutGroup): OcrLineBlock {
  const lineBlock: OcrLineBlock = {
    text: line.words.map((word) => word.text).join(' '),
    bbox: toBBox(line.box),
    words: line.words,
    block,
    paragraph,
  };
  if (line.baseline) lineBlock.baseline = line.baseline;
  return lineBlock;
}

/**
 * Lines, paragraphs and blocks of a page from its item runs, in reading order (block, paragraph, line).
 * Runs that are not horizontal, such as rotated or vertical text, each form a line, paragraph and block
 * of their own after the horizontal text.
 */
export function layoutItemRuns(runs: ItemRun[], work?: LayoutWork): OcrLineBlock[] {
  const horizontal: ItemRun[] = [];
  const standalone: ItemRun[] = [];
  for (const run of runs) (run.horizontal ? horizontal : standalone).push(run);

  const blocks: BlockState[] = [];
  const paragraphs: ParagraphState[] = [];
  let rowStart = 0;
  clusterRows(horizontal, work).forEach((row, rowIndex) => {
    rowStart = paragraphs.length;
    const lines = rowToLines(row, rowIndex, work).sort((p, q) => {
      tick(work);
      return p.left - q.left;
    });
    for (const line of lines) {
      let parent: ParagraphState | undefined;
      // Only paragraphs from earlier rows can be continued, and only the newest few are searched.
      const oldest = Math.max(0, rowStart - PARAGRAPH_CANDIDATE_LIMIT);
      for (let i = rowStart - 1; i >= oldest; i--) {
        tick(work);
        const candidate = paragraphs[i];
        const step = line.baselineY - candidate.baselineY;
        if (step > SAME_ROW_EM * line.size && step <= BLOCK_GAP_EM * line.size && horizontalOverlap(candidate.box, line.box)) {
          parent = candidate;
          break;
        }
      }
      if (parent && line.baselineY - parent.baselineY <= PARAGRAPH_GAP_EM * line.size) {
        parent.box = mergeBoxes(parent.box, line.box);
        parent.baselineY = line.baselineY;
        parent.lines.push(line);
        continue;
      }
      let block: BlockState;
      if (parent) {
        block = parent.block;
      } else {
        block = { group: {}, paragraphs: [] };
        blocks.push(block);
      }
      const paragraph: ParagraphState = { group: {}, block, box: { ...line.box }, baselineY: line.baselineY, lines: [line] };
      block.paragraphs.push(paragraph);
      paragraphs.push(paragraph);
    }
  });

  const result: OcrLineBlock[] = [];
  for (const block of blocks) {
    for (const paragraph of block.paragraphs) {
      for (const line of paragraph.lines) result.push(lineBlockOf(line, block.group, paragraph.group));
    }
  }
  for (const run of standalone) {
    const line = lineFromUnits(unitsOf(run), 0);
    result.push(lineBlockOf(line, {}, {}));
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------------------------

interface PageContent {
  items: unknown[];
  styles: Record<string, FontStyle>;
}

interface PdfJsPage {
  view: number[];
  getViewport(options: { scale: number }): Viewport;
  getTextContent(options?: { includeMarkedContent?: boolean }): Promise<PageContent>;
  commonObjs: { has(id: string): boolean; get(id: string): unknown };
  getOperatorList(): Promise<OperatorList>;
  getAnnotations(options: { intent: string }): Promise<Array<{ subtype?: unknown }>>;
  objs: { has(id: string): boolean; get(id: string): unknown };
  /** Drops what pdf.js keeps for the page (its operator lists and `objs`); the document's `commonObjs` stay. */
  cleanup(): boolean;
}

interface RawPdfJsPage extends Omit<PdfJsPage, 'getViewport'> {
  getViewport(options: { scale: number }): RawPdfJsViewport;
}

/** The page with its operator list read at most once, by whichever reader asks first; `operatorListRead` gives it afterwards, or null. */
function readOnce(page: RawPdfJsPage): PdfJsPage & { operatorListRead(): Promise<OperatorList> | null } {
  let list: Promise<OperatorList> | null = null;
  return {
    view: page.view, commonObjs: page.commonObjs, objs: page.objs,
    getViewport: (options) => {
      const vp = page.getViewport(options);
      return {
        width: vp.width,
        height: vp.height,
        convertToViewportPoint: (x: number, y: number): [number, number] => {
          const [vx, vy] = vp.convertToViewportPoint(x, y);
          return [vx, vy];
        },
      };
    },
    getTextContent: (options) => page.getTextContent(options),
    getAnnotations: (options) => page.getAnnotations(options),
    getOperatorList: () => (list ??= page.getOperatorList()),
    cleanup: () => page.cleanup(),
    operatorListRead: () => list,
  };
}

interface PdfJsDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<RawPdfJsPage>;
}

interface PdfJsLoadingTask {
  promise: Promise<PdfJsDocument>;
  destroy(): Promise<void>;
}

interface PdfJs {
  OPS: Record<string, number>;
  normalizeUnicode(text: string): string;
  getDocument(options: Record<string, unknown>): PdfJsLoadingTask;
}

let warnedNoGlyphs = false;
let cachedPdfJs: PdfJs | undefined;

async function loadPdfJs(): Promise<PdfJs> {
  if (cachedPdfJs === undefined) {
    const mod: PdfJs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    cachedPdfJs = mod;
  }
  return cachedPdfJs;
}

/** Refuses a page with more items, or more text, than the limits allow, before any glyph or per-character data is built. */
function checkPageLimits(content: PageContent, pageNumber: number): void {
  if (content.items.length > PDF_TEXT_MAX_ITEMS_PER_PAGE) {
    throw new PdfTextGeometryError(`PDF page ${pageNumber} has more than ${PDF_TEXT_MAX_ITEMS_PER_PAGE} text items.`);
  }
  let characters = 0;
  for (const item of content.items) {
    if (isTextItem(item)) characters += item.str.length;
    if (characters > PDF_TEXT_MAX_CHARS_PER_PAGE) {
      throw new PdfTextGeometryError(`PDF page ${pageNumber} has more than ${PDF_TEXT_MAX_CHARS_PER_PAGE} characters of text.`);
    }
  }
}

/** Item runs of a page: every item consumes its glyphs, even when it is only white space, so the stream stays in step. */
function runsOfPage(content: PageContent, cursor: Cursor, viewport: Viewport, pageNumber: number): ItemRun[] {
  const budget: WordBudget = { left: PDF_TEXT_MAX_WORDS_PER_PAGE, pageNumber };
  const runs: ItemRun[] = [];
  for (const candidate of content.items) {
    if (!isTextItem(candidate) || candidate.str.length === 0) continue;
    if (candidate.str.length > PDF_TEXT_MAX_ITEM_CHARS) {
      throw new PdfTextGeometryError(`PDF page ${pageNumber} has a text item longer than ${PDF_TEXT_MAX_ITEM_CHARS} characters.`);
    }
    const style = content.styles[candidate.fontName];
    const vertical = style?.vertical === true || candidate.dir === 'ttb';
    const placement = placeItem(candidate, cursor, vertical, pageNumber);
    if (candidate.str.trim() === '') continue;
    const run = splitItem(candidate, style, viewport, placement, vertical, budget);
    if (run) runs.push(run);
  }
  return runs;
}

/** Geometry of one page from its text content (already read) and, when affordable, its operator list. */
async function readPage(pdfjs: PdfJs, page: PdfJsPage, content: PageContent, pageNumber: number): Promise<OcrResult> {
  const viewport = page.getViewport({ scale: 1 });
  checkPageLimits(content, pageNumber);
  const wantAdvances = content.items.length <= PDF_TEXT_OPERATOR_LIST_MAX_ITEMS;
  const glyphs = wantAdvances ? collectGlyphs(await page.getOperatorList(), pdfjs.OPS) : [];
  const hasText = content.items.some((item) => isTextItem(item) && item.str.trim() !== '');
  if (wantAdvances && hasText && glyphs.length === 0 && !warnedNoGlyphs) {
    warnedNoGlyphs = true;
    log.warn('[pdf-text] pdfjs returned no glyph advances for a page with text; word boxes use equal shares per character');
  }
  const runs = runsOfPage(content, { glyphs, next: 0, failures: 0, steps: 0 }, viewport, pageNumber);
  if (runs.length === 0 && hasText) {
    throw new PdfTextGeometryError(`PDF page ${pageNumber} has text but no usable word geometry.`);
  }

  const lineBlocks = layoutItemRuns(runs);
  const lines = lineBlocks.map((block) => block.text);
  let wordCount = 0;
  for (const block of lineBlocks) wordCount += block.words.length;
  return {
    text: lines.join('\n'),
    // The page's own text layer is exact, but nothing measured how well it was read, so it has no confidence.
    confidence: null,
    source: 'text-layer',
    wordCount,
    lines,
    lineBlocks,
    imageWidth: viewport.width,
    imageHeight: viewport.height,
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Text-layer density of one page: its characters and words without white space, against the threshold. */
/** Non-space characters of a page's text layer: the measure the density threshold is compared with. */
function textLayerCharCount(pageText: string): number {
  return pageText.replace(/\s+/g, '').length;
}

function densityAnalysis(page: PdfJsPage, pageNumber: number, pageText: string, densityThreshold: number): PdfPageAnalysis {
  const view = page.view;
  // A page that reports no box has no size to give; none is assumed.
  if (!view) throw new PdfTextGeometryError(`PDF page ${pageNumber} reports no page box.`);
  const charCount = textLayerCharCount(pageText);
  return {
    pageNumber,
    width: Math.abs(view[2] - view[0]),
    height: Math.abs(view[3] - view[1]),
    charCount,
    wordCount: pageText.split(/\s+/).filter(Boolean).length,
    hasTextLayer: charCount >= densityThreshold,
    text: pageText,
  };
}

/** Whether a page is read at all: for the density analysis, because it was asked for, or because geometry is wanted for every page. */
function needsPage(job: PagedJob, explicit: Set<number> | null, pageNumber: number): boolean {
  if (job.only?.has(pageNumber) === false) return false;
  return (
    job.densityThreshold !== undefined ||
    explicit?.has(pageNumber) === true ||
    job.geometry === 'text-pages' ||
    wantsContent(job, pageNumber)
  );
}

/** Whether the job asks for the positioned content of the page. */
function wantsContent(job: PdfTextJob, pageNumber: number): boolean {
  if (job.content === undefined || job.content === false) return false;
  return job.content === true || job.content.includes(pageNumber);
}

/**
 * Whether a page that was read gets word geometry. With a density threshold, `text-pages` means the
 * pages that keep their own text layer: a sparser page is recognized instead, so its text layer is
 * neither needed nor allowed to fail the document.
 */
function wantsGeometry(job: PdfTextJob, explicit: Set<number> | null, pageNumber: number, pageText: string): boolean {
  if (explicit?.has(pageNumber) === true) return true;
  if (job.geometry !== 'text-pages' || pageText === '') return false;
  if (job.densityThreshold === undefined) return true;
  return textLayerCharCount(pageText) >= job.densityThreshold;
}

/** The text of a page's items, in item order, as the density analysis and the word geometry read it. */
function textOfItems(items: unknown[]): string {
  return items
    .map((item) => (item as { str?: string }).str || '')
    .join(' ')
    .trim();
}

/**
 * Reads the pages one after another: each page's text content and operator list are large, and their memory is released before the next.
 * pdf.js keeps the pixels it decoded for a page in `page.objs`, typed arrays outside the V8 heap and so outside the thread's heap limit,
 * until `page.cleanup()` clears them (src/display/api.js, PDFPageProxy.#tryCleanup), as its viewer does when a page leaves the screen. A
 * picture a later page shares is decoded again into the document's `commonObjs`, which cleanup leaves alone together with the fonts.
 */
interface ReadPagesContext {
  pdfjs: PdfJs;
  doc: PdfJsDocument;
  job: PagedJob;
  explicit: Set<number> | null;
  result: PdfTextJobResult;
  fonts: FontTable;
  images: ImageExtractor | null;
}

async function readPages(ctx: ReadPagesContext): Promise<void> {
  const { pdfjs, doc, job, explicit, result, fonts, images } = ctx;
  let documentItems = 0;
  let documentChars = 0;
  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
    if (!needsPage(job, explicit, pageNumber)) continue;
    const page = readOnce(await doc.getPage(pageNumber)); // NOSONAR S9382 sequential: one page in memory at a time
    const content = await page.getTextContent({ includeMarkedContent: false }); // NOSONAR S9382 sequential
    const readOperators = content.items.length <= PDF_TEXT_OPERATOR_LIST_MAX_ITEMS;
    const contentWanted = wantsContent(job, pageNumber);
    // The text of annotation appearances follows the page's own items; a page too busy for its operator list loses it.
    // A job for the content reads the operator list anyway; the others only read it for a page with annotations.
    if (readOperators) await appendAnnotationText(pdfjs, page, content, { operatorListIsRead: contentWanted }); // NOSONAR S9382 sequential
    if (contentWanted) {
      // Reading the content also replaces the glyphs of `content.items` that have no text, so the page text below is clean.
      const reading = { readOperators, imageExtractor: images, unmappedMark: job.unmappedGlyphText ?? '', colour: job.colour === true };
      result.content.push(await readPageContent(pdfjs.OPS, page, content, pageNumber, fonts, reading)); // NOSONAR S9382 sequential
    }
    const pageText = textOfItems(content.items);
    if (contentWanted) {
      documentItems += content.items.length;
      documentChars += pageText.length;
      if (documentItems > PDF_TEXT_MAX_ITEMS_PER_DOCUMENT || documentChars > PDF_TEXT_MAX_CHARS_PER_DOCUMENT) {
        throw pdfTextFailure(
          'limit',
          `PDF text content passes the document limit of ${PDF_TEXT_MAX_ITEMS_PER_DOCUMENT} text items or ${PDF_TEXT_MAX_CHARS_PER_DOCUMENT} characters.`
        );
      }
    }
    if (job.densityThreshold !== undefined) result.analyses.push(densityAnalysis(page, pageNumber, pageText, job.densityThreshold));
    if (wantsGeometry(job, explicit, pageNumber, pageText)) {
      result.geometry.set(pageNumber, await readPage(pdfjs, page, content, pageNumber)); // NOSONAR S9382 sequential
    }
    const list = page.operatorListRead();
    if (list !== null) await awaitOperatorListDependencies(page, await list, pdfjs.OPS.dependency); // NOSONAR S9382 sequential
    page.cleanup();
  }
}

/**
 * Reads a PDF in this thread: per-page text-layer density (when `densityThreshold` is set) and word
 * geometry for the requested pages, reading each page's text content once.
 * @throws PdfTextGeometryError when the document cannot be read, a page does not exist, or a page
 * exceeds the item, word or length limits.
 */
export async function analyzePdfPagesInProcess(pdfBuffer: Buffer | Uint8Array, job: PdfTextJob): Promise<PdfTextJobResult> {
  const result: PdfTextJobResult = { analyses: [], geometry: new Map(), content: [], fonts: [] };
  const explicit = Array.isArray(job.geometry) ? new Set<number>(job.geometry) : null;
  const contentWanted = job.content !== undefined && job.content !== false && !(Array.isArray(job.content) && job.content.length === 0);
  if (job.densityThreshold === undefined && !contentWanted && (explicit?.size === 0 || job.geometry === 'none')) return result;
  const fonts = new FontTable();
  let task: PdfJsLoadingTask | undefined;
  try {
    const bytes = Buffer.from(pdfBuffer.buffer, pdfBuffer.byteOffset, pdfBuffer.byteLength);
    const readable = pdfjsReadableBytes(bytes, { content: contentWanted, pictures: job.images === true });
    await installAdobeCmyk();
    const pdfjs = await loadPdfJs();
    // Reuse a freshly built incremental-update buffer directly when it owns its entire ArrayBuffer; otherwise copy for pdf.js.
    const pdfjsData =
      readable !== bytes && readable.byteOffset === 0 && readable.byteLength === readable.buffer.byteLength
        ? new Uint8Array(readable.buffer, 0, readable.byteLength)
        : new Uint8Array(readable);
    task = pdfjs.getDocument({
      data: pdfjsData,
      useSystemFonts: true,
      disableFontFace: true,
      // The fonts keep their encoding and ToUnicode data, so a glyph pdfjs cannot map can be read from its glyph name.
      fontExtraProperties: true,
      isEvalSupported: false,
      maxImageSize: job.images === true ? PDF_TEXT_MAX_IMAGE_PIXELS : PDF_TEXT_NO_IMAGE_PIXELS,
      standardFontDataUrl: pdfjsDataUrl('standard_fonts'),
      // The predefined CMaps: the codes of a CJK font and the Unicode values of a registered character collection.
      cMapUrl: pdfjsDataUrl('cmaps'),
      cMapPacked: true,
      ...cappedDecoderOptions(pdfjsDataUrl('wasm')),
      verbosity: 0,
    });
    const doc = await task.promise;
    const paged = pagedJob(job, doc.numPages);
    const readsEveryPage = job.densityThreshold !== undefined || job.geometry === 'text-pages';
    const limit = contentWanted || readsEveryPage ? pageLimitMessage(paged, doc.numPages) : null;
    if (limit !== null) throw pdfTextFailure('limit', limit);
    requirePages(explicit, doc.numPages);
    await readPages({
      pdfjs,
      doc,
      job: paged,
      explicit,
      result,
      fonts,
      images: job.images === true ? new ImageExtractor(bytes) : null,
    });
    result.fonts = fonts.fonts;
    return result;
  } catch (err) {
    if (err instanceof ConversionFailedError) throw err;
    if ((err as { name?: unknown } | null)?.name === 'PasswordException') {
      throw pdfTextFailure('encrypted', 'PDF is encrypted and needs a password, so its text cannot be read.');
    }
    throw new PdfTextGeometryError(`PDF text geometry could not be read: ${messageOf(err)}`);
  } finally {
    await task?.destroy().catch(() => undefined);
  }
}

/**
 * Runs a job on a worker thread with a wall-clock deadline.
 * @throws PdfPasswordRequiredError (422) when the document is encrypted and its open password is not the empty one.
 * @throws EngineUnavailableError when no thread can be run (see pdf-text-host.ts), or the document is encrypted and qpdf is not installed.
 * The thread stops when `signal` aborts (the caller's job was cancelled), and the job fails with the signal's reason.
 */
export async function runPdfTextJob(pdfBuffer: Buffer, job: PdfTextJob, signal?: AbortSignal): Promise<PdfTextJobResult> {
  // An encrypted document is decrypted here, with the empty password pdfjs would have tried, so that the thread reads the bytes its
  // stream guard checked (the guard cannot read ciphertext and refuses it). A caller that holds a password opens the document with
  // it first (`openPdfForReading`), as every converter does. Loaded here and not at the top: the thread loads this module too.
  const { openPdfForReading } = await import('./pdf-access');
  return runPdfTextJobInThread(await openPdfForReading(pdfBuffer, undefined, signal), job, signal);
}

/** Word geometry for the requested pages, as one OcrResult per page; a page without text yields an empty result. */
export async function extractPdfTextLayerPages(pdfBuffer: Buffer, pageNumbers: ReadonlySet<number>): Promise<Map<number, OcrResult>> {
  if (pageNumbers.size === 0) return new Map();
  return (await runPdfTextJob(pdfBuffer, { geometry: [...pageNumbers].sort((p, q) => p - q) })).geometry;
}

/** Per-page density analyses plus word geometry for every page that has text, in one pass over the document. */
export function analyzePdfPagesWithGeometry(pdfBuffer: Buffer, densityThreshold: number): Promise<PdfTextJobResult> {
  return runPdfTextJob(pdfBuffer, { densityThreshold, geometry: 'text-pages' });
}
