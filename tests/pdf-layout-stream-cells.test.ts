import { describe, expect, it } from 'vitest';
import { layoutPdf } from '../src/lib/conversions/pdf-layout';
import type { PdfContentFont, PdfContentItem, PdfPageContent } from '../src/lib/conversions/pdf-text-types';

/**
 * A numbered list set in two columns of lines (`govdocs1-000338` page 2, "1.  CHRISTINE ACHBERGER, Institutionen ...") is a stream
 * table of one row for each line. The number and the text of an item stand on one baseline with a gap between them, so they are two
 * segments of one cell, and the cell set them as two paragraphs, one under the other. The row is as high as one line, so the writer
 * cut the second off and the 50 names of the page printed as faint slivers. The segments of one row that fall in one cell are one line.
 */

const FONTS: PdfContentFont[] = [{ name: 'Body', bold: false, italic: false, monospace: false, serif: false }];
const SIZE = 8;
const STEP = 11;
const LEFT_MARKER = 45;
const LEFT_TEXT = 70;
const RIGHT_MARKER = 300;
const RIGHT_TEXT = 330;

function item(text: string, x: number, baseline: number): PdfContentItem {
  return { text, x, baseline, width: text.length * 4, size: SIZE, font: 0, rtl: false, angled: false, vertical: false };
}

/** Items of a numbered entry whose text wraps once: the marker and the first line on one baseline, the rest of the text under it. */
function entry(marker: string, first: string, rest: string, x: number, textX: number, baseline: number): PdfContentItem[] {
  return [item(marker, x, baseline), item(first, textX, baseline), item(rest, textX, baseline + STEP)];
}

function listPage(entries: number): PdfPageContent {
  const items: PdfContentItem[] = [];
  for (let index = 0; index < entries; index++) {
    const baseline = 100 + index * 2 * STEP;
    items.push(...entry(`${index + 1}.`, `SURNAME${index}, Institute of Earth Sciences, Univer-`, `Gothenburg, Sweden ${index}`, LEFT_MARKER, LEFT_TEXT, baseline));
    items.push(...entry(`${index + 26}.`, `OTHER${index}, National Weather Service, Silver Spring,`, `Maryland ${index}`, RIGHT_MARKER, RIGHT_TEXT, baseline));
  }
  return { pageNumber: 1, width: 612, height: 792, items, rules: [], images: [], unmappedGlyphs: 0, operatorsSkipped: false, rulesTruncated: false };
}

describe('a numbered list in two columns of lines', () => {
  it('keeps the number and the text of an item on one baseline in one paragraph of its cell', () => {
    const { tables } = layoutPdf([listPage(6)], FONTS, { pages: true });
    expect(tables).toHaveLength(1);
    const first = tables[0].rows[0];
    expect(first.map((cell) => cell.paragraphs.map((paragraph) => paragraph.text))).toEqual([
      ['1. SURNAME0, Institute of Earth Sciences, Univer-'],
      ['26. OTHER0, National Weather Service, Silver Spring,'],
    ]);
  });
});
