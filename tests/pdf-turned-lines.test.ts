import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { blankDocument } from '../src/lib/conversions/document-model/build';
import { documentToDocx } from '../src/lib/conversions/document-model/docx';
import type { ParagraphBlock, Section, TableBlock } from '../src/lib/conversions/document-model/model';
import { layoutPdf, type PageBlock } from '../src/lib/conversions/pdf-layout';
import { mergeTurnedLines, packTurnedFrames, TURNED_FRAME_BUDGET, TURNED_TABLE_BUDGET } from '../src/lib/conversions/pdf-layout/turned-lines';
import { WrapMetrics } from '../src/lib/conversions/pdf-layout/wrap-fit';
import type { Box, LayoutLine, Paragraph } from '../src/lib/conversions/pdf-layout/types';
import type { PdfPageContent } from '../src/lib/conversions/pdf-text-types';

/**
 * Runs turned a quarter (a landscape table on a portrait page) are one frame each in the writer, and the office suite opens a document
 * in a time that grows with the square of its frames, so a document with more than `TURNED_FRAME_BUDGET` of them sets the runs of one
 * baseline in one frame. The runs here read up the page: a run starts at the bottom (`box.y1`) and its glyphs stand on `x`.
 */

const METRICS = new WrapMetrics('serif');
const WRAP = { metrics: METRICS, bodySize: 10 };
const SIZE = 10;
/** The width of "ab" in Times at 10 points: a is 444 and b 500 thousandths of an em. */
const AB = 9.44;

function turnedRun(text: string, x: number, start: number, length: number, extra: Partial<Paragraph> = {}, turn: 'up' | 'down' = 'up'): PageBlock {
  const box: Box = turn === 'up' ? { x0: x - 7, x1: x + 2, y0: start - length, y1: start } : { x0: x - 2, x1: x + 7, y0: start, y1: start + length };
  const run = { text, bold: false, italic: false, monospace: false };
  const line: LayoutLine = { runs: [run], text, box, pageBox: box, baseline: x, size: SIZE, bold: false, italic: false, monospace: false, rtl: false, fontKey: 'f', vertical: false, turn };
  const paragraph: Paragraph = { runs: [run], text, lines: [line], box, size: SIZE, bold: false, italic: false, monospace: false, rtl: false, fontKey: 'f', firstLineX: box.x0, leftX: box.x0, flow: 1, pageNumber: 1, full: true, ...extra };
  return { kind: 'paragraph', paragraph, full: true, columns: 1, band: -1 };
}

/** Runs enough of other baselines to put the document above the budget. */
function filler(count: number): PageBlock[] {
  return Array.from({ length: count }, (_, index) => turnedRun('ab', 100 + index * 20, 700, AB));
}

const paragraphs = (blocks: PageBlock[]): Paragraph[] => blocks.flatMap((block) => (block.kind === 'paragraph' ? [block.paragraph] : []));
const keepNone = (): boolean => false;

describe('the runs of a turned line', () => {
  it('stay a frame each in a document within the budget', () => {
    const blocks = [turnedRun('ab', 50, 700, AB), turnedRun('ab', 50, 600, AB), ...filler(TURNED_FRAME_BUDGET - 3)];
    expect(blocks).toHaveLength(TURNED_FRAME_BUDGET - 1);
    expect(mergeTurnedLines(blocks, keepNone, WRAP)).toBe(blocks);
  });

  it('share one paragraph above the budget, in reading order, with the space the page left between them in the writer\'s face', () => {
    // Read up: the run that starts lowest on the page comes first. The second starts 100 points above the first, so the space
    // between them is those 100 points less the width the writer sets the first in; the third follows the second at the same distance.
    const blocks = [turnedRun('ab', 50, 500, AB), turnedRun('ab', 50, 700, AB), turnedRun('ab', 50, 600, AB), ...filler(TURNED_FRAME_BUDGET)];
    const merged = paragraphs(mergeTurnedLines(blocks, keepNone, WRAP));
    expect(merged).toHaveLength(TURNED_FRAME_BUDGET + 1);
    const [line] = merged;
    expect(line.text).toBe('ab ab ab');
    expect(line.runs.map((run) => run.gapPt?.toFixed(1))).toEqual([undefined, '90.6', undefined, '90.6', undefined]);
    expect(line.box).toEqual({ x0: 43, x1: 52, y0: 500 - AB, y1: 700 });
    expect(line.lines).toHaveLength(1);
    expect(line.lines[0].box).toEqual(line.box);
    expect(line.lines[0].turn).toBe('up');
  });

  it('read down start at the top, and keep a gap only where the page left one', () => {
    const blocks = [
      turnedRun('ab', 50, 100, AB, {}, 'down'),
      turnedRun('ab', 50.3, 100 + AB, AB, {}, 'down'),
      turnedRun('ab', 50, 300, AB, {}, 'down'),
      ...filler(TURNED_FRAME_BUDGET),
    ];
    const [line] = paragraphs(mergeTurnedLines(blocks, keepNone, WRAP));
    expect(line.text).toBe('abab ab');
    expect(line.runs.filter((run) => run.gapPt !== undefined)).toHaveLength(1);
    expect(line.box.y0).toBe(100);
    expect(line.box.y1).toBe(300 + AB);
  });

  it('are cut where one would start before the one before it ends', () => {
    // The second starts 5 points after the first, which the writer sets 9.44 wide: it cannot share the frame.
    const blocks = [turnedRun('ab', 50, 700, AB), turnedRun('ab', 50, 695, AB), turnedRun('ab', 50, 600, AB), ...filler(TURNED_FRAME_BUDGET)];
    const merged = paragraphs(mergeTurnedLines(blocks, keepNone, WRAP));
    expect(merged.filter((paragraph) => paragraph.lines.length === 1 && paragraph.text.includes(' '))).toHaveLength(1);
    expect(merged.map((paragraph) => paragraph.text).filter((text) => text !== 'ab').sort()).toEqual(['ab ab']);
    expect(merged).toHaveLength(TURNED_FRAME_BUDGET + 3 - 1);
  });

  it('on other baselines, of other sizes or of other pages stay apart', () => {
    const odd = turnedRun('ab', 50, 600, AB, { size: 14 });
    const otherPage = turnedRun('ab', 50, 500, AB, { pageNumber: 2 });
    const blocks = [turnedRun('ab', 50, 700, AB), turnedRun('ab', 51.5, 650, AB), odd, otherPage, ...filler(TURNED_FRAME_BUDGET)];
    expect(paragraphs(mergeTurnedLines(blocks, keepNone, WRAP))).toHaveLength(TURNED_FRAME_BUDGET + 4);
  });

  it('keep the paragraphs the caller keeps, and do not merge right-to-left text, fills or text the faces cannot measure', () => {
    const heading = turnedRun('ab', 50, 700, AB);
    const rtl = turnedRun('ab', 50, 600, AB, { rtl: true });
    const filled = turnedRun('ab', 50, 500, AB, { runs: [{ text: 'ab', bold: false, italic: false, monospace: false, fill: 'FF0000' }] });
    const unknown = turnedRun('中', 50, 400, AB);
    const plain = turnedRun('ab', 50, 300, AB);
    const kept = new Set([(heading as { paragraph: Paragraph }).paragraph]);
    const blocks = [heading, rtl, filled, unknown, plain, ...filler(TURNED_FRAME_BUDGET)];
    const merged = mergeTurnedLines(blocks, (paragraph) => kept.has(paragraph), WRAP);
    expect(merged).toHaveLength(blocks.length);
  });
});

describe('a page of turned runs read as a document that keeps its pages', () => {
  const font = [{ name: 'f', bold: false, italic: false, serif: true, monospace: false }];
  const cell = (text: string, x: number, start: number): PdfPageContent['items'][number] => ({ text, x, baseline: start, width: 12, size: 7, font: 0, rtl: false, angled: true, vertical: false, turn: 'up' });
  /** A table of `rows` lines turned a quarter with `columns` cells each: a landscape page printed on a portrait one. */
  const page = (rows: number, columns: number): PdfPageContent => ({
    pageNumber: 1,
    width: 612,
    height: 792,
    items: Array.from({ length: rows * columns }, (_, at) => cell(`c${at % 10}`, 40 + Math.floor(at / columns) * 9, 760 - (at % columns) * 30)),
    rules: [],
    shapes: [],
    images: [],
    unmappedGlyphs: 0,
    operatorsSkipped: false,
    rulesTruncated: false,
  });
  const frames = (rows: number, columns: number) => {
    const { model } = layoutPdf([page(rows, columns)], font, { pages: true });
    return model.sections.flatMap((section) => section.blocks).flatMap((block) => (block.type === 'paragraph' && block.format?.frame?.direction === 'btLr' ? [block] : []));
  };

  it('sets one frame to a baseline above the budget and keeps each run in a frame below it', () => {
    expect(frames(20, 20)).toHaveLength(400);
    const merged = frames(60, 20);
    expect(merged).toHaveLength(60);
    // Twenty cells of two characters with the space between them: nineteen gaps, each 30 points from start to start less the width the writer sets a cell in.
    const [line] = merged;
    expect(line.runs.filter((run) => run.gapPt !== undefined)).toHaveLength(19);
    expect(line.runs.filter((run) => run.gapPt === undefined).map((run) => run.text)).toHaveLength(20);
    const length = line.format?.frame?.heightPt ?? 0;
    // The frame is as long as the line runs up the page, with room for a wider face.
    expect(length).toBeGreaterThan(19 * 30 + 12);
  });

  it('packs turned frames into positioned vertical-text tables above TURNED_TABLE_BUDGET', () => {
    const pages = Array.from({ length: 12 }, (_, idx) => ({ ...page(50, 2), pageNumber: idx + 1 }));
    const { model } = layoutPdf(pages, font, { pages: true });
    const remainingFrames = model.sections.flatMap((section) => section.blocks).filter((block) => block.type === 'paragraph' && block.format?.frame?.direction === 'btLr');
    const packedTables = model.sections
      .flatMap((section) => section.blocks)
      .filter((block): block is TableBlock => block.type === 'table' && block.rows[0]?.[0]?.direction === 'btLr');
    expect(remainingFrames).toHaveLength(0);
    expect(packedTables.length).toBeGreaterThanOrEqual(12);
    expect(packedTables.length).toBeLessThanOrEqual(24);
  });
});

describe('packing turned frames into positioned vertical-text tables', () => {
  const turnedFrameBlock = (
    text: string,
    xPt: number,
    yPt: number,
    widthPt: number,
    heightPt: number,
    direction: 'btLr' | 'tbRl' = 'btLr',
    extra: Partial<ParagraphBlock> = {}
  ): ParagraphBlock => ({
    type: 'paragraph',
    runs: [{ text, bold: false, italic: false, monospace: false }],
    rtl: false,
    align: 'left',
    format: { beforePt: 0, lineHeightPt: widthPt, leftPt: 0, firstLinePt: 0, rightPt: 0, frame: { xPt, yPt, widthPt, heightPt, direction } },
    ...extra,
  });

  const fillerSection = (count: number): Section => ({
    columns: 1,
    blocks: Array.from({ length: count }, (_, idx) => turnedFrameBlock(`f${idx}`, 20 + idx * 10, 100, 8, 50)),
  });

  it('leaves sections unchanged at or below TURNED_TABLE_BUDGET', () => {
    const sections: Section[] = [fillerSection(TURNED_TABLE_BUDGET)];
    expect(packTurnedFrames(sections)).toBe(sections);
  });

  it('packs non-overlapping btLr frames into one track with exact twip spacers and leftPt indents, and splits overlapping rows into two tracks', () => {
    const dense: Section = {
      columns: 1,
      blocks: [
        turnedFrameBlock('r0', 40, 200, 8, 100),
        turnedFrameBlock('r1', 44.5, 220, 8, 100),
        turnedFrameBlock('r2', 49, 200, 8, 100),
        turnedFrameBlock('r3', 53.5, 240, 8, 100),
      ],
    };
    const [packed] = packTurnedFrames([dense, fillerSection(TURNED_TABLE_BUDGET)]);
    const tables = packed.blocks.filter((b): b is TableBlock => b.type === 'table');
    expect(tables).toHaveLength(2);
    // Track 0 holds r0 (x=40) and r2 (x=49, gap = 1 pt after 8 pt lineHeight); Track 1 holds r1 (x=44.5) and r3 (x=53.5).
    expect(tables[0].position).toEqual({ x: 40, y: 200 });
    expect(tables[0].rows[0][0].direction).toBe('btLr');
    const track0Texts = tables[0].rows[0][0].paragraphs.filter((p) => p.runs.length > 0).map((p) => p.runs.map((r) => r.text).join(''));
    expect(track0Texts).toEqual(['r0', 'r2']);
    const track0Spacers = tables[0].rows[0][0].paragraphs.filter((p) => p.runs.length === 0).map((p) => p.format?.lineHeightPt);
    expect(track0Spacers).toEqual([1]);
    // Track 1: r1 bottom is 320, r3 bottom is 340 -> r1 gets leftPt=20 from the bottom edge without a synthetic leading space run.
    const track1TextParas = tables[1].rows[0][0].paragraphs.filter((p) => p.runs.length > 0);
    expect(track1TextParas[0].format?.leftPt).toBeCloseTo(20, 2);
    expect(track1TextParas[0].runs.map((r) => r.text)).toEqual(['r1']);
    expect(track1TextParas[1].format?.leftPt).toBe(0);
    // No line height was compressed on either track.
    for (const para of [...tables[0].rows[0][0].paragraphs, ...tables[1].rows[0][0].paragraphs].filter((p) => p.runs.length > 0)) {
      expect(para.format?.lineHeightPt).toBe(8);
    }
  });

  it('orders tbRl tracks right-to-left with top-edge leftPt indents and keeps unsafe or singleton paragraphs untouched', () => {
    const section: Section = {
      columns: 1,
      blocks: [
        turnedFrameBlock('left', 100, 120, 8, 80, 'tbRl'),
        turnedFrameBlock('right', 120, 100, 8, 80, 'tbRl'),
        turnedFrameBlock('rtl-keep', 200, 100, 8, 80, 'btLr', { rtl: true }),
        turnedFrameBlock('single-btlr', 300, 100, 8, 80, 'btLr'),
        turnedFrameBlock('shaped', 350, 100, 8, 80, 'btLr', { shapes: [{ kind: 'rect', x: 0, y: 0, width: 10, height: 10, stroke: '000000', strokeWidthPt: 1 }] }),
        turnedFrameBlock('shaded', 380, 100, 8, 80, 'btLr', { shading: 'FFFF00' }),
        turnedFrameBlock('aligned-right', 400, 100, 8, 80, 'btLr', { align: 'right' }),
        turnedFrameBlock('multiline\nbreak', 420, 100, 8, 80, 'btLr'),
      ],
    };
    const [packed] = packTurnedFrames([section, fillerSection(TURNED_TABLE_BUDGET)]);
    const tables = packed.blocks.filter((b): b is TableBlock => b.type === 'table');
    const keptParas = packed.blocks.filter((b): b is ParagraphBlock => b.type === 'paragraph');
    expect(tables).toHaveLength(1);
    expect(tables[0].rows[0][0].direction).toBe('tbRl');
    // Right edge of the packed tbRl cell equals right.xPt + right.widthPt (128 pt) exactly.
    expect(tables[0].position!.x + tables[0].columnWidths[0]).toBeCloseTo(128, 4);
    const paras = tables[0].rows[0][0].paragraphs.filter((p) => p.runs.length > 0);
    expect(paras.map((p) => p.runs.map((r) => r.text).join(''))).toEqual(['right', 'left']);
    // 'left' starts at y=120 while minY=100, so it gets leftPt=20 from the top edge without a leading gap run.
    expect(paras[0].format?.leftPt).toBe(0);
    expect(paras[1].format?.leftPt).toBeCloseTo(20, 2);
    expect(keptParas.map((p) => p.runs[0].text)).toEqual(['rtl-keep', 'single-btlr', 'shaped', 'shaded', 'aligned-right', 'multiline\nbreak']);
  });

  it('bounds cumulative cross-line drift within one twip on touching and sub-twip chains and respects lineHeightPt over frame width', () => {
    const touching: Section = {
      columns: 1,
      blocks: Array.from({ length: 40 }, (_, i) => turnedFrameBlock(`L${i}`, 40 + i * 7.95, 200, 8, 100)),
    };
    const subTwip: Section = {
      columns: 1,
      blocks: Array.from({ length: 40 }, (_, i) => turnedFrameBlock(`T${i}`, 40 + i * 8.03, 200, 8.03, 100)),
    };
    const mismatched: Section = {
      columns: 1,
      blocks: [
        { ...turnedFrameBlock('M0', 100, 200, 8, 100), format: { beforePt: 0, lineHeightPt: 14, leftPt: 0, firstLinePt: 0, rightPt: 0, frame: { xPt: 100, yPt: 200, widthPt: 8, heightPt: 100, direction: 'btLr' } } },
        { ...turnedFrameBlock('M1', 110, 200, 8, 100), format: { beforePt: 0, lineHeightPt: 14, leftPt: 0, firstLinePt: 0, rightPt: 0, frame: { xPt: 110, yPt: 200, widthPt: 8, heightPt: 100, direction: 'btLr' } } },
      ],
    };
    const [packedTouching, packedSubTwip, packedMismatched] = packTurnedFrames([touching, subTwip, mismatched, fillerSection(TURNED_TABLE_BUDGET)]);
    const maxDriftOf = (section: Section, originalX: Map<string, number>): number => {
      let maxDrift = 0;
      for (const block of section.blocks) {
        if (block.type !== 'table' || !block.position) continue;
        let cursor = 0;
        for (const para of block.rows[0][0].paragraphs) {
          if (para.runs.length > 0) {
            const actualX = block.position.x + cursor;
            const expectedX = originalX.get(para.runs[0].text)!;
            maxDrift = Math.max(maxDrift, Math.abs(actualX - expectedX));
          }
          cursor += Math.max(1, Math.round((para.format?.lineHeightPt ?? 0) * 20)) / 20;
        }
      }
      return maxDrift;
    };
    expect(packedTouching.blocks.filter((b) => b.type === 'table')).toHaveLength(2);
    expect(maxDriftOf(packedTouching, new Map(Array.from({ length: 40 }, (_, i) => [`L${i}`, 40 + i * 7.95])))).toBeLessThanOrEqual(0.05 + 1e-9);
    expect(packedSubTwip.blocks.filter((b) => b.type === 'table')).toHaveLength(2);
    expect(maxDriftOf(packedSubTwip, new Map(Array.from({ length: 40 }, (_, i) => [`T${i}`, 40 + i * 8.03])))).toBeLessThanOrEqual(0.05 + 1e-9);
    // M0 consumes 14 pt lineHeightPt (100..114), so M1 at x=110 cannot share M0's track.
    expect(packedMismatched.blocks.filter((b) => b.type === 'table')).toHaveLength(0);
  });

  it('preserves exact tbRl right edge and width slack even when the leftmost frame sits near or below x=0', () => {
    const nearEdge: Section = {
      columns: 1,
      blocks: [
        turnedFrameBlock('left', -4, 100, 10, 80, 'tbRl'),
        turnedFrameBlock('right', 20, 100, 10, 80, 'tbRl'),
      ],
    };
    const [packed] = packTurnedFrames([nearEdge, fillerSection(TURNED_TABLE_BUDGET)]);
    const tables = packed.blocks.filter((b): b is TableBlock => b.type === 'table');
    expect(tables).toHaveLength(1);
    expect(tables[0].position!.x + tables[0].columnWidths[0]).toBeCloseTo(30, 4);
    expect(tables[0].columnWidths[0]).toBeGreaterThanOrEqual(34 + 8);
  });

  it('serializes directional positioned tables into DrawingML text boxes with zero cell margins, unclamped width, left indents, and zero framePr', async () => {
    const wideSection: Section = {
      columns: 1,
      blocks: [
        turnedFrameBlock('colA', 40, 100, 8, 200, 'btLr'),
        turnedFrameBlock('colB', 640, 120, 8, 150, 'btLr'),
      ],
    };
    const [packed] = packTurnedFrames([wideSection, fillerSection(TURNED_TABLE_BUDGET)]);
    const model = {
      ...blankDocument([packed]),
      pageFlow: true as const,
      pageWidthPt: 612,
      pageHeightPt: 792,
      margins: { top: 72, right: 72, bottom: 72, left: 72 },
    };
    const docx = await documentToDocx(model);
    const zip = await JSZip.loadAsync(docx);
    const xml = await zip.file('word/document.xml')!.async('string');
    const framePrCount = xml.split('<w:framePr').length - 1;
    const textDirections = [...xml.matchAll(/<w:textDirection w:val="([^"]+)"\/>/g)].map((m) => m[1]);
    const gridWidths = [...xml.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
    const cellMargins = [...xml.matchAll(/<w:tblCellMar>(.*?)<\/w:tblCellMar>/g)].map((m) => m[1]);
    const indents = [...xml.matchAll(/<w:ind w:left="(\d+)" w:right="0"\/>/g)].map((m) => Number(m[1]));
    const texts = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]+)<\/w:t>/g)].map((m) => m[1]);
    expect(framePrCount).toBe(0);
    expect(textDirections).toEqual(['btLr']);
    // Width is (640 + 8 - 40 + 8) = 616 pt = 12320 twips, NOT clamped to availableTwips (9360 twips).
    expect(gridWidths).toEqual([12320]);
    expect(cellMargins).toEqual(['<w:top w:w="0" w:type="dxa"/><w:left w:w="0" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/>']);
    // colB bottom is 270 vs maxY 300 -> 30 pt = 600 twips left indent, with no synthetic leading space run.
    expect(indents).toContain(600);
    expect(texts).toEqual(['colA', 'colB']);
  });
});
