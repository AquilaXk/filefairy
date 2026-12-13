import { describe, expect, it } from 'vitest';
import { layoutPdf } from '../src/lib/conversions/pdf-layout';
import type { Block } from '../src/lib/conversions/document-model/model';
import { mergeSegments } from '../src/lib/conversions/pdf-layout/columns';
import { extraFramesOf, joinedWithGaps, paragraphsApart } from '../src/lib/conversions/pdf-layout/frame-segments';
import { paragraphOf } from '../src/lib/conversions/pdf-layout/paragraphs';
import type { LayoutLine } from '../src/lib/conversions/pdf-layout/types';
import type { PdfContentFont, PdfContentItem, PdfPageContent } from '../src/lib/conversions/pdf-text-types';

/**
 * The pieces of one baseline that stand far apart (the labels of a map, the pieces of a footer) were one line of one frame, joined
 * by a space, so every piece after the first stood where the one before it ended, left of its place on the page
 * (`govdocs1-000152` pages 59 to 66). A gap of more than 2.5 em makes a frame of each piece at the place the page had it.
 */

const FONTS: PdfContentFont[] = [{ name: 'Body', bold: false, italic: false, monospace: false, serif: false }];
const SIZE = 12;

function item(text: string, x: number, baseline: number): PdfContentItem {
  return { text, x, baseline, width: text.length * 6, size: SIZE, font: 0, rtl: false, angled: false, vertical: false };
}

function page(pageNumber: number, items: PdfContentItem[]): PdfPageContent {
  return { pageNumber, width: 600, height: 800, items, rules: [], images: [], unmappedGlyphs: 0, operatorsSkipped: false, rulesTruncated: false };
}

/** A page with a line of body text and the pieces of its foot, each `[text, x]` on one baseline. */
function withFoot(pageNumber: number, foot: [string, number][]): PdfPageContent {
  return page(pageNumber, [item(`Body of page ${pageNumber} that is long enough to be a line`, 72, 200), ...foot.map(([text, x]) => item(text, x, 760))]);
}

const framesOf = (blocks: Block[]): { text: string; x: number }[] =>
  blocks.flatMap((block) => (block.type === 'paragraph' && block.format?.frame ? [{ text: block.runs.map((run) => run.text).join(''), x: block.format.frame.xPt }] : []));

describe('a footer line that a page keeps as frames', () => {
  const part: [string, number][] = [['Annual Report 2006', 72]];

  it('is a frame for each piece that stands more than 2.5 em from the one before it, at the place the page had it', () => {
    const { model } = layoutPdf([withFoot(1, part), withFoot(2, part), withFoot(3, [['Draft note', 72], ['Page 3 of 9', 400]]), withFoot(4, [['Draft note', 72], ['Page 4 of 9', 400]])], FONTS, { pages: true });
    expect(framesOf(model.sections[2].blocks)).toEqual([
      { text: 'Draft note', x: 72 },
      { text: 'Page 3 of 9', x: 400 },
    ]);
  });

  it('keeps pieces that stand 2 em apart as one frame', () => {
    const { model } = layoutPdf([withFoot(1, part), withFoot(2, part), withFoot(3, [['Draft note', 72], ['Page 3 of 9', 72 + 60 + 24]]), withFoot(4, [['Draft note', 72], ['Page 4 of 9', 72 + 60 + 24]])], FONTS, { pages: true });
    expect(framesOf(model.sections[2].blocks)).toEqual([{ text: 'Draft note Page 3 of 9', x: 72 }]);
  });
});

describe('a paragraph of two lines whose pieces stand apart', () => {
  /** A piece of a line of 12 point type: `text` from `x` as wide as it is long at 6 points a character. */
  function piece(text: string, x: number, baseline: number): LayoutLine {
    const box = { x0: x, x1: x + text.length * 6, y0: baseline - 10, y1: baseline + 3 };
    return { runs: [{ text, bold: false, italic: false, monospace: false }], text, box, baseline, size: SIZE, bold: false, italic: false, monospace: false, rtl: false, fontKey: 'Body', vertical: false };
  }
  const row = (baseline: number, pieces: [string, number][]): LayoutLine => mergeSegments(pieces.map(([text, x]) => piece(text, x, baseline)));

  it('is a paragraph for each piece of each line, and keeps the lines that have none as one paragraph', () => {
    const lines = [
      row(100, [['KMSC-04-07', 300], ['KMSC-02-39', 400]]),
      row(112, [['22.2 ft', 300], ['27.8 ft', 400]]),
      row(124, [['one label on its own', 300]]),
      row(136, [['and the line it goes on in', 300]]),
    ];
    const parts = paragraphsApart(paragraphOf(lines, 1, 1, false));
    expect(parts?.map((part) => [part.text, part.box.x0])).toEqual([
      ['KMSC-04-07', 300],
      ['KMSC-02-39', 400],
      ['22.2 ft', 300],
      ['27.8 ft', 400],
      ['one label on its own and the line it goes on in', 300],
    ]);
  });

  it('counts the frames more that its pieces make, and joins the pieces of one line with a gap run when the document has too many', () => {
    const lines = [row(100, [['KMSC-04-07', 300], ['KMSC-02-39', 400], ['KMSC-02-40', 500]]), row(112, [['22.2 ft', 300], ['27.8 ft', 400]])];
    const paragraph = paragraphOf(lines, 1, 1, false);
    expect(extraFramesOf(paragraph)).toBe(3);
    const joined = joinedWithGaps(paragraphsApart(paragraph) ?? []);
    expect(joined.map((part) => [part.text, part.box.x0, part.box.x1])).toEqual([
      ['KMSC-04-07 KMSC-02-39 KMSC-02-40', 300, 560],
      ['22.2 ft 27.8 ft', 300, 442],
    ]);
    expect(joined[0].runs.filter((run) => run.gapPt !== undefined).map((run) => Math.round(run.gapPt ?? 0))).toEqual([40, 40]);
  });

  it('is none when no line has pieces that stand apart', () => {
    expect(paragraphsApart(paragraphOf([row(100, [['KMSC-04-07', 300], ['22.2 ft', 300 + 60 + 24]])], 1, 1, false))).toBeUndefined();
  });
});

describe('a running footer whose pieces stand far apart', () => {
  const footer = (pageNumber: number): PdfPageContent => withFoot(pageNumber, [['Annual Report', 72], ['June 2006', 400], ['Vol. 9', 470]]);

  it('keeps the gap between the pieces as a gap run, and the space between near ones as a space', () => {
    const { model } = layoutPdf([1, 2, 3].map(footer), FONTS, { pages: true });
    const runs = (model.pageFooter ?? [])[0] ?? [];
    expect(runs.map((run) => run.text)).toEqual(['Annual Report', ' ', 'June 2006 Vol. 9']);
    expect(runs.map((run) => run.gapPt)).toEqual([undefined, 400 - (72 + 13 * 6), undefined]);
  });
});

describe('a one-word heading that is wider at its style size than its column', () => {
  const heads: PdfContentFont[] = [
    { name: 'BigH', bold: true, italic: false, serif: false, monospace: false },
    { name: 'Body', bold: false, italic: false, serif: false, monospace: false },
    { name: 'BoldBody', bold: true, italic: false, serif: false, monospace: false },
  ];
  const run = (text: string, x: number, baseline: number, width: number, size: number, font: number): PdfContentItem => ({ text, x, baseline, width, size, font, rtl: false, angled: false, vertical: false });

  it('keeps its own size, since the writer breaks a word that does not fit its line (a web address under a style of 12 points)', () => {
    const lines = ['operations or cycling representing the idealization of', 'the processes in certain heat engines in which the', 'working fluid is a liquid and its vapor over cycles.'];
    const { model } = layoutPdf(
      [
        page(1, [
          // Four larger heading tiers (24, 19, 15, 12), so the style of the level of the bold 10 point line is 12 points.
          run('Part One', 48, 30, 100, 24, 0),
          run('Chapter One', 48, 52, 110, 19, 0),
          run('Section One', 48, 70, 100, 15, 0),
          run('Subsection One', 48, 86, 100, 12, 0),
          run('http://www.terraquest.com/va/history/index.html', 48, 110, 235, 10, 2),
          ...lines.map((text, index) => run(text, 48, 122 + index * 12, 245, 10, 1)),
          ...['Second column text filling the right side cleanly.', 'More text in the second column matching line count.', 'Third line of the second column keeps gutter clear.', 'Fourth line of the second column finishes column.'].map((text, index) => run(text, 318, 110 + index * 12, 245, 10, 1)),
        ]),
      ],
      heads,
      { pages: true }
    );
    const address = model.sections.flatMap((section) => section.blocks).find((block) => block.type === 'heading' && block.runs.some((piece) => piece.text.includes('http://')));
    expect(address?.type === 'heading' ? address.size : undefined).toBe(10);
  });
});

describe('a document with more pieces that stand apart than its frames can bear', () => {
  /** `count` pages that keep a footer of their own with three pieces, after one more page than that with the footer of the part. */
  const pagesOf = (count: number): PdfPageContent[] => [
    ...Array.from({ length: count + 1 }, (_, index) => withFoot(index + 1, [['Annual Report 2006', 72]])),
    ...Array.from({ length: count }, (_, index) => withFoot(count + index + 2, [['Draft note', 72], [`Page ${count + index + 2} of 999`, 250], ['Sheet', 450]])),
  ];

  it('sets the pieces of a line in one frame with gap runs between them, and under the budget a frame for each', () => {
    const few = layoutPdf(pagesOf(4), FONTS, { pages: true }).model.sections[5].blocks;
    expect(framesOf(few).map((frame) => frame.text)).toEqual(['Draft note', 'Page 6 of 999', 'Sheet']);
    const many = layoutPdf(pagesOf(260), FONTS, { pages: true }).model.sections[262].blocks;
    expect(framesOf(many).map((frame) => frame.text)).toEqual(['Draft note Page 263 of 999 Sheet']);
    const block = many.find((entry) => entry.type === 'paragraph' && entry.format?.frame);
    expect(block?.type === 'paragraph' ? block.runs.filter((run) => run.gapPt !== undefined).length : 0).toBe(2);
  }, 30_000);
});

describe('flow paragraphs expanding gapPt runs to clear framed blocks inside their horizontal gap', () => {
  const run = (text: string, x: number, baseline: number, width: number, size = 10): PdfContentItem => ({
    text,
    x,
    baseline,
    width,
    size,
    font: 0,
    rtl: false,
    angled: false,
    vertical: false,
  });

  it('restores gapPt on a single-line flow paragraph colliding with a framed block inside its PDF gap and leaves uncolliding or overflowing lines unchanged', () => {
    // A plain second page prevents single-page footer stripping on the foot-of-page frame at y=796.
    const filler = page(2, [run('Second page body text keeping the first page foot lines out of running furniture.', 72, 120, 400, 10)]);
    // Single-line flow tick line ('0' at x=164 and '0' at x=386, baseline 788 -> y1=790.3 < 797 so it stays in flow)
    // with a framed '0' sitting inside its gap (x=174..180, baseline 796 -> 798.3 > 797 so PageFlow frames it at the foot).
    const collidingPage = page(1, [
      run('Figure 1: Measured concentration across sample intervals along the axis.', 72, 120, 400, 10),
      run('0', 164, 788, 6, 10),
      run('0', 386, 788, 6, 10),
      run('0', 174, 796, 6, 10),
    ]);
    const { model } = layoutPdf([collidingPage, filler], FONTS, { pages: true });
    const flowTicks = model.sections[0].blocks.find(
      (b) => b.type === 'paragraph' && !b.format?.frame && b.runs.map((r) => r.text).join('').replace(/\s+/g, ' ').trim() === '0 0'
    );
    expect(flowTicks?.type).toBe('paragraph');
    const gapRun = flowTicks?.type === 'paragraph' ? flowTicks.runs.find((r) => r.gapPt !== undefined) : undefined;
    expect(gapRun?.gapPt).toBeGreaterThan(200);

    // Without a framed block inside the gap, the same far-apart flow line stays collapsed (no gapPt run).
    const clearPage = page(1, [
      run('Figure 1: Measured concentration across sample intervals along the axis.', 72, 120, 400, 10),
      run('0', 164, 788, 6, 10),
      run('0', 386, 788, 6, 10),
    ]);
    const clearModel = layoutPdf([clearPage, filler], FONTS, { pages: true }).model;
    const clearTicks = clearModel.sections[0].blocks.find(
      (b) => b.type === 'paragraph' && !b.format?.frame && b.runs.map((r) => r.text).join('').replace(/\s+/g, ' ').trim() === '0 0'
    );
    expect(clearTicks?.type).toBe('paragraph');
    expect(clearTicks?.type === 'paragraph' ? clearTicks.runs.some((r) => r.gapPt !== undefined) : true).toBe(false);

    // When the expanded gap would overflow the available page line width (fitsSingleLineGaps false), no gapPt is emitted.
    const overflowPage = page(1, [
      run('Figure 1: Measured concentration across sample intervals along the axis.', 72, 120, 400, 10),
      run('0', 164, 788, 6, 10),
      run('VeryLongRightHandAxisLabelExceedingRightMarginEdgeBeyondPageWidth', 540, 788, 50, 10),
      run('0', 174, 796, 6, 10),
    ]);
    const overflowModel = layoutPdf([overflowPage, filler], FONTS, { pages: true }).model;
    const overflowTicks = overflowModel.sections[0].blocks.find(
      (b) => b.type === 'paragraph' && !b.format?.frame && b.runs.some((r) => r.text.includes('VeryLongRightHandAxisLabel'))
    );
    expect(overflowTicks?.type).toBe('paragraph');
    expect(overflowTicks?.type === 'paragraph' ? overflowTicks.runs.some((r) => r.gapPt !== undefined) : true).toBe(false);
  });

  it('detects collision against line 2+ of a multi-line horizontal frame using origin.box.y1', () => {
    // Unequal 2-column band (col 1 x=72..150, col 2 x=176..426 -> gutter [150..176]) puts the page into framed mode.
    // Inside col 2, the 3-line paragraph at x=180..426 (baselines 180, 194, 208, size 10) becomes a single multi-line
    // horizontal frame (frame.heightPt === undefined, frame.yPt + lineHeightPt ≈ 182.3, origin.box.y1 >= 210).
    // Immediately below at baseline 217, the single-line flow paragraph ('Left label' at x=120..178 crossing [150..176]
    // so columns=1, and 'Right' at x=440..480) has gap [178..440] enclosing the frame [180..429], collapsedX1 > 180,
    // and y0 = 207.8 (25 pt below line 1's bottom, inside line 3's vertical band), so collision depends strictly on origin.box.y1.
    const multiFramePage = page(1, [
      run('Col 1 line 1', 72, 138, 78, 10),
      run('Col 1 line 2', 72, 152, 78, 10),
      run('Col 1 line 3', 72, 166, 78, 10),
      run('Col 1 line 4', 72, 180, 78, 10),
      run('Col 1 line 5', 72, 194, 78, 10),
      run('Col 1 line 6', 72, 208, 78, 10),
      run('Col 2 lead line one with enough prose text to exceed eighty characters and stay a column not a table', 176, 138, 250, 10),
      run('Col 2 lead line two with enough prose text to exceed eighty characters and stay a column not a table', 176, 152, 250, 10),
      run('Col 2 lead line three ending the lead paragraph cleanly here.', 176, 166, 180, 10),
      run('Note line one filling width cleanly so it wraps onto the next line of the framed paragraph easily', 180, 180, 246, 10),
      run('onto the second line of the framed paragraph continuing cleanly down across the column box and', 180, 194, 246, 10),
      run('continuing line three here', 180, 208, 110, 10),
      run('Left label text here', 72, 215, 106, 10),
      run('Right', 440, 215, 40, 10),
      run('Closing full-width body paragraph establishing page margins cleanly.', 72, 260, 420, 10),
    ]);
    const { model } = layoutPdf([multiFramePage], FONTS, { pages: true });
    const blocks = model.sections.flatMap((s) => s.blocks);
    const multiFrame = blocks.find(
      (b) =>
        b.type === 'paragraph' &&
        b.format?.frame !== undefined &&
        b.runs.some((r) => r.text.includes('Note line one')) &&
        b.runs.some((r) => r.text.includes('continuing line three'))
    );
    expect(multiFrame?.type).toBe('paragraph');
    expect(multiFrame?.type === 'paragraph' ? multiFrame.format?.frame?.heightPt : 'unexpected').toBeUndefined();
    const tickFlow = blocks.find(
      (b) => b.type === 'paragraph' && !b.format?.frame && b.runs.some((r) => r.text.includes('Left label')) && b.runs.some((r) => r.text.includes('Right'))
    );
    expect(tickFlow?.type).toBe('paragraph');
    const gapRun = tickFlow?.type === 'paragraph' ? tickFlow.runs.find((r) => r.gapPt !== undefined) : undefined;
    expect(gapRun?.gapPt).toBeGreaterThan(250);
  });

  it('detects collisions with framed list items and outdented flow lines clamped to the left margin', () => {
    const filler = page(2, [run('Second page body text keeping the first page foot lines out of running furniture.', 72, 120, 400, 10)]);
    // Framed numbered list items sitting inside the horizontal gap of single-line flow paragraph '0 0'.
    const listGapPage = page(1, [
      run('Figure 1: Measured concentration across sample intervals along the axis.', 72, 120, 400, 10),
      run('0', 164, 788, 6, 10),
      run('0', 386, 788, 6, 10),
      run('1. First note item', 174, 796, 80, 10),
      run('2. Second note item', 174, 808, 85, 10),
    ]);
    const listBlocks = layoutPdf([listGapPage, filler], FONTS, { pages: true }).model.sections[0].blocks;
    const listBlock = listBlocks.find((b) => b.type === 'list');
    expect(listBlock?.type === 'list' && listBlock.items.some((item) => item.format?.frame !== undefined)).toBe(true);
    const listFlowTicks = listBlocks.find(
      (b) => b.type === 'paragraph' && !b.format?.frame && b.runs.map((r) => r.text).join('').replace(/\s+/g, ' ').trim() === '0 0'
    );
    expect(listFlowTicks?.type).toBe('paragraph');
    const listGapRun = listFlowTicks?.type === 'paragraph' ? listFlowTicks.runs.find((r) => r.gapPt !== undefined) : undefined;
    expect(listGapRun?.gapPt).toBeGreaterThan(200);

    // Flow line starting left of MIN_MARGIN (x=4 < 18) renders at x=18 (leftPt=0) and collides with frame at x=25..34.
    const outdentedPage = page(1, [
      run('Figure 1: Measured concentration across sample intervals along the axis.', 72, 120, 400, 10),
      run('0', 4, 788, 6, 10),
      run('0', 386, 788, 6, 10),
      run('0', 25, 796, 6, 10),
    ]);
    const outdentedModel = layoutPdf([outdentedPage, filler], FONTS, { pages: true }).model;
    expect(outdentedModel.margins.left).toBe(18);
    const outdentedTicks = outdentedModel.sections[0].blocks.find(
      (b) => b.type === 'paragraph' && !b.format?.frame && b.runs.map((r) => r.text).join('').replace(/\s+/g, ' ').trim() === '0 0'
    );
    expect(outdentedTicks?.type).toBe('paragraph');
    const outdentedGapRun = outdentedTicks?.type === 'paragraph' ? outdentedTicks.runs.find((r) => r.gapPt !== undefined) : undefined;
    expect(outdentedGapRun?.gapPt).toBeGreaterThan(350);
  });
});
