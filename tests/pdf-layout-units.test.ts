import { describe, expect, it } from 'vitest';
import { layoutPdf } from '../src/lib/conversions/pdf-layout';
import { orderRows } from '../src/lib/conversions/pdf-layout/columns';
import { parseListMarker } from '../src/lib/conversions/pdf-layout/lists';
import { withoutDuplicates } from '../src/lib/conversions/pdf-layout/duplicates';
import { LayoutBudget, PDF_LAYOUT_MAX_STEPS_PER_PAGE, PdfLayoutLimitError } from '../src/lib/conversions/pdf-layout/limits';
import { counterLabel, markerText } from '../src/lib/conversions/document-model/counters';
import { documentToHtml } from '../src/lib/conversions/document-model/html';
import { documentToMarkdown, documentToStructuredText } from '../src/lib/conversions/document-model/markdown';
import { documentToText } from '../src/lib/conversions/document-model/text';
import type { DocumentModel, ListBlock } from '../src/lib/conversions/document-model/model';
import type { LayoutLine, Row } from '../src/lib/conversions/pdf-layout/types';
import type { PdfContentFont, PdfContentItem, PdfContentRule, PdfPageContent } from '../src/lib/conversions/pdf-text-types';
import { expectNoHang } from './helpers/timing';

/**
 * The layout analysis on pages written out by hand (the expected structure is what the numbers say, not what the
 * code computes), the list markers of the standard numbering styles, and the writers on models written by hand.
 */

const PAGE_WIDTH = 600;
const PAGE_HEIGHT = 800;
const BODY = 12;
const CHAR_WIDTH = 6;
const REGULAR: PdfContentFont = { name: 'Body', bold: false, italic: false, monospace: false, serif: false };
const BOLD: PdfContentFont = { name: 'Body-Bold', bold: true, italic: false, monospace: false, serif: false };
const FONTS = [REGULAR, BOLD];
const COLUMN_LINES = 50_000;
const STAIRCASE_RUNS = 5_000;
const HOSTILE_TEST_TIMEOUT_MS = 60_000;

function item(text: string, x: number, baseline: number, size = BODY, font = 0): PdfContentItem {
  return { text, x, baseline, width: text.length * CHAR_WIDTH * (size / BODY), size, font, rtl: false, angled: false, vertical: false };
}

function page(items: PdfContentItem[], rules: PdfContentRule[] = []): PdfPageContent {
  return {
    pageNumber: 1,
    width: PAGE_WIDTH,
    height: PAGE_HEIGHT,
    items,
    rules,
    images: [],
    unmappedGlyphs: 0,
    operatorsSkipped: false,
    rulesTruncated: false,
  };
}

function lines(model: DocumentModel): string[] {
  return documentToText(model).split('\n').filter((line) => line !== '');
}

/** A run with the width and colours the page gave it; the text of the runs below is from the title slide of `govdocs1-003667` (a shadow of 1.3 points under type of 32). */
function drawn(text: string, x: number, baseline: number, width: number, colors?: { end: number; color: number }[]): PdfContentItem {
  return { text, x, baseline, width, size: 31.98, font: 0, rtl: false, angled: false, vertical: false, ...(colors ? { colors } : {}) };
}

describe('text a page draws twice', () => {
  const texts = (items: PdfContentItem[]): string[] => items.map((run) => run.text);
  const keep = (items: PdfContentItem[]): PdfContentItem[] => withoutDuplicates(items, new LayoutBudget(1));

  it('keeps one of two equal runs a shadow apart, and the one drawn last', () => {
    const white = [{ end: 4, color: 0xffffff }];
    const kept = keep([drawn('adaptive', 110.6, 125.4, 130, white), drawn('adaptive', 109.3, 124.1, 130)]);
    expect(kept).toHaveLength(1);
    expect(kept[0].x).toBe(109.3);
    expect(kept[0].colors).toBeUndefined();
  });

  it('drops a run that its copy covers although the two are cut into runs at other places', () => {
    // One copy is "EMAP-" and "GRE designs should support"; the other "EMAP" a shadow away and "-GRE designs should support".
    const kept = keep([
      drawn('EMAP', 130.46, 87.08, 88.87, [{ end: 4, color: 0xffffff }]),
      drawn('EMAP-', 129.14, 85.76, 100.83, [{ end: 4, color: 0 }, { end: 5, color: 0xffffff }]),
      drawn('-GRE designs should support', 218, 85.76, 377.48, [{ end: 1, color: 0 }, { end: 27, color: 0xffffff }]),
      drawn('GRE designs should support', 228.62, 85.76, 365.53),
    ]);
    expect(texts(kept).join('')).toBe('EMAP-GRE designs should support');
    expect(kept.map((run) => run.x)).toEqual([129.14, 218, 228.62].map((x) => expect.closeTo(x, 0)));
  });

  it('cuts the colours of a run with its text', () => {
    const kept = keep([drawn('AB-', 100, 50, 50, [{ end: 2, color: 0xff0000 }, { end: 3, color: 0x00ff00 }]), drawn('AB', 100, 50, 40)]);
    expect(texts(kept)).toEqual(['-', 'AB']);
    expect(kept[0].colors).toEqual([{ end: 1, color: 0x00ff00 }]);
    expect(kept[0].x).toBeCloseTo(140, 0);
  });

  it('keeps equal text on the next line, in the next column and in words that only share letters', () => {
    const kept = keep([drawn('total', 100, 100, 60), drawn('total', 100, 132, 60), drawn('total', 300, 100, 60), drawn('tool', 100, 100, 50)]);
    expect(kept).toHaveLength(4);
  });

  it('keeps a run of another size over the same place', () => {
    expect(keep([drawn('Note', 100, 100, 80), { ...drawn('Note', 100, 100, 160), size: 63.96 }])).toHaveLength(2);
  });
});

describe('list markers (bullets and the counters of the standard numbering formats)', () => {
  const cases: [string, { kind: string; value: number; punctuation: string; rest: string } | null][] = [
    ['• first', { kind: 'bullet', value: 0, punctuation: 'dot', rest: 'first' }],
    ['- dash item', { kind: 'bullet', value: 0, punctuation: 'dot', rest: 'dash item' }],
    ['1. one', { kind: 'decimal', value: 1, punctuation: 'dot', rest: 'one' }],
    ['12) twelve', { kind: 'decimal', value: 12, punctuation: 'paren', rest: 'twelve' }],
    ['(3) three', { kind: 'decimal', value: 3, punctuation: 'both', rest: 'three' }],
    ['a. alpha', { kind: 'lowerLetter', value: 1, punctuation: 'dot', rest: 'alpha' }],
    ['B) bravo', { kind: 'upperLetter', value: 2, punctuation: 'paren', rest: 'bravo' }],
    ['iv. four', { kind: 'lowerRoman', value: 4, punctuation: 'dot', rest: 'four' }],
    ['XII. twelve', { kind: 'upperRoman', value: 12, punctuation: 'dot', rest: 'twelve' }],
    ['-5 degrees', null],
    ['A.Smith wrote', null],
    ['1.5 kg of flour', null],
    ['**bold** text', null],
    ['plain text', null],
  ];
  for (const [text, expected] of cases) {
    it(`reads ${JSON.stringify(text)}`, () => {
      const marker = parseListMarker(text);
      if (expected === null) expect(marker).toBeNull();
      else expect({ kind: marker?.kind, value: marker?.value, punctuation: marker?.punctuation, rest: marker?.rest }).toEqual(expected);
    });
  }

  it('labels counters in the formats of ECMA-376 17.18.59', () => {
    expect([1, 2, 26, 27, 52].map((value) => counterLabel('lowerLetter', value))).toEqual(['a', 'b', 'z', 'aa', 'az']);
    expect([4, 9, 14, 1994].map((value) => counterLabel('lowerRoman', value))).toEqual(['iv', 'ix', 'xiv', 'mcmxciv']);
    expect(counterLabel('upperRoman', 12)).toBe('XII');
    expect(markerText('decimal', 3, 'both', '')).toBe('(3)');
    expect(markerText('lowerLetter', 2, 'paren', '')).toBe('b)');
  });
});

describe('structure from positioned text', () => {
  it('reads two columns column by column under a full-width title', () => {
    const left = ['alpha one two three four', 'alpha five six seven eight', 'alpha nine ten eleven twelve', 'alpha thirteen fourteen fifteen'];
    const right = ['bravo one two three four', 'bravo five six seven eight', 'bravo nine ten eleven twelve', 'bravo thirteen fourteen fifteen'];
    const items = [item('A title across the page', 150, 60, 20, 1)];
    left.forEach((text, index) => items.push(item(text, 50, 120 + index * 14)));
    right.forEach((text, index) => items.push(item(text, 330, 120 + index * 14)));
    const model = layoutPdf([page(items.reverse())], FONTS).model;
    expect(model.sections.map((section) => section.columns)).toEqual([1, 2]);
    const order = documentToText(model).replace(/\s+/g, ' ');
    expect(order.indexOf('A title')).toBeLessThan(order.indexOf('alpha one'));
    expect(order.indexOf('alpha thirteen')).toBeLessThan(order.indexOf('bravo one'));
  });

  it('orders a right-to-left line by its runs, keeping a left-to-right number inside', () => {
    // Drawn left to right on the page: "shalom" run, the number 42, then the first words of the sentence (right-most).
    const rtl = (text: string, x: number): PdfContentItem => ({ ...item(text, x, 100), rtl: true });
    const model = layoutPdf([page([rtl('סוף', 100), item('42', 160, 100), rtl('התחלה', 200)])], FONTS).model;
    expect(documentToText(model)).toBe('התחלה 42 סוף');
  });

  it('makes the biggest text a level-1 heading and bold body text a lower level', () => {
    const items = [
      item('Annual report', 50, 80, 24, 1),
      item('This body paragraph has several words so that it counts as ordinary body text here.', 50, 120),
      item('and it continues on a second line of the same paragraph for good measure.', 50, 134),
      item('Method', 50, 170, BODY, 1),
      item('More body text follows the bold run-in heading and fills the line quite well.', 50, 200),
      item('and a second line to make the body size the most common one on the page.', 50, 214),
    ];
    const model = layoutPdf([page(items)], FONTS).model;
    const blocks = model.sections.flatMap((section) => section.blocks);
    expect(blocks.map((block) => (block.type === 'heading' ? `h${block.level}` : block.type))).toEqual(['h1', 'paragraph', 'h2', 'paragraph']);
  });

  it('builds a list from bullet runs and a numbered list that counts on', () => {
    const items = [
      item('Intro text for the list, long enough to be a paragraph of its own on the page.', 50, 80),
      item('•', 70, 120),
      item('first bullet', 90, 120),
      item('•', 70, 140),
      item('second bullet', 90, 140),
      item('1.', 70, 190),
      item('numbered one', 95, 190),
      item('2.', 70, 210),
      item('numbered two', 95, 210),
    ];
    const model = layoutPdf([page(items)], FONTS).model;
    const lists = model.sections.flatMap((section) => section.blocks).filter((block): block is ListBlock => block.type === 'list');
    expect(lists.map((list) => ({ kind: list.levels[0].kind, items: list.items.map((entry) => entry.runs.map((run) => run.text).join('')) }))).toEqual([
      { kind: 'bullet', items: ['first bullet', 'second bullet'] },
      { kind: 'decimal', items: ['numbered one', 'numbered two'] },
    ]);
  });

  it('finds a ruled table with a merged cell from its lines', () => {
    const horizontal = [100, 130, 160, 190].map((y): PdfContentRule => ({ x0: 50, y0: y, x1: 350, y1: y, thickness: 0.5 }));
    const vertical = [50, 150, 250, 350].map((x): PdfContentRule => ({ x0: x, y0: 100, x1: x, y1: 190, thickness: 0.5 }));
    // No line between the first two cells of the last row: they are one cell spanning two columns.
    const rules = [...horizontal, ...vertical.filter((rule) => rule.x0 !== 150), { x0: 150, y0: 100, x1: 150, y1: 160, thickness: 0.5 }];
    const items = [
      item('H1', 60, 120),
      item('H2', 160, 120),
      item('H3', 260, 120),
      item('a1', 60, 150),
      item('a2', 160, 150),
      item('a3', 260, 150),
      item('merged cell', 60, 180),
      item('c3', 260, 180),
    ];
    const model = layoutPdf([page(items, rules)], FONTS).model;
    const table = model.sections.flatMap((section) => section.blocks).find((block) => block.type === 'table');
    expect(table?.type === 'table' ? table.rows.map((row) => row.map((cell) => `${cell.paragraphs.map((p) => p.runs.map((r) => r.text).join('')).join('')}:${cell.colSpan}`)) : null).toEqual([
      ['H1:1', 'H2:1', 'H3:1'],
      ['a1:1', 'a2:1', 'a3:1'],
      ['merged cell:2', 'c3:1'],
    ]);
  });

  it('rejoins a word a hyphen broke at the end of a line, and keeps a real hyphen before a capital', () => {
    const items = [
      item('The records of the organiza-', 50, 100),
      item('tion are in the old Anglo-', 50, 114),
      item('Saxon style, as it was said.', 50, 128),
    ];
    expect(lines(layoutPdf([page(items)], FONTS).model)).toEqual(['The records of the organization are in the old Anglo-Saxon style, as it was said.']);
  });
});

describe('a paragraph that runs over several pages', () => {
  const body = (pageNumber: number, texts: string[]): PdfPageContent => ({ ...page(texts.map((text, index) => item(text, 50, 100 + index * 14))), pageNumber });
  const pages = [
    body(1, ['The records of the organization were kept in the tower, and the', 'clerks who copied them each evening used a very careful administra-']),
    body(2, ['tion that left almost nothing to chance in the long winter months,', 'so that every page was checked twice before it was put away until']),
    body(3, ['spring came and the roads opened again, and the long work of copying', 'went on for another year before the last volume was finished at last.']),
    body(4, ['Nobody remembers who bound the volumes in the end, but they were bound', 'well and they have outlasted the tower and the town around it too.']),
  ];

  it('is one paragraph over every page that carries on, a word broken at a page end rejoined, until a sentence ends', () => {
    expect(lines(layoutPdf(pages, FONTS).model)).toEqual([
      'The records of the organization were kept in the tower, and the clerks who copied them each evening used a very careful administration ' +
        'that left almost nothing to chance in the long winter months, so that every page was checked twice before it was put away until ' +
        'spring came and the roads opened again, and the long work of copying went on for another year before the last volume was finished at last.',
      'Nobody remembers who bound the volumes in the end, but they were bound well and they have outlasted the tower and the town around it too.',
    ]);
  });

  it('keeps the page texts, whatever the paragraph was made of', () => {
    expect(layoutPdf(pages, FONTS).pageText.map((entry) => entry.lines.length)).toEqual([2, 2, 2, 2]);
  });
});

describe('hostile pages', () => {
  it('refuses a page whose layout would take more steps than the limit, quickly and with a typed error', async () => {
    // Every run is on its own baseline and the runs cannot be clustered cheaply: the step budget decides.
    const items: PdfContentItem[] = [];
    for (let i = 0; i < 20_000; i++) items.push(item(`w${i}`, (i * 37) % 500, 20 + ((i * 7919) % 760)));
    const outcome = await expectNoHang(
      'hostile page',
      () => {
        try {
          return { model: layoutPdf([page(items)], FONTS).model };
        } catch (error) {
          return { error };
        }
      },
      20_000
    );
    // Either the page lays out within the budget or it is refused; it must never hang or fail untyped.
    if ('error' in outcome) {
      expect(outcome.error).toBeInstanceOf(PdfLayoutLimitError);
      expect((outcome.error as PdfLayoutLimitError).status).toBe(400);
      expect((outcome.error as PdfLayoutLimitError).message).toContain(String(PDF_LAYOUT_MAX_STEPS_PER_PAGE));
    } else {
      expect(outcome.model.pageCount).toBe(1);
    }
  });

  it('lays out a column of 50,000 lines top to bottom without hanging (growth ratio in the perf suite)', async () => {
    const items = Array.from({ length: COLUMN_LINES }, (_, i) => item(`r${i}`, 20, 20 + i * 20));
    const model = await expectNoHang('column of lines', () => layoutPdf([page(items)], FONTS).model, 30_000);
    expect(documentToText(model).match(/r\d+/g)).toEqual(items.map((entry) => entry.text));
  }, HOSTILE_TEST_TIMEOUT_MS);

  it('lays out a staircase that peels one run per cut without hanging', async () => {
    const items = Array.from({ length: STAIRCASE_RUNS }, (_, i) => item(`s${i}`, 20 + (i % 5) * 100, 20 + i * 14));
    const model = await expectNoHang('staircase', () => layoutPdf([page(items)], FONTS).model, 30_000);
    expect([...(documentToText(model).match(/s\d+/g) ?? [])].sort()).toEqual(items.map((entry) => entry.text).sort());
  }, HOSTILE_TEST_TIMEOUT_MS);

  it('lays out a page of many tiny gaps without recursing without bound', async () => {
    const items: PdfContentItem[] = [];
    for (let row = 0; row < 200; row++) for (let column = 0; column < 40; column++) items.push(item('x', 20 + column * 14, 20 + row * 3.5, 3));
    const model = await expectNoHang('dense grid', () => layoutPdf([page(items)], FONTS).model, 20_000);
    expect(documentToText(model).replace(/[^x]/g, '')).toBe('x'.repeat(200 * 40));
  });
});

describe('writers on models written by hand', () => {
  const run = (text: string, bold = false) => ({ text, bold, italic: false, monospace: false });
  const list: ListBlock = {
    type: 'list',
    id: 1,
    levels: [
      { kind: 'decimal', punctuation: 'dot', glyph: '' },
      { kind: 'bullet', punctuation: 'dot', glyph: '•' },
    ],
    items: [
      { runs: [run('one')], level: 0, rtl: false, value: 1 },
      { runs: [run('nested a')], level: 1, rtl: false, value: 0 },
      { runs: [run('nested b')], level: 1, rtl: false, value: 0 },
      { runs: [run('two')], level: 0, rtl: false, value: 2 },
    ],
  };
  const model: DocumentModel = {
    sections: [
      {
        columns: 1,
        blocks: [
          { type: 'heading', level: 2, runs: [run('Title')], rtl: false },
          { type: 'paragraph', runs: [run('Plain '), run('bold', true), run(' and *stars* <tag> | pipe')], rtl: false, align: 'left' },
          list,
          {
            type: 'table',
            bordered: true,
            columnWidths: [100, 100],
            rows: [
              [
                { paragraphs: [{ type: 'paragraph', runs: [run('H')], rtl: false, align: 'left' }], colSpan: 2, rowSpan: 1, continuation: false, header: true },
              ],
              [
                { paragraphs: [{ type: 'paragraph', runs: [run('a|b')], rtl: false, align: 'left' }], colSpan: 1, rowSpan: 1, continuation: false, header: false },
                { paragraphs: [{ type: 'paragraph', runs: [run('c')], rtl: false, align: 'left' }], colSpan: 1, rowSpan: 1, continuation: false, header: false },
              ],
            ],
          },
        ],
      },
    ],
    images: [],
    pageWidthPt: PAGE_WIDTH,
    pageHeightPt: PAGE_HEIGHT,
    margins: { top: 72, right: 72, bottom: 72, left: 72 },
    bodySize: BODY,
    bodyFont: 'sans',
    headingSizes: [],
    pageCount: 1,
  };

  it('writes Markdown with escapes, nested list markers and a pipe table', () => {
    expect(documentToMarkdown(model)).toBe(
      [
        '## Title',
        'Plain **bold** and \\*stars\\* \\<tag\\> \\| pipe',
        // CommonMark nests a list inside an item only when it is indented by the item's marker and space ("1. " is three).
        '1. one\n   - nested a\n   - nested b\n2. two',
        '| H |  |\n| --- | --- |\n| a\\|b | c |',
      ].join('\n\n')
    );
  });

  it('writes structured text without Markdown escapes for the other writers', () => {
    expect(documentToStructuredText(model).split('\n\n')[1]).toBe('Plain bold and *stars* <tag> | pipe');
  });

  it('leaves underscores inside a word unescaped in Markdown and escapes boundary underscores', () => {
    const underscored: DocumentModel = {
      ...model,
      sections: [
        {
          columns: 1,
          blocks: [
            { type: 'paragraph', runs: [run('QA_FULLTEST_MARKER_2026 snake_case_name _edge_ a_b_c')], rtl: false, align: 'left' },
          ],
        },
      ],
    };
    expect(documentToMarkdown(underscored)).toBe('QA_FULLTEST_MARKER_2026 snake_case_name \\_edge\\_ a_b_c');
  });

  it('writes HTML with nested lists and a spanning header cell', () => {
    const html = documentToHtml(model, 'T & <b>');
    expect(/<title>(.*?)<\/title>/.exec(html)?.[1]).toBe('T &amp; &lt;b&gt;');
    expect(/<body>(.*)<\/body>/s.exec(html)?.[1]).toBe(
      [
        '<h2>Title</h2>',
        '<p>Plain <strong>bold</strong> and *stars* &lt;tag&gt; | pipe</p>',
        '<ol type="1"><li>one<ul><li>nested a</li><li>nested b</li></ul></li><li>two</li></ol>',
        '<table border="1"><thead><tr><th colspan="2">H</th></tr></thead><tbody><tr><td>a|b</td><td>c</td></tr></tbody></table>',
      ].join('\n')
    );
  });
});

describe('side-by-side captions, sparse map legends, and two-row stacked equations', () => {
  it('splits a sub-body pair of picture captions into two columns without splitting body-size prose rows', () => {
    const subItems: PdfContentItem[] = [
      // Dominant 12 pt body prose (several lines so dominantRowSize picks 12)
      item('Body prose establishing the standard document text size across full line widths.', 50, 100, 12),
      item('Another body paragraph continuing across the normal column measure here.', 50, 118, 12),
      item('Third body line keeping the dominant font height strictly at twelve points.', 50, 136, 12),
      item('Fourth body line ensuring dominant body size calculation sees twelve points.', 50, 154, 12),
      // Two 9 pt captions side by side (<= 0.9 * 12) over two rows
      item('Adiabatic bulk modulus of the crystal', 60, 250, 9),
      item('Volume change measured along isotherm', 330, 250, 9),
      item('under uniaxial hydrostatic loading.', 60, 262, 9),
      item('during compression and unloading.', 330, 262, 9),
    ];
    const { model } = layoutPdf([page(subItems)], FONTS, { pages: true });
    const twoCol = model.sections.filter((section) => section.columns === 2);
    expect(twoCol.length).toBeGreaterThanOrEqual(1);
    const captionTexts = twoCol.flatMap((section) => section.blocks).map((b) => (b.type === 'paragraph' || b.type === 'heading' ? b.runs.map((r) => r.text).join('') : ''));
    expect(captionTexts.some((t) => t.includes('Adiabatic bulk modulus') && !t.includes('Volume change'))).toBe(true);
    expect(captionTexts.some((t) => t.includes('Volume change') && !t.includes('Adiabatic bulk modulus'))).toBe(true);
  });

  it('separates a single long crossing caption from short legend labels in a >=5-column map band without splitting multi-column prose', () => {
    const seg = (text: string, x0: number, width: number, baseline: number): LayoutLine => ({
      runs: [{ text, bold: false, italic: false, monospace: false }],
      text,
      box: { x0, y0: baseline - 8, x1: x0 + width, y1: baseline + 2 },
      baseline,
      size: 8,
      bold: false,
      italic: false,
      monospace: false,
      rtl: false,
      fontKey: 'Body',
      vertical: false,
    });
    const makeRow = (segments: LayoutLine[], baseline: number): Row => ({ segments, baseline, top: baseline - 8, bottom: baseline + 2 });
    const cols = [20, 140, 260, 380, 500];
    const supportRows = [90, 115, 140, 165].map((y, idx) =>
      makeRow(
        cols.map((x, colIdx) => seg(`Station ${colIdx}-${idx}0`, x, 48, y)),
        y
      )
    );
    const captionRow = makeRow(
      [seg('Surveyed Locations of High Water Mark Elevations', 20, 192, 230), seg('Coastal - Wave Runup', 380, 72, 230), seg('Miles', 500, 22, 230)],
      230
    );
    const groups = orderRows([...supportRows, captionRow], new LayoutBudget(1), false);
    const texts = groups.flatMap((g) => g.lines.map((l) => l.text));
    expect(texts.some((t) => t.includes('Surveyed Locations') && !t.includes('Coastal - Wave Runup') && !t.includes('Miles'))).toBe(true);
    expect(texts.some((t) => t.includes('Coastal - Wave Runup') && !t.includes('Surveyed Locations'))).toBe(true);

    // Legend piece before a crossing caption flushes with the single caption band rather than splitting the legend across two bands.
    const middleCaptionRow = makeRow(
      [seg('Miles', 20, 22, 230), seg('Surveyed Locations of High Water Mark Elevations', 140, 220, 230), seg('Coastal - Wave Runup', 500, 72, 230)],
      230
    );
    const middleGroups = orderRows([...supportRows, middleCaptionRow], new LayoutBudget(1), false);
    const milesGroup = middleGroups.find((g) => g.lines.some((l) => l.text === 'Miles'));
    const runupGroup = middleGroups.find((g) => g.lines.some((l) => l.text === 'Coastal - Wave Runup'));
    expect(milesGroup).toBeDefined();
    expect(runupGroup).toBeDefined();
    expect(milesGroup!.band).toBe(runupGroup!.band);

    // Multi-column magazine row (>22 char fragments alongside a >45 char part) stays intact as one crosser rather than breaking column bands.
    const proseRow = makeRow(
      [
        seg('Reading Coastal Services helps', 20, 120, 230),
        seg('To get your technology fix before', 160, 130, 230),
        seg('Achieving Higher Degrees of Stakeholder Participation', 310, 210, 230),
      ],
      230
    );
    const proseGroups = orderRows([...supportRows, proseRow], new LayoutBudget(1), false);
    const proseTexts = proseGroups.flatMap((g) => g.lines.map((l) => l.text));
    expect(proseTexts.some((t) => t.includes('Reading Coastal Services helps') && t.includes('Achieving Higher Degrees'))).toBe(true);
  });

  it('frames two-row tight math expressions without emitting a stream table and keeps hyphenated two-row prose unframed', () => {
    const mathItems: PdfContentItem[] = [
      item('2 * (y + 1)', 140, 100, 10),
      item('=', 230, 100, 10),
      item('k + 4', 260, 100, 10),
      item('3', 165, 108, 10),
      item('m - 1', 260, 108, 10),
    ];
    const mathLayout = layoutPdf([page(mathItems)], FONTS, { pages: true });
    expect(mathLayout.tables).toHaveLength(0);
    const framedMath = mathLayout.model.sections.flatMap((s) => s.blocks).filter((b) => b.type === 'paragraph' && b.format?.frame !== undefined);
    expect(framedMath.length).toBeGreaterThanOrEqual(2);

    const hyphenItems: PdfContentItem[] = [
      item('Univer-', 140, 200, 10),
      item('Sweden', 260, 200, 10),
      item('Gothenburg', 140, 208, 10),
      item('Norway', 260, 208, 10),
    ];
    const hyphenLayout = layoutPdf([page(hyphenItems)], FONTS, { pages: true });
    expect(hyphenLayout.tables).toHaveLength(0);
    const framedHyphen = hyphenLayout.model.sections.flatMap((s) => s.blocks).filter((b) => b.type === 'paragraph' && b.format?.frame !== undefined);
    expect(framedHyphen).toHaveLength(0);
  });
});
