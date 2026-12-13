import { PDFDocument, PDFName } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { GlyphColours, ItemColours } from '../src/lib/conversions/pdf-content-colours';
import { analyzePdfPagesInProcess } from '../src/lib/conversions/pdf-text-geometry';

/**
 * Small capitals are set as one run per size: the first letter of a word at the size of the line, the rest of it at three quarters
 * of that, each with a text matrix of its own. pdf.js joins them into one item and gives it the matrix of the first, so a line of
 * `Multimedia Instructional Materials` read as 10 points wide as its capitals and was set wider than the neighbours it stood
 * between (`govdocs1-003702` page 2: 130 pairs of lines on top of each other, 18 on that page). The size of such an item is the
 * size at which it is as wide as the page set it.
 */

async function pdfWithContent(content: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const { context } = doc;
  const font = context.register(context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }));
  page.node.set(PDFName.of('Resources'), context.obj({ Font: context.obj({ F1: font }) }));
  page.node.set(PDFName.of('Contents'), context.register(context.stream(Buffer.from(content, 'ascii'))));
  return Buffer.from(await doc.save());
}

async function runsOf(pdf: Buffer) {
  const extracted = await analyzePdfPagesInProcess(pdf, { geometry: 'none', content: true, images: false, colour: true });
  return extracted.content[0].items;
}

describe('the size of a run that is set at more than one size', () => {
  it('is the size it is as wide as, where the small capitals of a line are joined with their first letters', async () => {
    // "M" at 10 points then "ULTIMEDIA" at 7.5, "I" at 10 and "NSTRUCTIONAL" at 7.5; Helvetica widths M 833, I 278.
    const pdf = await pdfWithContent(
      'BT /F1 1 Tf 10 0 0 10 100 700 Tm (M) Tj 7.5 0 0 7.5 108.33 700 Tm (ULTIMEDIA) Tj 10 0 0 10 150.9 700 Tm (I) Tj 7.5 0 0 7.5 153.7 700 Tm (NSTRUCTIONAL) Tj ET'
    );
    const runs = await runsOf(pdf);
    expect(runs).toHaveLength(1);
    expect(runs[0].text).toBe('MULTIMEDIA INSTRUCTIONAL');
    // The capitals are 2 of 23 letters and wide ones: the item is nearer 7.5 than 10, never the 10 of its first letter.
    expect(runs[0].size).toBeGreaterThan(7.5);
    expect(runs[0].size).toBeLessThan(8.5);
  });

  it('keeps the size of a run that has one size', async () => {
    const runs = await runsOf(await pdfWithContent('BT /F1 1 Tf 9 0 0 9 100 700 Tm (Plain text) Tj ET'));
    expect(runs[0].size).toBeCloseTo(9, 3);
  });

  it('keeps the size of a run whose sizes differ by a hair', async () => {
    const runs = await runsOf(await pdfWithContent('BT /F1 1 Tf 10 0 0 10 100 700 Tm (AB) Tj 9.9 0 0 9.9 114.4 700 Tm (CD) Tj ET'));
    expect(runs[0].size).toBeCloseTo(10, 3);
  });
});

describe('the glyphs of an item with sizes', () => {
  it('weighs each glyph size by its advance and reports the ratio to the first glyph', () => {
    const recorded = new GlyphColours();
    recorded.show([{ unicode: 'M', width: 800 }], 0, 0, 0, 10);
    recorded.show([{ unicode: 'A', width: 500 }, { unicode: 'B', width: 500 }, { unicode: 'C', width: 500 }], 0, 0, 0, 5);
    const read = new ItemColours(recorded.glyphs).read('MABC');
    // (800 * 10 + 3 * 500 * 5) / 2300 = 6.739, over the first glyph's 10.
    expect(read?.sizeRatio).toBeCloseTo(0.6739, 4);
  });

  it('has no ratio where the glyphs of an item share a size', () => {
    const recorded = new GlyphColours();
    recorded.show([{ unicode: 'a', width: 500 }, { unicode: 'b', width: 600 }], 0, 0, 0, 12);
    expect(new ItemColours(recorded.glyphs).read('ab')?.sizeRatio).toBeUndefined();
  });
});
