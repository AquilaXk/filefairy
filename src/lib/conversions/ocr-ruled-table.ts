import type { OcrBBox, OcrLineBlock, OcrResult } from './ocr-pdf-combiner';
import type { ParagraphBlock, TableBlock, TableCellBlock } from './document-model/model';
import type { SheetCell, SheetMerge } from './xlsx-writer';

/**
 * Detects bordered/ruled tables in which Tesseract skipped cells while scoring its partial reading
 * with high word confidence (policy decisions 302 and 317).
 *
 * Reference algorithms:
 *  - Leptonica (`DanBloomberg/leptonica`, BSD-2-Clause, `src/linefind.c` and `src/pageseg.c`):
 *    separates long horizontal/vertical ruling lines from short-run foreground character strokes;
 *    re-implemented from the mathematical run-length specification over uncompressed Netpbm (`P4`,
 *    `P5`, `P6`) buffers without copying C code.
 *  - RapidOCR / PaddleOCR PP-OCRv5 (`PaddlePaddle/PaddleOCR`, Apache-2.0): invoked as the rescue
 *    recognizer (`ocr.ts` `readSecondTimeWithOnnx`) only when a ruled grid is present and either at
 *    least 25% of the non-rule character ink inside the grid lies outside Tesseract's word boxes, or
 *    one cell of the grid has most of its own ink outside them (a table whose last column or one
 *    cell is dropped keeps a high confidence on the words that remain and loses little ink overall,
 *    policy decision 394).
 */

const MAX_HEADER_SCAN_BYTES = 128;
const MAX_PAGE_PIXELS = 50_000_000;
const DARK_GRAY_MAX = 160;
const MIN_H_RULE_PX = 120;
const MIN_H_RULE_WIDTH_SHARE = 0.25;
const MIN_V_RULE_PX = 48;
const MIN_V_RULE_HEIGHT_SHARE = 0.35;
const MIN_H_RULES = 3;
const MIN_V_RULES = 2;
const RULE_CLUSTER_GAP_PX = 6;
/** Maximum stroke thickness (in pixels) for a table ruling line; thicker bands are solid scanner margins or filled blocks. */
const MAX_RULE_THICKNESS_PX = 20;
const RULE_MASK_MARGIN_PX = 3;
const GRID_INNER_MARGIN_PX = 4;
const WORD_COVER_PAD_PX = 6;
const TILE_SHIFT = 2; // 4x4 pixel coverage tiles
const MIN_GLYPH_RUN_PX = 2;
const MAX_GLYPH_RUN_FLOOR_PX = 48;
const MAX_GLYPH_RUN_WIDTH_SHARE = 0.08;
const MIN_GRID_GLYPH_INK_PX = 150;
const MIN_UNCOVERED_INK_SHARE = 0.25;
/** A cell counts when it holds at least this much glyph ink, and is dropped when this share of it lies outside the word boxes. */
const MIN_CELL_GLYPH_INK_PX = 40;
const MIN_UNCOVERED_CELL_SHARE = 0.4;

type PnmKind = 'p4' | 'p5' | 'p6';

interface PnmView {
  kind: PnmKind;
  width: number;
  height: number;
  rowBytes: number;
  dataOffset: number;
  bytes: Uint8Array;
}

interface RuleBand {
  pos: number;
  spanStart: number;
  spanEnd: number;
}

interface GridBounds {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

function isAsciiSpace(byte: number): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;
}

function readHeaderTokens(bytes: Uint8Array, needed: number): { tokens: number[]; offset: number } | null {
  const limit = Math.min(bytes.length, MAX_HEADER_SCAN_BYTES);
  const tokens: number[] = [];
  let i = 2;
  while (i < limit && tokens.length < needed) {
    while (i < limit && isAsciiSpace(bytes[i])) i++;
    if (i < limit && bytes[i] === 0x23) {
      while (i < limit && bytes[i] !== 0x0a) i++;
      continue;
    }
    let val = 0;
    let digits = 0;
    while (i < limit && bytes[i] >= 0x30 && bytes[i] <= 0x39) {
      val = val * 10 + (bytes[i] - 0x30);
      digits++;
      i++;
    }
    if (digits === 0) return null;
    tokens.push(val);
  }
  if (tokens.length !== needed || i >= bytes.length || !isAsciiSpace(bytes[i])) return null;
  return { tokens, offset: i + 1 };
}

function pnmKindFromCode(code: number): PnmKind | null {
  if (code === 0x34) return 'p4';
  if (code === 0x35) return 'p5';
  if (code === 0x36) return 'p6';
  return null;
}

function rowBytesForKind(kind: PnmKind, width: number): number {
  if (kind === 'p4') return (width + 7) >>> 3;
  if (kind === 'p5') return width;
  return width * 3;
}

export function parsePnmView(bytes: Uint8Array): PnmView | null {
  if (bytes.length < 8 || bytes[0] !== 0x50) return null;
  const kind = pnmKindFromCode(bytes[1]);
  if (kind === null) return null;
  const parsed = readHeaderTokens(bytes, kind === 'p4' ? 2 : 3);
  if (!parsed) return null;
  const [width, height] = parsed.tokens;
  if (width <= 0 || height <= 0 || width * height > MAX_PAGE_PIXELS) return null;
  const rowBytes = rowBytesForKind(kind, width);
  if (parsed.offset + rowBytes * height > bytes.length) return null;
  return { kind, width, height, rowBytes, dataOffset: parsed.offset, bytes };
}

function isDarkPixel(v: PnmView, x: number, y: number): boolean {
  const rowStart = v.dataOffset + y * v.rowBytes;
  if (v.kind === 'p5') return v.bytes[rowStart + x] < DARK_GRAY_MAX;
  if (v.kind === 'p4') return (v.bytes[rowStart + (x >>> 3)] & (0x80 >>> (x & 7))) !== 0;
  const p = rowStart + x * 3;
  return (v.bytes[p] + (v.bytes[p + 1] << 1) + v.bytes[p + 2]) >>> 2 < DARK_GRAY_MAX;
}

function clusterRuleBands(raw: RuleBand[]): RuleBand[] {
  if (raw.length === 0) return [];
  interface RuleCluster {
    startPos: number;
    endPos: number;
    spanStart: number;
    spanEnd: number;
  }
  const clusters: RuleCluster[] = [
    { startPos: raw[0].pos, endPos: raw[0].pos, spanStart: raw[0].spanStart, spanEnd: raw[0].spanEnd },
  ];
  for (let i = 1; i < raw.length; i++) {
    const prev = clusters[clusters.length - 1];
    const cur = raw[i];
    if (cur.pos - prev.endPos <= RULE_CLUSTER_GAP_PX) {
      prev.endPos = cur.pos;
      prev.spanStart = Math.min(prev.spanStart, cur.spanStart);
      prev.spanEnd = Math.max(prev.spanEnd, cur.spanEnd);
    } else {
      clusters.push({ startPos: cur.pos, endPos: cur.pos, spanStart: cur.spanStart, spanEnd: cur.spanEnd });
    }
  }
  const merged: RuleBand[] = [];
  for (const c of clusters) {
    if (c.endPos - c.startPos + 1 > MAX_RULE_THICKNESS_PX) continue;
    merged.push({
      pos: Math.round((c.startPos + c.endPos) * 0.5),
      spanStart: c.spanStart,
      spanEnd: c.spanEnd,
    });
  }
  return merged;
}

/**
 * Finds horizontal ruling lines of length at least `minRun` using an exact pigeonhole stride probe:
 * any contiguous dark run of length `>= minRun` must cover at least one probe column `k * minRun - 1`,
 * so expanding left/right from dark probe hits yields the exact same maximal runs as a full-row scan
 * while inspecting at most `floor(width / minRun)` columns on prose rows.
 */
function findHorizontalRules(v: PnmView): RuleBand[] {
  const minRun = Math.max(MIN_H_RULE_PX, (v.width * MIN_H_RULE_WIDTH_SHARE) | 0);
  if (v.width < minRun) return [];
  const raw: RuleBand[] = [];
  for (let y = 0; y < v.height; y++) {
    let bestStart = 0;
    let bestEnd = 0;
    let lastCheckedEnd = 0;
    for (let px = minRun - 1; px < v.width; px += minRun) {
      if (px < lastCheckedEnd || !isDarkPixel(v, px, y)) continue;
      let start = px;
      while (start > 0 && isDarkPixel(v, start - 1, y)) start--;
      let end = px + 1;
      while (end < v.width && isDarkPixel(v, end, y)) end++;
      lastCheckedEnd = end;
      if (end - start > bestEnd - bestStart) {
        bestStart = start;
        bestEnd = end;
      }
    }
    if (bestEnd - bestStart >= minRun) raw.push({ pos: y, spanStart: bestStart, spanEnd: bestEnd });
  }
  return clusterRuleBands(raw);
}

function findVerticalRules(v: PnmView, grid: GridBounds): RuleBand[] {
  const spanHeight = grid.bottom - grid.top;
  const minRun = Math.max(MIN_V_RULE_PX, (spanHeight * MIN_V_RULE_HEIGHT_SHARE) | 0);
  if (spanHeight < minRun) return [];
  const raw: RuleBand[] = [];
  for (let x = grid.left; x <= grid.right; x++) {
    let runStart = -1;
    let bestStart = 0;
    let bestEnd = 0;
    for (let y = grid.top; y <= grid.bottom + 1; y++) {
      const dark = y <= grid.bottom && isDarkPixel(v, x, y);
      if (dark && runStart < 0) runStart = y;
      else if (!dark && runStart >= 0) {
        if (y - runStart > bestEnd - bestStart) {
          bestStart = runStart;
          bestEnd = y;
        }
        runStart = -1;
      }
    }
    if (bestEnd - bestStart >= minRun) raw.push({ pos: x, spanStart: bestStart, spanEnd: bestEnd });
  }
  return clusterRuleBands(raw);
}

function buildRuleAxisMask(length: number, rules: readonly RuleBand[]): Uint8Array {
  const mask = new Uint8Array(length);
  for (const r of rules) {
    const lo = Math.max(0, r.pos - RULE_MASK_MARGIN_PX);
    const hi = Math.min(length - 1, r.pos + RULE_MASK_MARGIN_PX);
    mask.fill(1, lo, hi + 1);
  }
  return mask;
}

function buildWordCoverageTiles(width: number, height: number, blocks: readonly OcrLineBlock[]): { tiles: Uint8Array; cols: number } {
  const cols = (width + 3) >>> TILE_SHIFT;
  const rows = (height + 3) >>> TILE_SHIFT;
  const tiles = new Uint8Array(cols * rows);
  for (const block of blocks) {
    const boxes = block.words.length > 0 ? block.words.map((w) => w.bbox) : [block.bbox];
    for (const b of boxes) {
      const tx0 = Math.max(0, (Math.floor(b.x) - WORD_COVER_PAD_PX) >>> TILE_SHIFT);
      const ty0 = Math.max(0, (Math.floor(b.y) - WORD_COVER_PAD_PX) >>> TILE_SHIFT);
      const tx1 = Math.min(cols - 1, (Math.ceil(b.x + b.width) + WORD_COVER_PAD_PX) >>> TILE_SHIFT);
      const ty1 = Math.min(rows - 1, (Math.ceil(b.y + b.height) + WORD_COVER_PAD_PX) >>> TILE_SHIFT);
      for (let ty = ty0; ty <= ty1; ty++) {
        tiles.fill(1, ty * cols + tx0, ty * cols + tx1 + 1);
      }
    }
  }
  return { tiles, cols };
}

interface GridCells {
  /** Index of the cell row of each pixel row (-1 outside the rules), and of the cell column of each pixel column. */
  rowOf: Int32Array;
  colOf: Int32Array;
  columns: number;
  ink: Float64Array;
  covered: Float64Array;
}

/** Cell rows lie between consecutive horizontal rules and cell columns between consecutive vertical rules. */
function buildGridCells(width: number, height: number, hRules: readonly RuleBand[], vRules: readonly RuleBand[]): GridCells {
  const rowOf = new Int32Array(height).fill(-1);
  for (let i = 0; i + 1 < hRules.length; i++) rowOf.fill(i, hRules[i].pos, hRules[i + 1].pos);
  const colOf = new Int32Array(width).fill(-1);
  for (let j = 0; j + 1 < vRules.length; j++) colOf.fill(j, vRules[j].pos, vRules[j + 1].pos);
  const columns = Math.max(1, vRules.length - 1);
  const count = Math.max(1, hRules.length - 1) * columns;
  return { rowOf, colOf, columns, ink: new Float64Array(count), covered: new Float64Array(count) };
}

function countGridGlyphInk(
  v: PnmView,
  grid: GridBounds,
  masks: { rowRules: Uint8Array; colRules: Uint8Array; tiles: Uint8Array; tileCols: number },
  cells: GridCells
): { totalInk: number; coveredInk: number } {
  const maxGlyphRun = Math.max(MAX_GLYPH_RUN_FLOOR_PX, (v.width * MAX_GLYPH_RUN_WIDTH_SHARE) | 0);
  const yStart = Math.max(0, grid.top + GRID_INNER_MARGIN_PX);
  const yEnd = Math.min(v.height - 1, grid.bottom - GRID_INNER_MARGIN_PX);
  const xStart = Math.max(0, grid.left + GRID_INNER_MARGIN_PX);
  const xEnd = Math.min(v.width - 1, grid.right - GRID_INNER_MARGIN_PX);
  let totalInk = 0;
  let coveredInk = 0;
  for (let y = yStart; y <= yEnd; y++) {
    if (masks.rowRules[y] !== 0) continue;
    const tileRowBase = (y >>> TILE_SHIFT) * masks.tileCols;
    const cellRowBase = cells.rowOf[y] * cells.columns;
    let runStart = -1;
    for (let x = xStart; x <= xEnd + 1; x++) {
      const dark = x <= xEnd && masks.colRules[x] === 0 && isDarkPixel(v, x, y);
      if (dark && runStart < 0) runStart = x;
      else if (!dark && runStart >= 0) {
        const len = x - runStart;
        if (len >= MIN_GLYPH_RUN_PX && len <= maxGlyphRun) {
          let covered = 0;
          for (let rx = runStart; rx < x; rx++) covered += masks.tiles[tileRowBase + (rx >>> TILE_SHIFT)];
          totalInk += len;
          coveredInk += covered;
          const column = cells.colOf[runStart];
          if (cells.rowOf[y] >= 0 && column >= 0) {
            cells.ink[cellRowBase + column] += len;
            cells.covered[cellRowBase + column] += covered;
          }
        }
        runStart = -1;
      }
    }
  }
  return { totalInk, coveredInk };
}

/** Whether a cell of the grid holds glyph ink that is mostly outside the word boxes. */
function hasDroppedCell(cells: GridCells): boolean {
  for (let k = 0; k < cells.ink.length; k++) {
    if (cells.ink[k] >= MIN_CELL_GLYPH_INK_PX && (cells.ink[k] - cells.covered[k]) / cells.ink[k] >= MIN_UNCOVERED_CELL_SHARE) return true;
  }
  return false;
}

interface DetectedRuledGrid {
  view: PnmView;
  grid: GridBounds;
  hRules: RuleBand[];
  vRules: RuleBand[];
}

function detectRuledGrid(pnmImage: Uint8Array): DetectedRuledGrid | null {
  const view = parsePnmView(pnmImage);
  if (!view) return null;
  const hRules = findHorizontalRules(view);
  if (hRules.length < MIN_H_RULES) return null;
  const grid: GridBounds = {
    top: hRules[0].pos,
    bottom: hRules[hRules.length - 1].pos,
    left: hRules.reduce((m, r) => Math.min(m, r.spanStart), view.width),
    right: hRules.reduce((m, r) => Math.max(m, r.spanEnd), 0),
  };
  if (grid.right <= grid.left) return null;
  const vRules = findVerticalRules(view, grid);
  if (vRules.length < MIN_V_RULES) return null;
  return { view, grid, hRules, vRules };
}

/**
 * Whether `pnmImage` contains a ruled table grid (`>= 3` horizontal rules and `>= 2` vertical rules)
 * in which at least 25% of non-rule character ink lies outside `lineBlocks` (in `pnmImage` pixels), or
 * in which one cell has 40% or more of its own ink (at least 40 pixels of it) outside them.
 */
export function hasUncoveredRuledTableInk(pnmImage: Uint8Array, lineBlocks: readonly OcrLineBlock[]): boolean {
  const detected = detectRuledGrid(pnmImage);
  if (!detected) return false;
  const { view, grid, hRules, vRules } = detected;
  const rowRules = buildRuleAxisMask(view.height, hRules);
  const colRules = buildRuleAxisMask(view.width, vRules);
  const { tiles, cols } = buildWordCoverageTiles(view.width, view.height, lineBlocks);
  const cells = buildGridCells(view.width, view.height, hRules, vRules);
  const { totalInk, coveredInk } = countGridGlyphInk(view, grid, { rowRules, colRules, tiles, tileCols: cols }, cells);
  if (totalInk < MIN_GRID_GLYPH_INK_PX) return false;
  return (totalInk - coveredInk) / totalInk >= MIN_UNCOVERED_INK_SHARE || hasDroppedCell(cells);
}

function clampIndex(value: number, upperExclusive: number): number {
  return Math.max(0, Math.min(upperExclusive - 1, Math.round(value)));
}

/**
 * Tags `lineBlocks` enclosed inside a detected ruled table grid (`>= 3` horizontal rules and `>= 2` vertical rules)
 * with `tableId` and `bbox.tableCell = { rowIndex, colIndex }` so `sortLineBlocksTopological` /
 * `sortTableBlocksReadingOrder` orders bordered table cells row-by-row instead of column-by-column.
 */
export function tagRuledTableCells(
  pnmImage: Uint8Array,
  lineBlocks: readonly OcrLineBlock[],
  tableId: string = 'ruled-table-0'
): { lineBlocks: OcrLineBlock[]; taggedCount: number } {
  if (lineBlocks.length < 2) return { lineBlocks: [...lineBlocks], taggedCount: 0 };
  const detected = detectRuledGrid(pnmImage);
  if (!detected) return { lineBlocks: [...lineBlocks], taggedCount: 0 };
  const { view, hRules, vRules } = detected;
  const cells = buildGridCells(view.width, view.height, hRules, vRules);
  let taggedCount = 0;
  const tagged = lineBlocks.map((block) => {
    const cx = clampIndex(block.bbox.x + block.bbox.width * 0.5, view.width);
    const cy = clampIndex(block.bbox.y + block.bbox.height * 0.5, view.height);
    const rowIndex = cells.rowOf[cy];
    const centerCol = cells.colOf[cx];
    if (rowIndex < 0 || centerCol < 0) return block;
    const inset = Math.min(GRID_INNER_MARGIN_PX, block.bbox.width * 0.25);
    const leftCol = cells.colOf[clampIndex(block.bbox.x + inset, view.width)];
    const rightCol = cells.colOf[clampIndex(block.bbox.x + block.bbox.width - inset, view.width)];
    const colIndex = leftCol >= 0 ? leftCol : centerCol;
    const colSpan = leftCol >= 0 && rightCol > leftCol ? rightCol - leftCol + 1 : 1;
    taggedCount++;
    return {
      ...block,
      tableId: block.tableId ?? tableId,
      bbox: {
        ...block.bbox,
        tableCell: {
          rowIndex,
          colIndex,
          ...(colSpan > 1 ? { colSpan } : {}),
        },
      },
    };
  });
  return { lineBlocks: tagged, taggedCount };
}

/**
 * Projects row-ordered `lineBlocks` (after `tagRuledTableCells` + `sortLineBlocksTopological`) into plain-text lines
 * where cells sharing the same `(tableId, rowIndex)` appear on one visual row left-to-right.
 */
export function buildRuledTableTextLines(sortedBlocks: readonly OcrLineBlock[]): { lines: string[]; text: string } {
  const lines: string[] = [];
  let activeRowKey: string | null = null;
  let activeRowParts: string[] = [];
  const flushRow = (): void => {
    if (activeRowParts.length > 0) {
      lines.push(activeRowParts.join(' '));
      activeRowParts = [];
    }
    activeRowKey = null;
  };
  for (const block of sortedBlocks) {
    const text = (block.text || '').trim();
    if (!text) continue;
    const tc = block.bbox.tableCell;
    if (block.tableId !== undefined && tc !== undefined) {
      const key = `${String(block.tableId)}:${tc.rowIndex}`;
      if (key !== activeRowKey) {
        flushRow();
        activeRowKey = key;
      }
      activeRowParts.push(text);
    } else {
      flushRow();
      lines.push(text);
    }
  }
  flushRow();
  return { lines, text: lines.join('\n') };
}

/**
 * Clean-room borderless table column recovery via whitespace-gutter vertical projection.
 * Modeled on `jsvine/pdfplumber` (MIT) word-gap clustering and `docling-project/docling`
 * (MIT/Apache-2.0) tabular cell projection, implemented from scratch without copying code.
 */
const BORDERLESS_MIN_ROWS = 3;
const BORDERLESS_MIN_GUTTERS = 2;
const BORDERLESS_STRONG_GUTTERS = 3;
const BORDERLESS_MAX_PROJECTION_BINS = 4096;
const BORDERLESS_MIN_GUTTER_PX = 12;
const BORDERLESS_GUTTER_HEIGHT_FACTOR = 1.15;
const BORDERLESS_ROW_CENTER_FACTOR = 0.6;
const BORDERLESS_MIN_ROW_OVERLAP = 0.4;
const BORDERLESS_MIN_MULTI_COL_ROW_SHARE = 0.7;
const BORDERLESS_MIN_COL_OCCUPANCY = 0.5;
const BORDERLESS_STRONG_COL_OCCUPANCY = 0.7;
const BORDERLESS_NUMERIC_CELL_SHARE = 0.5;
const BORDERLESS_THREE_COL_NUMERIC_SHARE = 0.6;
const BORDERLESS_MAX_PROSE_MEDIAN_WORDS = 5;
const BORDERLESS_MAX_TEXT_ONLY_MEDIAN_WORDS = 3;
const BORDERLESS_OUTLIER_ROW_FRACTION = 0.1;
const NUMERIC_TABULAR_TOKEN =
  /^[+\-−]?[$€£¥₩]?\s*\d{1,3}(?:[,\s]\d{3})*(?:\.\d+)?%?$|^[+\-−]?[$€£¥₩]?\d+(?:\.\d+)?%?$|^[$€£¥₩]\s*\d/;

interface WordToken {
  readonly text: string;
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly lineIndex: number;
}

interface RowChunk {
  readonly text: string;
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly wordCount: number;
}

interface VisualRow {
  readonly y0: number;
  readonly y1: number;
  readonly x0: number;
  readonly x1: number;
  readonly chunks: RowChunk[];
  readonly lineIndices: number[];
}

export interface DetectedBorderlessTable {
  readonly bbox: OcrBBox;
  readonly columnWidths: number[];
  readonly rows: string[][];
  readonly hasHeader: boolean;
  readonly lineIndices: number[];
  readonly tableBlock: TableBlock;
}

function isNumericCell(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  return NUMERIC_TABULAR_TOKEN.test(trimmed);
}

function extractWordTokens(lineBlocks: readonly OcrLineBlock[]): WordToken[] {
  const tokens: WordToken[] = [];
  for (let lineIndex = 0; lineIndex < lineBlocks.length; lineIndex++) {
    const block = lineBlocks[lineIndex];
    if (block.words.length > 0) {
      for (const word of block.words) {
        const text = word.text.trim();
        if (!text || word.bbox.width <= 0 || word.bbox.height <= 0) continue;
        tokens.push({
          text,
          x0: word.bbox.x,
          y0: word.bbox.y,
          x1: word.bbox.x + word.bbox.width,
          y1: word.bbox.y + word.bbox.height,
          lineIndex,
        });
      }
    } else if (block.text.trim() !== '' && block.bbox.width > 0 && block.bbox.height > 0) {
      tokens.push({
        text: block.text.trim(),
        x0: block.bbox.x,
        y0: block.bbox.y,
        x1: block.bbox.x + block.bbox.width,
        y1: block.bbox.y + block.bbox.height,
        lineIndex,
      });
    }
  }
  return tokens;
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
}

function groupTokensIntoVisualRows(tokens: readonly WordToken[], medianHeight: number): VisualRow[] {
  const sorted = [...tokens].sort((a, b) => (a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2 || a.x0 - b.x0);
  const tolerance = Math.max(4, medianHeight * BORDERLESS_ROW_CENTER_FACTOR);
  const groups: WordToken[][] = [];
  const centers: number[] = [];

  for (const token of sorted) {
    const cy = (token.y0 + token.y1) / 2;
    let matched = -1;
    for (let i = groups.length - 1; i >= 0; i--) {
      const sample = groups[i][0];
      const overlap = Math.min(token.y1, sample.y1) - Math.max(token.y0, sample.y0);
      const minH = Math.min(token.y1 - token.y0, sample.y1 - sample.y0);
      if (Math.abs(cy - centers[i]) <= tolerance || (minH > 0 && overlap / minH >= BORDERLESS_MIN_ROW_OVERLAP)) {
        matched = i;
        break;
      }
      if (cy - centers[i] > tolerance * 2) break;
    }
    if (matched >= 0) {
      groups[matched].push(token);
      centers[matched] = (centers[matched] * (groups[matched].length - 1) + cy) / groups[matched].length;
    } else {
      groups.push([token]);
      centers.push(cy);
    }
  }

  const minGutter = Math.max(BORDERLESS_MIN_GUTTER_PX, Math.round(medianHeight * BORDERLESS_GUTTER_HEIGHT_FACTOR));
  return groups.map((rowTokens) => {
    rowTokens.sort((a, b) => a.x0 - b.x0);
    const chunks: RowChunk[] = [];
    const lineSet = new Set<number>();
    let curText = rowTokens[0].text;
    let curX0 = rowTokens[0].x0;
    let curY0 = rowTokens[0].y0;
    let curX1 = rowTokens[0].x1;
    let curY1 = rowTokens[0].y1;
    let curWords = 1;
    lineSet.add(rowTokens[0].lineIndex);

    for (let i = 1; i < rowTokens.length; i++) {
      const tok = rowTokens[i];
      lineSet.add(tok.lineIndex);
      if (tok.x0 - curX1 < minGutter) {
        curText += ` ${tok.text}`;
        curX1 = Math.max(curX1, tok.x1);
        curY0 = Math.min(curY0, tok.y0);
        curY1 = Math.max(curY1, tok.y1);
        curWords++;
      } else {
        chunks.push({ text: curText, x0: curX0, y0: curY0, x1: curX1, y1: curY1, wordCount: curWords });
        curText = tok.text;
        curX0 = tok.x0;
        curY0 = tok.y0;
        curX1 = tok.x1;
        curY1 = tok.y1;
        curWords = 1;
      }
    }
    chunks.push({ text: curText, x0: curX0, y0: curY0, x1: curX1, y1: curY1, wordCount: curWords });
    const y0 = Math.min(...chunks.map((c) => c.y0));
    const y1 = Math.max(...chunks.map((c) => c.y1));
    const x0 = chunks[0].x0;
    const x1 = chunks[chunks.length - 1].x1;
    return { y0, y1, x0, x1, chunks, lineIndices: [...lineSet] };
  });
}

function projectVerticalGutters(
  rows: readonly VisualRow[],
  minX: number,
  maxX: number,
  minGutterPx: number
): number[] {
  const span = maxX - minX;
  if (span <= minGutterPx * 2) return [];
  const scale = span > BORDERLESS_MAX_PROJECTION_BINS ? BORDERLESS_MAX_PROJECTION_BINS / span : 1;
  const bins = Math.max(1, Math.ceil(span * scale));
  const occ = new Uint16Array(bins);
  for (const row of rows) {
    for (const chunk of row.chunks) {
      const b0 = Math.max(0, Math.floor((chunk.x0 - minX) * scale));
      const b1 = Math.min(bins, Math.ceil((chunk.x1 - minX) * scale));
      for (let b = b0; b < b1; b++) occ[b]++;
    }
  }
  const minBins = Math.max(2, Math.round(minGutterPx * scale));
  const scanValleys = (maxOcc: number): number[] => {
    let firstOcc = 0;
    while (firstOcc < bins && occ[firstOcc] <= maxOcc) firstOcc++;
    let lastOcc = bins - 1;
    while (lastOcc >= 0 && occ[lastOcc] <= maxOcc) lastOcc--;
    const cuts: number[] = [];
    let gapStart = -1;
    for (let b = firstOcc; b <= lastOcc + 1; b++) {
      const empty = b <= lastOcc && occ[b] <= maxOcc;
      if (empty && gapStart < 0) gapStart = b;
      else if (!empty && gapStart >= 0) {
        if (b - gapStart >= minBins) {
          const midBin = (gapStart + b) / 2;
          cuts.push(minX + midBin / scale);
        }
        gapStart = -1;
      }
    }
    return cuts;
  };
  const strictCuts = scanValleys(0);
  if (strictCuts.length >= BORDERLESS_MIN_GUTTERS) return strictCuts;
  const maxOutliers = Math.floor(rows.length * BORDERLESS_OUTLIER_ROW_FRACTION);
  return maxOutliers >= 1 ? scanValleys(maxOutliers) : strictCuts;
}

function makeCellParagraph(text: string): ParagraphBlock {
  return {
    type: 'paragraph',
    runs: text ? [{ text, bold: false, italic: false, monospace: false }] : [],
    rtl: false,
    align: 'left',
  };
}

/** Builds a DocumentModel `TableBlock` from a detected borderless table grid. */
export function buildBorderlessTableBlock(
  rows: readonly (readonly string[])[],
  columnWidths: readonly number[],
  hasHeader: boolean
): TableBlock {
  const tableRows: TableCellBlock[][] = rows.map((row, rowIndex) =>
    row.map((cellText) => ({
      paragraphs: [makeCellParagraph(cellText)],
      colSpan: 1,
      rowSpan: 1,
      continuation: false,
      header: hasHeader && rowIndex === 0,
    }))
  );
  return {
    type: 'table',
    rows: tableRows,
    columnWidths: [...columnWidths],
    bordered: false,
  };
}

function evaluateCandidateBand(
  band: readonly VisualRow[],
  medianHeight: number
): DetectedBorderlessTable | null {
  if (band.length < BORDERLESS_MIN_ROWS) return null;
  const minX = Math.min(...band.map((r) => r.x0));
  const maxX = Math.max(...band.map((r) => r.x1));
  const minGutterPx = Math.max(BORDERLESS_MIN_GUTTER_PX, Math.round(medianHeight * BORDERLESS_GUTTER_HEIGHT_FACTOR));
  const cuts = projectVerticalGutters(band, minX, maxX, minGutterPx);
  if (cuts.length < BORDERLESS_MIN_GUTTERS) return null;

  const colCount = cuts.length + 1;
  const grid: string[][] = [];
  const colFilled = new Uint32Array(colCount);
  const colNumeric = new Uint32Array(colCount);
  const cellWordCounts: number[] = [];
  let multiColRows = 0;

  for (let rowIdx = 0; rowIdx < band.length; rowIdx++) {
    const row = band[rowIdx];
    const cells = new Array<string>(colCount).fill('');
    for (const chunk of row.chunks) {
      const cx = (chunk.x0 + chunk.x1) / 2;
      let col = 0;
      while (col < cuts.length && cx >= cuts[col]) col++;
      cells[col] = cells[col] ? `${cells[col]} ${chunk.text}` : chunk.text;
    }
    let filledInRow = 0;
    for (let c = 0; c < colCount; c++) {
      if (cells[c] !== '') {
        filledInRow++;
        colFilled[c]++;
        cellWordCounts.push(cells[c].split(/\s+/).filter(Boolean).length);
        if (rowIdx > 0 && isNumericCell(cells[c])) colNumeric[c]++;
      }
    }
    if (filledInRow >= 2) multiColRows++;
    grid.push(cells);
  }

  if (multiColRows / band.length < BORDERLESS_MIN_MULTI_COL_ROW_SHARE) return null;
  const minOcc = Math.max(2, Math.ceil(band.length * BORDERLESS_MIN_COL_OCCUPANCY));
  for (let c = 0; c < colCount; c++) {
    if (colFilled[c] < minOcc) return null;
  }

  const dataRowCount = Math.max(1, band.length - 1);
  const numericShareThreshold =
    cuts.length >= BORDERLESS_STRONG_GUTTERS ? BORDERLESS_NUMERIC_CELL_SHARE : BORDERLESS_THREE_COL_NUMERIC_SHARE;
  let numericColumns = 0;
  for (let c = 0; c < colCount; c++) {
    const dataFilled = Math.max(1, colFilled[c] - (grid[0][c] !== '' ? 1 : 0));
    if (colNumeric[c] / Math.min(dataRowCount, dataFilled) >= numericShareThreshold && colNumeric[c] >= 2) {
      numericColumns++;
    }
  }

  const medianCellWords = medianOf(cellWordCounts);
  const strongOccupancy = Array.from(colFilled).every((count) => count / band.length >= BORDERLESS_STRONG_COL_OCCUPANCY);
  const isTabular =
    (numericColumns >= 1 && medianCellWords <= BORDERLESS_MAX_PROSE_MEDIAN_WORDS) ||
    (cuts.length >= BORDERLESS_STRONG_GUTTERS && strongOccupancy && medianCellWords <= BORDERLESS_MAX_TEXT_ONLY_MEDIAN_WORDS);
  if (!isTabular) return null;

  const firstRowNumeric = grid[0].filter((cell) => isNumericCell(cell)).length;
  const hasHeader = firstRowNumeric === 0 && numericColumns >= 1;
  const boundaries = [minX, ...cuts, maxX];
  const columnWidths = boundaries.slice(1).map((end, idx) => Math.max(1, Math.round(end - boundaries[idx])));
  const y0 = Math.min(...band.map((r) => r.y0));
  const y1 = Math.max(...band.map((r) => r.y1));
  const lineIndices = [...new Set(band.flatMap((r) => r.lineIndices))].sort((a, b) => a - b);

  return {
    bbox: { x: minX, y: y0, width: Math.max(1, maxX - minX), height: Math.max(1, y1 - y0) },
    columnWidths,
    rows: grid,
    hasHeader,
    lineIndices,
    tableBlock: buildBorderlessTableBlock(grid, columnWidths, hasHeader),
  };
}

/**
 * Detects borderless tables from OCR line/word geometry by projecting vertical whitespace gutters
 * across consecutive multi-column rows. Returns structured `TableBlock`s while staying silent on
 * multi-column prose newsletters (`twocol`).
 */
export function detectBorderlessTablesFromLines(
  lineBlocks: readonly OcrLineBlock[],
  _pageWidth?: number
): DetectedBorderlessTable[] {
  const tokens = extractWordTokens(lineBlocks);
  if (tokens.length < BORDERLESS_MIN_ROWS * 3) return [];
  const medianHeight = medianOf(tokens.map((t) => t.y1 - t.y0));
  if (medianHeight <= 0) return [];
  const visualRows = groupTokensIntoVisualRows(tokens, medianHeight);
  if (visualRows.length < BORDERLESS_MIN_ROWS) return [];

  const tables: DetectedBorderlessTable[] = [];
  const maxRowGap = Math.max(medianHeight * 3.5, 48);
  let bandStart = -1;

  const flushBand = (end: number): void => {
    if (bandStart < 0 || end - bandStart < BORDERLESS_MIN_ROWS) {
      bandStart = -1;
      return;
    }
    const detected = evaluateCandidateBand(visualRows.slice(bandStart, end), medianHeight);
    if (detected) tables.push(detected);
    bandStart = -1;
  };

  for (let i = 0; i < visualRows.length; i++) {
    const row = visualRows[i];
    const tabularCandidate = row.chunks.length >= 2;
    const largeGap = i > 0 && row.y0 - visualRows[i - 1].y1 > maxRowGap;
    if (!tabularCandidate) {
      flushBand(i);
      continue;
    }
    if (bandStart >= 0 && largeGap) {
      flushBand(i);
    }
    if (bandStart < 0) bandStart = i;
  }
  flushBand(visualRows.length);

  return tables;
}

/** Hard bounds on reconstructed OCR table dimensions (fail-closed against malformed cell indices). */
const MAX_OCR_TABLE_ROWS = 4096;
const MAX_OCR_TABLE_COLS = 256;

export interface ExtractedOcrTable {
  readonly bbox: OcrBBox;
  readonly rows: string[][];
  readonly merges: SheetMerge[];
  readonly hasHeader: boolean;
  readonly bordered: boolean;
  readonly lineIndices: number[];
  readonly tableBlock: TableBlock;
}

interface RuledTableGroup {
  entries: Array<{ index: number; block: OcrLineBlock }>;
}

interface RuledCellSpan {
  colSpan: number;
  rowSpan: number;
  covered: boolean;
}

function measureRuledGroupDimensions(
  entries: RuledTableGroup['entries']
): { rowCount: number; colCount: number } | null {
  let maxRow = -1;
  let maxCol = -1;
  for (const { block } of entries) {
    const tc = block.bbox.tableCell;
    if (!tc) continue;
    const rowEnd = tc.rowIndex + Math.max(1, tc.rowSpan ?? 1) - 1;
    const colEnd = tc.colIndex + Math.max(1, tc.colSpan ?? 1) - 1;
    if (tc.rowIndex < 0 || tc.colIndex < 0 || rowEnd >= MAX_OCR_TABLE_ROWS || colEnd >= MAX_OCR_TABLE_COLS) {
      return null;
    }
    if (rowEnd > maxRow) maxRow = rowEnd;
    if (colEnd > maxCol) maxCol = colEnd;
  }
  const rowCount = maxRow + 1;
  const colCount = maxCol + 1;
  return rowCount >= 1 && colCount >= 2 ? { rowCount, colCount } : null;
}

function populateRuledTableGrid(
  entries: RuledTableGroup['entries'],
  rowCount: number,
  colCount: number
) {
  const cellLines: string[][][] = Array.from({ length: rowCount }, () =>
    Array.from({ length: colCount }, () => [])
  );
  const cellSpans: RuledCellSpan[][] = Array.from({ length: rowCount }, () =>
    Array.from({ length: colCount }, () => ({ colSpan: 1, rowSpan: 1, covered: false }))
  );
  const colMinX = new Float64Array(colCount).fill(Infinity);
  const colMaxX = new Float64Array(colCount).fill(-Infinity);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const lineIndices: number[] = [];

  for (const { index, block } of entries) {
    const tc = block.bbox.tableCell;
    if (!tc) continue;
    lineIndices.push(index);
    const text = (block.text || '').trim();
    const r = tc.rowIndex;
    const c = tc.colIndex;
    const colSpan = Math.min(colCount - c, Math.max(1, tc.colSpan ?? 1));
    const rowSpan = Math.min(rowCount - r, Math.max(1, tc.rowSpan ?? 1));
    if (text) cellLines[r][c].push(text);
    cellSpans[r][c].colSpan = Math.max(cellSpans[r][c].colSpan, colSpan);
    cellSpans[r][c].rowSpan = Math.max(cellSpans[r][c].rowSpan, rowSpan);
    const right = block.bbox.x + block.bbox.width;
    const bottom = block.bbox.y + block.bbox.height;
    if (colSpan === 1) {
      colMinX[c] = Math.min(colMinX[c], block.bbox.x);
      colMaxX[c] = Math.max(colMaxX[c], right);
    }
    minX = Math.min(minX, block.bbox.x);
    minY = Math.min(minY, block.bbox.y);
    maxX = Math.max(maxX, right);
    maxY = Math.max(maxY, bottom);
  }
  return { cellLines, cellSpans, colMinX, colMaxX, minX, minY, maxX, maxY, lineIndices };
}

function markCoveredSpanCells(
  cellSpans: RuledCellSpan[][],
  row: number,
  col: number,
  rowSpan: number,
  colSpan: number
): void {
  const rowLimit = Math.min(cellSpans.length, row + rowSpan);
  const colLimit = Math.min(cellSpans[0].length, col + colSpan);
  for (let rr = row; rr < rowLimit; rr++) {
    for (let cc = col; cc < colLimit; cc++) {
      if (rr === row && cc === col) continue;
      cellSpans[rr][cc].covered = true;
    }
  }
}

function collectRuledTableMerges(cellSpans: RuledCellSpan[][], rowCount: number, colCount: number): SheetMerge[] {
  const merges: SheetMerge[] = [];
  for (let r = 0; r < rowCount; r++) {
    for (let c = 0; c < colCount; c++) {
      const span = cellSpans[r][c];
      if (span.covered || (span.colSpan <= 1 && span.rowSpan <= 1)) continue;
      merges.push({ row: r, column: c, rowSpan: span.rowSpan, columnSpan: span.colSpan });
      markCoveredSpanCells(cellSpans, r, c, span.rowSpan, span.colSpan);
    }
  }
  return merges;
}

function buildRuledTableRows(
  rows: readonly string[][],
  cellSpans: readonly RuledCellSpan[][],
  colCount: number,
  hasHeader: boolean
): TableCellBlock[][] {
  return rows.map((row, r) => {
    const outRow: TableCellBlock[] = [];
    for (let c = 0; c < colCount; c++) {
      const span = cellSpans[r][c];
      if (span.covered) {
        // Horizontal continuation cells are omitted because the preceding cell carries `colSpan`;
        // vertical continuation cells remain as `continuation: true` slots in the grid.
        const coveredByLeft = c > 0 && !cellSpans[r][c - 1].covered && cellSpans[r][c - 1].colSpan > 1;
        if (coveredByLeft) continue;
        outRow.push({
          paragraphs: [makeCellParagraph('')],
          colSpan: 1,
          rowSpan: 1,
          continuation: true,
          header: hasHeader && r === 0,
        });
        continue;
      }
      outRow.push({
        paragraphs: [makeCellParagraph(row[c])],
        colSpan: span.colSpan,
        rowSpan: span.rowSpan,
        continuation: false,
        header: hasHeader && r === 0,
      });
    }
    return outRow;
  });
}

function buildRuledTableFromGroup(group: RuledTableGroup): ExtractedOcrTable | null {
  const dims = measureRuledGroupDimensions(group.entries);
  if (!dims) return null;
  const { rowCount, colCount } = dims;
  const { cellLines, cellSpans, colMinX, colMaxX, minX, minY, maxX, maxY, lineIndices } =
    populateRuledTableGrid(group.entries, rowCount, colCount);
  const merges = collectRuledTableMerges(cellSpans, rowCount, colCount);

  const rows: string[][] = Array.from({ length: rowCount }, (_, r) =>
    Array.from({ length: colCount }, (_, c) => (cellSpans[r][c].covered ? '' : cellLines[r][c].join('\n')))
  );
  const nonEmptyRows = rows.filter((row) => row.some((cell) => cell !== '')).length;
  if (nonEmptyRows < 2) return null;

  const firstRowNumeric = rows[0].filter((cell) => isNumericCell(cell)).length;
  const hasHeader = rowCount >= 2 && rows[0].some((cell) => cell !== '') && firstRowNumeric === 0;
  const totalWidth = Math.max(colCount, maxX - minX);
  const defaultColW = Math.max(1, Math.round(totalWidth / colCount));
  const columnWidths = Array.from({ length: colCount }, (_, c) =>
    Number.isFinite(colMinX[c]) && colMaxX[c] > colMinX[c] ? Math.max(1, Math.round(colMaxX[c] - colMinX[c])) : defaultColW
  );
  const tableRows = buildRuledTableRows(rows, cellSpans, colCount, hasHeader);

  lineIndices.sort((a, b) => a - b);
  return {
    bbox: {
      x: Number.isFinite(minX) ? minX : 0,
      y: Number.isFinite(minY) ? minY : 0,
      width: Number.isFinite(maxX - minX) ? Math.max(1, maxX - minX) : 1,
      height: Number.isFinite(maxY - minY) ? Math.max(1, maxY - minY) : 1,
    },
    rows,
    merges,
    hasHeader,
    bordered: true,
    lineIndices,
    tableBlock: {
      type: 'table',
      rows: tableRows,
      columnWidths,
      bordered: true,
    },
  };
}

/**
 * Reconstructs structured multi-column tables from `lineBlocks` that were tagged with `tableId` and
 * `bbox.tableCell` (e.g. by `tagRuledTableCells`).
 */
export function extractRuledTablesFromLines(lineBlocks: readonly OcrLineBlock[]): ExtractedOcrTable[] {
  const groups = new Map<string, RuledTableGroup>();
  for (let i = 0; i < lineBlocks.length; i++) {
    const block = lineBlocks[i];
    if (block.tableId === undefined || block.bbox.tableCell === undefined) continue;
    const key = String(block.tableId);
    let group = groups.get(key);
    if (!group) {
      group = { entries: [] };
      groups.set(key, group);
    }
    group.entries.push({ index: i, block });
  }
  const tables: ExtractedOcrTable[] = [];
  for (const group of groups.values()) {
    const built = buildRuledTableFromGroup(group);
    if (built) tables.push(built);
  }
  tables.sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
  return tables;
}

/**
 * Extracts all structured tables from a single OCR page: pre-tagged ruled grids first, then
 * whitespace-gutter borderless tables on the remaining lines, sorted top-to-bottom.
 */
export function extractOcrTablesFromResult(
  ocr: Pick<OcrResult, 'lineBlocks' | 'imageWidth'>
): ExtractedOcrTable[] {
  const lineBlocks = ocr.lineBlocks ?? [];
  if (lineBlocks.length < 2) return [];
  const ruled = extractRuledTablesFromLines(lineBlocks);
  const consumed = new Set<number>(ruled.flatMap((t) => t.lineIndices));

  const remainingIndices: number[] = [];
  const remainingBlocks: OcrLineBlock[] = [];
  for (let i = 0; i < lineBlocks.length; i++) {
    if (consumed.has(i)) continue;
    remainingIndices.push(i);
    remainingBlocks.push(lineBlocks[i]);
  }
  const borderless = detectBorderlessTablesFromLines(remainingBlocks, ocr.imageWidth).map(
    (table): ExtractedOcrTable => ({
      bbox: table.bbox,
      rows: table.rows,
      merges: [],
      hasHeader: table.hasHeader,
      bordered: false,
      lineIndices: table.lineIndices.map((localIdx) => remainingIndices[localIdx]),
      tableBlock: table.tableBlock,
    })
  );

  const combined = [...ruled, ...borderless];
  combined.sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
  return combined;
}

/** Converts an `ExtractedOcrTable` into typed `SheetCell[][]` rows (`null` for empty cells). */
export function ocrTableSheetRows(table: ExtractedOcrTable): SheetCell[][] {
  return table.rows.map((row) => row.map((cell) => (cell === '' ? null : cell)));
}

/**
 * Projects plain-text lines in visual row-wise reading order when `detectBorderlessTablesFromLines`
 * finds one or more borderless tables on the page, keeping non-table header/footer lines in place.
 * Returns `null` when no borderless table is detected (zero effect on prose or multi-column pages).
 */
export function projectBorderlessTableText(
  lineBlocks: readonly OcrLineBlock[],
  pageWidth?: number
): { text: string; lines: string[] } | null {
  if (lineBlocks.length === 0) return null;
  const tables = detectBorderlessTablesFromLines(lineBlocks, pageWidth);
  if (tables.length === 0) return null;

  const consumed = new Set<number>();
  for (const table of tables) {
    for (const idx of table.lineIndices) consumed.add(idx);
  }

  const sections: Array<{ y: number; lines: string[] }> = [];
  for (const table of tables) {
    const rowLines = table.rows
      .map((row) => row.map((cell) => cell.trim()).filter(Boolean).join(' '))
      .filter((line) => line.length > 0);
    if (rowLines.length > 0) {
      sections.push({ y: table.bbox.y, lines: rowLines });
    }
  }
  for (let i = 0; i < lineBlocks.length; i++) {
    if (consumed.has(i)) continue;
    const text = (lineBlocks[i].text || '').trim();
    if (text.length > 0) {
      sections.push({ y: lineBlocks[i].bbox.y, lines: [text] });
    }
  }
  sections.sort((a, b) => a.y - b.y);
  const lines = sections.flatMap((section) => section.lines);
  if (lines.length === 0) return null;
  return { text: lines.join('\n'), lines };
}
