import type { PdfContentItem, PdfContentRule } from '../pdf-text-types';
import { splitAtLines } from './cell-runs';
import { mergeSegments } from './columns';
import { LayoutBudget, PDF_LAYOUT_MAX_GRID_LINES, PDF_LAYOUT_MAX_TABLE_CELLS } from './limits';
import { paragraphsOfFlow } from './paragraphs';
import { ASCENT_EM, buildRows, DESCENT_EM, lineFromItems, splitSegments } from './lines';
import { isLowercase, firstChar } from './text-chars';
import { parseListMarker } from './lists';
import type { Box, DetectedTable, FontList, LayoutLine, Paragraph, Row, StyledRun, TableCell } from './types';

/**
 * Tables, two ways.
 *
 * Lattice tables come from ruling lines (path operators of the page, ISO 32000-2 section 8.5): axis-aligned lines are merged,
 * grouped into connected grids, and the grid's cells are the rectangles the lines enclose; a cell whose shared edge has no
 * line is merged with its neighbour (colSpan, rowSpan).
 *
 * Stream tables come from aligned text without lines: consecutive rows with several segments whose gaps line up in
 * the same channels form columns. Prose in columns has the same shape, so a table needs short cells that do not flow
 * into each other.
 */

/** Rule coordinates within this many points are one line, and segments this close touch. */
const LINE_TOLERANCE = 1.5;
/** Most rules per axis a page may have for the grid search (the search compares every horizontal with every vertical rule). */
const MAX_RULES_PER_AXIS = 2_000;
/** A lattice needs two columns (three vertical lines) and one row (two horizontal lines); a table split over pages may leave one row. */
const MIN_GRID_COLUMN_LINES = 3;
const MIN_GRID_ROW_LINES = 2;
/** Share of a cell edge a line must cover for the edge to exist. */
const EDGE_COVERAGE = 0.9;
/** Points a run may stand out of the grid at a side and still belong to it. */
const GRID_SIDE_SLACK_PT = 3;
/** Where in a text run the point that places it in a cell is taken, as a share of its em above the baseline. */
const ANCHOR_RISE_EM = 0.3;

/** Labels a cell must hold, paths of the page that must lie in it, and the share of its area its text may cover, for it to hold a figure: a map, whose labels are the page's text. */
const FIGURE_MIN_LABELS = 12;
const FIGURE_MIN_PATHS = 100;
const FIGURE_MAX_TEXT_SHARE = 0.2;

const MIN_STREAM_ROWS = 3;
/** Cells of a stream table are separated by gaps wider than this many em, finer than the gap that splits columns of text. */
const CELL_GAP_EM = 0.55;
/** A segment longer than this many characters is prose, not a cell. */
const MAX_CELL_CHARS = 80;
const MEDIAN_CELL_CHARS = 45;
/** Share of the rows that must have a gap in a channel for it to separate columns of a stream table. */
const CHANNEL_SUPPORT = 0.6;
const MIN_CHANNEL_POINTS = 6;
const MIN_FILLED_CELLS_PER_ROW = 1.6;
/** Share of cells that continue the cell above them, above which the columns are flowing prose. */
const FLOW_SHARE = 0.2;
/** A cell this long can be the first half of a sentence that goes on below. */
const LONG_CELL_CHARS = 25;
const SENTENCE_END = /[.!?:;\u3002\uff01\uff1f]$/u;
/** Rows further apart than this many em are not one table. */
const MAX_ROW_STEP_EM = 4.5;
/** A single-segment row this close below a table row continues one of its cells. */
const CONTINUATION_STEP_EM = 1.7;
/** Rows whose baselines stand closer than this share of the room two lines of text need (the descent of the one above and the ascent of the one below) overlap as lines: the parts of a stacked equation, not rows of a table. */
const STACKED_STEP_SHARE = 0.85;
/** Share of the steps between rows that are stacked, above which the rows are the parts of equations. */
const STACKED_SHARE = 0.5;

interface Segment {
  /** Position along the axis of the line (y for horizontal, x for vertical). */
  at: number;
  from: number;
  to: number;
}

function clusterByPosition(rules: Segment[]): Segment[] {
  const sorted = [...rules].sort((a, b) => a.at - b.at || a.from - b.from);
  const merged: Segment[] = [];
  let bucket: Segment[] = [];
  const flushBucket = (): void => {
    if (bucket.length === 0) return;
    const at = bucket.reduce((sum, segment) => sum + segment.at, 0) / bucket.length;
    const byStart = [...bucket].sort((a, b) => a.from - b.from);
    let current = { at, from: byStart[0].from, to: byStart[0].to };
    for (const segment of byStart.slice(1)) {
      if (segment.from <= current.to + 2 * LINE_TOLERANCE) {
        current.to = Math.max(current.to, segment.to);
      } else {
        merged.push(current);
        current = { at, from: segment.from, to: segment.to };
      }
    }
    merged.push(current);
    bucket = [];
  };
  for (const segment of sorted) {
    if (bucket.length > 0 && segment.at - bucket[bucket.length - 1].at > LINE_TOLERANCE) flushBucket();
    bucket.push(segment);
  }
  flushBucket();
  return merged;
}

/** Disjoint-set forest over indices. */
class Components {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }

  find(index: number): number {
    let root = index;
    while (this.parent[root] !== root) root = this.parent[root];
    let at = index;
    while (this.parent[at] !== root) {
      const next = this.parent[at];
      this.parent[at] = root;
      at = next;
    }
    return root;
  }

  join(a: number, b: number): void {
    this.parent[this.find(a)] = this.find(b);
  }
}

function uniqueSorted(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const result: number[] = [];
  for (const value of sorted) {
    if (result.length === 0 || value - result[result.length - 1] > LINE_TOLERANCE) result.push(value);
  }
  return result;
}

interface Grid {
  xs: number[];
  ys: number[];
  /** Sorted, disjoint `[start, end]` pairs per `ys[r]` for horizontal lines within `2 * LINE_TOLERANCE`. */
  horizontalSpans: Float64Array[];
  /** Sorted, disjoint `[start, end]` pairs per `xs[c]` for vertical lines within `2 * LINE_TOLERANCE`. */
  verticalSpans: Float64Array[];
}

const EMPTY_SPANS = new Float64Array(0);

function lowerBoundAt(sortedLines: readonly Segment[], target: number): number {
  let lo = 0;
  let hi = sortedLines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedLines[mid].at < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBoundAt(sortedLines: readonly Segment[], target: number): number {
  let lo = 0;
  let hi = sortedLines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedLines[mid].at <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function mergeSpansAt(sortedLines: readonly Segment[], at: number, budget: LayoutBudget): Float64Array {
  const tol = LINE_TOLERANCE * 2;
  const start = lowerBoundAt(sortedLines, at - tol);
  const near: Segment[] = [];
  let scanned = 0;
  for (let i = start; i < sortedLines.length; i++) {
    const line = sortedLines[i];
    if (line.at > at + tol) break;
    scanned++;
    if (line.to > line.from) near.push(line);
  }
  budget.tick(Math.max(1, scanned));
  if (near.length === 0) return EMPTY_SPANS;
  near.sort((a, b) => a.from - b.from);
  const pairs: number[] = [];
  let curFrom = near[0].from;
  let curTo = near[0].to;
  for (let i = 1; i < near.length; i++) {
    const seg = near[i];
    if (seg.from <= curTo) {
      if (seg.to > curTo) curTo = seg.to;
    } else {
      pairs.push(curFrom, curTo);
      curFrom = seg.from;
      curTo = seg.to;
    }
  }
  pairs.push(curFrom, curTo);
  return Float64Array.from(pairs);
}

/** Whether pre-merged intervals at a grid coordinate cover `[from, to]` by at least `EDGE_COVERAGE`. */
function coversIntervals(intervals: Float64Array, from: number, to: number, budget: LayoutBudget): boolean {
  budget.tick();
  const pairCount = intervals.length >>> 1;
  if (pairCount === 0) return false;
  let low = 0;
  let high = pairCount;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (intervals[(mid << 1) + 1] <= from) low = mid + 1;
    else high = mid;
  }
  let covered = 0;
  for (let k = low; k < pairCount; k++) {
    const a = intervals[k << 1];
    if (a >= to) break;
    const b = intervals[(k << 1) + 1];
    covered += (b < to ? b : to) - (a > from ? a : from);
  }
  return covered >= EDGE_COVERAGE * (to - from);
}

interface GridCell {
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
}

/**
 * Merged cells of a grid: a cell extends over every edge no line covers. A cell is a rectangle of the lines, so with `closedSides` it
 * also stops growing down at a row where its left or right side is not drawn: a box whose sides stop at its bottom edge does not close
 * the cell beside it for the rows below, which belong to the wider cell the next row starts.
 */
function gridCells(grid: Grid, budget: LayoutBudget, closedSides = false): GridCell[] {
  const rows = grid.ys.length - 1;
  const cols = grid.xs.length - 1;
  const taken = Array.from({ length: rows }, () => new Array<boolean>(cols).fill(false));
  const cells: GridCell[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (taken[r][c]) continue;
      let colSpan = 1;
      while (
        c + colSpan < cols &&
        !taken[r][c + colSpan] &&
        !coversIntervals(grid.verticalSpans[c + colSpan], grid.ys[r], grid.ys[r + 1], budget)
      ) {
        colSpan++;
      }
      let rowSpan = 1;
      while (r + rowSpan < rows) {
        let open = true;
        const rowSpans = grid.horizontalSpans[r + rowSpan];
        for (let k = c; k < c + colSpan && open; k++) {
          if (taken[r + rowSpan][k] || coversIntervals(rowSpans, grid.xs[k], grid.xs[k + 1], budget)) open = false;
        }
        if (open && closedSides) open = sidesDrawn(grid, c, c + colSpan, r + rowSpan, budget);
        if (!open) break;
        rowSpan++;
      }
      for (let i = r; i < r + rowSpan; i++) for (let j = c; j < c + colSpan; j++) taken[i][j] = true;
      cells.push({ row: r, col: c, rowSpan, colSpan });
    }
  }
  return cells;
}

/** Whether the vertical lines at columns `left` and `right` are both drawn along row `r`. */
function sidesDrawn(grid: Grid, left: number, right: number, r: number, budget: LayoutBudget): boolean {
  return coversIntervals(grid.verticalSpans[left], grid.ys[r], grid.ys[r + 1], budget) && coversIntervals(grid.verticalSpans[right], grid.ys[r], grid.ys[r + 1], budget);
}

function cellParagraphs(items: PdfContentItem[], fonts: FontList, budget: LayoutBudget, flow: number, pageNumber: number): Paragraph[] {
  if (items.length === 0) return [];
  const rows = buildRows(items, fonts, budget);
  const lines = rows.map((row) => mergeSegments(row.segments));
  return paragraphsOfFlow(lines, flow, pageNumber, false);
}

function isBoldCell(paragraphs: Paragraph[]): boolean {
  return paragraphs.length > 0 && paragraphs.every((paragraph) => paragraph.lines.every((line) => line.bold));
}

/** What a page paints besides its text and rules, for the lattice to tell a table from a drawing: boxes of its photographs, and of its shapes that are paths. */
export interface PageArt {
  photos?: readonly Box[];
  figures?: readonly Box[];
}

export interface LatticeResult {
  tables: DetectedTable[];
  /** Text runs that are not inside a table. */
  remaining: PdfContentItem[];
}

function gridOf(xs: number[], ys: number[], horizontal: Segment[], vertical: Segment[], budget: LayoutBudget): Grid {
  const hSorted = [...horizontal].sort((a, b) => a.at - b.at);
  const vSorted = [...vertical].sort((a, b) => a.at - b.at);
  return {
    xs,
    ys,
    horizontalSpans: ys.map((y) => mergeSpansAt(hSorted, y, budget)),
    verticalSpans: xs.map((x) => mergeSpansAt(vSorted, x, budget)),
  };
}

/**
 * Joins intersecting horizontal and vertical segments into `components` in O((H + V) log V) time
 * via a Y sweep-line backed by a lazy-unified segment tree over vertical segments sorted by `x = at`.
 */
function connectIntersectingRules(
  horizontal: readonly Segment[],
  vertical: readonly Segment[],
  components: Components,
  budget: LayoutBudget
): void {
  const hCount = horizontal.length;
  const vCount = vertical.length;
  let leafBase = 1;
  while (leafBase < vCount) leafBase <<= 1;
  const activeCount = new Int32Array(leafBase << 1);
  const unifiedRep = new Int32Array(leafBase << 1).fill(-1);

  const setVerticalActive = (vi: number, active: boolean): void => {
    const compId = hCount + vi;
    let node = leafBase + vi;
    if (active) {
      activeCount[node] = 1;
      unifiedRep[node] = compId;
      for (node >>>= 1; node >= 1; node >>>= 1) {
        activeCount[node]++;
        unifiedRep[node] = -1;
      }
      return;
    }
    activeCount[node] = 0;
    unifiedRep[node] = -1;
    for (node >>>= 1; node >= 1; node >>>= 1) {
      activeCount[node]--;
      if (activeCount[node] === 0 || unifiedRep[node] === compId) {
        unifiedRep[node] = -1;
      }
    }
  };

  const joinRange = (node: number, nl: number, nr: number, ql: number, qr: number, hi: number): number => {
    if (activeCount[node] === 0 || nr < ql || nl > qr) return -1;
    budget.tick();
    const covered = ql <= nl && nr <= qr;
    if (covered && unifiedRep[node] >= 0) {
      components.join(hi, unifiedRep[node]);
      return unifiedRep[node];
    }
    if (nl === nr) {
      const compId = hCount + nl;
      components.join(hi, compId);
      unifiedRep[node] = compId;
      return compId;
    }
    const mid = (nl + nr) >>> 1;
    const leftRep = joinRange(node << 1, nl, mid, ql, qr, hi);
    const rightRep = joinRange((node << 1) | 1, mid + 1, nr, ql, qr, hi);
    const rep = leftRep >= 0 ? leftRep : rightRep;
    if (covered && rep >= 0) unifiedRep[node] = rep;
    return rep;
  };

  const addOrder = Array.from({ length: vCount }, (_, i) => i).sort((a, b) => vertical[a].from - vertical[b].from);
  const removeOrder = Array.from({ length: vCount }, (_, i) => i).sort((a, b) => vertical[a].to - vertical[b].to);
  let addCursor = 0;
  let removeCursor = 0;

  for (let hi = 0; hi < hCount; hi++) {
    const h = horizontal[hi];
    const y = h.at;
    while (addCursor < vCount && vertical[addOrder[addCursor]].from - LINE_TOLERANCE <= y) {
      setVerticalActive(addOrder[addCursor], true);
      addCursor++;
    }
    while (removeCursor < vCount && vertical[removeOrder[removeCursor]].to + LINE_TOLERANCE < y) {
      setVerticalActive(removeOrder[removeCursor], false);
      removeCursor++;
    }
    const ql = lowerBoundAt(vertical, h.from - LINE_TOLERANCE);
    const qr = upperBoundAt(vertical, h.to + LINE_TOLERANCE) - 1;
    if (ql <= qr) {
      joinRange(1, 0, leafBase - 1, ql, qr, hi);
    }
  }
}

/** Minimum photo dimension (points) for a page image to act as a foreground photo obstacle against false table grids. */
const PHOTO_MIN_SIDE_PT = 24;
const PHOTO_LATTICE_MIN_SIDE_PT = 36;
const PHOTO_OVERLAP_MIN_PT = 12;
const PHOTO_OVERLAP_MIN_SHARE = 0.25;
const PHOTO_LATTICE_CONTAINED_SHARE = 0.4;
const PHOTO_LATTICE_SPARSE_FILL = 0.5;
const PHOTO_LATTICE_DOMINANT_AREA = 0.25;
const PHOTO_LATTICE_MODERATE_FILL = 0.75;
const PHOTO_LATTICE_PROSE_AREA = 0.12;
const PHOTO_LATTICE_PROSE_LINES = 3;
const PHOTO_LATTICE_PROSE_CHARS = 120;

function overlapBoxArea(a: Box, b: Box): number {
  const ox = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const oy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

/**
 * Whether a ruled lattice grid is actually a magazine/brochure layout framing photographs or prose columns over
 * photographs rather than a data table: overlapping non-background photos paired with sparse empty cells,
 * photo-dominated area, or multi-line prose columns inside the framed grid.
 */
function isPhotoFramedLattice(table: DetectedTable, photos: readonly Box[]): boolean {
  if (photos.length === 0) return false;
  const tableArea = (table.box.x1 - table.box.x0) * (table.box.y1 - table.box.y0);
  if (tableArea <= 0) return false;
  let overlappingPhotos = 0;
  let photoOverlapArea = 0;
  for (const photo of photos) {
    const pw = photo.x1 - photo.x0;
    const ph = photo.y1 - photo.y0;
    if (pw < PHOTO_LATTICE_MIN_SIDE_PT || ph < PHOTO_LATTICE_MIN_SIDE_PT) continue;
    const area = overlapBoxArea(table.box, photo);
    if (area >= PHOTO_LATTICE_CONTAINED_SHARE * pw * ph) {
      overlappingPhotos++;
      photoOverlapArea += area;
    }
  }
  if (overlappingPhotos === 0) return false;
  let totalCells = 0;
  let nonEmptyCells = 0;
  let proseCells = 0;
  for (const row of table.rows) {
    for (const cell of row) {
      if (cell.continuation) continue;
      totalCells++;
      if (cell.paragraphs.length === 0) continue;
      nonEmptyCells++;
      const lines = cell.paragraphs.reduce((sum, p) => sum + p.lines.length, 0);
      const chars = cell.paragraphs.reduce((sum, p) => sum + p.text.length, 0);
      if (lines >= PHOTO_LATTICE_PROSE_LINES && chars >= PHOTO_LATTICE_PROSE_CHARS) proseCells++;
    }
  }
  if (totalCells === 0) return true;
  const fillShare = nonEmptyCells / totalCells;
  const photoShare = photoOverlapArea / tableArea;
  if (fillShare < PHOTO_LATTICE_SPARSE_FILL) return true;
  if (photoShare >= PHOTO_LATTICE_DOMINANT_AREA && fillShare < PHOTO_LATTICE_MODERATE_FILL) return true;
  return proseCells >= 1 && photoShare >= PHOTO_LATTICE_PROSE_AREA;
}

/**
 * Tables drawn with ruling lines. Items inside a table's cells are removed from the page's text.
 */
export function detectLatticeTables(
  rules: PdfContentRule[],
  items: PdfContentItem[],
  fonts: FontList,
  budget: LayoutBudget,
  pageNumber: number,
  art: PageArt = {}
): LatticeResult {
  const { photos = [], figures = [] } = art;
  const horizontalRules: Segment[] = [];
  const verticalRules: Segment[] = [];
  for (const rule of rules) {
    if (rule.y0 === rule.y1 || rule.y1 - rule.y0 <= LINE_TOLERANCE) horizontalRules.push({ at: (rule.y0 + rule.y1) / 2, from: rule.x0, to: rule.x1 });
    else if (rule.x1 - rule.x0 <= LINE_TOLERANCE) verticalRules.push({ at: (rule.x0 + rule.x1) / 2, from: rule.y0, to: rule.y1 });
  }
  if (horizontalRules.length === 0 || verticalRules.length === 0) return { tables: [], remaining: items };
  const horizontal = clusterByPosition(horizontalRules);
  const vertical = clusterByPosition(verticalRules);
  if (horizontal.length > MAX_RULES_PER_AXIS || vertical.length > MAX_RULES_PER_AXIS) return { tables: [], remaining: items };

  const components = new Components(horizontal.length + vertical.length);
  connectIntersectingRules(horizontal, vertical, components, budget);
  const groups = new Map<number, { h: Segment[]; v: Segment[] }>();
  horizontal.forEach((line, index) => {
    const root = components.find(index);
    groups.set(root, groups.get(root) ?? { h: [], v: [] });
    groups.get(root)!.h.push(line);
  });
  vertical.forEach((line, index) => {
    const root = components.find(horizontal.length + index);
    groups.set(root, groups.get(root) ?? { h: [], v: [] });
    groups.get(root)!.v.push(line);
  });

  const tables: DetectedTable[] = [];
  let remaining = items;
  let tableNumber = 0;
  for (const group of groups.values()) {
    const xs = uniqueSorted(group.v.map((line) => line.at));
    const ys = uniqueSorted(group.h.map((line) => line.at));
    if (xs.length < MIN_GRID_COLUMN_LINES || ys.length < MIN_GRID_ROW_LINES) continue;
    if (xs.length > PDF_LAYOUT_MAX_GRID_LINES || ys.length > PDF_LAYOUT_MAX_GRID_LINES) continue;
    if ((xs.length - 1) * (ys.length - 1) > PDF_LAYOUT_MAX_TABLE_CELLS) continue;
    const grid = gridOf(xs, ys, group.h, group.v, budget);
    tableNumber++;
    const table = buildLattice(grid, remaining, fonts, budget, { pageNumber, tableNumber, figures });
    if (table === null || isPhotoFramedLattice(table.table, photos)) continue;
    tables.push(table.table);
    remaining = table.remaining;
  }
  return { tables, remaining };
}

/** The x of the lines of row `r` that the run crosses: the vertical grid lines inside it that are drawn along the row. */
function linesThrough(grid: Grid, item: PdfContentItem, r: number, budget: LayoutBudget): number[] {
  const first = upperIndex(grid.xs, item.x);
  const lines: number[] = [];
  for (let c = first; c < grid.xs.length && grid.xs[c] < item.x + item.width; c++) {
    if (coversIntervals(grid.verticalSpans[c], grid.ys[r], grid.ys[r + 1], budget)) lines.push(grid.xs[c]);
  }
  return lines;
}

/**
 * The row of the grid that holds a run, or -1 for a run that is turned, stands outside the grid or runs out of it at a side by more
 * than `GRID_SIDE_SLACK_PT`: a line that starts left of the grid is a line of the text around it (a frame drawn over a column), and
 * the lines of the same paragraph that lie inside the grid would otherwise be cut off from it.
 */
const CONTIGUOUS_BASELINE_EM = 0.25;
const CONTIGUOUS_GAP_EM = 0.6;
const CONTIGUOUS_OVERLAP_EM = 0.2;

function rowOfItem(grid: Grid, item: PdfContentItem): number {
  const x = item.x + item.width / 2;
  const y = item.baseline - ANCHOR_RISE_EM * item.size;
  const rows = grid.ys.length - 1;
  const left = grid.xs[0];
  const right = grid.xs[grid.xs.length - 1];
  if (item.angled || x < left || x > right || y < grid.ys[0] || y > grid.ys[rows]) return -1;
  if (item.x < left - GRID_SIDE_SLACK_PT || item.x + item.width > right + GRID_SIDE_SLACK_PT) return -1;
  return Math.min(rows - 1, Math.max(0, upperIndex(grid.ys, y) - 1));
}

function contiguousLatticeExclusions(grid: Grid, items: readonly PdfContentItem[], budget: LayoutBudget): Set<PdfContentItem> {
  const top = grid.ys[0];
  const bottom = grid.ys[grid.ys.length - 1];
  const left = grid.xs[0] - GRID_SIDE_SLACK_PT;
  const right = grid.xs[grid.xs.length - 1] + GRID_SIDE_SLACK_PT;
  const inBand = items.filter((item) => {
    if (item.angled || item.vertical || item.text.trim() === '') return false;
    const y = item.baseline - ANCHOR_RISE_EM * item.size;
    return y >= top && y <= bottom;
  });
  inBand.sort((a, b) => a.baseline - b.baseline || a.x - b.x);
  const excluded = new Set<PdfContentItem>();
  let start = 0;
  while (start < inBand.length) {
    let end = start + 1;
    let runsOut = inBand[start].x < left || inBand[start].x + inBand[start].width > right;
    while (end < inBand.length) {
      const prev = inBand[end - 1];
      const next = inBand[end];
      const maxSize = Math.max(prev.size, next.size);
      const minSize = Math.min(prev.size, next.size);
      if (Math.abs(next.baseline - inBand[start].baseline) > CONTIGUOUS_BASELINE_EM * maxSize) break;
      const gap = next.x - (prev.x + prev.width);
      if (gap > CONTIGUOUS_GAP_EM * minSize || gap < -CONTIGUOUS_OVERLAP_EM * minSize) break;
      if (next.x < left || next.x + next.width > right) runsOut = true;
      end++;
    }
    budget.tick(end - start);
    if (runsOut && end - start > 1) {
      for (let i = start; i < end; i++) excluded.add(inBand[i]);
    }
    start = end;
  }
  return excluded;
}

/** The cell of the grid that each unit of it belongs to. */
function ownersOf(cells: GridCell[], rows: number, cols: number): number[][] {
  const owner = Array.from({ length: rows }, () => new Array<number>(cols).fill(-1));
  cells.forEach((cell, index) => {
    for (let r = cell.row; r < cell.row + cell.rowSpan; r++) for (let c = cell.col; c < cell.col + cell.colSpan; c++) owner[r][c] = index;
  });
  return owner;
}

/**
 * Whether a run lies across a vertical edge that no line draws along its row and that still separates two cells: the cells then cut a
 * line of text in two, and the halves are set apart in two cells.
 */
function cutsAtOpenEdge(grid: Grid, owner: number[][], items: PdfContentItem[], budget: LayoutBudget): boolean {
  for (const item of items) {
    const r = rowOfItem(grid, item);
    if (r < 0) continue;
    for (let c = Math.max(1, upperIndex(grid.xs, item.x)); c < grid.xs.length - 1 && grid.xs[c] < item.x + item.width; c++) {
      if (owner[r][c - 1] !== owner[r][c] && !coversIntervals(grid.verticalSpans[c], grid.ys[r], grid.ys[r + 1], budget)) return true;
    }
  }
  return false;
}

/**
 * The cells that hold a figure: many labels over many paths of the page, with room between the labels (a cell of text has most of its area
 * in type). A cell cannot hold what lies across a figure where the page drew it: it sets its lines one under the other, joins the labels
 * of a baseline into one line and grows by the lines that wrap, so the labels of such a cell are left to the text of the page.
 * @param owner the cell of each unit of the grid
 * @param figures boxes of the page's shapes that are paths
 */
function figureCells(grid: Grid, cells: GridCell[], owner: number[][], members: PdfContentItem[][], figures: readonly Box[]): Set<number> {
  const found = new Set<number>();
  if (figures.length < FIGURE_MIN_PATHS) return found;
  const candidates = cells.flatMap((cell, index) => {
    if (members[index].length < FIGURE_MIN_LABELS) return [];
    const area = (grid.xs[cell.col + cell.colSpan] - grid.xs[cell.col]) * (grid.ys[cell.row + cell.rowSpan] - grid.ys[cell.row]);
    const type = members[index].reduce((sum, item) => sum + item.width * item.size, 0);
    return type <= FIGURE_MAX_TEXT_SHARE * area ? [index] : [];
  });
  if (candidates.length === 0) return found;
  const rows = grid.ys.length - 1;
  const cols = grid.xs.length - 1;
  const counts = new Map<number, number>(candidates.map((index) => [index, 0]));
  for (const figure of figures) {
    const x = (figure.x0 + figure.x1) / 2;
    const y = (figure.y0 + figure.y1) / 2;
    if (x < grid.xs[0] || x > grid.xs[cols] || y < grid.ys[0] || y > grid.ys[rows]) continue;
    const at = owner[Math.min(rows - 1, Math.max(0, upperIndex(grid.ys, y) - 1))][Math.min(cols - 1, Math.max(0, upperIndex(grid.xs, x) - 1))];
    const count = counts.get(at);
    if (count !== undefined) counts.set(at, count + 1);
  }
  for (const [index, count] of counts) if (count >= FIGURE_MIN_PATHS) found.add(index);
  return found;
}

/**
 * Trims leading and trailing empty rows that lack outer vertical borders when the table itself has outer vertical borders,
 * keeping open-sided tables intact.
 */
function trimUnenclosedOuterRows(
  grid: Grid,
  ordered: TableCell[][],
  cols: number,
  budget: LayoutBudget
): { rows: TableCell[][]; edges: number[] } {
  const outerSides = ordered.map(
    (_, r) =>
      coversIntervals(grid.verticalSpans[0], grid.ys[r], grid.ys[r + 1], budget) ||
      coversIntervals(grid.verticalSpans[cols], grid.ys[r], grid.ys[r + 1], budget)
  );
  const hasAnyOuterSide = outerSides.some(Boolean);
  if (!hasAnyOuterSide) return { rows: ordered, edges: grid.ys };
  let startRow = 0;
  let endRow = ordered.length - 1;
  while (
    endRow > startRow &&
    !outerSides[endRow] &&
    ordered[endRow].every((cell) => cell.paragraphs.length === 0 && !cell.continuation)
  ) {
    endRow--;
  }
  while (
    startRow < endRow &&
    !outerSides[startRow] &&
    ordered[startRow].every((cell) => cell.paragraphs.length === 0 && cell.rowSpan === 1)
  ) {
    startRow++;
  }
  if (startRow === 0 && endRow === ordered.length - 1) return { rows: ordered, edges: grid.ys };
  return { rows: ordered.slice(startRow, endRow + 1), edges: grid.ys.slice(startRow, endRow + 2) };
}

function buildLattice(
  grid: Grid,
  items: PdfContentItem[],
  fonts: FontList,
  budget: LayoutBudget,
  place: { pageNumber: number; tableNumber: number; figures: readonly Box[] }
): { table: DetectedTable; remaining: PdfContentItem[] } | null {
  const { pageNumber, tableNumber, figures } = place;
  const rows = grid.ys.length - 1;
  const cols = grid.xs.length - 1;
  let cells = gridCells(grid, budget);
  let owner = ownersOf(cells, rows, cols);
  if (cutsAtOpenEdge(grid, owner, items, budget)) {
    const closed = gridCells(grid, budget, true);
    const closedOwner = ownersOf(closed, rows, cols);
    // Only a grid that leaves no run cut is taken: a map or a figure framed by lines that run through its labels has none, and keeps its cells.
    if (!cutsAtOpenEdge(grid, closedOwner, items, budget)) {
      cells = closed;
      owner = closedOwner;
    }
  }
  const members: PdfContentItem[][] = cells.map(() => []);
  const remaining: PdfContentItem[] = [];
  const left = grid.xs[0];
  const right = grid.xs[cols];
  budget.tick(items.length);
  let inside = 0;
  const excluded = contiguousLatticeExclusions(grid, items, budget);
  for (const item of items) {
    const r = excluded.has(item) ? -1 : rowOfItem(grid, item);
    if (r < 0) {
      remaining.push(item);
      continue;
    }
    for (const piece of splitAtLines(item, linesThrough(grid, item, r, budget))) {
      const c = Math.min(cols - 1, Math.max(0, upperIndex(grid.xs, piece.x + piece.width / 2) - 1));
      members[owner[r][c]].push(piece);
    }
    inside++;
  }
  if (inside === 0) return null;
  for (const index of figureCells(grid, cells, owner, members, figures)) {
    remaining.push(...members[index]);
    members[index] = [];
  }

  const flowBase = 1_000_000 + tableNumber * PDF_LAYOUT_MAX_TABLE_CELLS;
  const content = cells.map((_, index) => cellParagraphs(members[index], fonts, budget, flowBase + index, pageNumber));
  const ordered: TableCell[][] = placeSlots(cells, rows, cols).map((slots) =>
    slots.map((slot): TableCell => {
      const cell = cells[slot.cell];
      if (slot.continuation) return { paragraphs: [], colSpan: cell.colSpan, rowSpan: 1, continuation: true, header: false };
      return { paragraphs: content[slot.cell], colSpan: cell.colSpan, rowSpan: cell.rowSpan, continuation: false, header: false };
    })
  );
  const { rows: trimmedRows, edges: trimmedEdges } = trimUnenclosedOuterRows(grid, ordered, cols, budget);
  const first = trimmedRows[0];
  if (trimmedRows.length > 1 && first.every((cell) => cell.continuation || isBoldCell(cell.paragraphs))) {
    for (const cell of first) cell.header = !cell.continuation;
  }
  return {
    table: {
      rows: trimmedRows,
      columnWidths: grid.xs.slice(1).map((x, index) => x - grid.xs[index]),
      box: { x0: left, y0: trimmedEdges[0], x1: right, y1: trimmedEdges[trimmedEdges.length - 1] },
      pageNumber,
      kind: 'lattice',
      rowEdges: trimmedEdges,
    },
    remaining,
  };
}

interface Slot {
  cell: number;
  continuation: boolean;
}

/** Slots of every row in column order: the cells that start there and continuations of cells that span down. */
function placeSlots(cells: GridCell[], rows: number, cols: number): Slot[][] {
  const grid: (Slot | null)[][] = Array.from({ length: rows }, () => new Array<Slot | null>(cols).fill(null));
  cells.forEach((cell, index) => {
    for (let r = cell.row; r < cell.row + cell.rowSpan; r++) {
      grid[r][cell.col] = { cell: index, continuation: r > cell.row };
    }
  });
  return grid.map((row) => row.filter((slot): slot is Slot => slot !== null));
}

function emptyCell(colSpan: number): TableCell {
  return { paragraphs: [], colSpan, rowSpan: 1, continuation: false, header: false };
}

/** Index of the first coordinate greater than `value` (binary search). */
function upperIndex(coordinates: number[], value: number): number {
  let low = 0;
  let high = coordinates.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (coordinates[mid] <= value) low = mid + 1;
    else high = mid;
  }
  return low;
}

// ---------------------------------------------------------------------------------------------
// Stream tables
// ---------------------------------------------------------------------------------------------

interface Channel {
  x0: number;
  x1: number;
}

/** Marker characters that also stand for a dash or a footnote sign in a table cell; a row that starts with one stays a row of cells. */
const AMBIGUOUS_MARKERS = new Set(['-', '–', '—', '*']);

/** The bullet and the text of a row that is a list item whose bullet sits apart from its text, or null. */
function bulletItemParts(row: Row): { bullet: LayoutLine; text: LayoutLine } | null {
  if (row.segments.length !== 2 || row.table) return null;
  const [bullet, text] = [...row.segments].sort((a, b) => a.box.x0 - b.box.x0);
  const marker = parseListMarker(`${bullet.text} x`);
  const isBullet = marker !== null && marker.kind === 'bullet' && !AMBIGUOUS_MARKERS.has(marker.glyph) && bullet.text.trim() === marker.glyph && text.text.trim() !== '';
  return isBullet ? { bullet, text } : null;
}

/**
 * A list item whose bullet sits apart from its text: two segments, the first a lone bullet glyph. The item is a line,
 * "• text", and not two cells. The line says where its text starts, for the lines the item goes on in.
 */
function isBulletItem(row: Row): boolean {
  return bulletItemParts(row) !== null;
}

function bulletItemLine(row: Row): LayoutLine {
  const parts = bulletItemParts(row);
  return { ...mergeSegments(row.segments), textX0: parts === null ? undefined : parts.text.box.x0 };
}

function isTabular(row: Row): boolean {
  return row.segments.length >= 2 && row.segments.every((segment) => segment.text.length <= MAX_CELL_CHARS);
}

function medianNumber(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Channels (vertical whitespace) that at least CHANNEL_SUPPORT of the rows have a gap in. */
function tableChannels(rows: Row[], budget: LayoutBudget): Channel[] {
  const gaps: Channel[] = [];
  for (const row of rows) {
    const segments = [...row.segments].sort((a, b) => a.box.x0 - b.box.x0);
    for (let i = 1; i < segments.length; i++) {
      const x0 = segments[i - 1].box.x1;
      const x1 = segments[i].box.x0;
      if (x1 - x0 >= MIN_CHANNEL_POINTS) gaps.push({ x0, x1 });
    }
  }
  gaps.sort((a, b) => a.x0 - b.x0);
  const clusters: (Channel & { hits: number })[] = [];
  for (const gap of gaps) {
    budget.tick();
    const last = clusters[clusters.length - 1];
    if (last && gap.x0 < last.x1) {
      const x0 = Math.max(last.x0, gap.x0);
      const x1 = Math.min(last.x1, gap.x1);
      if (x1 - x0 >= MIN_CHANNEL_POINTS / 2) {
        last.x0 = x0;
        last.x1 = x1;
        last.hits++;
        continue;
      }
    }
    clusters.push({ ...gap, hits: 1 });
  }
  const needed = Math.max(2, Math.ceil(CHANNEL_SUPPORT * rows.length));
  return clusters.filter((cluster) => cluster.hits >= needed).map(({ x0, x1 }) => ({ x0, x1 }));
}

function bandOf(x: number, channels: Channel[]): number {
  let band = 0;
  for (const channel of channels) if (x > (channel.x0 + channel.x1) / 2) band++;
  return band;
}

/**
 * Whether the cells of a column read on from one another: a cell that starts in lower case under a long cell that
 * did not end a sentence continues it, which is how prose in columns looks and a table does not.
 */
function flowsLikeProse(grid: { text: string; start: number }[][], bands: number): boolean {
  let continued = 0;
  let cells = 0;
  for (let band = 0; band < bands; band++) {
    let previous = '';
    for (const row of grid) {
      const cell = row.find((slot) => slot.start === band);
      if (!cell) continue;
      cells++;
      if (previous.length >= LONG_CELL_CHARS && !SENTENCE_END.test(previous.trimEnd()) && isLowercase(firstChar(cell.text))) continued++;
      previous = cell.text;
    }
  }
  return cells > 0 && continued > FLOW_SHARE * cells;
}

/** Whether the first column holds nothing but list markers: a list whose bullets sit apart from their text, not a table. */
function isMarkerColumn(grid: { text: string; start: number }[][]): boolean {
  const firsts = grid.map((row) => row.find((slot) => slot.start === 0)?.text).filter((text): text is string => text !== undefined);
  return firsts.length > 0 && firsts.every((text) => parseListMarker(`${text} x`) !== null);
}

/** Whether a candidate stream table's bounding box straddles an already-detected ruled lattice table (e.g., y-axis tick labels of a figure on one side of a chart and column prose on the other). */
function overlapsObstacle(box: Box, obstacles: readonly Box[]): boolean {
  for (const obstacle of obstacles) {
    if (obstacle.x0 < box.x1 - 1 && obstacle.x1 > box.x0 + 1 && obstacle.y0 < box.y1 - 1 && obstacle.y1 > box.y0 + 1) return true;
  }
  return false;
}

/** Whether a candidate stream table spans across a foreground photograph or figure (magazine photo columns, poster captions). */
function overlapsPhoto(box: Box, photos: readonly Box[]): boolean {
  for (const photo of photos) {
    const pw = photo.x1 - photo.x0;
    const ph = photo.y1 - photo.y0;
    if (pw < PHOTO_MIN_SIDE_PT || ph < PHOTO_MIN_SIDE_PT) continue;
    const ox = Math.min(photo.x1, box.x1) - Math.max(photo.x0, box.x0);
    const oy = Math.min(photo.y1, box.y1) - Math.max(photo.y0, box.y0);
    if (ox >= Math.min(PHOTO_OVERLAP_MIN_PT, pw * PHOTO_OVERLAP_MIN_SHARE) && oy >= Math.min(PHOTO_OVERLAP_MIN_PT, ph * PHOTO_OVERLAP_MIN_SHARE)) {
      return true;
    }
  }
  return false;
}

interface StreamBuildContext {
  fonts: FontList;
  budget: LayoutBudget;
  pageNumber: number;
  tableNumber: number;
  obstacles: readonly Box[];
  photos: readonly Box[];
}

/** The em size of the largest segment of a row. */
function rowSize(row: Row): number {
  return Math.max(...row.segments.map((segment) => segment.size));
}

function columnBand(x: number, table: DetectedTable): number {
  let cursor = table.box.x0;
  for (let i = 0; i + 1 < table.columnWidths.length; i++) {
    cursor += table.columnWidths[i];
    if (x <= cursor) return i;
  }
  return Math.max(0, table.columnWidths.length - 1);
}

function rowBandSizes(row: Row, table: DetectedTable): Map<number, number> {
  const sizes = new Map<number, number>();
  for (const segment of row.segments) {
    const start = columnBand(segment.box.x0 + 1, table);
    const end = Math.max(start, columnBand(segment.box.x1 - 1, table));
    for (let band = start; band <= end; band++) {
      const current = sizes.get(band) ?? 0;
      if (segment.size > current) sizes.set(band, segment.size);
    }
  }
  return sizes;
}

/** Whether most rows of the run stand so close above one another that their lines overlap: numerators over denominators, the rows of a matrix. */
function isStackedEquation(run: readonly Row[], table: DetectedTable): boolean {
  let stacked = 0;
  let prevBands = rowBandSizes(run[0], table);
  for (let i = 1; i < run.length; i++) {
    const curBands = rowBandSizes(run[i], table);
    let room = 0;
    for (const [band, size] of curBands) {
      const above = prevBands.get(band);
      if (above === undefined) continue;
      const bandRoom = DESCENT_EM * above + ASCENT_EM * size;
      if (bandRoom > room) room = bandRoom;
    }
    if (room === 0) {
      room = DESCENT_EM * rowSize(run[i - 1]) + ASCENT_EM * rowSize(run[i]);
    }
    if (run[i].baseline - run[i - 1].baseline < STACKED_STEP_SHARE * room) stacked++;
    prevBands = curBands;
  }
  return stacked > STACKED_SHARE * (run.length - 1);
}

/** Tall delimiters of math fonts (the extension and corner pieces of parentheses, brackets, braces and vertical bars). */
const STACKED_TALL_DELIMITER = /[\u239B-\u23AE\u2223]/u;
const STACKED_DELIMITER_PIECE = /([\u239B-\u23AE\u2223]+)/u;
const HALF_POINTS_PER_POINT = 2;
/** A delimiter piece set at this share of its pitch leaves the line box clear of its neighbour above and below. */
const STACKED_DELIMITER_PITCH_SHARE = 0.85;
/** The em size of a math delimiter piece against the baseline pitch of the stack (10 pt at 5.9 pt pitch). */
const STACKED_DELIMITER_SOURCE_EM_PER_PITCH = 1.7;

/** One tall delimiter glyph of the page's positioned content, for measuring the vertical pitch of its stack. */
interface TallDelimiterMark {
  x0: number;
  x1: number;
  baseline: number;
}

function tallDelimiterMarks(pageRows: readonly Row[]): TallDelimiterMark[] {
  const marks: TallDelimiterMark[] = [];
  for (const row of pageRows) {
    for (const item of row.items ?? []) {
      if (!STACKED_TALL_DELIMITER.test(item.text)) continue;
      marks.push({ x0: item.x, x1: item.x + item.width, baseline: item.baseline });
    }
  }
  return marks;
}

/** The smallest positive baseline step between a tall delimiter of `segment` and another one above or below it in the same column. */
function stackedDelimiterPitch(marks: readonly TallDelimiterMark[], segment: LayoutLine): number | undefined {
  const width = segment.box.x1 - segment.box.x0;
  if (width <= 0) return undefined;
  const inside = marks.filter((mark) => Math.min(mark.x1, segment.box.x1) - Math.max(mark.x0, segment.box.x0) > 0.2 * Math.min(mark.x1 - mark.x0, width));
  let pitch = Number.POSITIVE_INFINITY;
  for (const mark of inside) {
    for (const other of marks) {
      if (other === mark) continue;
      const overlap = Math.min(mark.x1, other.x1) - Math.max(mark.x0, other.x0);
      if (overlap < 0.5 * Math.min(mark.x1 - mark.x0, other.x1 - other.x0)) continue;
      const step = Math.abs(other.baseline - mark.baseline);
      if (step > 0.1 && step < pitch) pitch = step;
    }
  }
  return Number.isFinite(pitch) ? pitch : undefined;
}

/** The nearest size half-points can name. */
function halfPointSize(size: number): number {
  return Math.max(0.5, Math.round(size * HALF_POINTS_PER_POINT) / HALF_POINTS_PER_POINT);
}

/**
 * The runs of a stacked equation row with its tall delimiter pieces set at the row pitch, their glyph width scaled back so the
 * delimiter keeps the width the page gave it. A math delimiter is built from pieces at the equation's row pitch (6 points);
 * the writer's fallback faces draw every such Unicode piece in an em box (~1.14 times its point size), so a 10-point piece
 * overlaps the row above and below until the piece is set at the pitch itself.
 */
function fittedDelimiterRuns(segment: LayoutLine, pitch: number): StyledRun[] | null {
  if (!Number.isFinite(pitch) || pitch <= 0 || segment.size <= 0) return null;
  const target = halfPointSize(Math.min(segment.size, pitch * STACKED_DELIMITER_PITCH_SHARE));
  if (target >= segment.size) return null;
  const sourceSize = Math.min(segment.size, pitch * STACKED_DELIMITER_SOURCE_EM_PER_PITCH);
  let changed = false;
  const runs: StyledRun[] = [];
  for (const run of segment.runs) {
    if (!STACKED_TALL_DELIMITER.test(run.text)) {
      runs.push(run);
      continue;
    }
    changed = true;
    for (const piece of run.text.split(STACKED_DELIMITER_PIECE)) {
      if (piece === '') continue;
      if (!STACKED_TALL_DELIMITER.test(piece)) {
        runs.push({ ...run, text: piece });
      } else {
        const widthPercent = Math.round(((run.widthPercent ?? 100) * sourceSize) / target);
        runs.push({ ...run, text: piece, sizePt: target, widthPercent });
      }
    }
  }
  return changed ? runs : null;
}

/**
 * The row with each of its pieces set at its place on the page: the pieces of an equation stand where the page has them, not one
 * after the other. `marks` is every tall delimiter of the page, where the pitch of each delimiter stack is measured.
 */
function positionedRow(row: Row, marks?: readonly TallDelimiterMark[]): Row {
  return {
    ...row,
    segments: row.segments.map((segment) => {
      const pitch = marks === undefined ? undefined : stackedDelimiterPitch(marks, segment);
      const runs = pitch === undefined ? null : fittedDelimiterRuns(segment, pitch);
      return { ...segment, ...(runs === null ? {} : { runs }), positioned: true as const };
    }),
  };
}

/** The table a run of rows makes, or null when the run is prose in columns or too thin to be a table. */
function buildStreamTable(run: Row[], ctx: StreamBuildContext): DetectedTable | null {
  const { budget, pageNumber, tableNumber, obstacles, photos } = ctx;
  const tabular = run.filter(isTabular);
  if (tabular.length < MIN_STREAM_ROWS) return null;
  // Most of the rows are list items with their bullets apart: a list (with the header above it, or the text of a column beside it), not a table.
  if (run.filter(isBulletItem).length * 2 >= tabular.length) return null;
  const left = Math.min(...run.map((row) => row.segments[0].box.x0));
  const right = Math.max(...run.map((row) => Math.max(...row.segments.map((segment) => segment.box.x1))));
  const box = { x0: left, y0: Math.min(...run.map((row) => row.top)), x1: right, y1: Math.max(...run.map((row) => row.bottom)) };
  if ((obstacles.length > 0 && overlapsObstacle(box, obstacles)) || (photos.length > 0 && overlapsPhoto(box, photos))) return null;
  const channels = tableChannels(tabular, budget);
  if (channels.length === 0) return null;
  const bands = channels.length + 1;
  const grid: { text: string; lines: LayoutLine[]; span: number; start: number }[][] = [];
  const cellTexts: string[] = [];
  let filled = 0;
  for (const row of run) {
    if (isTabular(row)) {
      const slots: { text: string; lines: LayoutLine[]; span: number; start: number }[] = [];
      for (const segment of row.segments) {
        const start = bandOf(segment.box.x0 + 1, channels);
        const end = bandOf(segment.box.x1 - 1, channels);
        const previous = slots[slots.length - 1];
        // A segment that begins in a band the previous one covers joins its cell: a row never holds more cells than the grid has columns.
        // The two stand on one baseline, so the cell has them as one line, not as two paragraphs one under the other.
        if (previous && start < previous.start + previous.span) {
          previous.lines = [mergeSegments([...previous.lines, segment])];
          previous.text += ` ${segment.text}`;
          previous.span = Math.max(previous.span, end - previous.start + 1);
        } else {
          slots.push({ text: segment.text, lines: [segment], span: Math.max(1, end - start + 1), start });
        }
        cellTexts.push(segment.text);
        filled++;
      }
      grid.push(slots);
    } else {
      // A single-segment row right under a table row continues the cell above it.
      const segment = row.segments[0];
      const target = grid[grid.length - 1]?.find((slot) => slot.start === bandOf((segment.box.x0 + segment.box.x1) / 2, channels));
      if (!target) return null;
      target.lines.push(segment);
      target.text += ` ${segment.text}`;
    }
  }
  if (filled / tabular.length < MIN_FILLED_CELLS_PER_ROW) return null;
  if (medianNumber(cellTexts.map((text) => text.length)) > MEDIAN_CELL_CHARS) return null;
  if (flowsLikeProse(grid, bands) || isMarkerColumn(grid)) return null;

  const edges = [left, ...channels.map((channel) => (channel.x0 + channel.x1) / 2), right];
  const rowsOut: TableCell[][] = grid.map((slots, rowIndex) => {
    const cells: TableCell[] = [];
    let column = 0;
    const sorted = [...slots].sort((a, b) => a.start - b.start);
    for (const slot of sorted) {
      for (; column < slot.start; column++) cells.push(emptyCell(1));
      const paragraphs = paragraphsOfFlow(slot.lines, 2_000_000 + tableNumber * PDF_LAYOUT_MAX_TABLE_CELLS + rowIndex * bands + slot.start, pageNumber, false);
      cells.push({ paragraphs, colSpan: slot.span, rowSpan: 1, continuation: false, header: false });
      column = slot.start + slot.span;
    }
    for (; column < bands; column++) cells.push(emptyCell(1));
    return cells;
  });
  if (rowsOut[0].every((cell) => cell.paragraphs.length === 0 || isBoldCell(cell.paragraphs))) {
    for (const cell of rowsOut[0]) cell.header = cell.paragraphs.length > 0;
  }
  return {
    rows: rowsOut,
    columnWidths: edges.slice(1).map((edge, index) => edge - edges[index]),
    box,
    pageNumber,
    kind: 'stream',
    rowEdges: [...tabular.map((row) => row.top), box.y1],
  };
}

function isContinuation(row: Row, previous: Row): boolean {
  if (row.segments.length !== 1) return false;
  const size = row.segments[0].size;
  return row.baseline - previous.baseline <= CONTINUATION_STEP_EM * size && row.segments[0].text.length <= MAX_CELL_CHARS;
}

/** The row split into cells at the finer gap; rows without their runs keep their own segments. */
function cellRow(row: Row, fonts: FontList): Row {
  if (!row.items || row.table) return row;
  const segments = splitSegments(row.items, CELL_GAP_EM).map((segment) => lineFromItems(segment, fonts));
  return { ...row, segments };
}

const MATH_PAIR_MARK = /[=+−×÷·∂∇∑∏∫√≈≤≥≠±∣⎛⎜⎝⎞⎟⎠⎧⎨⎩⎫⎬⎭⟨⟩]|(?:\s|^)-(?:\s|$)|[\u0370-\u03ff]/;
const PAIR_LINE_HEIGHT_FACTOR = 1.15;

function isStackedEquationPair(run: readonly Row[]): boolean {
  if (run.length !== 2 || !isTabular(run[0]) || !isTabular(run[1])) return false;
  const size = Math.max(rowSize(run[0]), rowSize(run[1]));
  const step = run[1].baseline - run[0].baseline;
  if (step <= 0 || step >= STACKED_STEP_SHARE * PAIR_LINE_HEIGHT_FACTOR * size) return false;
  const overlapsX = run[0].segments.some((top) =>
    run[1].segments.some((bottom) => Math.min(top.box.x1, bottom.box.x1) > Math.max(top.box.x0, bottom.box.x0))
  );
  if (!overlapsX) return false;
  return run.some((row) => row.segments.some((segment) => MATH_PAIR_MARK.test(segment.text)));
}

/** Replaces each run of rows that is a stream table with one table row. */
export function detectStreamTables(
  pageRows: Row[],
  fonts: FontList,
  budget: LayoutBudget,
  pageNumber: number,
  obstacles: readonly Box[] = [],
  photos: readonly Box[] = []
): Row[] {
  const rows = pageRows.map((row) => cellRow(row, fonts));
  const delimiterMarks = tallDelimiterMarks(pageRows);
  const output: Row[] = [];
  let at = 0;
  let tableNumber = 0;
  while (at < rows.length) {
    if (!isTabular(rows[at])) {
      output.push(rows[at]);
      at++;
      continue;
    }
    let end = at + 1;
    while (end < rows.length) {
      const previous = rows[end - 1];
      const row = rows[end];
      const step = row.baseline - previous.baseline;
      const size = Math.max(row.segments[0].size, previous.segments[0].size);
      if (step > MAX_ROW_STEP_EM * size) break;
      if (!isTabular(row) && !isContinuation(row, previous)) break;
      end++;
    }
    budget.tick(end - at);
    // A trailing continuation row that follows no tabular row is not part of the table.
    let runEnd = end;
    while (runEnd > at && !isTabular(rows[runEnd - 1])) runEnd--;
    const run = rows.slice(at, runEnd);
    tableNumber++;
    const table = buildStreamTable(run, { fonts, budget, pageNumber, tableNumber, obstacles, photos });
    if (table && isStackedEquation(run, table)) {
      output.push(...pageRows.slice(at, runEnd).map((row) => positionedRow(row, delimiterMarks)));
    } else if (table) {
      output.push({ segments: [tableSegment(table)], baseline: table.box.y1, top: table.box.y0, bottom: table.box.y1, table });
    } else if (isStackedEquationPair(run)) {
      output.push(...pageRows.slice(at, runEnd).map((row) => positionedRow(row, delimiterMarks)));
    } else {
      output.push(...pageRows.slice(at, runEnd).map((row) => (isBulletItem(row) ? { ...row, segments: [bulletItemLine(row)] } : row)));
    }
    at = runEnd;
  }
  return output;
}

/** The single segment a table row carries: only its box matters to the column logic. */
export function tableSegment(table: DetectedTable): LayoutLine {
  return {
    runs: [],
    text: '',
    box: table.box,
    baseline: table.box.y1,
    size: 0,
    bold: false,
    italic: false,
    monospace: false,
    rtl: false,
    fontKey: '',
    vertical: false,
  };
}

