import { describe, expect, it } from 'vitest';
import { layoutPdf } from '../src/lib/conversions/pdf-layout';
import { documentToText } from '../src/lib/conversions/document-model/text';
import type { PdfContentFont, PdfContentItem, PdfPageContent } from '../src/lib/conversions/pdf-text-types';

/**
 * What the running header and footer of a document are. A line is furniture when the part the writer makes (the lines of the first page
 * that has them) holds a line like it; the other lines of the band stay where their page drew them. `govdocs1-000152` has the footer
 * of its report on pages 57 and 58 and `Page B-2` to `Page B-9` on the map sheets that follow: the sheets printed the report's footer
 * (28 points that a page held open) and lost their own line, which made four pages of eight, and the river names set on the sheets
 * letter by letter in the top band of their pages were taken for a running header and left out.
 */

const FONTS: PdfContentFont[] = [{ name: 'Body', bold: false, italic: false, monospace: false, serif: false }];
const WIDTH = 600;
const HEIGHT = 800;

function item(text: string, x: number, baseline: number, extra: Partial<PdfContentItem> = {}): PdfContentItem {
  return { text, x, baseline, width: text.length * 6, size: 12, font: 0, rtl: false, angled: false, vertical: false, ...extra };
}

function page(pageNumber: number, items: PdfContentItem[]): PdfPageContent {
  return { pageNumber, width: WIDTH, height: HEIGHT, items, rules: [], images: [], unmappedGlyphs: 0, operatorsSkipped: false, rulesTruncated: false };
}

/** A page with one line of body text and the lines of its foot. */
function withFoot(pageNumber: number, foot: string[]): PdfPageContent {
  return page(pageNumber, [item(`Body of page ${pageNumber} that is long enough to be a line`, 72, 200), ...foot.map((text, index) => item(text, 72, 760 + index * 14))]);
}

const footerText = (model: ReturnType<typeof layoutPdf>['model']): string => (model.pageFooter ?? []).flat().map((run) => run.text).join('|');

describe('a footer that only some pages have', () => {
  const pages = [
    withFoot(1, ['Annual Report 2006', 'Final']),
    withFoot(2, ['Annual Report 2006', 'Final']),
    withFoot(3, ['Page B-3']),
    withFoot(4, ['Page B-4']),
  ];

  it('is the footer of the pages whose lines it has, and the sheets with another line carry theirs in the body', () => {
    const { model } = layoutPdf(pages, FONTS, { pages: true });
    expect(footerText(model)).toBe('Annual Report 2006|Final');
    expect(model.sections.map((section) => section.omitsFooter === true)).toEqual([false, false, true, true]);
    const text = documentToText(model);
    expect(text).toContain('Page B-3');
    expect(text).toContain('Page B-4');
    expect(text.match(/Annual Report 2006/g)).toHaveLength(1);
  });

  it('sets the lines of a page that has the part and a line of its own as they stand on the page, with no part', () => {
    const { model } = layoutPdf([pages[0], pages[1], withFoot(3, ['Annual Report 2006', 'Final', 'Draft note']), withFoot(4, ['Draft note'])], FONTS, { pages: true });
    expect(model.sections.map((section) => section.omitsFooter === true)).toEqual([false, false, true, true]);
    const framed = model.sections[2].blocks.flatMap((block) => (block.type === 'paragraph' && block.format?.frame ? [block.runs.map((run) => run.text).join('')] : []));
    expect(framed).toEqual(['Annual Report 2006', 'Final', 'Draft note']);
  });

  it('keeps a page that shows only some of the footer lines on the footer', () => {
    const { model } = layoutPdf([pages[0], pages[1], withFoot(3, ['Annual Report 2006'])], FONTS, { pages: true });
    expect(model.sections.map((section) => section.omitsFooter === true)).toEqual([false, false, false]);
  });
});

describe('letters of a curved label in the top band', () => {
  const letters = (pageNumber: number): PdfContentItem[] => ['R', 'i', 'v', 'e', 'r'].map((letter, index) => item(letter, 100 + index * 8, 30 - index * 2, { angled: true }));
  const pages = [1, 2, 3].map((pageNumber) => page(pageNumber, [item(`Body of page ${pageNumber} that is long enough to be a line`, 72, 200), ...letters(pageNumber)]));

  it('are no running header, they stay where the page set them', () => {
    const { model } = layoutPdf(pages, FONTS, { pages: true });
    expect(model.pageHeader).toBeUndefined();
    expect(model.sections.map((section) => section.omitsHeader === true)).toEqual([false, false, false]);
    expect(documentToText(model).match(/R/g)?.length).toBeGreaterThanOrEqual(3);
  });
});

describe('the lines the part is made of', () => {
  it('are those that most pages have, not those of a cover that stands first', () => {
    const pages = [
      withFoot(1, ['Cover of the report']),
      withFoot(2, ['Cover of the report']),
      ...[3, 4, 5, 6].map((pageNumber) => withFoot(pageNumber, ['Annual Report 2006', `Page ${pageNumber}`])),
    ];
    const { model } = layoutPdf(pages, FONTS, { pages: true });
    expect(footerText(model)).toContain('Annual Report 2006');
    expect(footerText(model)).not.toContain('Cover');
    expect(model.sections.map((section) => section.omitsFooter === true)).toEqual([true, true, false, false, false, false]);
  });

  it('are those of the earliest page when two sets are as common', () => {
    const pages = [withFoot(1, ['One kind of footer']), withFoot(2, ['One kind of footer']), withFoot(3, ['Another kind']), withFoot(4, ['Another kind'])];
    const { model } = layoutPdf(pages, FONTS, { pages: true });
    expect(footerText(model)).toBe('One kind of footer');
    expect(model.sections.map((section) => section.omitsFooter === true)).toEqual([false, false, true, true]);
  });
});
