import { describe, expect, it } from 'vitest';
import { layoutPdf } from '../src/lib/conversions/pdf-layout';
import type { PdfContentFont, PdfContentItem, PdfPageContent } from '../src/lib/conversions/pdf-text-types';

/**
 * A superscript stands higher than the line it belongs to, so its baseline sorts before the baseline of the line. The row it starts
 * took the extent of the superscript alone (a run of 6.7 points), and the line's own runs, one of them 1.5 points lower than the rest
 * where it starts with a subscript, overlapped that extent by less than half: the line was cut in two rows, "vs. C 2/ha" and
 * "i curves were measured on four trees in", 1.5 points apart, and the writer printed them over each other (`govdocs1-001313` page 6).
 * A run joins a row also when it stands within an em of a run of the row, of its size and within 0.2 em of its baseline (pdfminer.six
 * `char_margin`, pdfplumber `cluster_objects` tolerance); two columns, whose runs are a gutter apart, stay two rows, and a script
 * of another size stays where the extent rule puts it.
 */

const FONTS: PdfContentFont[] = [{ name: 'Body', bold: false, italic: false, monospace: false, serif: false }];

function item(text: string, x: number, baseline: number, size: number): PdfContentItem {
  return { text, x, baseline, width: text.length * size * 0.5, size, font: 0, rtl: false, angled: false, vertical: false };
}

describe('a line with a superscript', () => {
  it('is one line, though the superscript stands higher than the line and a run of it is a little lower than the others', () => {
    const items = [
      item('assimilation to internal [CO2] (A', 65.8, 544.6, 8.97),
      item('vs.', 65.8, 555.6, 8.97),
      item('C', 78.6, 555.6, 8.97),
      item('i curves were measured on four trees in ', 85, 557.1, 8.93),
      item('2', 265.2, 551.7, 6.72),
      item('/ha', 268.6, 555.6, 8.97),
      item('intensive plot, five trees in the 23 m', 65.8, 566.6, 8.97),
    ];
    const page: PdfPageContent = { pageNumber: 1, width: 612, height: 792, items, rules: [], images: [], unmappedGlyphs: 0, operatorsSkipped: false, rulesTruncated: false };
    const { pageText } = layoutPdf([page], FONTS);
    const lines = pageText[0].lines;
    expect(lines.filter((line) => line.includes('vs.'))).toHaveLength(1);
    expect(lines.find((line) => line.includes('vs.'))).toContain('curves were measured');
  });

  it('keeps the lines of two columns that stand a point apart as two lines', () => {
    const items = [
      item('2', 120, 551.7, 6.72),
      item('left column line', 65.8, 555.6, 8.97),
      item('right column line', 330, 557.1, 8.93),
      item('left second line', 65.8, 566.6, 8.97),
      item('right second line', 330, 568.1, 8.93),
    ];
    const page: PdfPageContent = { pageNumber: 1, width: 612, height: 792, items, rules: [], images: [], unmappedGlyphs: 0, operatorsSkipped: false, rulesTruncated: false };
    const { pageText } = layoutPdf([page], FONTS);
    const lines = pageText[0].lines;
    expect(lines.some((line) => line.includes('left column line') && line.includes('right column line'))).toBe(false);
  });

  it('does not join a run of another size that stands beside a script of the line', () => {
    // The numerator and the superscript of an equation stand next to runs of the row, but at another size and 4.4 points off the baseline.
    const items = [
      item('Hx', 48.9, 298.9, 8.5),
      item('n', 57.7, 294.5, 6.1),
      item('(i, j + 1/2) = text of the line', 66, 298.9, 8.5),
      item('next line of the paragraph here', 48.9, 310.4, 8.5),
    ];
    const page: PdfPageContent = { pageNumber: 1, width: 612, height: 792, items, rules: [], images: [], unmappedGlyphs: 0, operatorsSkipped: false, rulesTruncated: false };
    const { pageText } = layoutPdf([page], FONTS);
    expect(pageText[0].lines).toHaveLength(2);
    expect(pageText[0].lines[0].startsWith('Hx')).toBe(true);
  });
});
