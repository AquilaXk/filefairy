import { PDFDocument, PDFName } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { analyzePdfPagesInProcess } from '../src/lib/conversions/pdf-text-geometry';

/**
 * A Type 3 font has no em. A producer of bitmap fonts sets one at a font size of 0.12 with the matrix `[1 0 0 -1 0 0]` and glyphs about a
 * hundred units tall, so the page shows it at the height of its glyph box (here 12 to 16 points); the run's size is that, and not the 0.12 of the font size.
 */

/** A Type 3 font of four glyphs named `a` to `d`, which is how a font that draws text names them, or of one glyph named `g1`, which is a figure. */
async function pdfWithType3(fontMatrix: number[], bbox: number[], fontSize: number, glyphWidth: number, names = ['a', 'b', 'c', 'd']): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const { context } = doc;
  const proc = context.register(context.stream(Buffer.from(`${glyphWidth} 0 0 0 ${glyphWidth} ${bbox[3]} d1 0 0 ${glyphWidth} ${bbox[3]} re f`, 'ascii')));
  const charProcs: Record<string, unknown> = {};
  for (const name of names) charProcs[name] = proc;
  const font = context.register(
    context.obj({
      Type: 'Font',
      Subtype: 'Type3',
      FontBBox: bbox,
      FontMatrix: fontMatrix,
      CharProcs: context.obj(charProcs as never),
      Encoding: context.obj({ Type: 'Encoding', Differences: [97, ...names.map((name) => PDFName.of(name))] }),
      FirstChar: 97,
      LastChar: 96 + names.length,
      Widths: names.map(() => glyphWidth),
      Resources: context.obj({}),
    })
  );
  page.node.set(PDFName.of('Resources'), context.obj({ Font: context.obj({ F1: font }) }));
  page.node.set(PDFName.of('Contents'), context.register(context.stream(Buffer.from(`BT /F1 ${fontSize} Tf 100 700 Td (aaaa) Tj ET`, 'ascii'))));
  return Buffer.from(await doc.save());
}

async function runsOf(pdf: Buffer) {
  const extracted = await analyzePdfPagesInProcess(pdf, { geometry: 'none', content: true, images: false, colour: false });
  return extracted.content[0].items;
}

describe('the size of a run in a Type 3 font', () => {
  it('is the height of its glyphs on the page when the font size is 1 or less', async () => {
    const [run] = await runsOf(await pdfWithType3([1, 0, 0, -1, 0, 0], [0, -30, 128, 100], 0.12, 81));
    expect(run.text).toBe('aaaa');
    // The FontBBox is 130 units tall (-30 to 100), at 0.12: 15.6 points.
    expect(run.size).toBeCloseTo(15.6, 1);
    // The advance is the glyph's width in the font's units: four glyphs of 81 units at 0.12.
    expect(run.width).toBeCloseTo(4 * 81 * 0.12, 1);
  });

  it('is the font size for a font with the usual matrix', async () => {
    const [run] = await runsOf(await pdfWithType3([0.001, 0, 0, 0.001, 0, 0], [0, 0, 1000, 1000], 10, 600));
    expect(run.size).toBeCloseTo(10, 1);
  });

  it('is the font size for a font whose glyphs are figures and not named by characters', async () => {
    const [run] = await runsOf(await pdfWithType3([1, 0, 0, -1, 0, 0], [0, -30, 128, 100], 0.12, 81, ['g1']));
    expect(run.size).toBeCloseTo(0.12, 2);
  });
});
