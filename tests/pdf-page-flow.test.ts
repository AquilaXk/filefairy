import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { documentToDocx } from '../src/lib/conversions/document-model/docx';
import { blankDocument } from '../src/lib/conversions/document-model/build';
import type { Block, DocumentModel, PageShape, ParagraphBlock, ParagraphFormat } from '../src/lib/conversions/document-model/model';
import { PAGE_SHAPE_BATCH_THRESHOLD, wordParagraphShapesXml } from '../src/lib/conversions/document-model/word-shape-batch';
import { CLOSE, LINE_TO, MOVE_TO } from '../src/lib/conversions/pdf-content-shapes';
import { paragraphsApart } from '../src/lib/conversions/pdf-layout/frame-segments';
import { absorbFigureSpacers, hoistColumnGaps, irregularColumnPages, joinPictureColumns, PageFlow, pageSections, regularColumnGaps, type PageSetup } from '../src/lib/conversions/pdf-layout/page-flow';
import { WrapMetrics, writtenSize } from '../src/lib/conversions/pdf-layout/wrap-fit';
import { layoutPdf } from '../src/lib/conversions/pdf-layout';
import { hangShapes, type BodyBlocks } from '../src/lib/conversions/pdf-layout/figures';
import { PageInk } from '../src/lib/conversions/pdf-layout/ink';
import type { Box, DetectedTable, LayoutLine, Paragraph } from '../src/lib/conversions/pdf-layout/types';
import type { PdfPageContent } from '../src/lib/conversions/pdf-text-types';
import { expectNoHang } from './helpers/timing';

/**
 * The part of PDF to DOCX that keeps the pages: what `PageFlow` makes of the lines of a page (gap, line height, indents, alignment,
 * frames, column breaks), how `pageSections` cuts a document into pages, and how the DOCX writer says it. The lines are written by
 * hand with the geometry the checks are about; the real files are in tests/pdf-to-docx-pages.test.ts.
 */

const PAGE_WIDTH = 612;
const SETUP: PageSetup = { margins: { top: 72, right: 72, bottom: 0, left: 72 }, pageWidth: PAGE_WIDTH, pageTops: new Map([[1, 72], [2, 72]]) };

function lineOf(text: string, x0: number, x1: number, baseline: number, size = 12): LayoutLine {
  const run = { text, bold: false, italic: false, monospace: false };
  return { runs: [run], text, box: { x0, y0: baseline - size, x1, y1: baseline + 3 }, baseline, size, bold: false, italic: false, monospace: false, rtl: false, fontKey: 'f', vertical: false };
}

function paragraphOf(lines: LayoutLine[], pageNumber = 1, flow = 1): Paragraph {
  const box: Box = { x0: Math.min(...lines.map((l) => l.box.x0)), y0: Math.min(...lines.map((l) => l.box.y0)), x1: Math.max(...lines.map((l) => l.box.x1)), y1: Math.max(...lines.map((l) => l.box.y1)) };
  return {
    runs: lines.flatMap((l) => l.runs),
    text: lines.map((l) => l.text).join(' '),
    lines,
    box,
    size: lines[0].size,
    bold: false,
    italic: false,
    monospace: false,
    rtl: false,
    fontKey: 'f',
    firstLineX: lines[0].box.x0,
    leftX: lines.length > 1 ? lines[1].box.x0 : lines[0].box.x0,
    flow,
    pageNumber,
    full: false,
  };
}

const format = (flow: PageFlow, paragraph: Paragraph, columns = 1): ParagraphFormat => flow.paragraph(paragraph, columns) as ParagraphFormat;

describe('the gap and the line height of a paragraph', () => {
  it('sets the first paragraph below the top of its page and the next one the page distance below it', () => {
    const flow = new PageFlow(SETUP);
    const first = format(flow, paragraphOf([lineOf('First', 72, 120, 100), lineOf('line two', 72, 130, 114)]));
    expect(first.lineHeightPt).toBeCloseTo(14, 1);
    // The line box starts at baseline - (line height - descent); the page's top is 72.
    expect(first.beforePt).toBeCloseTo(100 - (14 - 0.23 * 12) - 72, 1);
    const second = format(flow, paragraphOf([lineOf('Second', 72, 140, 142)]));
    // The first paragraph ends at 100 - 11.24 + 2 * 14 = 116.76; the second box starts at 142 - (13.8 - 2.76) = 130.96.
    expect(second.beforePt).toBeCloseTo(130.96 - 116.76, 1);
  });

  it('gives a line the distance from the baseline above when it has no pitch of its own', () => {
    const flow = new PageFlow(SETUP);
    format(flow, paragraphOf([lineOf('One', 72, 100, 100)]));
    const next = format(flow, paragraphOf([lineOf('Two', 72, 100, 112.6)]));
    expect(next.lineHeightPt).toBeCloseTo(12.6, 1);
    expect(next.beforePt).toBe(0);
  });

  it('starts every page at its own top', () => {
    const flow = new PageFlow({ ...SETUP, pageTops: new Map([[1, 72], [2, 40]]) });
    format(flow, paragraphOf([lineOf('Page one', 72, 120, 400)], 1));
    const onTwo = format(flow, paragraphOf([lineOf('Page two', 72, 120, 80)], 2));
    expect(onTwo.beforePt).toBeCloseTo(80 - (13.8 - 2.76) - 40, 1);
  });
});

describe('a paragraph at the foot of its page', () => {
  const TALL: PageSetup = { ...SETUP, pageHeights: new Map([[1, 792]]) };

  it('sets a paragraph whose last line ends within 3 points of the page edge as a frame at its place and leaves the flow where it was', () => {
    const flow = new PageFlow(TALL);
    format(flow, paragraphOf([lineOf('Above', 72, 120, 700)]));
    // The last baseline is 790 and a 6-point line holds 0.23 em below it: 791.4 stands past 789, where the office suite ends the body.
    const foot = format(flow, paragraphOf([lineOf('Prescribed by', 440, 470, 784.5, 6), lineOf('298-102', 440, 465, 790, 6)]));
    expect(foot.frame?.xPt).toBe(440);
    expect(foot.frame?.yPt).toBeCloseTo(784.5 - (5.5 - 0.23 * 6), 1);
    const next = format(flow, paragraphOf([lineOf('Next', 72, 100, 714)]));
    // The first paragraph ends at 700 + 0.23 * 12 = 702.76 and the next box starts at 714 - (13.8 - 2.76) = 702.96.
    expect(next.beforePt).toBeCloseTo(0.2, 1);
  });

  it('leaves a paragraph that ends above that in the flow', () => {
    const flow = new PageFlow(TALL);
    const last = format(flow, paragraphOf([lineOf('Last line', 72, 120, 786, 6)]));
    expect(last.frame).toBeUndefined();
  });

  it('sets no frame where the height of the page is not known', () => {
    const flow = new PageFlow(SETUP);
    expect(format(flow, paragraphOf([lineOf('Last line', 72, 120, 790, 6)])).frame).toBeUndefined();
  });
});

describe('the frames of a page set by frames', () => {
  const wrap: PageSetup = { ...SETUP, wrap: { metrics: new WrapMetrics('serif'), bodySize: 12 } };
  const style = { bold: false, italic: false, monospace: false };

  it('gives a line the width of its words in the writer\'s face, which is wider than the page\'s here, so that the line is not wrapped', () => {
    const text = 'The momentum sum rule did not work';
    const own = new WrapMetrics('serif').textWidth(style, text, 12) ?? 0;
    // The page set the line 10 percent narrower than the writer's face sets it.
    const line = paragraphOf([lineOf(text, 72, 72 + own * 0.9, 100)]);
    line.runs = [{ text, ...style }];
    const plain = new PageFlow(wrap).frameFormat(line);
    const fitted = new PageFlow(wrap).frameFormat(line, true);
    expect(plain.frame?.widthPt).toBeLessThan(own);
    expect(fitted.frame?.widthPt).toBeGreaterThanOrEqual(own);
  });

  it('gives a paragraph the width at which the writer breaks it where the page did, and the same width as before where the face cannot tell', () => {
    const metrics = new WrapMetrics('serif');
    const words = 'one sentence of several words that the page set in three lines of about the same width as this'.split(' ');
    const lines: string[] = [];
    let current = '';
    for (const word of words) {
      const trial = current === '' ? word : `${current} ${word}`;
      if (current !== '' && (metrics.textWidth(style, trial, 12) ?? 0) > 150) {
        lines.push(current);
        current = word;
      } else current = trial;
    }
    lines.push(current);
    // The page's lines are 5 percent narrower than the writer's face sets them, so at the page's width the writer would set a line more.
    const paragraph = paragraphOf(lines.map((text, index) => lineOf(text, 72, 72 + (metrics.textWidth(style, text, 12) ?? 0) * 0.95, 100 + index * 14)));
    paragraph.runs = [{ text: lines.join(' '), ...style }];
    const fitted = new PageFlow(wrap).frameFormat(paragraph, true).frame?.widthPt ?? 0;
    const widest = Math.max(...lines.map((text) => metrics.textWidth(style, text, 12) ?? 0));
    expect(fitted).toBeGreaterThanOrEqual(widest);
    expect(fitted).toBeLessThan(widest * 1.15);
    expect(new PageFlow(SETUP).frameFormat(paragraph, true).frame?.widthPt).toBeCloseTo(new PageFlow(SETUP).frameFormat(paragraph).frame?.widthPt ?? 0, 5);
  });
});

describe('a line turned a quarter', () => {
  const turned = (turn: 'up' | 'down'): Paragraph => {
    const line: LayoutLine = { ...lineOf('Segment Name', 84, 84, 755.5, 13), turn };
    // A run of 274 points that reads up from y 755.5, or down from y 455.
    const box = turn === 'up' ? { x0: 84 - 10.4, x1: 84 + 2.6, y0: 481, y1: 755.5 } : { x0: 84 - 2.6, x1: 84 + 10.4, y0: 455, y1: 729.5 };
    return paragraphOf([{ ...line, box, pageBox: box, baseline: 84 }]);
  };

  it('sets a line that reads up as a frame as wide as its line whose text runs bottom to top, from where the run started', () => {
    const flow = new PageFlow(SETUP);
    const up = format(flow, turned('up'));
    expect(up.frame?.direction).toBe('btLr');
    expect(up.frame?.widthPt).toBeCloseTo(13 * 1.15, 1);
    // The frame's left edge is the line's top: the baseline stands one line less the descent from it.
    expect(up.frame?.xPt).toBeCloseTo(84 - (13 * 1.15 - 0.23 * 13), 1);
    // The run starts at y 755.5, the bottom of the frame, and the frame is a little longer than the run so that a wider face does not wrap it.
    expect((up.frame?.yPt ?? 0) + (up.frame?.heightPt ?? 0)).toBeCloseTo(755.5, 1);
    expect(up.frame?.heightPt).toBeCloseTo(274.5 * 1.25, 0);
    expect(up.beforePt).toBe(0);
  });

  it('sets a line that reads down as a frame whose text runs top to bottom, from the top of the run, and moves nothing in the flow', () => {
    const flow = new PageFlow(SETUP);
    format(flow, paragraphOf([lineOf('Body', 72, 200, 100)]));
    const end = flow.end;
    const down = format(flow, turned('down'));
    expect(down.frame?.direction).toBe('tbRl');
    expect(down.frame?.yPt).toBeCloseTo(455, 1);
    expect(down.frame?.xPt).toBeCloseTo(84 - 0.23 * 13, 1);
    expect(flow.end).toBe(end);
  });

  it('keeps the frame of a turned line on the page: the room the face may take stops at the edge', () => {
    const flow = new PageFlow({ ...SETUP, pageHeights: new Map([[1, 792]]) });
    const down = format(flow, turned('down'));
    // The run starts at 455 and is 274.5 long: a quarter more would end at 798, past the foot of the page at 792.
    expect((down.frame?.yPt ?? 0) + (down.frame?.heightPt ?? 0)).toBeCloseTo(792, 1);
    const up = format(flow, turned('up'));
    expect(up.frame?.yPt).toBeGreaterThanOrEqual(0);
  });
});

describe('indents and alignment', () => {
  it('indents the first line and the rest from the left margin, and wraps where the longest line ended', () => {
    const flow = new PageFlow(SETUP);
    const lines = [lineOf('Indented first line of a paragraph', 108, 538, 100), lineOf('second line goes the whole way over', 72, 540, 114), lineOf('last', 72, 100, 128)];
    const result = format(flow, paragraphOf(lines));
    expect(result.leftPt).toBe(0);
    expect(result.firstLinePt).toBe(36);
    // The text area ends at 540; the longest line ends at 540, so only the slack is left.
    expect(result.rightPt).toBe(0);
    expect(result.align).toBe('justify');
  });

  it('centres a title between the margins and keeps a centred line off a margin when the margins are not symmetric', () => {
    const flow = new PageFlow({ ...SETUP, margins: { ...SETUP.margins, right: 40 } });
    // The text area is 72 to 572; its middle is 322. The title is centred on the page's 306.
    const result = format(flow, paragraphOf([lineOf('A Title', 276, 336, 100, 14)]));
    expect(result.align).toBe('center');
    expect(result.leftPt).toBe(0);
    expect(result.rightPt).toBeCloseTo(32, 0);
  });

  it('does not take a line that fills the page for a centred one', () => {
    const flow = new PageFlow(SETUP);
    const result = format(flow, paragraphOf([lineOf('A full line of text that fills the page from side to side of the area', 74, 538, 100)]));
    expect(result.align).toBe('left');
    // A line that fits stands a little past the margin rather than wrap.
    expect(result.rightPt).toBeLessThan(0);
  });

  it('hangs the marker of a list item, and opens a first line with it when the other lines start left of it', () => {
    const flow = new PageFlow(SETUP);
    const hanging = paragraphOf([lineOf('1. Text of the item', 90, 300, 100), lineOf('continued under the text', 110, 300, 114)]);
    hanging.lines[0].textX0 = 110;
    const item = flow.paragraph(hanging, 1, true) as ParagraphFormat;
    expect(item.leftPt).toBe(38);
    expect(item.firstLinePt).toBe(-20);
    const indented = paragraphOf([lineOf('2. Indented paragraph', 108, 300, 142), lineOf('flush left again', 72, 300, 156)]);
    const open = flow.paragraph(indented, 1, true) as ParagraphFormat;
    expect(open.leftPt).toBe(0);
    expect(open.firstLinePt).toBe(36);
  });
});

describe('what stands beside the text', () => {
  it('sets a paragraph that rises beside what the flow holds as a frame at its place and moves nothing', () => {
    const flow = new PageFlow(SETUP);
    format(flow, paragraphOf([lineOf('Left text', 72, 200, 100), lineOf('more left text', 72, 200, 114), lineOf('and more', 72, 200, 128)]));
    const beside = format(flow, paragraphOf([lineOf('-', 346, 350, 107)]));
    expect(beside.frame).toBeDefined();
    expect(beside.frame?.xPt).toBe(346);
    expect(beside.frame?.yPt).toBeCloseTo(107 - (13.8 - 2.76), 1);
    const after = format(flow, paragraphOf([lineOf('Next line', 72, 200, 142)]));
    expect(after.frame).toBeUndefined();
    expect(after.beforePt).toBeCloseTo(0, 0);
  });

  it('starts a new column when a flow of several columns returns to the top of its page', () => {
    const flow = new PageFlow(SETUP);
    format(flow, paragraphOf([lineOf('Column one', 72, 280, 100), lineOf('goes down', 72, 280, 114), lineOf('the page', 72, 280, 128), lineOf('to the end', 72, 280, 400)]), 2);
    const top = format(flow, paragraphOf([lineOf('Column two starts', 300, 540, 100)]), 2);
    expect(top.columnBreakBefore).toBe(true);
    expect(top.beforePt).toBeCloseTo(100 - 11.04 - 72, 1);
  });

  it('starts the next column where the run of columns began, below the text above it, and not at the top of the page', () => {
    const flow = new PageFlow(SETUP);
    format(flow, paragraphOf([lineOf('Header line', 72, 300, 90)]));
    const left = format(flow, paragraphOf([lineOf('Column one', 72, 280, 300), lineOf('goes down', 72, 280, 314), lineOf('the page', 72, 280, 328), lineOf('to the end', 72, 280, 600)]), 2);
    // Both columns start 196 points below the header; from the top of the page the second would stand 266 below it.
    expect(left.beforePt).toBeCloseTo(196, 0);
    const right = format(flow, paragraphOf([lineOf('Column two starts', 300, 540, 300)]), 2);
    expect(right.columnBreakBefore).toBe(true);
    expect(right.beforePt).toBeCloseTo(196, 0);
  });

  it('takes the lines the writer sets for a paragraph as the height the flow moves past, so the gap below is what the page had less them', () => {
    const wrap: PageSetup = { ...SETUP, wrap: { metrics: new WrapMetrics('serif'), bodySize: 12 } };
    // Lines the page broke at 300 points and a last one the writer's face cannot hold in the room that keeps the others: the writer sets one line more.
    const metrics = new WrapMetrics('serif');
    const lines: string[] = [];
    let line = '';
    for (const word of 'The appellants were allegedly members of a group, comprised of more than fifteen individuals, that carried out home invasions and robberies to obtain money, drugs, and other valuable items from persons believed to be drug traffickers. Such robberies are generally known as rip-offs.'.split(' ')) {
      const trial = line === '' ? word : `${line} ${word}`;
      if (line !== '' && (metrics.textWidth({ bold: false, italic: false, monospace: false }, trial, 12) ?? 0) > 300) {
        lines.push(line);
        line = word;
      } else line = trial;
    }
    lines.push(line);
    expect(lines.length).toBeGreaterThanOrEqual(5);
    const squeezed = [...lines.slice(0, 4), `${lines[0]} moreover`];
    const body = paragraphOf(squeezed.map((text, index) => lineOf(text, 72, 372, 100 + index * 14)));
    body.runs = [{ text: squeezed.join(' '), bold: false, italic: false, monospace: false }];
    const gapBelow = (setup: PageSetup): number => {
      const flow = new PageFlow(setup);
      flow.paragraph(body, 1);
      return format(flow, paragraphOf([lineOf('Page number', 72, 140, 300)])).beforePt;
    };
    expect(gapBelow(SETUP) - gapBelow(wrap)).toBeGreaterThan(13);
  });

  it('sets a table that starts far above the end of the text in one column at its place on the page, and moves nothing', () => {
    const flow = new PageFlow(SETUP);
    format(flow, paragraphOf([lineOf('Chart on the left', 72, 200, 100), lineOf('goes down the page', 72, 200, 114), lineOf('a good way', 72, 200, 300)]));
    const beside: DetectedTable = { rows: [[]], columnWidths: [100], box: { x0: 340, y0: 110, x1: 440, y1: 200 }, pageNumber: 1, kind: 'lattice' };
    const placed = flow.table(beside, 0, 1);
    expect(placed.position).toEqual({ x: 340, y: 110 });
    expect(placed.beforePt).toBe(0);
    // The flow is where the last paragraph left it: the line of 300 ends at 302.76, and the next box starts at 316.
    expect(format(flow, paragraphOf([lineOf('Next', 72, 120, 327.04)])).beforePt).toBeCloseTo(327.04 - 11.04 - (300 + 0.23 * 12), 1);
    // In several columns the same rise is the top of the next column, and the table flows there.
    const columns = new PageFlow(SETUP);
    format(columns, paragraphOf([lineOf('Column one', 72, 280, 100), lineOf('to the end', 72, 280, 400)]), 2);
    expect(columns.table(beside, 0, 2).position).toBeUndefined();
  });

  it('carries the overlap of a table that starts a little above the end of the one before it, and takes it from the gap below', () => {
    const flow = new PageFlow(SETUP);
    const header: DetectedTable = { rows: [[]], columnWidths: [100], box: { x0: 72, y0: 100, x1: 172, y1: 150 }, pageNumber: 1, kind: 'lattice' };
    const body: DetectedTable = { rows: [[]], columnWidths: [100], box: { x0: 72, y0: 140, x1: 172, y1: 200 }, pageNumber: 1, kind: 'lattice' };
    expect(flow.table(header).beforePt).toBe(28);
    // The second table cannot start above the first: it follows it, and the page's 10 points of overlap are not there.
    const second = flow.table(body);
    expect(second.beforePt).toBe(0);
    expect(second.position).toBeUndefined();
    // The writer's second table ends 10 points below the page's, and the flow carries that, so the gap above what follows is the page's less the overlap.
    expect(flow.end).toBe(210);
  });

  it('keeps the text of a table cell inside the row and at the place of its column', () => {
    const flow = new PageFlow(SETUP);
    const cell = flow.cell({ y0: 100, y1: 118, x0: 200, x1: 300 });
    const inCell = cell.paragraph(paragraphOf([lineOf('Two lines', 210, 260, 112), lineOf('in a row', 210, 255, 125)]), 1) as ParagraphFormat;
    expect(inCell.leftPt).toBe(10);
    expect(inCell.align).toBe('left');
    // The two lines hold 28 points and the row 18, so the lines take what the row has, down to nine tenths of the text size.
    expect(inCell.lineHeightPt).toBeGreaterThanOrEqual(10.8);
    expect(inCell.lineHeightPt).toBeLessThan(14);
    expect(cell.end).toBeGreaterThan(100);
  });

  it('places a table with the heights of the rows the page drew', () => {
    const flow = new PageFlow(SETUP);
    const table: DetectedTable = { rows: [[], []], columnWidths: [100], box: { x0: 80, y0: 110, x1: 180, y1: 150 }, pageNumber: 1, kind: 'lattice', rowEdges: [110, 125, 150] };
    const placed = flow.table(table);
    expect(placed.rowHeights).toEqual([15, 25]);
    expect(placed.indentPt).toBe(8);
    expect(placed.beforePt).toBe(110 - 72);
  });
});

describe('paragraphs in columns', () => {
  const metrics = new WrapMetrics('serif');
  const width = (text: string): number => metrics.textWidth({ bold: false, italic: false, monospace: false }, text, 12) ?? 0;
  /** The words of a paragraph broken greedily at `limit` points, the lines a page of a narrower face has. */
  function breakAt(text: string, limit: number): string[] {
    const lines: string[] = [];
    let line = '';
    for (const word of text.split(' ')) {
      const trial = line === '' ? word : `${line} ${word}`;
      if (line !== '' && width(trial) > limit) {
        lines.push(line);
        line = word;
      } else line = trial;
    }
    lines.push(line);
    return lines;
  }
  const TEXT = 'The restructuring revolves around the concept of retail wheeling, also known as direct access, under which customers pay their local utilities a retail wheeling charge for transmission and distribution services and buy electricity from any supplier.';
  const SETUP_COLUMNS: PageSetup = { ...SETUP, wrap: { metrics, bodySize: 12 } };

  function inColumn(x0: number, limit: number): { paragraph: Paragraph; lines: string[] } {
    const lines = breakAt(TEXT, limit);
    const paragraph = paragraphOf(lines.map((text, index) => lineOf(text, x0, x0 + width(text), 100 + index * 14)));
    paragraph.runs = [{ text: TEXT, bold: false, italic: false, monospace: false }];
    return { paragraph, lines };
  }

  it('sets the right indent that breaks the lines of a column where the page broke them, in either column', () => {
    // Two columns of 216 points with the writer's gap of 36 in the 468 of the text area: the first at 72, the second at 324.
    for (const x0 of [72, 324]) {
      const { paragraph, lines } = inColumn(x0, 190);
      const flow = new PageFlow(SETUP_COLUMNS);
      const set = format(flow, paragraph, 2);
      const room = 216 - set.rightPt;
      expect(set.leftPt).toBe(0);
      expect(set.firstLinePt).toBe(0);
      // Every line of the page fits the writer's room, and the first word of the next does not.
      lines.forEach((text, index) => {
        expect(width(text), text).toBeLessThanOrEqual(room);
        const next = lines[index + 1]?.split(' ')[0];
        if (next) expect(width(`${text} ${next}`), text).toBeGreaterThan(room);
      });
    }
  });

  it('takes the gap the page measured for its columns when it has one', () => {
    const { paragraph } = inColumn(72, 190);
    const wide = format(new PageFlow({ ...SETUP_COLUMNS, columnGaps: new Map([[1, 12]]) }), paragraph, 2);
    const normal = format(new PageFlow(SETUP_COLUMNS), paragraph, 2);
    // Columns 24 points closer are 12 points wider, and the same lines need 12 points more indent to break where they did.
    expect(wide.rightPt - normal.rightPt).toBeCloseTo(12, 0);
  });

  it('starts a paragraph of one column below the longest column above it, not below the last', () => {
    const flow = new PageFlow(SETUP);
    format(flow, paragraphOf([lineOf('Column one', 72, 280, 100), lineOf('to the foot', 72, 280, 500)]), 2);
    format(flow, paragraphOf([lineOf('Column two', 300, 540, 100)]), 2);
    // The writer sets the next section below the first column, which ends at 502.76; the line's box starts at 518.96.
    const note = format(flow, paragraphOf([lineOf('A note under both columns', 72, 300, 530)]));
    expect(note.beforePt).toBeCloseTo(530 - 11.04 - (500 + 0.23 * 12), 1);
  });

  it('sets text at the half-point the writer writes it in', () => {
    expect(writtenSize(32.25)).toBe(32.5);
    expect(writtenSize(10.2)).toBe(10);
    expect(writtenSize(10.74)).toBe(10.5);
    expect(writtenSize(12)).toBe(12);
  });
});

describe('pages as sections', () => {
  const paragraph = (text: string): Block => ({ type: 'paragraph', runs: [{ text, bold: false, italic: false, monospace: false }], rtl: false, align: 'left' });

  it('starts a section on a new page for every page, and holds a page with no block open with an empty paragraph', () => {
    const blocks = [paragraph('one'), paragraph('three-a'), paragraph('three-b')];
    const sections = pageSections(blocks, [1, 1, 1], [1, 3, 3], [1, 2, 3], { headerPages: new Set(), footerPages: new Set() }, new Map([[1, 60], [3, 80]]));
    expect(sections.map((section) => section.breakType)).toEqual([undefined, 'nextPage', 'nextPage']);
    expect(sections[1].blocks).toHaveLength(1);
    expect((sections[1].blocks[0] as ParagraphBlock).runs).toEqual([]);
    expect(sections[2].blocks).toHaveLength(2);
    expect(sections.map((section) => section.marginTopPt)).toEqual([60, undefined, 80]);
  });

  it('splits a page where the columns change and marks the pages that lack the running header the others have', () => {
    const blocks = [paragraph('title'), paragraph('left'), paragraph('right'), paragraph('second page')];
    const sections = pageSections(blocks, [1, 2, 2, 1], [1, 1, 1, 2], [1, 2], { headerPages: new Set([2]), footerPages: new Set([1, 2]) }, new Map());
    expect(sections.map((section) => [section.columns, section.breakType])).toEqual([[1, undefined], [2, undefined], [1, 'nextPage']]);
    expect(sections[0].omitsHeader).toBe(true);
    expect(sections[0].omitsFooter).toBeUndefined();
    expect(sections[2].omitsHeader).toBeUndefined();
  });

  it('takes the height of a figure out of the gap above what follows it, and never subtracts across pages', () => {
    const spacer: ParagraphBlock = { type: 'paragraph', runs: [], rtl: false, align: 'left', spacerPt: 40 };
    const next: ParagraphBlock = { type: 'paragraph', runs: [], rtl: false, align: 'left', format: { beforePt: 55, lineHeightPt: 14, leftPt: 0, firstLinePt: 0, rightPt: 0 } };
    absorbFigureSpacers([spacer, next]);
    expect(next.format?.beforePt).toBe(15);

    const across: ParagraphBlock = { type: 'paragraph', runs: [], rtl: false, align: 'left', format: { beforePt: 55, lineHeightPt: 14, leftPt: 0, firstLinePt: 0, rightPt: 0 } };
    absorbFigureSpacers([spacer, across], [1, 2]);
    expect(across.format?.beforePt).toBe(55);
  });

  it('moves the gap above a run of columns that starts below the text of its page into a paragraph before the run', () => {
    const format = (beforePt: number): ParagraphFormat => ({ beforePt, lineHeightPt: 12, leftPt: 0, firstLinePt: 0, rightPt: 0 });
    const text = (before: number): ParagraphBlock => ({ type: 'paragraph', runs: [], rtl: false, align: 'left', format: format(before) });
    const header = text(0);
    const caption = text(146);
    const second = text(341);
    const body: BodyBlocks = { model: [header, caption, second], columnsOf: [1, 2, 2], origins: [null, null, null], pageOf: [1, 1, 1] };
    hoistColumnGaps(body);
    expect(body.model).toHaveLength(4);
    expect((body.model[1] as ParagraphBlock).spacerPt).toBe(146);
    expect(body.columnsOf).toEqual([1, 1, 2, 2]);
    expect(body.pageOf).toEqual([1, 1, 1, 1]);
    expect(caption.format?.beforePt).toBe(0);
    expect(second.format?.beforePt).toBe(341);
    // The first column of a page, a run on the page of the text above it that has no gap, and columns after columns stay as they are.
    const first = text(60);
    const flat: BodyBlocks = { model: [header, first, text(0), text(20)], columnsOf: [1, 2, 2, 2], origins: [null, null, null, null], pageOf: [1, 2, 2, 2] };
    hoistColumnGaps(flat);
    expect(flat.model).toHaveLength(4);
  });

  it('holds the gap above a run of columns that starts its page too when a column break follows, and takes it from the gap of the next column', () => {
    const text = (before: number, columnBreakBefore = false): ParagraphBlock => ({ type: 'paragraph', runs: [], rtl: false, align: 'left', format: { beforePt: before, lineHeightPt: 12, leftPt: 0, firstLinePt: 0, rightPt: 0, ...(columnBreakBefore ? { columnBreakBefore: true as const } : {}) } });
    const first = text(451);
    const second = text(0);
    const next = text(451, true);
    const body: BodyBlocks = { model: [first, second, next], columnsOf: [2, 2, 2], origins: [null, null, null], pageOf: [7, 7, 7] };
    hoistColumnGaps(body);
    // The gap is a paragraph of one column before the run, so that both columns start below it; the next column's gap is what the page had less it.
    expect(body.columnsOf).toEqual([1, 2, 2, 2]);
    expect((body.model[0] as ParagraphBlock).spacerPt).toBe(451);
    expect(first.format?.beforePt).toBe(0);
    expect(next.format?.beforePt).toBe(0);
    const later = text(500, true);
    const gaps: BodyBlocks = { model: [text(100), text(0), later], columnsOf: [2, 2, 2], origins: [null, null, null], pageOf: [7, 7, 7] };
    hoistColumnGaps(gaps);
    expect(later.format?.beforePt).toBe(400);
    // A run with no second column has nothing to measure from the first, so its gap stays above it.
    const single: BodyBlocks = { model: [text(100), text(0)], columnsOf: [2, 2], origins: [null, null], pageOf: [7, 7] };
    hoistColumnGaps(single);
    expect(single.model).toHaveLength(2);
  });

  it('holds the gap of a run of columns that a picture at its place opens, and lets the picture join the columns it stands in', () => {
    const picture: Block = { type: 'image', imageId: 1, widthPt: 612, heightPt: 425, position: { x: 0, y: 0 } };
    const heading: ParagraphBlock = { type: 'paragraph', runs: [], rtl: false, align: 'left', format: { beforePt: 446, lineHeightPt: 12, leftPt: 0, firstLinePt: 0, rightPt: 0 } };
    const column: ParagraphBlock = { type: 'paragraph', runs: [], rtl: false, align: 'left', format: { beforePt: 449, lineHeightPt: 12, leftPt: 0, firstLinePt: 0, rightPt: 0, columnBreakBefore: true } };
    const body: BodyBlocks = { model: [picture, heading, column], columnsOf: [1, 2, 2], origins: [null, null, null], pageOf: [28, 28, 28] };
    joinPictureColumns(body);
    // The first block of its page takes the columns of the one after it; one after text takes those of the text.
    expect(body.columnsOf).toEqual([2, 2, 2]);
    hoistColumnGaps(body);
    expect(body.columnsOf).toEqual([1, 2, 2, 2]);
    expect((body.model[0] as ParagraphBlock).spacerPt).toBe(446);
    expect(column.format?.beforePt).toBe(3);
    const later: BodyBlocks = { model: [heading, picture], columnsOf: [2, 1], origins: [null, null], pageOf: [1, 1] };
    joinPictureColumns(later);
    expect(later.columnsOf).toEqual([2, 2]);
    const separate: BodyBlocks = { model: [heading, picture], columnsOf: [2, 1], origins: [null, null], pageOf: [1, 2] };
    joinPictureColumns(separate);
    expect(separate.columnsOf).toEqual([2, 1]);
  });

  it('anchors shapes on kept pages with pageRelative coordinates instead of figure spacer paragraphs', () => {
    const makePage = (pageNumber: number): PdfPageContent => ({
      pageNumber,
      width: 612,
      height: 792,
      items: [],
      rules: [],
      shapes: [{ kind: 'rect', x0: 72, y0: 500, x1: 200, y1: 680, fill: 0xdddddd, z: 0 }],
      images: [],
      unmappedGlyphs: 0,
      operatorsSkipped: false,
      rulesTruncated: false,
    });
    const hostParagraph: ParagraphBlock = {
      type: 'paragraph',
      runs: [{ text: 'body', bold: false, italic: false, monospace: false }],
      rtl: false,
      align: 'left',
      format: { beforePt: 10, lineHeightPt: 14, leftPt: 0, firstLinePt: 0, rightPt: 0 },
    };
    const framedParagraph: Block = {
      type: 'paragraph',
      runs: [{ text: 'framed', bold: false, italic: false, monospace: false }],
      rtl: false,
      align: 'left',
      format: { beforePt: 0, lineHeightPt: 14, leftPt: 0, firstLinePt: 0, rightPt: 0, frame: { xPt: 50, yPt: 50, widthPt: 100 } },
    };
    const tableBlock: Block = { type: 'table', rows: [[]], columnWidths: [200], bordered: true };
    const body: BodyBlocks = {
      model: [framedParagraph, hostParagraph, tableBlock],
      columnsOf: [1, 1, 1],
      origins: [
        { pageNumber: 1, box: { x0: 50, y0: 50, x1: 150, y1: 70 } },
        { pageNumber: 1, box: { x0: 72, y0: 100, x1: 300, y1: 120 } },
        { pageNumber: 2, box: { x0: 72, y0: 72, x1: 272, y1: 400 } },
      ],
      pageOf: [1, 1, 2],
    };
    const pages = [makePage(1), makePage(2)];
    hangShapes(body, pages, new PageInk(pages), new Map(), true);
    expect(body.model).toHaveLength(4);
    expect((framedParagraph as ParagraphBlock).shapes).toBeUndefined();
    expect((hostParagraph as ParagraphBlock).shapes?.[0].pageRelative).toBe(true);
    const carrier = body.model[3] as ParagraphBlock;
    expect(carrier.spacerPt).toBe(0);
    expect(carrier.shapes?.[0].pageRelative).toBe(true);
    expect(body.pageOf).toEqual([1, 1, 2, 2]);
  });
});

describe('columns of a page', () => {
  const columned = (page: number, ...starts: number[]) => ({ pageNumber: page, columns: starts.length, boxes: starts.map((x0) => ({ x0, y0: 0, x1: x0 + 100, y1: 10 })) });

  it('takes equal columns for columns and unequal ones (a narrow column beside wide ones) for a page to set by frames', () => {
    const regular = irregularColumnPages([columned(1, 57, 312), columned(2, 40, 220, 400, 580)]);
    expect([...regular]).toEqual([]);
    const irregular = irregularColumnPages([columned(1, 57, 312), columned(2, 30, 90, 330, 480)]);
    expect([...irregular]).toEqual([2]);
  });

  it('takes a column that starts above the first one for a page to set by frames: a section starts all its columns at one top', () => {
    const column = (x0: number, y0: number) => ({ x0, y0, x1: x0 + 200, y1: y0 + 300 });
    const block = (page: number, ...boxes: ReturnType<typeof column>[]) => ({ pageNumber: page, columns: 2, boxes });
    // Page 1: the second column starts 300 points above the first (a picture in the first's corner). Page 2: both start together, or the second a line lower.
    const irregular = irregularColumnPages([block(1, column(40, 474)), block(1, column(320, 175)), block(2, column(40, 100)), block(2, column(320, 112))]);
    expect([...irregular]).toEqual([1]);
  });

  it('finds a missing column too: a page that says two columns and shows one left edge', () => {
    expect([...irregularColumnPages([{ pageNumber: 4, columns: 2, boxes: [{ x0: 57, y0: 0, x1: 500, y1: 10 }] }])]).toEqual([4]);
  });
});

describe('the DOCX the pages are written as', () => {
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
  const run = (text: string) => ({ text, bold: false, italic: false, monospace: false });
  const formatted = (text: string, extra: Partial<ParagraphFormat> = {}): ParagraphBlock => ({
    type: 'paragraph',
    runs: [run(text)],
    rtl: false,
    align: 'left',
    format: { beforePt: 10, lineHeightPt: 14, leftPt: 36, firstLinePt: -18, rightPt: 5, ...extra },
  });

  async function documentXml(blocks: Block[], tweak: (model: DocumentModel) => void = () => undefined): Promise<{ xml: string; zip: JSZip }> {
    const model: DocumentModel = {
      ...blankDocument([{ columns: 1, blocks }]),
      pageFlow: true,
      pageWidthPt: PAGE_WIDTH,
      pageHeightPt: 792,
      margins: { top: 72, right: 72, bottom: 0, left: 72 },
      images: [{ id: 1, format: 'png', data: PNG, pixelWidth: 1, pixelHeight: 1 }],
    };
    tweak(model);
    const zip = await JSZip.loadAsync(await documentToDocx(model));
    return { xml: await (zip.file('word/document.xml') as JSZip.JSZipObject).async('string'), zip };
  }

  it('sets spacing, an exact line height, indents and alignment from the format, and no space the style would add', async () => {
    const heading: Block = { type: 'heading', level: 1, runs: [run('Title')], rtl: false, format: { beforePt: 6, lineHeightPt: 20, leftPt: 0, firstLinePt: 0, rightPt: 0, align: 'center' } };
    const { xml, zip } = await documentXml([heading, formatted('body')]);
    // The properties of the two paragraphs, in the order the schema fixes: style, keepNext, spacing, indents, alignment.
    const properties = [...xml.matchAll(/<w:pPr>(.*?)<\/w:pPr>/g)].map((match) => match[1]);
    expect(properties).toEqual([
      '<w:pStyle w:val="Heading1"/><w:keepNext w:val="0"/><w:spacing w:before="120" w:after="0" w:line="400" w:lineRule="exact"/><w:ind w:left="0" w:right="0"/><w:jc w:val="center"/>',
      '<w:spacing w:before="200" w:after="0" w:line="280" w:lineRule="exact"/><w:ind w:left="720" w:right="100" w:hanging="360"/>',
    ]);
    expect(await (zip.file('word/styles.xml') as JSZip.JSZipObject).async('string')).toContain('<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/>');
  });

  it('sets a frame at its place on the page, a column break in a paragraph of its own, and a picture at its place that takes no line', async () => {
    const { xml } = await documentXml([
      formatted('beside', { frame: { xPt: 346, yPt: 200, widthPt: 20 } }),
      formatted('column', { columnBreakBefore: true }),
      { type: 'image', imageId: 1, widthPt: 50, heightPt: 40, position: { x: 100, y: 300 } },
    ]);
    expect(xml).toContain('<w:framePr w:w="400" w:hSpace="0" w:vSpace="0" w:wrap="none" w:vAnchor="page" w:hAnchor="page" w:x="6920" w:y="4000"/>');
    expect(xml).toMatch(/<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"\/><\/w:pPr><w:r><w:br w:type="column"\/><\/w:r><\/w:p><w:p><w:pPr>/);
    expect(xml).toContain('<wp:positionH relativeFrom="page"><wp:posOffset>1270000</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>3810000</wp:posOffset></wp:positionV>');
    expect(xml).toContain('<wp:wrapNone/>');
    expect(xml).not.toContain('<wp:inline');
  });

  it('sets a frame that holds a turned line with its height and its text direction', async () => {
    const { xml } = await documentXml([formatted('rotated', { frame: { xPt: 70, yPt: 480, widthPt: 15, heightPt: 280, direction: 'btLr' }, beforePt: 0, leftPt: 0, firstLinePt: 0, rightPt: 0 })]);
    expect(xml).toContain('<w:framePr w:w="300" w:h="5600" w:hRule="exact" w:hSpace="0" w:vSpace="0" w:wrap="none" w:vAnchor="page" w:hAnchor="page" w:x="1400" w:y="9600"/>');
    // `w:textDirection` follows the justification in the order of `w:pPr`.
    expect(xml).toMatch(/<w:ind [^>]*\/><w:textDirection w:val="btLr"\/><\/w:pPr>/);
  });

  it('sets the space between two pieces of one turned line as a one-point space spread by character spacing', async () => {
    const piece = (text: string) => ({ text, bold: false, italic: false, monospace: false });
    const paragraph: Block = {
      type: 'paragraph',
      runs: [piece('Matrix'), { ...piece(' '), gapPt: 9.7 }, piece('Test'), { ...piece(' '), gapPt: 0.1 }],
      rtl: false,
      align: 'left',
      format: { frame: { xPt: 70, yPt: 40, widthPt: 15, heightPt: 400, direction: 'btLr' }, beforePt: 0, lineHeightPt: 15, leftPt: 0, firstLinePt: 0, rightPt: 0 },
    };
    const { xml } = await documentXml([paragraph]);
    // 9.7 points less the quarter point the space holds at one point is 189 twips; a gap of a tenth is the space alone, no spreading below none.
    expect(xml).toContain('<w:r><w:rPr><w:spacing w:val="189"/><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r>');
    expect(xml).toContain('<w:spacing w:val="0"/>');
    expect([...xml.matchAll(/<w:t xml:space="preserve">([^<]*)<\/w:t>/g)].map((match) => match[1])).toEqual(['Matrix', ' ', 'Test', ' ']);
  });

  it('gives a table no cell padding, its indent and the exact height of each row, and a section break a paragraph of one point', async () => {
    const cell = { paragraphs: [formatted('cell', { leftPt: 4 })], colSpan: 1, rowSpan: 1, continuation: false, header: false };
    const table: Block = { type: 'table', rows: [[cell], [cell]], columnWidths: [200], bordered: true, indentPt: -3, beforePt: 12, rowHeights: [20, 30] };
    const { xml } = await documentXml([table], (model) => {
      model.sections.push({ columns: 1, blocks: [formatted('second page')], breakType: 'nextPage', marginTopPt: 40 });
    });
    expect(xml).toContain('<w:tblInd w:w="-60" w:type="dxa"/>');
    expect(xml).toContain('<w:tblCellMar><w:left w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar>');
    expect(xml).toContain('<w:trHeight w:val="400" w:hRule="exact"/>');
    expect(xml).toContain('<w:trHeight w:val="600" w:hRule="exact"/>');
    // The 12 points above the table are a paragraph of that height; the section break after the table stands in a one-point paragraph.
    expect(xml).toContain('<w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="exact"/></w:pPr></w:p><w:tbl>');
    expect(xml).toMatch(/<\/w:tbl><w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"\/><w:sectPr>/);
    expect(xml).toContain('<w:type w:val="nextPage"/>');
    expect(xml).toContain('w:top="800"');
  });

  it('sets a table that stood beside the text at its place on the page, with no gap above it, no indent and wrapNone', async () => {
    const cell = { paragraphs: [formatted('cell', { leftPt: 4 })], colSpan: 1, rowSpan: 1, continuation: false, header: false };
    const table: Block = { type: 'table', rows: [[cell]], columnWidths: [200], bordered: true, indentPt: 268, beforePt: 40, rowHeights: [30], position: { x: 340, y: 110 } };
    const { xml } = await documentXml([formatted('text'), table, formatted('after')]);
    // Positioned tables sit inside a DrawingML wp:anchor textbox with wp:wrapNone (policy 481) so LibreOffice and Word do not wrap body flow around them.
    expect(xml).toContain('<wp:positionH relativeFrom="page"><wp:posOffset>4318000</wp:posOffset></wp:positionH>');
    expect(xml).toContain('<wp:positionV relativeFrom="page"><wp:posOffset>1397000</wp:posOffset></wp:positionV>');
    expect(xml).toContain('behindDoc="0"');
    expect(xml).toContain('<wp:wrapNone/>');
    expect(xml).toContain('<wps:txbx><w:txbxContent><w:tbl>');
    expect(xml.includes('<w:tblInd')).toBe(false);
    // Anchored on the host paragraph so it adds no gap paragraph and no body-level spacer between text and after.
    expect(xml.slice(0, xml.indexOf('<w:tbl>')).match(/<w:p>/g)).toHaveLength(1);
  });

  it('slices rowHeights per chunk when a table exceeds MAX_DOCX_TABLE_ROWS', async () => {
    const cell = { paragraphs: [formatted('r')], colSpan: 1, rowSpan: 1, continuation: false, header: false };
    const rows = Array.from({ length: 405 }, () => [cell]);
    const rowHeights = Array.from({ length: 405 }, (_, i) => (i < 400 ? 12 : 25));
    const table: Block = { type: 'table', rows, columnWidths: [200], bordered: false, rowHeights };
    const { xml } = await documentXml([table]);
    const tables = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g) ?? [];
    expect(tables).toHaveLength(2);
    expect(tables[0]).toContain('<w:trHeight w:val="240" w:hRule="exact"/>');
    expect(tables[1]).toContain('<w:trHeight w:val="500" w:hRule="exact"/>');
    expect(tables[1]).not.toContain('<w:trHeight w:val="240" w:hRule="exact"/>');
  });

  it('writes an inline column break inside a continuing multi-column paragraph and keeps column bottoms separate', async () => {
    const font = [{ name: 'Body', bold: false, italic: false, serif: true, monospace: false }];
    const item = (text: string, x: number, baseline: number, width: number, size = 10): PdfPageContent['items'][number] => ({
      text, x, baseline, width, size, font: 0, rtl: false, angled: false, vertical: false,
    });
    const page: PdfPageContent = {
      pageNumber: 1,
      width: 612,
      height: 792,
      items: [
        // Column 1 (x=48..294) has 3+ shared-baseline rows with column 2 and ends with an open paragraph continuing into column 2 (x=318..564).
        item('First column starts with a full paragraph here', 48, 80, 246),
        item('that runs across three full lines before ending', 48, 92, 246),
        item('its first sentence cleanly right at this spot.', 48, 104, 246),
        item('Continuing paragraph starts near the foot of col', 48, 620, 246),
        item('one and carries straight on without ending into', 48, 632, 246),
        // Column 2 starts at top with the continuation and then another paragraph.
        item('the second column at the top of the page and', 318, 80, 246),
        item('keeps running across the second line before it', 318, 92, 246),
        item('finishes cleanly on the third line right here.', 318, 104, 246),
        item('Next paragraph in column two sits right below', 318, 126, 246),
        item('and reaches further down the right hand column.', 318, 138, 246),
        // Full-width footnote below both columns.
        item('Footnote spanning both columns at the foot of the page.', 48, 700, 500, 9),
      ],
      rules: [],
      shapes: [],
      images: [],
      unmappedGlyphs: 0,
      operatorsSkipped: false,
      rulesTruncated: false,
    };
    const { model } = layoutPdf([page], font, { pages: true });
    const colSection = model.sections.find((s) => s.columns === 2);
    expect(colSection).toBeDefined();
    const continuing = colSection!.blocks.find((b) => b.type === 'paragraph' && b.runs.some((r) => r.columnBreak));
    expect(continuing).toBeDefined();
    // Next paragraph in column 2 must not get a spurious columnBreakBefore.
    const nextInCol2 = colSection!.blocks.find((b) => b.type === 'paragraph' && b.runs.some((r) => r.text.includes('Next paragraph')));
    expect(nextInCol2?.type === 'paragraph' && nextInCol2.format?.columnBreakBefore).toBeUndefined();
    // Single-column footnote below must sit below column 1 (~634), never resetting to columnTop with a 600+ pt gap.
    const footSection = model.sections[model.sections.length - 1];
    const foot = footSection.blocks[0];
    expect(foot.type === 'paragraph' && (foot.format?.beforePt ?? 999)).toBeLessThan(80);
    const docx = await documentToDocx(model);
    const xml = await (await JSZip.loadAsync(docx)).file('word/document.xml')!.async('string');
    expect(xml).toContain('<w:r><w:br w:type="column"/></w:r>');
  });

  it('separates a figure in one column from prose in the other even with a full-width table above and footnotes below', () => {
    const font = [{ name: 'Body', bold: false, italic: false, serif: false, monospace: false }];
    const item = (text: string, x: number, baseline: number, width: number, size = 10): PdfPageContent['items'][number] => ({
      text, x, baseline, width, size, font: 0, rtl: false, angled: false, vertical: false,
    });
    const rules = [
      // Chart lattice box inside the left column (x=100..260, y=380..540)
      { x0: 100, y0: 380, x1: 260, y1: 380, thickness: 1 },
      { x0: 100, y0: 460, x1: 260, y1: 460, thickness: 1 },
      { x0: 100, y0: 540, x1: 260, y1: 540, thickness: 1 },
      { x0: 100, y0: 380, x1: 100, y1: 540, thickness: 1 },
      { x0: 180, y0: 380, x1: 180, y1: 540, thickness: 1 },
      { x0: 260, y0: 380, x1: 260, y1: 540, thickness: 1 },
    ];
    const page: PdfPageContent = {
      pageNumber: 1,
      width: 612,
      height: 792,
      items: [
        // 5 full-width rows at top
        item('Table 1. Full width header spanning across the entire page top', 48, 70, 500),
        item('Notes: Full width description line one across the page width', 48, 90, 500),
        item('Notes: Full width description line two across the page width', 48, 102, 500),
        item('Notes: Full width description line three across the page width', 48, 114, 500),
        item('Source: Full width source line across the whole page width', 48, 126, 500),
        // Inside chart box so lattice table is non-empty
        item('A', 120, 420, 10, 8),
        item('B', 200, 420, 10, 8),
        // Two-column band below: left has figure title, y-axis ticks beside chart, caption; right has continuous prose at 12 pt leading
        item('Figure 1. Left column chart title here', 48, 360, 240),
        item('Right column prose starts a paragraph here and', 318, 360, 240),
        item('180', 78, 384, 14, 8),
        item('continues cleanly down the right column while', 318, 372, 240),
        item('the left column shows the vertical axis ticks', 318, 384, 240),
        item('160', 78, 408, 14, 8),
        item('standing next to the ruled chart box without', 318, 396, 240),
        item('being merged into a fake stream table across', 318, 408, 240),
        item('140', 78, 432, 14, 8),
        item('the gutter between the two columns of the page', 318, 420, 240),
        item('even when the chart sits directly beside text', 318, 432, 240),
        item('120', 78, 456, 14, 8),
        item('and carries on smoothly through the remaining', 318, 444, 240),
        item('lines of body text on the right side until the', 318, 456, 240),
        item('Source: Left column caption under the chart', 48, 560, 240),
        item('paragraph resumes cleanly right beside caption', 318, 560, 240),
        item('Left column body paragraph continues below the', 48, 580, 240),
        item('and continues down through several more lines', 318, 580, 240),
        item('figure caption with several wrapping lines that', 48, 592, 240),
        item('of body text on the right side until the final', 318, 592, 240),
        item('read cleanly as ordinary prose in column one.', 48, 604, 240),
        item('paragraph finishes neatly above the footnotes.', 318, 604, 240),
        // 3 full-width rows at bottom
        item('1 Full width footnote line one spanning the bottom of the page', 48, 700, 500, 9),
        item('2 Full width footnote line two spanning the bottom of the page', 48, 712, 500, 9),
        item('3 Full width footnote line three spanning the bottom of the page', 48, 724, 500, 9),
      ],
      rules,
      shapes: [],
      images: [],
      unmappedGlyphs: 0,
      operatorsSkipped: false,
      rulesTruncated: false,
    };
    const { model } = layoutPdf([page], font, { pages: true });
    // Must not build a fake stream table spanning ticks (78..92) across the lattice chart (100..260) into right-column prose (318..558).
    const tables = model.sections.flatMap((s) => s.blocks).filter((b) => b.type === 'table');
    expect(tables).toHaveLength(1);
    // Right-column prose lines stay separate from left-column tick labels.
    const texts = model.sections.flatMap((s) => s.blocks).filter((b) => b.type === 'paragraph' || b.type === 'heading').map((b) => b.runs.map((r) => r.text).join(''));
    expect(texts.some((t) => t.includes('160') && t.includes('vertical axis ticks'))).toBe(false);
    expect(texts.some((t) => t.includes('Right column prose starts') && t.includes('continues cleanly'))).toBe(true);
  });

  it('keeps one-line headings that would wrap at the style size at their own size and measures wide arrows/circled operators at full em', () => {
    const font = [
      { name: 'BigH', bold: true, italic: false, serif: false, monospace: false },
      { name: 'Body', bold: false, italic: false, serif: false, monospace: false },
      { name: 'BoldBody', bold: true, italic: false, serif: false, monospace: false },
    ];
    const item = (text: string, x: number, baseline: number, width: number, size: number, fontIdx: number): PdfPageContent['items'][number] => ({
      text, x, baseline, width, size, font: fontIdx, rtl: false, angled: false, vertical: false,
    });
    const page: PdfPageContent = {
      pageNumber: 1,
      width: 612,
      height: 792,
      items: [
        // Four larger heading tiers (24, 19, 15, 12) so Heading4 averages above 10 pt when bold body lines share level 4.
        item('Part One', 48, 30, 100, 24, 0),
        item('Chapter One', 48, 52, 110, 19, 0),
        item('Section One', 48, 70, 100, 15, 0),
        item('Subsection One', 48, 86, 100, 12, 0),
        // Two columns of 10 pt body with a bold 10 pt glossary lead line that fills the 245 pt column
        item('Rankine Cycle Technology: A repeated succession of', 48, 110, 245, 10, 2),
        item('operations or cycling representing the idealization of', 48, 122, 245, 10, 1),
        item('the processes in certain heat engines in which the', 48, 134, 245, 10, 1),
        item('working fluid is a liquid and its vapor over cycles.', 48, 146, 245, 10, 1),
        item('Second column text filling the right side cleanly.', 318, 110, 245, 10, 1),
        item('More text in the second column matching line count.', 318, 122, 245, 10, 1),
        item('Third line of the second column keeps gutter clear.', 318, 134, 245, 10, 1),
        item('Fourth line of the second column finishes column.', 318, 146, 245, 10, 1),
      ],
      rules: [],
      shapes: [],
      images: [],
      unmappedGlyphs: 0,
      operatorsSkipped: false,
      rulesTruncated: false,
    };
    const { model } = layoutPdf([page], font, { pages: true });
    const glossaryHead = model.sections.flatMap((s) => s.blocks).find((b) => b.type === 'heading' && b.runs.some((r) => r.text.includes('Rankine Cycle')));
    expect(glossaryHead?.type === 'heading' ? glossaryHead.size : undefined).toBe(10);
    // Wide arrows and circled binary operators are measured at 1 em (1000 units), not the 556-unit digit stand-in.
    const metrics = new WrapMetrics('sans');
    const arrowWords = metrics.wordsOf([{ text: '→', bold: false, italic: false, monospace: false }], 20);
    const tensorWords = metrics.wordsOf([{ text: '⊗', bold: false, italic: false, monospace: false }], 20);
    expect(arrowWords?.[0].width).toBeCloseTo(20, 2);
    expect(tensorWords?.[0].width).toBeCloseTo(20, 2);
  });

  it('writes a heading style that is bold only in a document that sets its own weights', async () => {
    const kept = await documentXml([{ type: 'heading', level: 2, runs: [run('Title')], rtl: false }]);
    expect(await (kept.zip.file('word/styles.xml') as JSZip.JSZipObject).async('string')).toMatch(/w:styleId="Heading2">.*?<w:rPr><w:sz w:val="\d+"\/>/);
    const flowing = await documentXml([{ type: 'heading', level: 2, runs: [run('Title')], rtl: false }], (model) => {
      delete (model as { pageFlow?: true }).pageFlow;
    });
    expect(await (flowing.zip.file('word/styles.xml') as JSZip.JSZipObject).async('string')).toMatch(/w:styleId="Heading2">.*?<w:rPr><w:b\/><w:bCs\/>/);
  });

  it('sets the rows of a document that does not keep its pages at least as high as the page drew them', async () => {
    const cell = { paragraphs: [formatted('cell', { leftPt: 4 })], colSpan: 1, rowSpan: 1, continuation: false, header: false };
    const table: Block = { type: 'table', rows: [[cell]], columnWidths: [200], bordered: true, rowHeights: [20] };
    const { xml } = await documentXml([table], (model) => {
      model.pageFlow = undefined;
    });
    expect([...xml.matchAll(/<w:trHeight[^>]*\/>/g)].map((row) => row[0])).toEqual(['<w:trHeight w:val="400" w:hRule="atLeast"/>']);
  });

  it('points the running header of a section that omits it at an empty part, keeps the footer, and makes no title page of the section', async () => {
    const { xml, zip } = await documentXml([formatted('first page')], (model) => {
      model.pageHeader = [[run('Header')]];
      model.pageFooter = [[run('Footer')]];
      model.headerDistancePt = 30;
      model.footerDistancePt = 20;
      model.sections[0].omitsHeader = true;
      model.sections.push({ columns: 1, blocks: [formatted('second page')], breakType: 'nextPage' });
    });
    const references = [...xml.matchAll(/<w:sectPr>(.*?)<\/w:sectPr>/g)].map((section) => [...section[1].matchAll(/<w:(header|footer)Reference w:type="(\w+)" r:id="(\w+)"\/>/g)].map((match) => match.slice(1)));
    // The first section omits the header, so its pages take the empty part and the footer of the document; the last keeps both.
    expect(references).toEqual([
      [['header', 'default', 'rIdHeader2'], ['footer', 'default', 'rIdFooter1']],
      [['header', 'default', 'rIdHeader1'], ['footer', 'default', 'rIdFooter1']],
    ]);
    // A title page per section is what makes the office suite copy the page description of each section with its headers and footers.
    expect(xml).not.toContain('titlePg');
    expect(xml).toContain('w:header="600" w:footer="400"');
    expect(xml).toContain('w:header="0" w:footer="400"');
    expect(await (zip.file('word/header2.xml') as JSZip.JSZipObject).async('string')).not.toContain('Header');
    expect(await (zip.file('word/header2.xml') as JSZip.JSZipObject).async('string')).toContain('<w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>');
    expect(await (zip.file('word/footer1.xml') as JSZip.JSZipObject).async('string')).toContain('Footer');
    expect(await (zip.file('[Content_Types].xml') as JSZip.JSZipObject).async('string')).toContain('/word/header2.xml');
  });

  it('attaches multiple positioned images to a single non-framed host paragraph or one compact carrier when all are framed', async () => {
    const imgs: Block[] = [
      { type: 'image', imageId: 1, widthPt: 10, heightPt: 10, position: { x: 20, y: 30 } },
      { type: 'image', imageId: 1, widthPt: 10, heightPt: 10, position: { x: 40, y: 50 } },
      { type: 'image', imageId: 1, widthPt: 10, heightPt: 10, position: { x: 60, y: 70 } },
    ];
    const hosted = await documentXml([formatted('host'), ...imgs]);
    expect(hosted.xml.match(/<w:p>/g) ?? []).toHaveLength(1);
    expect(hosted.xml.match(/<wp:anchor\b/g) ?? []).toHaveLength(3);

    const carrierOnly = await documentXml([formatted('framed', { frame: { xPt: 36, yPt: 40, widthPt: 100 } }), ...imgs]);
    expect(carrierOnly.xml.match(/<w:p>/g) ?? []).toHaveLength(2);
    expect(carrierOnly.xml.match(/<wp:anchor\b/g) ?? []).toHaveLength(3);
  });

  it('writes section page size, column gap, omitted-footer distance, and positive font size for sub-half-point runs', async () => {
    const tiny = { text: 'tiny', bold: false, italic: false, monospace: false, sizePt: 0.1 };
    const wideTableCell = { paragraphs: [formatted('wide', { leftPt: 0 })], colSpan: 1, rowSpan: 1, continuation: false, header: false };
    const wideTable: Block = { type: 'table', rows: [[wideTableCell]], columnWidths: [900], bordered: false };
    const { xml } = await documentXml([{ type: 'paragraph', runs: [tiny], rtl: false, align: 'left' }], (model) => {
      model.pageFooter = [[{ text: 'Footer', bold: false, italic: false, monospace: false, sizePt: 8 }]];
      model.footerDistancePt = 30;
      model.sections[0].omitsFooter = true;
      model.sections.push({
        columns: 2,
        blocks: [wideTable],
        breakType: 'nextPage',
        pageWidthPt: 1224,
        pageHeightPt: 792,
        columnGapPt: 27.7,
      });
    });
    const fontSizes = [...xml.matchAll(/<w:sz w:val="(\d+)"\/>/g)].map((m) => Number(m[1]));
    expect(fontSizes).toEqual([1]);
    const pageSizes = [...xml.matchAll(/<w:pgSz w:w="(\d+)" w:h="(\d+)"([^/]*)\/>/g)].map((m) => [Number(m[1]), Number(m[2]), m[3]]);
    expect(pageSizes).toEqual([
      [12240, 15840, ''],
      [24480, 15840, ' w:orient="landscape"'],
    ]);
    const footers = [...xml.matchAll(/w:footer="(\d+)"/g)].map((m) => Number(m[1]));
    expect(footers).toEqual([0, 600]);
    const cols = [...xml.matchAll(/<w:cols ([^/]*)\/>/g)].map((m) => m[1]);
    expect(cols).toEqual(['w:space="720"', 'w:num="2" w:space="554"']);
    // The 900 pt table fits inside the 1224 pt landscape section without narrowing to 612 pt portrait.
    const gridCols = [...xml.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    expect(gridCols).toEqual([18000]);
  });

  it('computes regular column gaps and per-section page sizes without mutating equal-width documents', () => {
    const box = (x0: number, x1: number) => ({ x0, y0: 40, x1, y1: 50 });
    const gaps = regularColumnGaps(
      [{ pageNumber: 1, columns: 2, boxes: [box(36, 288), box(320, 576)] }],
      new Set(),
      new Map([[1, 612]]),
      612,
      { top: 36, right: 36, bottom: 0, left: 36 }
    );
    expect(gaps.get(1)).toBeCloseTo(28, 1);

    const blocks = [formatted('p1'), formatted('p2')];
    const sections = pageSections(
      blocks,
      [1, 1],
      [1, 2],
      [1, 2],
      {
        headerPages: new Set(),
        footerPages: new Set(),
        documentSize: { width: 612, height: 792 },
        pageSizes: new Map([[1, { width: 612, height: 792 }], [2, { width: 1224, height: 792 }]]),
      },
      new Map()
    );
    expect(sections[0].pageWidthPt).toBeUndefined();
    expect(sections[1].pageWidthPt).toBe(1224);
    expect(sections[1].pageHeightPt).toBe(792);
  });

  it('preserves observed column gap when another page had smaller margins and merges mixed-size same-baseline headers', async () => {
    const box = (x0: number, x1: number) => ({ x0, y0: 40, x1, y1: 50 });
    const insetGaps = regularColumnGaps(
      [{ pageNumber: 1, columns: 2, boxes: [box(85, 301.1), box(313, 529.1)] }],
      new Set(),
      new Map([[1, 612]]),
      612,
      { top: 64.66, right: 82.5, bottom: 0, left: 78.4 }
    );
    expect(insetGaps.get(1)).toBeCloseTo(11.9, 1);

    const rightWiderGaps = regularColumnGaps(
      [{ pageNumber: 1, columns: 2, boxes: [box(36, 288), box(312, 564)] }],
      new Set(),
      new Map([[1, 612]]),
      612,
      { top: 36, right: 18, bottom: 0, left: 36 }
    );
    expect(rightWiderGaps.get(1)).toBeCloseTo(24, 1);

    const makeHdrPage = (pageNumber: number): PdfPageContent => ({
      pageNumber,
      width: 612,
      height: 792,
      items: [
        { text: 'Right', x: 400, baseline: 26, width: 30, size: 12, font: 0, rtl: false, angled: false, vertical: false },
        { text: 'Lower', x: 72, baseline: 46, width: 40, size: 10, font: 0, rtl: false, angled: false, vertical: false },
        { text: 'Left', x: 72, baseline: 26, width: 25, size: 6, font: 0, rtl: false, angled: false, vertical: false },
        { text: 'Body', x: 72, baseline: 120, width: 100, size: 10, font: 0, rtl: false, angled: false, vertical: false },
      ],
      rules: [],
      shapes: [],
      images: [],
      unmappedGlyphs: 0,
      operatorsSkipped: false,
      rulesTruncated: false,
    });
    const { model } = layoutPdf([makeHdrPage(1), makeHdrPage(2)], [{ name: 'f', bold: false, italic: false, serif: false, monospace: false }], { pages: true });
    expect(model.pageHeader?.map((line) => line.map((r) => r.text).join(''))).toEqual(['Left Right', 'Lower']);
  });

  it('reads a run that reads up the page as a frame at its place, which is no running header, and lowers the footer for a body that reaches into it', () => {
    const font = [{ name: 'f', bold: false, italic: false, serif: false, monospace: false }];
    const item = (text: string, x: number, baseline: number, width: number, size: number, extra: Partial<PdfPageContent['items'][number]> = {}): PdfPageContent['items'][number] => ({ text, x, baseline, width, size, font: 0, rtl: false, angled: false, vertical: false, ...extra });
    const page = (pageNumber: number): PdfPageContent => ({
      pageNumber,
      width: 612,
      height: 792,
      // The two labels read up from the top band, so they are not a header line. The body ends at 743.7, below the top of the writer's footer line (a footer of 30 points is 34.5 tall, and the page's own is 16 from the edge) though above the page's own footer.
      items: [
        item('5/21/97', 112, 61, 15, 5, { angled: true, turn: 'up' }),
        item('5/22/97', 122, 61, 15, 5, { angled: true, turn: 'up' }),
        item('Body text of the page', 72, 100, 120, 10),
        item('Last line of the body', 72, 740, 120, 16),
        item(`Page ${pageNumber}`, 300, 770, 30, 30),
      ],
      rules: [],
      shapes: [],
      images: [],
      unmappedGlyphs: 0,
      operatorsSkipped: false,
      rulesTruncated: false,
    });
    const { model } = layoutPdf([page(1), page(2)], font, { pages: true });
    expect(model.pageHeader).toBeUndefined();
    const blocks = model.sections.flatMap((section) => section.blocks);
    const turned = blocks.flatMap((block) => (block.type === 'paragraph' && block.format?.frame?.direction === 'btLr' ? [block] : []));
    expect(turned).toHaveLength(4);
    // The footer stood 16 points from the edge, and its line is 30 * 1.15 = 34.5 tall: the body ends at 743.7, so the footer needs 792 - 34.5 - 1 - 743.7 = 12.8.
    expect(model.footerDistancePt).toBeCloseTo(12.8, 0);
  });

  it('guards missing-media images next to tables, pageBreak positioned-image chunks, and non-finite/non-positive sizes', async () => {
    const cell = { paragraphs: [formatted('cell')], colSpan: 1, rowSpan: 1, continuation: false, header: false };
    const table: Block = { type: 'table', rows: [[cell]], columnWidths: [200], bordered: false };
    const missingImg: Block = { type: 'image', imageId: 999, widthPt: 10, heightPt: 10, position: { x: 10, y: 10 } };
    const placedImg: Block = { type: 'image', imageId: 1, widthPt: 10, heightPt: 10, position: { x: 20, y: 30 } };

    // Missing-media image between two tables and after last table must not merge tables or leave trailing bare table.
    const between = await documentXml([table, missingImg, table, missingImg]);
    expect(between.xml).toContain('</w:tbl><w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr></w:p><w:tbl>');
    expect(between.xml).toMatch(/<\/w:tbl><w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"\/><\/w:pPr><\/w:p><w:sectPr>/);

    // Table + positioned image without paragraph host puts positioned anchor in the single trailing carrier paragraph.
    const tableAndImg = await documentXml([table, placedImg]);
    expect(tableAndImg.xml.match(/<w:p>/g) ?? []).toHaveLength(2); // 1 cell <w:p> + 1 carrier <w:p>
    expect(tableAndImg.xml.match(/<wp:anchor\b/g) ?? []).toHaveLength(1);

    // pageBreak splits positioned-image chunks independently.
    const split = await documentXml([
      formatted('host1'),
      placedImg,
      { type: 'pageBreak' },
      formatted('framed2', { frame: { xPt: 36, yPt: 40, widthPt: 100 } }),
      placedImg,
    ]);
    expect(split.xml.match(/<wp:anchor\b/g) ?? []).toHaveLength(2);
    expect(split.xml.match(/<w:br w:type="page"\/>/g) ?? []).toHaveLength(1);

    // Non-positive and non-finite sizes/gaps never emit w:sz="0" or NaN.
    const badRuns = [
      { text: 'zero', bold: false, italic: false, monospace: false, sizePt: 0 },
      { text: 'nan', bold: false, italic: false, monospace: false, sizePt: Number.NaN },
    ];
    const safe = await documentXml([{ type: 'paragraph', runs: badRuns, rtl: false, align: 'left' }], (model) => {
      model.pageHeader = [[{ text: 'H', bold: false, italic: false, monospace: false, sizePt: Number.NaN }]];
      model.sections[0].columnGapPt = Number.NaN;
      model.sections[0].pageWidthPt = Number.NaN;
    });
    expect(safe.xml).not.toContain('NaN');
    expect(safe.xml).not.toContain('w:val="0"');
    const hdr = await (safe.zip.file('word/header1.xml') as JSZip.JSZipObject).async('string');
    expect(hdr).not.toContain('NaN');
  });

  it('keeps sparse page-relative shapes individual and batches dense runs into compound pathLst and wpg:wgp', async () => {
    const rect = (x: number, y: number, fill: string): PageShape => ({
      kind: 'rect',
      x,
      y,
      width: 10,
      height: 10,
      fill,
      pageRelative: true,
    });
    const sparseShapes = Array.from({ length: 12 }, (_, i) => rect(i * 15, 20, '0000FF'));
    const sparse = await documentXml([{ ...formatted('sparse'), shapes: sparseShapes }]);
    expect(sparse.xml.match(/<wp:anchor\b/g) ?? []).toHaveLength(12);
    expect(sparse.xml).not.toContain('<wpg:wgp>');

    // Above PAGE_SHAPE_BATCH_THRESHOLD across two pages: the dense page is one metafile picture and the 4-shape page one packed group.
    const densePage1 = Array.from({ length: PAGE_SHAPE_BATCH_THRESHOLD + 8 }, (_, i) => rect(i * 12, 20, i % 2 === 0 ? '0000FF' : 'FF0000'));
    const smallPage2 = [rect(10, 10, '0000FF'), rect(30, 10, '0000FF'), rect(50, 10, 'FF0000'), rect(70, 10, 'FF0000')];
    const dense = await documentXml([{ ...formatted('p1'), shapes: densePage1 }], (model) => {
      model.sections.push({
        columns: 1,
        breakType: 'nextPage',
        blocks: [{ ...formatted('p2'), shapes: smallPage2 }],
      });
    });
    expect(dense.xml).toContain('xmlns:wpg="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"');
    expect(dense.xml.match(/<wp:anchor\b/g) ?? []).toHaveLength(2);
    expect(dense.xml.match(/<pic:pic>/g) ?? []).toHaveLength(1);
    expect(dense.xml.match(/<wpg:wgp>/g) ?? []).toHaveLength(1);
    // Disjoint blue and red rects collapse to 2 <wps:wsp> on the small page.
    expect(dense.xml.match(/<wps:wsp>/g) ?? []).toHaveLength(2);
  });

  it('preserves painter order across overlapping colours and zero-width strokes, separates overlapping fills into distinct a:path layers, and keeps stroked rules as strokes', () => {
    let nextId = 0;
    const id = () => ++nextId;

    // 1. Overlapping A(red) -> B(blue) -> C(red) must stay 3 separate <wps:wsp> in exact paint order.
    const layered: PageShape[] = [
      { kind: 'rect', x: 0, y: 0, width: 40, height: 40, fill: 'FF0000', pageRelative: true },
      { kind: 'rect', x: 10, y: 10, width: 40, height: 40, fill: '0000FF', pageRelative: true },
      { kind: 'rect', x: 20, y: 20, width: 40, height: 40, fill: 'FF0000', pageRelative: true },
    ];
    const layeredXml = wordParagraphShapesXml(layered, id, true);
    expect(layeredXml.match(/<wps:wsp>/g) ?? []).toHaveLength(3);
    const colors = [...layeredXml.matchAll(/<a:srgbClr val="([0-9A-F]{6})"\/>/g)].map((m) => m[1]);
    expect(colors).toEqual(['FF0000', '0000FF', 'FF0000']);

    // 1b. Zero-strokeWidth overlapping collinear horizontal lines keep red -> blue -> red paint order.
    const collinearZeroStroke: PageShape[] = [
      { kind: 'path', x: 0, y: 50, width: 100, height: 0, stroke: 'FF0000', strokeWidthPt: 0, path: [MOVE_TO, 0, 0, LINE_TO, 100, 0], pageRelative: true },
      { kind: 'path', x: 0, y: 50, width: 100, height: 0, stroke: '0000FF', strokeWidthPt: 0, path: [MOVE_TO, 0, 0, LINE_TO, 100, 0], pageRelative: true },
      { kind: 'path', x: 0, y: 50, width: 100, height: 0, stroke: 'FF0000', strokeWidthPt: 0, path: [MOVE_TO, 0, 0, LINE_TO, 100, 0], pageRelative: true },
    ];
    const collinearXml = wordParagraphShapesXml(collinearZeroStroke, id, true);
    expect(collinearXml.match(/<wps:wsp>/g) ?? []).toHaveLength(3);

    // 2. Overlapping same-colour filled rects share 1 <wps:wsp> with 2 separate <a:path> elements (avoiding even-odd XOR holes).
    const overlappingSameColor: PageShape[] = [
      { kind: 'rect', x: 0, y: 0, width: 50, height: 50, fill: '0000FF', pageRelative: true },
      { kind: 'rect', x: 25, y: 25, width: 50, height: 50, fill: '0000FF', pageRelative: true },
    ];
    const noXorXml = wordParagraphShapesXml(overlappingSameColor, id, true);
    expect(noXorXml.match(/<wp:anchor\b/g) ?? []).toHaveLength(1);
    expect(noXorXml.match(/<wps:wsp>/g) ?? []).toHaveLength(1);
    expect(noXorXml.match(/<a:path /g) ?? []).toHaveLength(2);

    // 3. Stroked rules stay stroked (batching same-width strokes together without blurring thin lines into filled rects), while dashed, gradients, semi-transparent, and overlapping fill+stroke shapes stay distinct.
    const mixed: PageShape[] = [
      { kind: 'rect', x: 0, y: 0, width: 20, height: 20, fill: '000000', pageRelative: true },
      { kind: 'path', x: 0, y: 10, width: 30, height: 0, stroke: '000000', strokeWidthPt: 0.75, path: [MOVE_TO, 0, 0, LINE_TO, 30, 0], pageRelative: true },
      { kind: 'path', x: 0, y: 12, width: 30, height: 0, stroke: '000000', strokeWidthPt: 0.75, path: [MOVE_TO, 0, 0, LINE_TO, 30, 0], pageRelative: true },
      { kind: 'path', x: 0, y: 15, width: 30, height: 0, stroke: '000000', strokeWidthPt: 0.25, path: [MOVE_TO, 0, 0, LINE_TO, 30, 0], pageRelative: true },
      { kind: 'path', x: 0, y: 20, width: 30, height: 0, stroke: '000000', strokeWidthPt: 1.5, dashed: true, path: [MOVE_TO, 0, 0, LINE_TO, 30, 0], pageRelative: true },
      { kind: 'rect', x: 50, y: 0, width: 20, height: 20, fill: '000000', alpha: 0.5, pageRelative: true },
      { kind: 'rect', x: 80, y: 0, width: 20, height: 20, gradient: { kind: 'linear', angleDeg: 90, stops: [{ pos: 0, color: '000000' }, { pos: 1, color: 'FFFFFF' }] }, pageRelative: true },
      { kind: 'rect', x: 10, y: 10, width: 20, height: 20, fill: 'FFFFFF', stroke: '000000', strokeWidthPt: 1, pageRelative: true },
      { kind: 'rect', x: 15, y: 15, width: 20, height: 20, fill: 'FFFFFF', stroke: '000000', strokeWidthPt: 1, pageRelative: true },
    ];
    const mixedXml = wordParagraphShapesXml(mixed, id, true);
    // 1 black fill, 1 batched 0.75pt stroke (2 lines), 1 hairline stroke, 1 dashed stroke, 1 semi-transparent, 1 gradient, 2 overlapping fill+stroke boxes = 8 <wps:wsp>.
    expect(mixedXml.match(/<wps:wsp>/g) ?? []).toHaveLength(8);
    expect(mixedXml).toContain('<a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>');
    expect(mixedXml).toContain('<a:prstDash val="dash"/>');
    expect(mixedXml).toContain('<a:alpha val="50000"/>');
    expect(mixedXml).toContain('<a:gradFill ');

    // 4. Singleton path shape with non-zero path origin positions anchor posOffset and wp:extent identically to a:ext.
    const offsetPathXml = wordParagraphShapesXml(
      [
        {
          kind: 'path',
          x: 100,
          y: 100,
          width: 50,
          height: 50,
          fill: 'FF0000',
          path: [MOVE_TO, 10, 10, LINE_TO, 40, 10, LINE_TO, 40, 40, CLOSE],
          pageRelative: true,
        },
        { kind: 'rect', x: Number.NaN, y: 0, width: 10, height: 10, fill: '00FF00', pageRelative: true },
      ],
      id,
      true
    );
    expect(offsetPathXml).toContain('<wp:positionH relativeFrom="page"><wp:posOffset>1397000</wp:posOffset></wp:positionH>');
    expect(offsetPathXml).toContain('<wp:positionV relativeFrom="page"><wp:posOffset>1397000</wp:posOffset></wp:positionV>');
    expect(offsetPathXml).toContain('<wp:extent cx="381000" cy="381000"/>');
    expect(offsetPathXml).toContain('<a:ext cx="381000" cy="381000"/>');
  });

  it('bounds work and stays well-formed on adversarial stacked, alternating, mixed-relative, malformed-path, and non-finite shape inputs', async () => {
    let nextId = 0;
    const id = () => ++nextId;

    // 5,000 identical overlapping rects at the exact same spot (exercises MAX_SHAPES_PER_BATCH and MAX_PACKED_LAYERS in linear time).
    const stacked: PageShape[] = Array.from({ length: 5_000 }, () => ({
      kind: 'rect',
      x: 10,
      y: 10,
      width: 20,
      height: 20,
      fill: '0000FF',
      pageRelative: true,
    }));
    const stackedXml = await expectNoHang('batching 5000 stacked page shapes', () => wordParagraphShapesXml(stacked, id, true));
    expect(stackedXml.match(/<wp:anchor\b/g) ?? []).toHaveLength(1);
    expect(stackedXml.match(/<wps:wsp>/g) ?? []).toHaveLength(2); // 4096 + 904
    expect(stackedXml).not.toContain('NaN');

    // Non-finite, truncated/empty/close-only paths, negative dimensions, XML-injection hex, out-of-range EMU, zero-size, lowercase hex, and mixed pageRelative runs stay safe and positive-extent.
    const edgeShapes: PageShape[] = [
      { kind: 'rect', x: Number.NaN, y: 0, width: 10, height: 10, fill: '111111', pageRelative: true },
      { kind: 'path', x: 10, y: 10, width: 20, height: 20, fill: '111111', path: [MOVE_TO, Number.NaN, 0, LINE_TO, 20, 20, CLOSE], pageRelative: true },
      { kind: 'path', x: 10, y: 10, width: 20, height: 20, fill: '111111', path: [MOVE_TO, 0], pageRelative: true },
      { kind: 'path', x: 10, y: 10, width: 20, height: 20, fill: '111111', path: [], pageRelative: true },
      { kind: 'path', x: 10, y: 10, width: 20, height: 20, fill: '111111', path: [CLOSE], pageRelative: true },
      { kind: 'rect', x: 10, y: 10, width: 20, height: 20, stroke: '111111', strokeWidthPt: Number.NaN, pageRelative: true },
      { kind: 'rect', x: 10, y: 10, width: -20, height: -10, fill: '111111', pageRelative: true },
      { kind: 'rect', x: 10, y: 10, width: 10, height: 10, fill: '"/><evil/>', pageRelative: true },
      { kind: 'rect', x: 1e12, y: 10, width: 10, height: 10, fill: '111111', pageRelative: true },
      { kind: 'rect', x: -5, y: -3, width: 0, height: 0, fill: '111111', pageRelative: true },
      { kind: 'rect', x: 20, y: 20, width: 10, height: 10, fill: '2222aa', pageRelative: true },
      { kind: 'rect', x: 5, y: 5, width: 10, height: 10, fill: '333333' },
    ];
    const edgeXml = wordParagraphShapesXml(edgeShapes, id, true);
    expect(edgeXml).not.toContain('NaN');
    expect(edgeXml).not.toContain('Infinity');
    expect(edgeXml).not.toContain('evil');
    expect(edgeXml).toContain('2222AA');
    expect(edgeXml).toContain('relativeFrom="page"');
    expect(edgeXml).toContain('relativeFrom="paragraph"');
    expect(edgeXml).not.toMatch(/<wp:extent[^>]*\b(?:cx|cy)="(?:0|-)/);
    expect(edgeXml).not.toMatch(/<a:ext[^>]*\b(?:cx|cy)="(?:0|-)/);
    expect(edgeXml).not.toMatch(/<a:path[^>]*\b(?:w|h)="(?:0|-)/);
  });

  it('uses pageBreakBefore with continuous break after a non-first continuous section of matching page size, and closes with an empty continuous section only when page size changes', async () => {
    const { xml } = await documentXml([formatted('title')], (model) => {
      model.pageFooter = [[run('1957 Footer')]];
      model.sections = [
        { columns: 1, blocks: [formatted('title')] },
        { columns: 2, blocks: [formatted('two-column body')], breakType: 'continuous' },
        { columns: 1, blocks: [formatted('second page')], breakType: 'nextPage', omitsFooter: true },
      ];
    });
    const sections = [...xml.matchAll(/<w:sectPr>.*?<\/w:sectPr>/g)].map((m) => m[0]);
    expect(sections).toHaveLength(3);
    expect(sections[1]).toContain('<w:type w:val="continuous"/>');
    expect(sections[1]).toContain('r:id="rIdFooter1"');
    expect(sections[2]).toContain('<w:type w:val="continuous"/>');
    expect(sections[2]).toContain('r:id="rIdFooter2"');
    expect(xml).toMatch(/<w:pageBreakBefore\/>.*second page/);

    const { xml: resizedXml } = await documentXml([formatted('title')], (model) => {
      model.pageFooter = [[run('1957 Footer')]];
      model.sections = [
        { columns: 1, blocks: [formatted('title')] },
        { columns: 2, blocks: [formatted('two-column body')], breakType: 'continuous' },
        { columns: 1, blocks: [formatted('landscape page')], breakType: 'nextPage', omitsFooter: true, pageWidthPt: 792, pageHeightPt: 612 },
      ];
    });
    const resizedSections = [...resizedXml.matchAll(/<w:sectPr>.*?<\/w:sectPr>/g)].map((m) => m[0]);
    expect(resizedSections).toHaveLength(4);
    expect(resizedSections[1]).toContain('<w:type w:val="continuous"/>');
    expect(resizedSections[2]).toContain('<w:type w:val="continuous"/>');
    expect(resizedSections[3]).toContain('<w:type w:val="nextPage"/>');
    expect(resizedSections[3]).toContain('r:id="rIdFooter2"');

    const { xml: tableStartXml } = await documentXml([formatted('title')], (model) => {
      model.pageFooter = [[run('1957 Footer')]];
      model.sections = [
        { columns: 1, blocks: [formatted('title')] },
        { columns: 2, blocks: [formatted('two-column body')], breakType: 'continuous' },
        {
          columns: 1,
          blocks: [{ type: 'table', rows: [[{ paragraphs: [formatted('cell')], colSpan: 1, rowSpan: 1, continuation: false, header: false }]], columnWidths: [200], bordered: false }],
          breakType: 'nextPage',
          omitsFooter: true,
        },
      ];
    });
    expect(tableStartXml).toMatch(/<w:pageBreakBefore\/><w:spacing[^/]*\/><\/w:pPr><\/w:p><w:tbl>/);

    const { xml: afterNextPageXml } = await documentXml([formatted('cover')], (model) => {
      model.pageFooter = [[run('1957 Footer')]];
      model.sections = [
        { columns: 1, blocks: [formatted('cover')] },
        { columns: 1, blocks: [formatted('page 2')], breakType: 'nextPage' },
        { columns: 2, blocks: [formatted('two-column body')], breakType: 'continuous' },
        { columns: 1, blocks: [formatted('page 3')], breakType: 'nextPage', omitsFooter: true },
      ];
    });
    const afterNextSections = [...afterNextPageXml.matchAll(/<w:sectPr>.*?<\/w:sectPr>/g)].map((m) => m[0]);
    expect(afterNextSections).toHaveLength(4);
    expect(afterNextSections[3]).toContain('<w:type w:val="nextPage"/>');
    expect(afterNextPageXml).not.toContain('<w:pageBreakBefore/>');
  });

  it('fits single-line frames to maxRightPt with a 50% widthPercent floor and rejects upsizing standalone URL headings', () => {
    const metrics = new WrapMetrics('sans');
    const flow = new PageFlow({ ...SETUP, wrap: { metrics, bodySize: 10 } });
    const wide = paragraphOf([lineOf('A somewhat wide equation term', 100, 160, 200, 10)]);
    const capped = flow.frameFormat(wide, true, 175);
    expect(capped.frame?.widthPt).toBeCloseTo(175 - 100, 2);
    expect(wide.runs[0].widthPercent).toBeGreaterThanOrEqual(50);
    expect(wide.runs[0].widthPercent).toBeLessThan(100);

    // Hostile ultra-narrow maxRightPt clamps widthPercent at 50 instead of scaling to 0 or negative.
    const clamped = paragraphOf([lineOf('Very wide frame text string beyond room', 100, 120, 220, 10)]);
    flow.frameFormat(clamped, true, 125);
    expect(clamped.runs[0].widthPercent).toBe(50);

    // Standalone URLs report overflow against heading style sizes so they keep body size instead of wrapping.
    const url = paragraphOf([lineOf('https://www.example.org/education/report', 72, 260, 120, 10)]);
    const normalHeading = paragraphOf([lineOf('Methods', 72, 120, 140, 10)]);
    expect(flow.headingOverflowsStyle(url, 1, 14)).toBe(true);
    expect(flow.headingOverflowsStyle(normalHeading, 1, 14)).toBe(false);
  });

  it('preserves face widthPercent on split horizontal frame pieces and caps ahead of same-baseline neighbours', () => {
    const fonts = [{ name: 'CondensedMath', bold: false, italic: false, monospace: false, serif: false }];
    const items = [
      // 12 condensed prose items to establish ~72% widthPercent on CondensedMath
      ...Array.from({ length: 12 }, (_, idx) => ({
        text: `Reaction rate constant line number ${idx} of kinetics`,
        x: 72,
        baseline: 100 + idx * 16,
        width: 155,
        size: 10,
        font: 0,
        rtl: false,
        angled: false,
        vertical: false,
      })),
      // Two-row stacked equation (step 7 < 0.85 * 1.15 * 10 = 9.775) so rows are positioned frames split horizontally by wide gap
      { text: 'VeryLongWideEquationComponentAlpha + ComponentBeta + Gamma', x: 72, baseline: 320, width: 110, size: 10, font: 0, rtl: false, angled: false, vertical: false },
      { text: '-> Product (g)', x: 210, baseline: 320, width: 70, size: 10, font: 0, rtl: false, angled: false, vertical: false },
      { text: '3', x: 105, baseline: 327, width: 8, size: 10, font: 0, rtl: false, angled: false, vertical: false },
      { text: 'm - 1', x: 210, baseline: 327, width: 35, size: 10, font: 0, rtl: false, angled: false, vertical: false },
    ];
    const pageContent: PdfPageContent = {
      pageNumber: 1,
      width: 612,
      height: 792,
      items,
      rules: [],
      images: [],
      unmappedGlyphs: 0,
      operatorsSkipped: false,
      rulesTruncated: false,
    };
    const { model } = layoutPdf([pageContent], fonts, { pages: true });
    const frames = model.sections
      .flatMap((s) => s.blocks)
      .filter((b): b is ParagraphBlock => b.type === 'paragraph' && b.format?.frame !== undefined);
    const leftPiece = frames.find((b) => b.runs.some((r) => r.text.includes('VeryLongWideEquationComponentAlpha')));
    const rightPiece = frames.find((b) => b.runs.some((r) => r.text.includes('Product')));
    expect(leftPiece).toBeDefined();
    expect(rightPiece).toBeDefined();
    expect(leftPiece!.runs[0].widthPercent).toBeLessThan(rightPiece!.runs[0].widthPercent!);
    expect(leftPiece!.format!.frame!.xPt + leftPiece!.format!.frame!.widthPt).toBeLessThanOrEqual(rightPiece!.format!.frame!.xPt);

    const segPara = paragraphOf([lineOf('Left term', 72, 120, 200, 10)]);
    segPara.fontKey = 'Condensed';
    segPara.runs = [{ text: 'Left term', bold: false, italic: false, monospace: false, widthPercent: 72 }];
    segPara.lines[0].segments = [
      { ...lineOf('Left', 72, 95, 200, 10), fontKey: 'Condensed' },
      { ...lineOf('Right', 150, 180, 200, 10), fontKey: 'OtherFont' },
    ];
    const apartPieces = paragraphsApart(segPara);
    expect(apartPieces).toBeDefined();
    expect(apartPieces![0].runs[0].widthPercent).toBe(72);
    expect(apartPieces![1].runs[0].widthPercent).toBeUndefined();

    // Expanded faces (>100%) must not widen split single-line frame pieces inside fixed boxes.
    const widePara = paragraphOf([lineOf('Street', 72, 105, 200, 10)]);
    widePara.fontKey = 'WideFace';
    widePara.runs = [{ text: 'Street', bold: false, italic: false, monospace: false, widthPercent: 103 }];
    widePara.lines[0].segments = [
      { ...lineOf('G W', 72, 90, 200, 10), fontKey: 'WideFace' },
      { ...lineOf('11th', 130, 144, 200, 10), fontKey: 'WideFace' },
    ];
    const wideApart = paragraphsApart(widePara);
    expect(wideApart).toBeDefined();
    expect(wideApart![0].runs[0].widthPercent).toBeUndefined();
    expect(wideApart![1].runs[0].widthPercent).toBeUndefined();
  });

  it('fits multi-line frames placed by standsAtItsPlace so a wider writer face does not wrap an extra line', () => {
    const metrics = new WrapMetrics('sans');
    const flow = new PageFlow({ ...SETUP, wrap: { metrics, bodySize: 10 } });
    // Establish flow bottom far below y=200 so the 3-line paragraph triggers stoodBeside -> standsAtItsPlace.
    flow.paragraph(paragraphOf([lineOf('Below figure', 72, 180, 420, 10)]), 1);
    const l1 = 'Ask students to brainstorm about Antarctica with a short';
    const l2 = 'ten item pop quiz covering geography and polar science';
    const l3 = 'continent. Have them write a true or false answer as read aloud:';
    // Narrow PDF box width (250 pt) in a tighter PDF font so writer's Liberation Sans would wrap "aloud:" without fitting.
    const stood = paragraphOf([lineOf(l1, 72, 322, 200, 10), lineOf(l2, 72, 322, 212, 10), lineOf(l3, 72, 322, 224, 10)]);
    const format = flow.paragraph(stood, 1);
    expect(format?.frame).toBeDefined();
    expect(format!.frame!.widthPt).toBeGreaterThan(250 * 1.02);
  });

  it('keeps narrow page-flow table slivers down to 1 pt (20 twips) instead of inflating them to 240 twips', async () => {
    const makeTableModel = (pageFlow: boolean, columnWidths: number[]): DocumentModel => ({
      ...blankDocument([
        {
          columns: 1,
          blocks: [
            {
              type: 'table',
              columnWidths,
              bordered: true,
              rows: [
                columnWidths.map((_, idx) => ({
                  paragraphs: [{ type: 'paragraph' as const, runs: [{ text: `C${idx}`, bold: false, italic: false, monospace: false }], rtl: false, align: 'left' as const }],
                  colSpan: 1,
                  rowSpan: 1,
                  continuation: false,
                  header: false,
                })),
              ],
            },
          ],
        },
      ]),
      ...(pageFlow ? { pageFlow: true as const } : {}),
    });
    const gridWidths = async (model: DocumentModel): Promise<number[]> => {
      const zip = await JSZip.loadAsync(await documentToDocx(model));
      const xml = await (zip.file('word/document.xml') as JSZip.JSZipObject).async('string');
      return [...xml.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    };

    // Page-flow mode preserves 4 pt (80 twips) and floors sub-1pt slivers at 20 twips without inflating to 240.
    expect(await gridWidths(makeTableModel(true, [200, 4, 0.2, 150]))).toEqual([4000, 80, 20, 3000]);
    // Standard reflow mode keeps the 240-twip floor.
    expect(await gridWidths(makeTableModel(false, [200, 4, 0.2, 150]))).toEqual([4000, 240, 240, 3000]);
    // When total width exceeds availableTwips (468 pt = 9360 twips), page-flow scaling also floors at 20 twips.
    const scaled = await gridWidths(makeTableModel(true, [400, 2, 200]));
    expect(scaled[1]).toBeLessThan(240);
    expect(scaled[1]).toBeGreaterThanOrEqual(20);
  });

  it('compresses run widthPercent for overflowing multi-line table cells and rolls back when refit does not improve', () => {
    const metrics = new WrapMetrics('sans');
    const flow = new PageFlow({ ...SETUP, wrap: { metrics, bodySize: 10 } });
    // Cell width = 100 pt (x0=100..200). Build a 2-line cell paragraph whose writer width is ~125 pt per line.
    const cellFlow = flow.cell({ x0: 100, x1: 200, y0: 100, y1: 140 });
    const l1 = 'Measurements recorded';
    const l2 = 'during coastal survey';
    const para = paragraphOf([lineOf(l1, 102, 196, 112, 10), lineOf(l2, 102, 194, 124, 10)]);
    para.runs = [{ text: `${l1} ${l2}`, bold: false, italic: false, monospace: false }];
    const fmt = cellFlow.paragraph(para, 1);
    expect(fmt).toBeDefined();
    expect(fmt!.rightPt).toBeGreaterThanOrEqual(0);
    expect(para.runs[0].widthPercent).toBeDefined();
    expect(para.runs[0].widthPercent).toBeGreaterThanOrEqual(50);
    expect(para.runs[0].widthPercent).toBeLessThan(100);

    // End-to-end through layoutPdf: tableBlockOf must evaluate inCell.paragraph before paragraphBlockOf so widthPercent reaches the model.
    const fonts = [{ name: 'CondensedCellFace', bold: false, italic: false, monospace: false, serif: false }];
    const rules = [
      { x0: 100, y0: 100, x1: 300, y1: 100, thickness: 1 },
      { x0: 100, y0: 140, x1: 300, y1: 140, thickness: 1 },
      { x0: 100, y0: 180, x1: 300, y1: 180, thickness: 1 },
      { x0: 100, y0: 100, x1: 100, y1: 180, thickness: 1 },
      { x0: 200, y0: 100, x1: 200, y1: 180, thickness: 1 },
      { x0: 300, y0: 100, x1: 300, y1: 180, thickness: 1 },
    ];
    const tablePage: PdfPageContent = {
      pageNumber: 1,
      width: 612,
      height: 792,
      items: [
        { text: l1, x: 102, baseline: 112, width: 92, size: 10, font: 0, rtl: false, angled: false, vertical: false },
        { text: l2, x: 102, baseline: 124, width: 90, size: 10, font: 0, rtl: false, angled: false, vertical: false },
        { text: 'OK', x: 205, baseline: 112, width: 15, size: 10, font: 0, rtl: false, angled: false, vertical: false },
        { text: 'Row 2A', x: 102, baseline: 155, width: 35, size: 10, font: 0, rtl: false, angled: false, vertical: false },
        { text: 'Row 2B', x: 205, baseline: 155, width: 35, size: 10, font: 0, rtl: false, angled: false, vertical: false },
      ],
      rules,
      images: [],
      unmappedGlyphs: 0,
      operatorsSkipped: false,
      rulesTruncated: false,
    };
    const laidOut = layoutPdf([tablePage], fonts, { pages: true });
    const tableBlock = laidOut.model.sections.flatMap((s) => s.blocks).find((b) => b.type === 'table');
    expect(tableBlock?.type).toBe('table');
    const firstCellRuns = tableBlock?.type === 'table' ? tableBlock.rows[0][0].paragraphs[0].runs : [];
    expect(firstCellRuns.some((r) => r.widthPercent !== undefined && r.widthPercent < 100)).toBe(true);

    // Rollback edge case: when line 1 is already at the 50% floor and still overflows the cell, compressing run 1
    // cannot improve indent (refit.indent <= fit.indent), so both runs must keep their original widthPercent values.
    const tightCell = flow.cell({ x0: 100, x1: 180, y0: 200, y1: 240 });
    const wideFirst = 'Supercalifragilisticexpialidocious Alpha Beta';
    const shortSecond = 'tail';
    const rollbackPara = paragraphOf([lineOf(wideFirst, 102, 176, 212, 10), lineOf(shortSecond, 102, 120, 224, 10)]);
    rollbackPara.runs = [
      { text: `${wideFirst} `, bold: false, italic: false, monospace: false, widthPercent: 50 },
      { text: shortSecond, bold: false, italic: false, monospace: false },
    ];
    const rollbackFmt = tightCell.paragraph(rollbackPara, 1);
    expect(rollbackFmt?.rightPt).toBeLessThan(0);
    expect(rollbackPara.runs[0].widthPercent).toBe(50);
    expect(rollbackPara.runs[1].widthPercent).toBeUndefined();
    expect('widthPercent' in rollbackPara.runs[1]).toBe(false);
  });

  it('preserves pre-condensed runs below 50% and refines mixed widthPercent runs past partial floor clamping', () => {
    const metrics = new WrapMetrics('sans');
    const flow = new PageFlow({ ...SETUP, wrap: { metrics, bodySize: 10 } });

    // A run already condensed below 50% must not be expanded back up to 50% while compressing the rest of the cell.
    const narrowCell = flow.cell({ x0: 100, x1: 185, y0: 100, y1: 140 });
    const preCondensed = paragraphOf([
      lineOf('Measurements recorded here', 102, 182, 112, 10),
      lineOf('during coastal survey', 102, 180, 124, 10),
    ]);
    preCondensed.runs = [
      { text: 'Measurements ', bold: false, italic: false, monospace: false, widthPercent: 40 },
      { text: 'recorded here during coastal survey', bold: false, italic: false, monospace: false },
    ];
    const preFmt = narrowCell.paragraph(preCondensed, 1);
    expect(preFmt?.rightPt).toBeGreaterThanOrEqual(0);
    expect(preCondensed.runs[0].widthPercent).toBe(40);
    expect(preCondensed.runs[1].widthPercent).toBeLessThan(100);

    // When run 0 hits the 50% floor on pass 1, a bounded refinement pass compresses run 1 further so the cell clears the right wall.
    const mixedCell = flow.cell({ x0: 100, x1: 195, y0: 100, y1: 140 });
    const mixed = paragraphOf([
      lineOf('LongPrefixWord SecondWord ThirdWord', 102, 192, 112, 10),
      lineOf('Another line of text here', 102, 190, 124, 10),
    ]);
    mixed.runs = [
      { text: 'LongPrefixWord ', bold: false, italic: false, monospace: false, widthPercent: 52 },
      { text: 'SecondWord ThirdWord Another line of text here', bold: false, italic: false, monospace: false },
    ];
    const mixedFmt = mixedCell.paragraph(mixed, 1);
    expect(mixedFmt?.rightPt).toBeGreaterThanOrEqual(0);
    expect(mixed.runs[0].widthPercent).toBe(50);
    expect(mixed.runs[1].widthPercent).toBeGreaterThanOrEqual(50);
    expect(mixed.runs[1].widthPercent).toBeLessThan(61);
  });
});
