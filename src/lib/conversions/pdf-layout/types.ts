import type { PdfContentFont, PdfContentItem, PdfContentTurn } from '../pdf-text-types';

/** A box in page points, origin top left, y growing downwards. */
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** A stretch of text with one style. */
export interface StyledRun {
  text: string;
  bold: boolean;
  italic: boolean;
  monospace: boolean;
  /** Text size in points when it differs from the line's size (a tall delimiter fitted to the pitch of a stacked equation). */
  sizePt?: number;
  /** Text colour as six hex digits; absent for black and for a page read without colour. */
  color?: string;
  /** The fill behind a run of light text, as six hex digits; the run keeps its light colour only with it. */
  fill?: string;
  /** How wide the writer sets the glyphs against its own face, in percent, where the page's face is narrower or wider than the writer's. */
  widthPercent?: number;
  /** Characters smaller than the line's dominant text and raised or lowered from its baseline. */
  superscript?: boolean;
  subscript?: boolean;
  /** Starts the next column inside a paragraph that continues across columns of its page (empty text). */
  columnBreak?: true;
  /** Empty space of this width in points that the page left between two runs of a line turned a quarter, which share one frame in the writer (the text is one space). */
  gapPt?: number;
}

/** One line of text, or one cell-wide piece of a row, in logical (reading) order. */
export interface LayoutLine {
  runs: StyledRun[];
  text: string;
  box: Box;
  baseline: number;
  /** Em size in points of most of the characters. */
  size: number;
  bold: boolean;
  italic: boolean;
  monospace: boolean;
  /** Base direction is right to left. */
  rtl: boolean;
  /** Name of the font most characters use, for detecting a change of font. */
  fontKey: string;
  /** The line runs top to bottom (vertical writing). Its box is then in a transposed frame; `pageBox` is the page box. */
  vertical: boolean;
  pageBox?: Box;
  /** The line is turned a quarter and reads up or down the page: its box is the page box. */
  turn?: PdfContentTurn;
  /** The line is a run set at an angle (a curved label's letter, a stamp), laid out as a line of its own at its place on the page. */
  angled?: true;
  /** For a list item whose bullet sat apart from its text: where the text starts, which the item's other lines start at. */
  textX0?: number;
  /** The pieces of one baseline this line was joined from, left to right, for a line that a frame sets piece by piece. */
  segments?: readonly LayoutLine[];
  /** The line is a piece of a stacked equation (rows closer than a line): it is a paragraph of its own and a frame at its place on the page. */
  positioned?: true;
  /** The line opens the next column of its page inside a paragraph that continues across columns. */
  columnBreakBefore?: true;
}

/** A cell of a detected table. `continuation` marks a slot covered by the cell above it (a merged row). */
export interface TableCell {
  /** Paragraphs of the cell, top to bottom. */
  paragraphs: Paragraph[];
  colSpan: number;
  rowSpan: number;
  continuation: boolean;
  /** Every line of the cell is bold, so the cell reads as a header. */
  header: boolean;
}

export interface DetectedTable {
  rows: TableCell[][];
  /** Width of each grid column in points. */
  columnWidths: number[];
  box: Box;
  pageNumber: number;
  kind: 'lattice' | 'stream';
  /** The page's y of the top of each row and of the bottom of the last: a ruled table's grid lines, a stream table's row tops. */
  rowEdges?: number[];
}

/** Everything on one baseline (several lines when the page has columns), left to right. */
export interface Row {
  segments: LayoutLine[];
  baseline: number;
  top: number;
  bottom: number;
  /** A table laid out as a row of its own: its single segment is the table's box. */
  table?: DetectedTable;
  /** The runs the row was made of, for a finer split into cells. */
  items?: PdfContentItem[];
}

/** Fonts of a document by index, as the extractor reports them. */
export type FontList = readonly PdfContentFont[];

/** Lines read as one paragraph: their text joined (with hyphenated words rejoined) and the style they share. */
export interface Paragraph {
  runs: StyledRun[];
  text: string;
  lines: LayoutLine[];
  box: Box;
  size: number;
  bold: boolean;
  italic: boolean;
  monospace: boolean;
  rtl: boolean;
  fontKey: string;
  /** Left edge of the first line and of the others, in points. */
  firstLineX: number;
  leftX: number;
  /** The column or page flow the paragraph came from; paragraphs of one flow share a number. */
  flow: number;
  pageNumber: number;
  /** The paragraph crosses the columns of its page (a title, a caption): it is not part of a column. */
  full: boolean;
}

export function lineWidth(line: LayoutLine): number {
  return line.box.x1 - line.box.x0;
}

export function boxesOverlapHorizontally(a: Box, b: Box): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1;
}
