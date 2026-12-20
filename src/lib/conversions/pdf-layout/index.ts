import type { PdfContentFont, PdfContentImage, PdfContentItem, PdfPageContent } from '../pdf-text-types';
import type {
  Block,
  DocumentImage,
  Inline,
  DocumentMargins,
  DocumentModel,
  HeadingBlock,
  ListBlock,
  PageShape,
  ParagraphBlock,
  ParagraphFormat,
  Section,
  TableBlock,
  TableCellBlock,
} from '../document-model/model';
import { isRightToLeftRegion, orderRows, type LineGroup } from './columns';
import { buildRows } from './lines';
import { LayoutBudget } from './limits';
import { pageCounterBlocks, type CounterForm, type FurnitureLine } from './page-counters';
import { builderOf, continuesInNextFlow, type ParagraphBuilder, paragraphsOfFlow } from './paragraphs';
import { extractFurnitureShapes, hangShapes, pageBackgroundShape, pageShadowOf, type BlockOrigin, type BodyBlocks } from './figures';
import { hoistColumnGaps, irregularColumnPages, joinPictureColumns, PageFlow, pageSections, regularColumnGaps, type PageSetup } from './page-flow';
import { faceWidthPercents, setFaceWidths } from './face-width';
import { extraFramesOf, joinedWithGaps, paragraphsApart, PIECE_FRAME_BUDGET, standsApart } from './frame-segments';
import { visibleRules } from './hidden-rules';
import { WrapMetrics, writtenSize } from './wrap-fit';
import { hexOf, PageInk, readableRuns } from './ink';
import { assembleLists, bodySizeOf, headingLevels, inlineRuns } from './structure';
import { mergeTurnedLines, packTurnedFrames } from './turned-lines';
import { detectLatticeTables, detectStreamTables, tableSegment } from './tables';
import { extractVerticalLines, turnedBox } from './vertical';
import type { Box, DetectedTable, FontList, LayoutLine, Paragraph, Row, TableCell } from './types';

/**
 * Document structure from the positioned content of a PDF's pages: lines and rows, tables (ruled, then aligned),
 * columns and reading order, paragraphs, headings and lists. Pure functions over the content the text thread returns;
 * every page is bounded by a step budget (PDF_LAYOUT_MAX_STEPS_PER_PAGE) and its recursion depth by PDF_LAYOUT_MAX_DEPTH.
 */

export { PdfLayoutLimitError, PDF_LAYOUT_MAX_DEPTH, PDF_LAYOUT_MAX_STEPS_PER_PAGE } from './limits';

/** Default page margin in points when a page has no text to measure one from. */
const DEFAULT_MARGIN = 72;
const MIN_MARGIN = 18;
const MAX_MARGIN = 144;
/** An image is placed after the block it sits under when their horizontal extents overlap by this share of the image. */
const IMAGE_OVERLAP_SHARE = 0.2;
const COLUMN_FLOW_BASE = 10;

interface BlockMeta {
  columns: number;
  band: number;
}

export type PageBlock =
  | ({ kind: 'paragraph'; paragraph: Paragraph; full: boolean } & BlockMeta)
  | ({ kind: 'table'; table: DetectedTable } & BlockMeta)
  | ({ kind: 'image'; image: PdfContentImage; imageId: number; pageNumber: number } & BlockMeta);

export interface PageLayout {
  page: PdfPageContent;
  blocks: PageBlock[];
  /** Extent of the page's body text. */
  bounds: { x0: number; y0: number; x1: number; y1: number } | null;
}

function textBounds(items: PdfContentItem[]): PageLayout['bounds'] {
  const body = items.filter((item) => !item.angled && item.text.trim() !== '');
  if (body.length === 0) return null;
  return {
    x0: Math.min(...body.map((item) => item.x)),
    x1: Math.max(...body.map((item) => item.x + item.width)),
    y0: Math.min(...body.map((item) => item.baseline - item.size)),
    y1: Math.max(...body.map((item) => item.baseline)),
  };
}

function tableRow(table: DetectedTable): Row {
  return { segments: [tableSegment(table)], baseline: table.box.y1, top: table.box.y0, bottom: table.box.y1, table };
}

/** Rows in reading order top to bottom: text rows by baseline, table rows by their top edge. */
function sortedRows(rows: Row[]): Row[] {
  const key = (row: Row): number => (row.table ? row.top : row.baseline);
  return [...rows].sort((a, b) => key(a) - key(b));
}

function angledParagraphs(items: PdfContentItem[], fonts: FontList, budget: LayoutBudget, flow: number, pageNumber: number): Paragraph[] {
  const angled = items.filter((item) => item.angled && item.text.trim() !== '');
  const paragraphs: Paragraph[] = [];
  for (const item of angled) {
    const rows = buildRows([{ ...item, angled: false }], fonts, budget);
    const lines = rows.map((row): LayoutLine => ({ ...row.segments[0], angled: true }));
    const found = paragraphsOfFlow(lines, flow, pageNumber, true);
    // A run that reads straight up or down the page is at its place on the page, not in a horizontal box at its baseline.
    const { turn } = item;
    paragraphs.push(...(turn ? found.map((paragraph) => turnedParagraph(paragraph, item, turn)) : found));
  }
  return paragraphs;
}

function turnedParagraph(paragraph: Paragraph, item: PdfContentItem, turn: NonNullable<PdfContentItem['turn']>): Paragraph {
  const box = turnedBox(item, turn);
  return { ...paragraph, box, lines: paragraph.lines.map((line) => ({ ...line, box, pageBox: box, baseline: item.x, turn })) };
}

class Counter {
  private value = 0;

  next(): number {
    return ++this.value;
  }
}

/** Foreground photographs and figures of a page, excluding full-page scans and full-width/height background strips. */
const PHOTO_OBSTACLE_MIN_SIDE = 24;
const PHOTO_OBSTACLE_MAX_PAGE_SHARE = 0.85;

function photoObstaclesOf(page: PdfPageContent): Box[] {
  const maxW = page.width * PHOTO_OBSTACLE_MAX_PAGE_SHARE;
  const maxH = page.height * PHOTO_OBSTACLE_MAX_PAGE_SHARE;
  const out: Box[] = [];
  for (const image of page.images) {
    if (image.width < PHOTO_OBSTACLE_MIN_SIDE || image.height < PHOTO_OBSTACLE_MIN_SIDE) continue;
    if (image.width >= maxW || image.height >= maxH) continue;
    out.push({ x0: image.x, y0: image.y, x1: image.x + image.width, y1: image.y + image.height });
  }
  return out;
}

/** The boxes of the shapes of a page that are paths (the lines and areas of a map or a drawing). */
function figurePathsOf(page: PdfPageContent): Box[] {
  return (page.shapes ?? []).filter((shape) => shape.path !== undefined).map((shape) => ({ x0: shape.x0, y0: shape.y0, x1: shape.x1, y1: shape.y1 }));
}

function layoutPage(page: PdfPageContent, fonts: FontList, flows: Counter, bandBase: number): PageLayout {
  const budget = new LayoutBudget(page.pageNumber);
  const vertical = extractVerticalLines(page.items, fonts, budget);
  const photoObstacles = photoObstaclesOf(page);
  const lattice = detectLatticeTables(visibleRules(page.rules, page.shapes), vertical.rest, fonts, budget, page.pageNumber, { photos: photoObstacles, figures: figurePathsOf(page) });
  let rows = buildRows(lattice.remaining, fonts, budget);
  rows = detectStreamTables(
    rows,
    fonts,
    budget,
    page.pageNumber,
    lattice.tables.map((table) => table.box),
    photoObstacles
  );
  rows = sortedRows([...rows, ...lattice.tables.map(tableRow)]);
  const groups: LineGroup[] = orderRows(rows, budget, isRightToLeftRegion(rows));

  const blocks: PageBlock[] = [];
  for (const group of groups) {
    const meta: BlockMeta = { columns: group.columns, band: group.band < 0 ? -1 : bandBase + group.band };
    if (group.table) {
      blocks.push({ kind: 'table', table: group.table, ...meta });
      continue;
    }
    const flow = flows.next();
    for (const paragraph of paragraphsOfFlow(group.lines, flow, page.pageNumber, group.full)) {
      blocks.push({ kind: 'paragraph', paragraph, full: group.full, ...meta });
    }
  }
  if (vertical.lines.length > 0) {
    const flow = flows.next();
    for (const paragraph of paragraphsOfFlow(vertical.lines, flow, page.pageNumber, true)) {
      const boxes = paragraph.lines.map((line) => line.pageBox!);
      const box = {
        x0: Math.min(...boxes.map((b) => b.x0)),
        x1: Math.max(...boxes.map((b) => b.x1)),
        y0: Math.min(...boxes.map((b) => b.y0)),
        y1: Math.max(...boxes.map((b) => b.y1)),
      };
      blocks.push({ kind: 'paragraph', paragraph: { ...paragraph, box }, full: true, columns: 1, band: -1 });
    }
  }
  for (const paragraph of angledParagraphs(page.items, fonts, budget, flows.next(), page.pageNumber)) {
    blocks.push({ kind: 'paragraph', paragraph, full: true, columns: 1, band: -1 });
  }
  return { page, blocks, bounds: textBounds(page.items) };
}

/**
 * The positioned blocks of every page as the layout pass finds them, with nothing taken out and nothing joined across pages: the
 * running headers and footers, page counters and the pieces of a table that goes on over a page stay where the page draws them. A
 * writer that keeps the page (slides) reads this; one that makes a flow (documents) reads `layoutPdf`.
 * @throws PdfLayoutLimitError when a page needs more than PDF_LAYOUT_MAX_STEPS_PER_PAGE steps.
 */
export function layoutPdfPages(pages: PdfPageContent[], fonts: PdfContentFont[]): PageLayout[] {
  const flows = new Counter();
  return pages.map((page, index) => layoutPage(page, fonts, flows, index * COLUMN_FLOW_BASE * 1000));
}

function blockBox(block: PageBlock): { x0: number; y0: number; x1: number; y1: number } {
  if (block.kind === 'paragraph') return block.paragraph.box;
  if (block.kind === 'table') return block.table.box;
  return { x0: block.image.x, y0: block.image.y, x1: block.image.x + block.image.width, y1: block.image.y + block.image.height };
}

/** Puts each image of a page before the first block below its top edge that shares horizontal space with it. */
function placeImages(layout: PageLayout, images: (DocumentImage | undefined)[]): void {
  layout.page.images.forEach((image, index) => {
    const decoded = images[index];
    if (!decoded) return;
    const entry: PageBlock = { kind: 'image', image, imageId: decoded.id, pageNumber: layout.page.pageNumber, columns: 1, band: -1 };
    const spans = (block: PageBlock): boolean => {
      const box = blockBox(block);
      const overlap = Math.min(box.x1, image.x + image.width) - Math.max(box.x0, image.x);
      return overlap > IMAGE_OVERLAP_SHARE * image.width;
    };
    const at = layout.blocks.findIndex((block) => block.kind !== 'image' && blockBox(block).y0 >= image.y - 1 && spans(block));
    if (at < 0) layout.blocks.push(entry);
    else layout.blocks.splice(at, 0, entry);
  });
}

/** Largest difference (points) between the column widths of a table and its continuation on the next page. */
const TABLE_WIDTH_TOLERANCE = 4;

/** Whether `next` is the rest of `last` on a following page: the same grid of columns. */
function continuesTable(last: DetectedTable, next: DetectedTable): boolean {
  if (next.pageNumber <= last.pageNumber || last.kind !== next.kind) return false;
  if (last.columnWidths.length !== next.columnWidths.length) return false;
  return last.columnWidths.every((width, index) => Math.abs(width - next.columnWidths[index]) <= TABLE_WIDTH_TOLERANCE);
}

function rowText(row: DetectedTable['rows'][number]): string {
  return row.map((cell) => cell.paragraphs.map((paragraph) => paragraph.text).join(' ')).join('|');
}

/** A table and the tables that continue it on the following pages, made one table when the run ends (a header repeated at the top of a continuation is not written twice). */
class TableRun {
  private readonly rows: TableCell[][];
  private y1: number;

  constructor(private readonly head: DetectedTable) {
    this.rows = [...head.rows];
    this.y1 = head.box.y1;
  }

  add(next: DetectedTable): void {
    const repeated = next.rows.length > 0 && this.rows.length > 0 && rowText(next.rows[0]) === rowText(this.rows[0]);
    for (let i = repeated ? 1 : 0; i < next.rows.length; i++) this.rows.push(next.rows[i]);
    this.y1 = Math.max(this.y1, next.box.y1);
  }

  finish(): DetectedTable {
    return { ...this.head, rows: this.rows, box: { ...this.head.box, y1: this.y1 } };
  }
}

type JoinMode = 'all' | 'tables' | 'page';

/** Whether `block` is a paragraph that may continue `last` under `join` and `apart`. */
function canContinueParagraph(last: PageBlock | undefined, block: PageBlock, join: JoinMode, apart: ReadonlySet<number>): last is ParagraphEntry {
  if (join === 'tables' || block.kind !== 'paragraph' || last?.kind !== 'paragraph') return false;
  // A full paragraph (vertical, angled, or one that fills its flow) never continues, and its stored box is not the one its lines give.
  if (last.paragraph.full || last.paragraph.flow === block.paragraph.flow) return false;
  if (join === 'all') return true;
  if (last.paragraph.pageNumber !== block.paragraph.pageNumber) return false;
  if (last.columns > 1 && block.columns > 1 && last.band !== block.band) return false;
  return !apart.has(last.paragraph.pageNumber) || last.paragraph.monospace;
}

/** Lines to append when `block` continues `last`, marking an inline column break when flow rises into the next column of the same band. */
function continuationLines(
  last: ParagraphEntry,
  block: ParagraphEntry,
  end: ReturnType<ParagraphBuilder['end']>,
  join: JoinMode,
  apart: ReadonlySet<number>
): readonly LayoutLine[] {
  const { lines } = block.paragraph;
  const risesToNextColumn = lines.length > 0 && lines[0].baseline < end.lastLine.baseline - end.size;
  const inlineBreak = join === 'page' && last.columns > 1 && block.columns > 1 && !apart.has(last.paragraph.pageNumber) && risesToNextColumn;
  return inlineBreak ? [{ ...lines[0], columnBreakBefore: true as const }, ...lines.slice(1)] : lines;
}

/**
 * Tables that continue on a following page become one, and with `'all'` so do paragraphs that continue into the next flow (column or page).
 * With `'page'` nothing is joined across a page, and paragraphs that continue into the next column of their page are, but on the pages `apart`
 * names (pages set by frames, where each column is a frame of its own), except fixed-pitch text, whose columns are the columns of a table of data.
 * A run of tables or of paragraphs that continue into one another is gathered once and made a table or a paragraph when the run ends:
 * building the merged block at every step copies the rows or the lines before it, which a document of pages that are each one open
 * paragraph, or one table, turns into work quadratic in the page count. The block that starts a run stays at the end of `joined` as it
 * was built until the run ends. A caller that keeps only the tables asks for `'tables'` and merges no paragraph. Exported for its tests.
 */
export function joinContinuations(blocks: PageBlock[], join: JoinMode = 'all', apart: ReadonlySet<number> = new Set()): PageBlock[] {
  const flowRight = new Map<number, number>();
  for (const block of blocks) {
    if (join !== 'tables' && block.kind === 'paragraph') {
      flowRight.set(block.paragraph.flow, Math.max(flowRight.get(block.paragraph.flow) ?? 0, block.paragraph.box.x1));
    }
  }
  const joined: PageBlock[] = [];
  let paragraphRun: ParagraphBuilder | undefined;
  let tableRun: TableRun | undefined;
  const finishRun = (): void => {
    const at = joined.length - 1;
    if (paragraphRun) joined[at] = { ...(joined[at] as ParagraphEntry), paragraph: paragraphRun.finish() };
    else if (tableRun) joined[at] = { ...(joined[at] as TableEntry), table: tableRun.finish() };
    paragraphRun = undefined;
    tableRun = undefined;
  };
  for (const block of blocks) {
    const last = joined[joined.length - 1];
    if (join !== 'page' && block.kind === 'table' && last?.kind === 'table' && continuesTable(last.table, block.table)) {
      tableRun ??= new TableRun(last.table);
      tableRun.add(block.table);
      continue;
    }
    if (canContinueParagraph(last, block, join, apart)) {
      const next = block as ParagraphEntry;
      const open = paragraphRun ?? builderOf(last.paragraph);
      const end = open.end();
      if (continuesInNextFlow(end, next.paragraph, flowRight.get(last.paragraph.flow) ?? end.x1)) {
        open.addAll(continuationLines(last, next, end, join, apart));
        paragraphRun = open;
        continue;
      }
    }
    finishRun();
    joined.push(block);
  }
  finishRun();
  return joined;
}

/** Runs without bold when the whole text is bold already because of its role (a heading, a table header). */
function plainWeight(runs: Inline[], applies: boolean): Inline[] {
  return applies ? runs.map((run) => ({ ...run, bold: false })) : runs;
}

/**
 * The fill behind a paragraph or heading and its runs with colours that can be read. A page read with colour paints text on fills:
 * the fill goes with the paragraph, and light text (white on a dark band) stays light only where a fill is carried.
 */
function inkOfParagraph(paragraph: Paragraph, runs: Inline[], ink: PageInk | undefined): { runs: Inline[]; shading?: string } {
  if (!ink?.active) return { runs };
  const fill = ink.fillBehind(paragraph.pageNumber, paragraph.box);
  const filled = fill !== undefined || ink.hasDarkPageBackground(paragraph.pageNumber);
  return { runs: readableRuns(runs, filled), ...(fill === undefined ? {} : { shading: hexOf(fill) }) };
}

function paragraphBlockOf(paragraph: Paragraph, bodySize: number, header = false, ink?: PageInk, cellFilled?: boolean): ParagraphBlock {
  const different = Math.abs(paragraph.size - bodySize) > 0.5;
  const runs = plainWeight(inlineRuns(paragraph.runs), header);
  // The paragraph of a shaded cell has the cell's fill, so the cell carries it and its text stays as it is.
  const painted = cellFilled === undefined ? inkOfParagraph(paragraph, runs, ink) : { runs: ink?.active ? readableRuns(runs, cellFilled) : runs };
  return { type: 'paragraph', ...painted, rtl: paragraph.rtl, align: 'left', ...(different ? { size: paragraph.size } : {}) };
}

/** The box of the text of a table cell: the union of the boxes of its paragraphs; null for an empty cell. */
function cellTextBox(cell: TableCell): Paragraph['box'] | null {
  const boxes = cell.paragraphs.map((paragraph) => paragraph.box);
  if (boxes.length === 0) return null;
  return { x0: Math.min(...boxes.map((b) => b.x0)), y0: Math.min(...boxes.map((b) => b.y0)), x1: Math.max(...boxes.map((b) => b.x1)), y1: Math.max(...boxes.map((b) => b.y1)) };
}

/** `block` set as its page set it, when the flow of a page is kept. */
function formatted<T extends { format?: ParagraphFormat }>(block: T, format: ParagraphFormat | undefined): T {
  if (format) block.format = format;
  return block;
}

/** The page's x of each column edge of a table: its left edge, then the right edge of every column. */
function columnEdgesOf(table: DetectedTable): number[] {
  const edges = [table.box.x0];
  for (const width of table.columnWidths) edges.push(edges[edges.length - 1] + width);
  return edges;
}

/** Points a row grows by when its text sets taller than the page's row. */
interface RowGrowth {
  total: number;
}

function tableBlockOf(table: DetectedTable, bodySize: number, ink?: PageInk, flow?: PageFlow, growth?: RowGrowth): TableBlock {
  const columnEdges = columnEdgesOf(table);
  const scale = flow?.tableScale(table.box.x1 - table.box.x0, table.pageNumber) ?? 1;
  const exactRows = table.rowEdges?.length === table.rows.length + 1;
  const rows: TableCellBlock[][] = table.rows.map((row, rowIndex) => {
    let column = 0;
    let needed = 0;
    const cells = row.map((cell) => {
      const box = ink?.active ? cellTextBox(cell) : null;
      const fill = box ? ink?.fillBehind(table.pageNumber, box) : undefined;
      const inCell = flow?.cell({ y0: table.rowEdges?.[rowIndex], y1: table.rowEdges?.[rowIndex + 1], x0: columnEdges[column], x1: columnEdges[column] + (columnEdges[column + cell.colSpan] - columnEdges[column]) * scale });
      column += cell.colSpan;
      const paragraphs = cell.paragraphs.map((paragraph) => {
        const format = inCell?.paragraph(paragraph, 1);
        return formatted(
          paragraphBlockOf(paragraph, bodySize, cell.header, ink, ink?.active ? fill !== undefined || ink.hasDarkPageBackground(table.pageNumber) : undefined),
          format
        );
      });
      const rowTop = table.rowEdges?.[rowIndex];
      if (inCell?.end !== undefined && rowTop !== undefined && cell.rowSpan <= 1) needed = Math.max(needed, inCell.end - rowTop);
      return {
        paragraphs,
        colSpan: cell.colSpan,
        rowSpan: cell.rowSpan,
        continuation: cell.continuation,
        header: cell.header,
        ...(fill === undefined ? {} : { shading: hexOf(fill) }),
      };
    });
    const height = (table.rowEdges?.[rowIndex + 1] ?? 0) - (table.rowEdges?.[rowIndex] ?? 0);
    // The writer sets the rows of a table that keeps its page at the page's heights (`rowHeights`, exact), so only a row without its own edges grows.
    if (growth && !exactRows) growth.total += Math.max(0, needed - height);
    return cells;
  });
  const rules = table.kind === 'lattice' ? ink?.borderOf(table) : null;
  return {
    type: 'table',
    rows,
    columnWidths: table.columnWidths,
    bordered: table.kind === 'lattice',
    ...(rules ? { border: { color: hexOf(rules.color), widthPt: rules.width } } : {}),
  };
}

/** Every paragraph the blocks hold, those of table cells too. */
function paragraphsIn(blocks: readonly PageBlock[]): Paragraph[] {
  return blocks.flatMap((block) => {
    if (block.kind === 'paragraph') return [block.paragraph];
    return block.kind === 'table' ? block.table.rows.flat().flatMap((cell) => cell.paragraphs) : [];
  });
}

/** The boxes of the tables each page draws as grids: its ruled tables but those that box labels in several colours. */
function gridBoxesOf(layouts: readonly PageLayout[], ink: PageInk): Map<number, Box[]> {
  const grids = new Map<number, Box[]>();
  for (const layout of layouts) {
    const boxes = layout.blocks.flatMap((block) => (block.kind === 'table' && !ink.boxesInColours(block.table) ? [block.table.box] : []));
    grids.set(layout.page.pageNumber, boxes);
  }
  return grids;
}

/** Where a run of paragraphs (a list) stood: its first page and the box of the paragraphs of that page. */
function originOfRun(paragraphs: Paragraph[]): BlockOrigin | null {
  if (paragraphs.length === 0) return null;
  const onFirst = paragraphs.filter((paragraph) => paragraph.pageNumber === paragraphs[0].pageNumber);
  return {
    pageNumber: paragraphs[0].pageNumber,
    box: { x0: Math.min(...onFirst.map((p) => p.box.x0)), y0: Math.min(...onFirst.map((p) => p.box.y0)), x1: Math.max(...onFirst.map((p) => p.box.x1)), y1: Math.max(...onFirst.map((p) => p.box.y1)) },
  };
}

function dominantFont(paragraphs: Paragraph[], fonts: FontList): DocumentModel['bodyFont'] {
  const weight = { serif: 0, sans: 0, monospace: 0 };
  const byName = new Map<string, PdfContentFont>();
  fonts.forEach((font) => byName.set(font.name, font));
  for (const paragraph of paragraphs) {
    const font = byName.get(paragraph.fontKey);
    if (font?.monospace) weight.monospace += paragraph.text.length;
    else if (font?.serif) weight.serif += paragraph.text.length;
    else weight.sans += paragraph.text.length;
  }
  if (weight.serif > weight.sans && weight.serif >= weight.monospace) return 'serif';
  if (weight.monospace > weight.sans) return 'monospace';
  return 'sans';
}

function headingSizesOf(levels: Map<Paragraph, number>): (number | undefined)[] {
  const sums: { total: number; count: number }[] = [];
  for (const [paragraph, level] of levels) {
    sums[level - 1] = sums[level - 1] ?? { total: 0, count: 0 };
    sums[level - 1].total += paragraph.size;
    sums[level - 1].count++;
  }
  return Array.from(sums, (entry) => (entry ? entry.total / entry.count : undefined));
}

function clampMargin(value: number): number {
  return Math.min(MAX_MARGIN, Math.max(MIN_MARGIN, value));
}

function marginsOf(layouts: PageLayout[]): DocumentMargins {
  const measured = layouts.filter((layout) => layout.bounds !== null);
  if (measured.length === 0) return { top: DEFAULT_MARGIN, right: DEFAULT_MARGIN, bottom: DEFAULT_MARGIN, left: DEFAULT_MARGIN };
  return {
    left: clampMargin(Math.min(...measured.map((layout) => layout.bounds!.x0))),
    top: clampMargin(Math.min(...measured.map((layout) => layout.bounds!.y0))),
    right: clampMargin(Math.min(...measured.map((layout) => layout.page.width - layout.bounds!.x1))),
    bottom: clampMargin(Math.min(...measured.map((layout) => layout.page.height - layout.bounds!.y1))),
  };
}

/** The page a block stands on. */
function pageOfBlock(block: PageBlock): number {
  if (block.kind === 'paragraph') return block.paragraph.pageNumber;
  if (block.kind === 'table') return block.table.pageNumber;
  return block.pageNumber;
}

/** What a document that keeps its pages needs of the tops of its pages (see `pageTopsOf`). */
interface PageTops {
  /** The top margin of each page that has a body: where its body starts. */
  margins: Map<number, number>;
  /** Where the body of each page starts once its running header is above it: the margin, or the foot of the header when that is lower. */
  starts: Map<number, number>;
}

/** The body of a page starts at its top margin, or below its running header when that is lower; a page may start higher than the others. */
function pageTopsOf(body: PageBlock[], header: Paragraph[], headerPages: ReadonlySet<number>, bodySize: number): PageTops {
  const margins = new Map<number, number>();
  for (const block of body) {
    const page = pageOfBlock(block);
    margins.set(page, Math.min(margins.get(page) ?? Infinity, Math.max(0, blockBox(block).y0)));
  }
  let headerFoot = 0;
  if (header.length > 0) {
    const headerBoxFoot = Math.max(...header.map((paragraph) => paragraph.box.y1));
    // The office suite sets each running header row at 1.15 * size (`atLeast`) from `headerDistancePt`, which can sit 1-2 pt lower than the PDF's tight glyph box.
    const headerTop = Math.max(0, Math.min(...header.map((paragraph) => paragraph.box.y0)));
    const headerHeight = furnitureRowsOf(header).reduce((sum, row) => sum + (row.size > 0 ? row.size : bodySize) * FURNITURE_LINE_HEIGHT_SHARE, 0);
    headerFoot = Math.max(headerBoxFoot, headerTop + headerHeight);
  }
  const starts = new Map([...margins].map(([page, top]) => [page, headerPages.has(page) ? Math.max(top, headerFoot) : top]));
  return { margins, starts };
}

/** What a document that keeps its pages sets up before its page blocks become blocks of the model. */
interface PageKeeping {
  flow: PageFlow;
  /** The pages whose columns are no equal columns: their paragraphs are frames at their places on the page. */
  framed: ReadonlySet<number>;
  tops: PageTops;
  margins: DocumentMargins;
  pageSizes: ReadonlyMap<number, { width: number; height: number }>;
  columnGaps: ReadonlyMap<number, number>;
}

/** The blocks as the analysis of the columns of a page reads them: the page, the columns and the boxes of the lines. */
function columnedBlocksOf(blocks: readonly PageBlock[]): { pageNumber: number; columns: number; boxes: Box[] }[] {
  return blocks.map((block) => ({ pageNumber: pageOfBlock(block), columns: block.columns, boxes: block.kind === 'paragraph' ? block.paragraph.lines.map((line) => line.box) : [blockBox(block)] }));
}

function pageKeepingOf(
  blocks: PageBlock[],
  furniture: PageFurniture,
  measured: DocumentMargins,
  pages: readonly PdfPageContent[],
  bodySize: number,
  wrap?: PageSetup['wrap']
): PageKeeping {
  // The lines a page keeps as its own header or footer are frames: they do not make its columns uneven.
  const flowing = blocks.filter((block) => block.kind !== 'paragraph' || !furniture.standing.has(block.paragraph));
  const tops = pageTopsOf(blocks, furniture.header, furniture.headerPages, bodySize);
  const margins = pageMarginsOf(measured, tops);
  const pageSizes = new Map(pages.map((page) => [page.pageNumber, { width: page.width, height: page.height }]));
  const pageWidths = new Map(pages.map((page) => [page.pageNumber, page.width]));
  const pageHeights = new Map(pages.map((page) => [page.pageNumber, page.height]));
  const pageWidth = pages[0]?.width ?? 0;
  const columned = columnedBlocksOf(flowing);
  const framed = irregularColumnPages(columned);
  const columnGaps = regularColumnGaps(columned, framed, pageWidths, pageWidth, margins);
  return { flow: new PageFlow({ margins, pageWidth, pageTops: tops.starts, pageWidths, pageHeights, columnGaps, wrap }), framed, tops, margins, pageSizes, columnGaps };
}

/** The margins of a document that keeps its pages: the page's own at the top, and none at the bottom, so a page whose lines come out a hair taller does not start another page. */
function pageMarginsOf(margins: DocumentMargins, tops: PageTops): DocumentMargins {
  return { ...margins, top: tops.margins.size > 0 ? Math.min(...tops.margins.values()) : margins.top, bottom: 0 };
}

/** The height of a line of running text in the writer's face against its size, as the writer sets the line of a header or footer (`atLeast`). */
const FURNITURE_LINE_HEIGHT_SHARE = 1.15;
/** Points of room the office suite takes above a footer beyond its lines (measured: the last row of a table that ends 0.7 points above the foot of the footer's lines moves to the next page). */
const FOOTER_HAIRLINE_PT = 1;

/**
 * Where the running header and footer of the first page that has them stand against the page's edges, for the document that keeps its pages.
 * The body of a page ends where the footer starts: a page whose body reaches into the foot of its footer (a table that ends a line below the
 * footer's top) gets the footer lower by what it needs, so that the last row stays on the page.
 * @param bodyBottoms the lowest point of the body of each page
 */
function furnitureDistances(furniture: PageFurniture, pages: readonly PdfPageContent[], bodyBottoms: ReadonlyMap<number, number>, bodySize: number): Pick<DocumentModel, 'headerDistancePt' | 'footerDistancePt'> {
  const defaultHeight = pages[0]?.height ?? 0;
  const footerPageHeight =
    furniture.footer.length > 0 ? (pages.find((page) => page.pageNumber === furniture.footer[0].pageNumber)?.height ?? defaultHeight) : defaultHeight;
  let footerDistancePt = Math.max(0, footerPageHeight - Math.max(...furniture.footer.map((paragraph) => paragraph.box.y1)));
  if (furniture.footer.length > 0) {
    const footerHeight = furnitureRowsOf(furniture.footer).reduce((sum, row) => sum + (row.size > 0 ? row.size : bodySize) * FURNITURE_LINE_HEIGHT_SHARE, 0);
    for (const page of pages) {
      const bottom = bodyBottoms.get(page.pageNumber);
      if (bottom !== undefined && furniture.footerPages.has(page.pageNumber)) footerDistancePt = Math.max(0, Math.min(footerDistancePt, page.height - footerHeight - FOOTER_HAIRLINE_PT - bottom));
    }
  }
  return {
    ...(furniture.header.length > 0 ? { headerDistancePt: Math.max(0, Math.min(...furniture.header.map((paragraph) => paragraph.box.y0))) } : {}),
    ...(furniture.footer.length > 0 ? { footerDistancePt } : {}),
  };
}

/** Points the writer's paragraph after a table (one that holds a section's end, or separates two tables) adds to the foot of a page. */
const TABLE_FILLER_PT = 1;

/** Where the body of each page ends as the writer lays it out: where its flow ended, and a filler paragraph for each table of the page. */
function bodyBottomsOf(blocks: readonly PageBlock[], flow: PageFlow): Map<number, number> {
  const bottoms = new Map(flow.bottoms);
  for (const block of blocks) {
    if (block.kind !== 'table') continue;
    const page = pageOfBlock(block);
    const bottom = bottoms.get(page);
    if (bottom !== undefined) bottoms.set(page, bottom + TABLE_FILLER_PT);
  }
  return bottoms;
}

/** The lines of the running text of a page: paragraphs on one baseline (within half the larger size) make one row, rows from the top down. */
function furnitureRowsOf(paragraphs: readonly Paragraph[]): { baseline: number; size: number; items: Paragraph[] }[] {
  const orderedByBaseline = [...paragraphs].sort((a, b) => (a.lines[0]?.baseline ?? a.box.y1) - (b.lines[0]?.baseline ?? b.box.y1));
  const rows: { baseline: number; size: number; items: Paragraph[] }[] = [];
  for (const paragraph of orderedByBaseline) {
    const baseline = paragraph.lines[0]?.baseline ?? paragraph.box.y1;
    const prev = rows[rows.length - 1];
    if (prev && Math.abs(baseline - prev.baseline) <= Math.max(paragraph.size, prev.size, 1) * 0.5) {
      prev.items.push(paragraph);
    } else {
      rows.push({ baseline, size: paragraph.size, items: [paragraph] });
    }
  }
  return rows;
}

function furnitureLines(paragraphs: readonly Paragraph[], bodySize: number, carrySizes: boolean, filled = false): Inline[][] {
  const rows = furnitureRowsOf(paragraphs);
  return rows.map((row) => {
    // The rows are those of the lines as they were, and so is the size of a line (a page number of 20 points beside a line of 10 would make
    // the footer taller than the part the writer made before and push the body to a page more); the pieces of a line that stand apart are set in its row, left to right.
    const ordered = row.items.flatMap((paragraph) => paragraphsApart(paragraph)?.map((piece) => ({ ...piece, size: paragraph.size })) ?? [paragraph]).sort((a, b) => a.box.x0 - b.box.x0);
    const runs: Inline[] = [];
    ordered.forEach((paragraph, index) => {
      const sizePt = carrySizes && paragraph.size > 0 && Math.abs(paragraph.size - bodySize) > 0.5 ? paragraph.size : undefined;
      // The space between two pieces of a line has the size of the piece after it: at the body's size it would make a line of small type as tall as the body's.
      // Pieces that stand far apart keep the gap the page had (a gap run), so the piece after them stays clear of what stands between (a logo in a footer).
      if (index > 0) {
        const gapPt = standsApart(ordered[index - 1], paragraph) ? paragraph.box.x0 - ordered[index - 1].box.x1 : undefined;
        runs.push({ text: ' ', bold: false, italic: false, monospace: false, ...(sizePt === undefined ? {} : { sizePt }), ...(gapPt === undefined ? {} : { gapPt }) });
      }
      for (const run of readableRuns(inlineRuns(paragraph.runs), filled)) {
        runs.push(sizePt !== undefined && run.sizePt === undefined ? { ...run, sizePt } : run);
      }
    });
    return runs;
  });
}

/** Share of the page height at the top and at the bottom where running headers and footers sit. */
const PAGE_FURNITURE_BAND = 0.08;
/** Pages a running header or footer must recur on in a document of several pages. */
const PAGE_FURNITURE_MIN_PAGES = 2;
/** Tolerance in points when comparing a header's size with the body size. */
const PAGE_FURNITURE_SIZE_TOLERANCE = 0.5;
const PAGE_NUMBER = /\d+/g;

type ParagraphEntry = Extract<PageBlock, { kind: 'paragraph' }>;
type TableEntry = Extract<PageBlock, { kind: 'table' }>;
type FurnitureBand = 'header' | 'footer';

/** The band of the page a one-line paragraph sits in, or undefined when it is in the body. */
function furnitureBand(entry: ParagraphEntry, pageHeights: Map<number, number>): FurnitureBand | undefined {
  const { paragraph } = entry;
  const height = pageHeights.get(paragraph.pageNumber);
  // A line turned a quarter (a column label, a rotated page) or set at an angle (a letter of a river's name along its bend) stands where it is drawn: it is no running header or footer.
  if (!height || paragraph.lines.length !== 1 || paragraph.lines[0].turn || paragraph.lines[0].angled) return undefined;
  if (paragraph.box.y1 <= height * PAGE_FURNITURE_BAND) return 'header';
  if (paragraph.box.y0 >= height * (1 - PAGE_FURNITURE_BAND)) return 'footer';
  return undefined;
}

/** Text with page numbers masked, so "Page 3" and "Page 4" count as the same running line. */
function furnitureKey(text: string): string {
  return text.replace(PAGE_NUMBER, '#').trim();
}

/** The header and footer lines among `blocks` that print the number of their page (`pageCounterBlocks`). */
function pageCountersOf(blocks: Iterable<PageBlock>, candidates: ReadonlyMap<PageBlock, FurnitureBand>): Map<PageBlock, CounterForm> {
  const lines = [...blocks].map((block): FurnitureLine<PageBlock> => {
    const { paragraph } = block as ParagraphEntry;
    return { block, key: `${candidates.get(block)}:${furnitureKey(paragraph.text)}`, text: paragraph.text, pageNumber: paragraph.pageNumber };
  });
  return pageCounterBlocks(lines);
}

/** What `splitPageFurniture` takes out of the flow, and which of those blocks are the page counter of their page, in the form each prints. */
interface PageFurniture {
  body: PageBlock[];
  header: Paragraph[];
  footer: Paragraph[];
  counters: ReadonlyMap<PageBlock, CounterForm>;
  /** The counters that are a bare number in the header band: a bare number at the foot of a page is its page number, one at its head can be text. */
  headerBareCounters: ReadonlySet<PageBlock>;
  /** The pages that have a running header line, and the pages that have a footer line, among the lines taken out. */
  headerPages: ReadonlySet<number>;
  footerPages: ReadonlySet<number>;
  /** The lines of the pages that keep their own header or footer instead of the part: they stand where their page drew them. */
  standing: ReadonlySet<Paragraph>;
}

/**
 * The lines of a band that the writer makes the running header or footer of: those of the first page that has the lines most pages have
 * (the keys of their lines, page numbers masked), so a cover page or a section with a line of its own is not the text of every page.
 */
function runningPart(accepted: ReadonlySet<PageBlock>, candidates: ReadonlyMap<PageBlock, FurnitureBand>, band: FurnitureBand): Paragraph[] {
  const byPage = new Map<number, Paragraph[]>();
  for (const block of accepted) {
    if (candidates.get(block) !== band) continue;
    const { paragraph } = block as ParagraphEntry;
    byPage.set(paragraph.pageNumber, [...(byPage.get(paragraph.pageNumber) ?? []), paragraph]);
  }
  const signatureOf = (lines: readonly Paragraph[]): string =>
    lines
      .map((line) => furnitureKey(line.text))
      .sort((a, b) => a.localeCompare(b))
      .join('\n');
  const pagesBySignature = new Map<string, number[]>();
  for (const [page, lines] of byPage) {
    const signature = signatureOf(lines);
    pagesBySignature.set(signature, [...(pagesBySignature.get(signature) ?? []), page]);
  }
  const common = [...pagesBySignature.values()].sort((a, b) => b.length - a.length || Math.min(...a) - Math.min(...b))[0];
  return common === undefined ? [] : [...(byPage.get(Math.min(...common)) ?? [])].sort((a, b) => a.box.y0 - b.box.y0);
}

/**
 * Running headers and footers: one-line paragraphs in the top or bottom band of their page that recur on several
 * pages (page numbers masked) or, in a one-page document, are no larger than the body text. They leave the body flow
 * and become the document's page header and footer.
 */
function splitPageFurniture(blocks: PageBlock[], pages: PdfPageContent[]): PageFurniture {
  const pageHeights = new Map(pages.map((page) => [page.pageNumber, page.height]));
  const candidates = new Map<PageBlock, FurnitureBand>();
  for (const block of blocks) {
    if (block.kind !== 'paragraph') continue;
    const band = furnitureBand(block, pageHeights);
    if (band) candidates.set(block, band);
  }
  if (candidates.size === 0) return { body: blocks, header: [], footer: [], counters: new Map(), headerBareCounters: new Set(), headerPages: new Set(), footerPages: new Set(), standing: new Set() };
  const accepted = new Set<PageBlock>();
  if (pages.length >= PAGE_FURNITURE_MIN_PAGES) {
    const pagesByKey = new Map<string, Set<number>>();
    for (const [block, band] of candidates) {
      const entry = block as ParagraphEntry;
      const key = `${band}:${furnitureKey(entry.paragraph.text)}`;
      const seen = pagesByKey.get(key) ?? new Set<number>();
      seen.add(entry.paragraph.pageNumber);
      pagesByKey.set(key, seen);
    }
    for (const [block, band] of candidates) {
      const entry = block as ParagraphEntry;
      if ((pagesByKey.get(`${band}:${furnitureKey(entry.paragraph.text)}`)?.size ?? 0) >= PAGE_FURNITURE_MIN_PAGES) {
        accepted.add(block);
      }
    }
  } else {
    const rest = blocks.flatMap((block) => (block.kind === 'paragraph' && !candidates.has(block) ? [block.paragraph] : []));
    if (rest.length > 0) {
      const body = bodySizeOf(rest);
      for (const block of candidates.keys()) {
        if ((block as ParagraphEntry).paragraph.size <= body + PAGE_FURNITURE_SIZE_TOLERANCE) accepted.add(block);
      }
    }
  }
  // The part the writer makes holds the lines of one page, so a page whose lines are not all like the part's would print the part's text where
  // its own was, and its own would be gone. Such a page leaves the part out and keeps its lines as they stand on the page.
  const part = { header: runningPart(accepted, candidates, 'header'), footer: runningPart(accepted, candidates, 'footer') };
  const keyOf = (block: PageBlock): string => `${candidates.get(block)}:${furnitureKey((block as ParagraphEntry).paragraph.text)}`;
  const partKeys = new Set((['header', 'footer'] as const).flatMap((band) => part[band].map((paragraph) => `${band}:${furnitureKey(paragraph.text)}`)));
  const standing = new Set<Paragraph>();
  const bandLinesOfPage = new Map<string, PageBlock[]>();
  for (const block of accepted) {
    const key = `${candidates.get(block)}:${(block as ParagraphEntry).paragraph.pageNumber}`;
    bandLinesOfPage.set(key, [...(bandLinesOfPage.get(key) ?? []), block]);
  }
  for (const lines of bandLinesOfPage.values()) {
    if (lines.every((block) => partKeys.has(keyOf(block)))) continue;
    for (const block of lines) {
      accepted.delete(block);
      standing.add((block as ParagraphEntry).paragraph);
    }
  }
  // A one-page document has no recurrence to show a header or footer by, and a table page has no body text to compare its size with: the line
  // that prints the page's own number in a band is its counter whether or not it is furniture.
  const counters = pageCountersOf(pages.length === 1 ? candidates.keys() : accepted, candidates);
  const headerBareCounters = new Set([...counters].filter(([block, form]) => form === 'bare' && candidates.get(block) === 'header').map(([block]) => block));
  if (accepted.size === 0) return { body: blocks, header: [], footer: [], counters, headerBareCounters, headerPages: new Set(), footerPages: new Set(), standing };
  const pagesOf = (band: FurnitureBand): Set<number> => new Set([...accepted].filter((block) => candidates.get(block) === band).map((block) => (block as ParagraphEntry).paragraph.pageNumber));
  return {
    body: blocks.filter((block) => !accepted.has(block)),
    header: part.header,
    footer: part.footer,
    counters,
    headerBareCounters,
    headerPages: pagesOf('header'),
    footerPages: pagesOf('footer'),
    standing,
  };
}

/** The lines of text one page holds in reading order, vertical and angled text included. */
export interface PdfPageText {
  pageNumber: number;
  /** Every line of the page, but its page counter (`pageCounterBlocks`). */
  lines: string[];
  /** Whether a page counter left out of `lines` is a bare number in the header band, the form that can be text (section numbers that run 1, 2, 3 on pages 1, 2, 3). */
  hasHeaderBareCounter: boolean;
}

export interface LayoutOptions {
  /**
   * Keep the pages: the paragraphs carry the spacing, indents and alignment of their page, every page starts on a new page, and no
   * paragraph or table is joined across a page (`ParagraphFormat`). The text of the document is the same.
   */
  pages?: boolean;
}

/** What one layout pass over the pages gives: the document, and the tables and lines of text that a spreadsheet takes from it. */
export interface LaidOutPdf {
  model: DocumentModel;
  /**
   * The tables of the document, a table that goes on in the same columns on a following page as one (`joinContinuations`), each on the
   * page it starts on. The running headers and footers are out of the flow, so a table whose next page begins with a header is joined.
   */
  tables: DetectedTable[];
  /** The lines of text of each page, for the text sheets of a workbook. */
  pageText: PdfPageText[];
}

/** What `bodyOf` needs to turn the page blocks into blocks of the model. */
interface BodyContext {
  bodySize: number;
  levels: Map<Paragraph, number>;
  /** The size of the style of each heading level. */
  headingSizes: (number | undefined)[];
  ink: PageInk;
  /** Set when the document keeps the spacing, indents and page starts of its pages. */
  flow?: PageFlow;
  /** The pages whose columns are no equal columns: their paragraphs are frames at their places on the page. */
  framed?: ReadonlySet<number>;
  /** The header and footer lines of the pages that keep their own: frames at their places on the page. */
  standing?: ReadonlySet<Paragraph>;
  /** Per-face horizontal scale percentages for re-derived frame pieces. */
  facePercents?: ReadonlyMap<string, number>;
  /** Source page widths in points to keep right-side frame pieces inside the page edge. */
  pageWidths?: ReadonlyMap<number, number>;
}

/** Paragraphs of the page block `at` and the ones after it that stand on its page, up to the next table or picture. */
function runEndOf(blocks: PageBlock[], at: number, samePage: boolean): number {
  let end = at;
  const page = (block: PageBlock): number | undefined => (block.kind === 'paragraph' ? block.paragraph.pageNumber : undefined);
  while (end < blocks.length && blocks[end].kind === 'paragraph' && (!samePage || page(blocks[end]) === page(blocks[at]))) end++;
  return end;
}

interface FlowGapCandidate {
  modelIndex: number;
  paragraph: Paragraph;
  parts: Paragraph[];
  format: ParagraphFormat;
}

const FLOW_DESCENT_SHARE = 0.23;
const FLOW_COLLAPSED_SPACE_EM = 0.3;
const FLOW_COLLAPSED_SLACK_PT = 2;
const FLOW_GAP_CLEARANCE_PT = 1;
const FULL_WIDTH_PERCENT = 100;

/** Whether `frame` sits horizontally inside an inter-part gap of `parts` without overlapping any part. */
function frameInsidePartGap(frame: Box, parts: readonly Paragraph[]): boolean {
  for (let i = 0; i + 1 < parts.length; i++) {
    const gapLeft = parts[i].box.x1;
    const gapRight = parts[i + 1].box.x0;
    if (
      gapRight > gapLeft &&
      frame.x0 >= gapLeft - FLOW_GAP_CLEARANCE_PT &&
      frame.x1 <= gapRight + FLOW_GAP_CLEARANCE_PT &&
      frame.x1 > gapLeft &&
      frame.x0 < gapRight
    ) {
      return true;
    }
  }
  return false;
}

/** Collects per-page bounding boxes of framed paragraphs, headings, and list items, including multi-line extents via `originY1`. */
function collectPageFrames(body: BodyBlocks, listItemY1: ReadonlyMap<ListBlock['items'][number], number>): Map<number, Box[]> {
  const framesByPage = new Map<number, Box[]>();
  const addFrame = (page: number, format: ParagraphFormat | undefined, originY1: number): void => {
    const frame = format?.frame;
    if (!frame || !format) return;
    const list = framesByPage.get(page) ?? [];
    list.push({
      x0: frame.xPt,
      y0: frame.yPt,
      x1: frame.xPt + frame.widthPt,
      y1: Math.max(frame.yPt + (frame.heightPt ?? format.lineHeightPt), originY1),
    });
    framesByPage.set(page, list);
  };
  body.model.forEach((block, index) => {
    const page = body.pageOf[index];
    if (block.type === 'paragraph' || block.type === 'heading') {
      addFrame(page, block.format, body.origins[index]?.box.y1 ?? 0);
    } else if (block.type === 'list') {
      for (const item of block.items) addFrame(page, item.format, listItemY1.get(item) ?? 0);
    }
  });
  return framesByPage;
}

interface IndexedPageFrames {
  frames: readonly Box[];
  prefixMaxY1: Float64Array;
}

function buildIndexedPageFrames(framesByPage: Map<number, Box[]>): Map<number, IndexedPageFrames> {
  const indexed = new Map<number, IndexedPageFrames>();
  for (const [page, frames] of framesByPage) {
    frames.sort((a, b) => a.y0 - b.y0);
    const prefixMaxY1 = new Float64Array(frames.length);
    let maxY1 = -Infinity;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].y1 > maxY1) maxY1 = frames[i].y1;
      prefixMaxY1[i] = maxY1;
    }
    indexed.set(page, { frames, prefixMaxY1 });
  }
  return indexed;
}

function collidesAnyFrameInGap(
  indexed: IndexedPageFrames,
  y0: number,
  y1: number,
  flowX0: number,
  collapsedX1: number,
  parts: readonly Paragraph[]
): boolean {
  const { frames, prefixMaxY1 } = indexed;
  let lo = 0;
  let hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid].y0 < y1) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo - 1; i >= 0; i--) {
    if (prefixMaxY1[i] <= y0) break;
    const frame = frames[i];
    if (frame.y1 > y0 && frame.x0 < collapsedX1 && frame.x1 > flowX0 && frameInsidePartGap(frame, parts)) {
      return true;
    }
  }
  return false;
}

/** Restores horizontal `gapPt` runs on single-line flow paragraphs whose collapsed text collides with a framed block sitting inside their PDF gap. */
function expandFlowGapsClearingFrames(
  candidates: readonly FlowGapCandidate[],
  body: BodyBlocks,
  context: BodyContext,
  condensedPercents: ReadonlyMap<string, number> | undefined,
  listItemY1: ReadonlyMap<ListBlock['items'][number], number>
): void {
  const { flow, bodySize, ink } = context;
  if (!flow || candidates.length === 0) return;
  const indexedFramesByPage = buildIndexedPageFrames(collectPageFrames(body, listItemY1));
  for (const { modelIndex, paragraph, parts, format } of candidates) {
    const indexedFrames = indexedFramesByPage.get(paragraph.pageNumber);
    if (!indexedFrames || indexedFrames.frames.length === 0) continue;
    const line = paragraph.lines[0];
    const y0 = line.baseline - (format.lineHeightPt - FLOW_DESCENT_SHARE * line.size);
    const y1 = y0 + format.lineHeightPt;
    const flowX0 = flow.lineStartX(paragraph.pageNumber, format);
    const collapsedWidth = parts.reduce((sum, part, idx) => sum + (part.box.x1 - part.box.x0) + (idx === 0 ? 0 : FLOW_COLLAPSED_SPACE_EM * part.size), 0);
    const collapsedX1 = flowX0 + collapsedWidth + FLOW_COLLAPSED_SLACK_PT;
    if (!collidesAnyFrameInGap(indexedFrames, y0, y1, flowX0, collapsedX1, parts)) continue;
    if (condensedPercents && condensedPercents.size > 0) setFaceWidths(parts, condensedPercents);
    const joined = joinedWithGaps(parts);
    if (joined.length === 1 && flow.fitsSingleLineGaps(joined[0], format)) {
      body.model[modelIndex] = formatted(paragraphBlockOf(joined[0], bodySize, false, ink), format);
    }
  }
}

/** The blocks of the model for the page blocks, in order, with the columns, origin and page of each. */
function bodyOf(blocks: PageBlock[], context: BodyContext): BodyBlocks {
  const { bodySize, levels, headingSizes, ink, flow, framed, standing, facePercents, pageWidths } = context;
  const body: BodyBlocks = { model: [], columnsOf: [], origins: [], pageOf: [] };
  const gapCandidates: FlowGapCandidate[] = [];
  const listItemY1 = new Map<ListBlock['items'][number], number>();
  // A framed page has its paragraphs where the page had them, so its flow is one column.
  const columnsAt = (page: number, columns: number): number => (framed?.has(page) ? 1 : columns);
  const formatOf = (paragraph: Paragraph, columns: number, marker = false): ParagraphFormat | undefined => {
    if (framed?.has(paragraph.pageNumber) && columns > 1) return flow?.frameFormat(paragraph, true);
    if (standing?.has(paragraph)) return flow?.frameFormat(paragraph, paragraph.lines.length === 1);
    return flow?.paragraph(paragraph, columns, marker);
  };
  const push = (block: Block, columns: number, page: number, origin: BlockOrigin | null = null): void => {
    body.model.push(block);
    body.columnsOf.push(columns);
    body.origins.push(origin);
    body.pageOf.push(page);
  };
  /** A plain paragraph with the format its page gives it; one set as a frame is a frame for each piece of its line that stands apart. */
  // A document with many pieces that stand apart sets the pieces of a line in one frame with gap runs between them: its frames would open slowly.
  const pieceFrames = blocks.reduce((sum, block) => sum + (block.kind === 'paragraph' ? extraFramesOf(block.paragraph) : 0), 0) <= PIECE_FRAME_BUDGET;
  const condensedPercents = facePercents
    ? new Map([...facePercents].filter(([, percent]) => percent < FULL_WIDTH_PERCENT))
    : undefined;
  const pushText = (paragraph: Paragraph, columns: number): void => {
    const format = formatOf(paragraph, columns);
    const parts = flow !== undefined && format?.frame !== undefined && format.frame.direction === undefined ? paragraphsApart(paragraph) : undefined;
    const apart = parts === undefined || pieceFrames ? parts : joinedWithGaps(parts);
    if (apart && condensedPercents && condensedPercents.size > 0) setFaceWidths(apart, condensedPercents);
    if (flow !== undefined && format !== undefined && format.frame === undefined && columns === 1 && format.align === 'left' && paragraph.lines.length === 1) {
      const flowParts = paragraphsApart(paragraph);
      if (flowParts) gapCandidates.push({ modelIndex: body.model.length, paragraph, parts: flowParts, format });
    }
    const fitted = framed?.has(paragraph.pageNumber) === true && columns > 1;
    const pieceGapPt = 2;
    const pageEdgeSlackPt = 3;
    const items = apart ?? [paragraph];
    items.forEach((piece, index) => {
      let maxRightPt: number | undefined;
      if (apart) {
        const next = index + 1 < items.length ? items[index + 1] : undefined;
        const sameBaseline =
          next !== undefined &&
          piece.lines.length === 1 &&
          next.lines.length === 1 &&
          Math.abs(piece.lines[0].baseline - next.lines[0].baseline) <= Math.max(piece.size, next.size) * 0.5 &&
          next.leftX >= piece.box.x1 + pieceGapPt;
        if (sameBaseline) {
          maxRightPt = next.leftX - pieceGapPt;
        } else {
          const pw = pageWidths?.get(piece.pageNumber);
          if (pw !== undefined) maxRightPt = pw - pageEdgeSlackPt;
        }
      }
      const pieceFormat = apart ? flow?.frameFormat(piece, fitted || (pieceFrames && piece.lines.length === 1), maxRightPt) : format;
      push(formatted(paragraphBlockOf(piece, bodySize, false, ink), pieceFormat), columnsAt(piece.pageNumber, columns), piece.pageNumber, { pageNumber: piece.pageNumber, box: piece.box });
    });
  };
  let listId = 0;
  let at = 0;
  while (at < blocks.length) {
    const block = blocks[at];
    if (block.kind === 'table') {
      const { table } = block;
      if (ink.boxesInColours(table)) {
        // Rules in several colours box labels (a diagram), they are no grid: the text of the cells is paragraphs and the rules are shapes.
        for (const paragraph of table.rows.flatMap((row) => row.flatMap((cell) => cell.paragraphs))) pushText(paragraph, block.columns);
      } else {
        const growth: RowGrowth = { total: 0 };
        const tableBlock = tableBlockOf(table, bodySize, ink, flow, growth);
        const framedTable = framed?.has(table.pageNumber) && block.columns > 1;
        const tablePlacement = framedTable ? flow?.positionedTable(table) : flow?.table(table, growth.total, columnsAt(table.pageNumber, block.columns));
        push({ ...tableBlock, ...tablePlacement }, columnsAt(table.pageNumber, block.columns), table.pageNumber, { pageNumber: table.pageNumber, box: table.box });
      }
      at++;
      continue;
    }
    if (block.kind === 'image') {
      const position = flow ? { x: block.image.x, y: block.image.y } : undefined;
      const shadow = block.image.shadow ? pageShadowOf(block.image.shadow) : undefined;
      push(
        {
          type: 'image',
          imageId: block.imageId,
          widthPt: block.image.width,
          heightPt: block.image.height,
          ...(position ? { position } : {}),
          // A page that keeps its places sets the picture at its paint order, cut to what the page's clip showed.
          ...(position && block.image.z !== undefined ? { z: block.image.z } : {}),
          ...(position && block.image.crop ? { crop: block.image.crop } : {}),
          ...(position && block.image.flipH ? { flipH: true as const } : {}),
          ...(position && block.image.flipV ? { flipV: true as const } : {}),
          ...(shadow ? { shadow } : {}),
        },
        block.columns,
        block.pageNumber
      );
      at++;
      continue;
    }
    // Lists are assembled over the run of consecutive paragraphs starting here.
    const runEnd = runEndOf(blocks, at, flow !== undefined);
    const run = blocks.slice(at, runEnd).map((entry) => entry as Extract<PageBlock, { kind: 'paragraph' }>);
    const runParagraphs = run.map((entry) => entry.paragraph);
    const listRuns = assembleLists(runParagraphs, (paragraph) => !levels.has(paragraph), () => ++listId);
    let cursor = 0;
    const emitParagraph = (index: number): void => {
      const entry = run[index];
      const { paragraph } = entry;
      const origin = { pageNumber: paragraph.pageNumber, box: paragraph.box };
      const level = levels.get(paragraph);
      if (level !== undefined) {
        // A page that is kept sets the weight of its heading itself: the heading style's bold would set a regular title bold.
        const headingInk = inkOfParagraph(paragraph, plainWeight(inlineRuns(paragraph.runs), flow === undefined && paragraph.lines.every((line) => line.bold)), ink);
        const styleSize = headingSizes[level - 1];
        const format = formatOf(paragraph, entry.columns);
        // A heading of a kept page that wraps, or that stands in a frame (of a page set by frames, of a turned line whose length is the page's, or at its place beside or below the flow), is set at its own size, not the mean of its level that the style has: the writer wraps it by that size, and a frame that is as wide as the page's line is narrower than the line in the style's larger type (`govdocs1-003702` "Objective", 10 points against the style's 13: "Objecti" over "ve").
        const framedHere = format?.frame !== undefined;
        const wrapsAtStyle = styleSize !== undefined && flow?.headingOverflowsStyle(paragraph, columnsAt(paragraph.pageNumber, entry.columns), styleSize) === true;
        const ownSize = flow !== undefined && (paragraph.lines.length > 1 || framedHere || wrapsAtStyle) && styleSize !== undefined && writtenSize(paragraph.size) !== writtenSize(styleSize);
        const heading: HeadingBlock = { type: 'heading', level, ...headingInk, rtl: paragraph.rtl, ...(ownSize ? { size: paragraph.size } : {}) };
        push(formatted(heading, format), columnsAt(paragraph.pageNumber, entry.columns), paragraph.pageNumber, origin);
      } else {
        pushText(paragraph, entry.columns);
      }
    };
    for (const listRun of listRuns) {
      for (; cursor < listRun.from; cursor++) emitParagraph(cursor);
      const list: ListBlock = listRun.list;
      // A list item has no fill of its own unless its page carries a dark per-page background.
      if (ink.active) {
        list.items.forEach((item, index) => {
          const itemPage = runParagraphs[listRun.from + index].pageNumber;
          item.runs = readableRuns(item.runs, ink.hasDarkPageBackground(itemPage));
        });
      }
      const columns = run[listRun.from].columns;
      list.items.forEach((item, index) => {
        const source = runParagraphs[listRun.from + index];
        formatted(item, formatOf(source, columns, true));
        listItemY1.set(item, source.box.y1);
        // A page that keeps its places wraps the item by its own size, so the writer sets the item at that size, not the body's.
        if (flow !== undefined && Math.abs(source.size - bodySize) > 0.5) item.size = source.size;
      });
      push(list, columnsAt(runParagraphs[listRun.from].pageNumber, columns), runParagraphs[listRun.from].pageNumber, originOfRun(runParagraphs.slice(listRun.from, listRun.to)));
      cursor = listRun.to;
    }
    for (; cursor < run.length; cursor++) emitParagraph(cursor);
    at = runEnd;
  }
  expandFlowGapsClearingFrames(gapCandidates, body, context, condensedPercents, listItemY1);
  return body;
}

/** The sections of a document whose pages run on: a new one wherever the columns change. */
function sectionsOf(body: BodyBlocks): Section[] {
  const sections: Section[] = [];
  body.model.forEach((block, index) => {
    const columns = body.columnsOf[index];
    const last = sections[sections.length - 1];
    if (last && last.columns === columns) last.blocks.push(block);
    else sections.push({ columns, blocks: [block] });
  });
  return sections;
}

function pageTextOf(layout: PageLayout, counters: ReadonlyMap<PageBlock, CounterForm>, headerBareCounters: ReadonlySet<PageBlock>): PdfPageText {
  const { pageNumber } = layout.page;
  const lines: string[] = [];
  let hasHeaderBareCounter = false;
  for (const block of layout.blocks) {
    if (block.kind !== 'paragraph') continue;
    if (counters.has(block)) {
      hasHeaderBareCounter ||= headerBareCounters.has(block);
      continue;
    }
    for (const { text } of block.paragraph.lines) lines.push(text);
  }
  return { pageNumber, lines, hasHeaderBareCounter };
}

function sharedPageBackground(
  pages: readonly PdfPageContent[],
  pageBackgrounds: ReadonlyMap<number, PageShape>
): PageShape | undefined {
  if (pages.length === 0 || pageBackgrounds.size !== pages.length) return undefined;
  const firstBg = pageBackgrounds.get(pages[0].pageNumber);
  if (!firstBg) return undefined;
  if (pages.length === 1) return firstBg;
  if (!firstBg.fill || firstBg.gradient || firstBg.pattern) return undefined;
  const allMatch = pages.every((p) => {
    const other = pageBackgrounds.get(p.pageNumber);
    return other !== undefined && !other.gradient && !other.pattern && other.fill === firstBg.fill;
  });
  return allMatch ? firstBg : undefined;
}

interface DocumentModelInput {
  sections: Section[];
  images: DocumentImage[];
  documentSize: { width: number; height: number };
  margins: DocumentMargins;
  bodySize: number;
  bodyFont: DocumentModel['bodyFont'];
  headingSizes: (number | undefined)[];
  pages: readonly PdfPageContent[];
  blocks: readonly PageBlock[];
  furniture: PageFurniture;
  furnitureShapes: ReturnType<typeof extractFurnitureShapes> | undefined;
  keeping: PageKeeping | undefined;
  keepPages: boolean;
}

function buildDocumentModel(input: DocumentModelInput): DocumentModel {
  const { sections, images, documentSize, margins, bodySize, bodyFont, headingSizes, pages, blocks, furniture, furnitureShapes, keeping, keepPages } = input;
  const headerFilled = furnitureShapes?.headerFilled === true;
  const footerFilled = furnitureShapes?.footerFilled === true;
  return {
    sections,
    images,
    pageWidthPt: documentSize.width,
    pageHeightPt: documentSize.height,
    margins,
    bodySize,
    bodyFont,
    headingSizes,
    pageCount: pages.length,
    ...(keepPages ? { pageFlow: true as const, ...furnitureDistances(furniture, pages, keeping ? bodyBottomsOf(blocks, keeping.flow) : new Map(), bodySize) } : {}),
    ...(furniture.header.length > 0 ? { pageHeader: furnitureLines(furniture.header, bodySize, keepPages, headerFilled) } : {}),
    ...(furnitureShapes && furnitureShapes.headerShapes.length > 0 ? { pageHeaderShapes: furnitureShapes.headerShapes } : {}),
    ...(furniture.footer.length > 0 ? { pageFooter: furnitureLines(furniture.footer, bodySize, keepPages, footerFilled) } : {}),
    ...(furnitureShapes && furnitureShapes.footerShapes.length > 0 ? { pageFooterShapes: furnitureShapes.footerShapes } : {}),
  };
}

/**
 * Lays out the pages once: the document model, and the tables and lines of text of the pages for a spreadsheet.
 * @throws PdfLayoutLimitError when a page needs more than PDF_LAYOUT_MAX_STEPS_PER_PAGE steps.
 */
export function layoutPdf(pages: PdfPageContent[], fonts: PdfContentFont[], options: LayoutOptions = {}): LaidOutPdf {
  const flows = new Counter();
  const imageIds = new Counter();
  const ink = new PageInk(pages);
  const layouts = pages.map((page, index) => layoutPage(page, fonts, flows, index * COLUMN_FLOW_BASE * 1000));
  const documentImages: DocumentImage[] = [];
  // Placements of one picture share its bytes (pdf-text-images.ts), so they share one entry, as DocumentContext.addImage does by content
  // for the other readers: Word, ODF and EPUB then write the picture once however many times the pages paint it.
  const entryOfFile = new Map<Uint8Array, DocumentImage>();
  layouts.forEach((layout) => {
    // Images that came with their file become blocks; a placement without one (not asked for, too large) has nothing to write.
    const decoded = layout.page.images.map((image): DocumentImage | undefined => {
      if (!image.data || !image.format) return undefined;
      const known = entryOfFile.get(image.data);
      if (known) return known;
      const entry: DocumentImage = { id: imageIds.next(), format: image.format, data: image.data, pixelWidth: image.pixelWidth, pixelHeight: image.pixelHeight };
      documentImages.push(entry);
      entryOfFile.set(image.data, entry);
      return entry;
    });
    placeImages(layout, decoded);
  });
  const laidOut = layouts.flatMap((layout) => layout.blocks);
  // A page set by frames has a frame for each column, so no paragraph continues from a column into the next there.
  const furniture = splitPageFurniture(joinContinuations(laidOut, options.pages ? 'page' : 'all', options.pages ? irregularColumnPages(columnedBlocksOf(laidOut)) : undefined), pages);
  const blocks = furniture.body;
  const tables = joinContinuations(blocks, 'tables').flatMap((block) => (block.kind === 'table' ? [block.table] : []));

  const paragraphs = blocks.flatMap((block) => (block.kind === 'paragraph' && !block.full ? [block.paragraph] : []));
  const bodySize = bodySizeOf(paragraphs.length > 0 ? paragraphs : blocks.flatMap((block) => (block.kind === 'paragraph' ? [block.paragraph] : [])));
  const levels = headingLevels(
    blocks.flatMap((block) => (block.kind === 'paragraph' ? [block.paragraph] : [])),
    bodySize
  );
  const headingSizes = headingSizesOf(levels);

  const bodyFont = dominantFont(paragraphs, fonts);
  // A document that keeps its pages sets each paragraph to wrap where the page's lines did, in the face the writer sets the text in.
  const wrap = options.pages ? { metrics: new WrapMetrics(bodyFont), bodySize } : undefined;
  const facePercents = wrap ? faceWidthPercents(pages, fonts, wrap.metrics) : undefined;
  if (facePercents) setFaceWidths(paragraphsIn(blocks), facePercents);
  const keeping = options.pages ? pageKeepingOf(blocks, furniture, marginsOf(layouts), pages, bodySize, wrap) : undefined;
  const margins = keeping?.margins ?? marginsOf(layouts);
  // A document of many turned runs sets those of one baseline in one frame, which the office suite opens in a fraction of the time.
  const placed = wrap ? mergeTurnedLines(blocks, (paragraph) => levels.has(paragraph), wrap) : blocks;
  const pageWidths = options.pages ? new Map(pages.map((page) => [page.pageNumber, page.width])) : undefined;
  const body = bodyOf(placed, { bodySize, levels, headingSizes, ink, flow: keeping?.flow, framed: keeping?.framed, standing: furniture.standing, facePercents, pageWidths });
  if (keeping) joinPictureColumns(body);
  const grids = gridBoxesOf(layouts, ink);
  const furnitureShapes = ink.active ? extractFurnitureShapes(pages, ink, grids, furniture) : undefined;
  const pageBackgrounds = new Map<number, ReturnType<typeof pageBackgroundShape>>();
  if (ink.active) {
    for (const page of pages) {
      const bg = ink.pageBackground(page.pageNumber);
      if (bg !== undefined) pageBackgrounds.set(page.pageNumber, pageBackgroundShape(bg, page));
    }
    hangShapes(body, pages, ink, grids, keeping !== undefined, furnitureShapes?.carried);
  }
  if (keeping) hoistColumnGaps(body);
  const first = pages[0];
  const documentSize = { width: first?.width ?? 0, height: first?.height ?? 0 };
  const sections = keeping
    ? packTurnedFrames(
        pageSections(
          body.model,
          body.columnsOf,
          body.pageOf,
          pages.map((page) => page.pageNumber),
          {
            headerPages: furniture.headerPages,
            footerPages: furniture.footerPages,
            documentSize,
            pageSizes: keeping.pageSizes,
            columnGaps: keeping.columnGaps,
            pageBackgrounds,
          },
          keeping.tops.margins
        )
      )
    : sectionsOf(body);
  if (!keeping && sections.length > 0) {
    const sharedBg = sharedPageBackground(pages, pageBackgrounds);
    if (sharedBg !== undefined) sections[0].background = sharedBg;
  }
  const documentModel = buildDocumentModel({
    sections,
    images: documentImages,
    documentSize,
    margins,
    bodySize,
    bodyFont,
    headingSizes,
    pages,
    blocks,
    furniture,
    furnitureShapes,
    keeping,
    keepPages: Boolean(options.pages),
  });
  return { model: documentModel, tables, pageText: layouts.map((layout) => pageTextOf(layout, furniture.counters, furniture.headerBareCounters)) };
}

export type { DocumentModel, LayoutLine };
