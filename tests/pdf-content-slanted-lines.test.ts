import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { convertFile } from '../src/lib/conversions/index';
import { analyzePdfPagesInProcess } from '../src/lib/conversions/pdf-text-geometry';
import type { PdfContentShape } from '../src/lib/conversions/pdf-text-types';
import { onePagePdf } from './helpers/one-page-pdf';

/**
 * A line that is neither horizontal nor vertical is drawn by the stroke of its path operator (pdf-content-shapes.ts): the rule collector keeps
 * axis lines only, so a slanted `m l` subpath, or the line drawn there and back that a hatch is made of, had no shape and was lost.
 */

const RED = 0xff0000;
const FONT = '/Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>';
const HATCH = '1 0 0 RG 0.16 w 10 10 m 100 100 l 20 10 m 120 150 l S';

async function shapesOf(content: string): Promise<PdfContentShape[]> {
  const result = await analyzePdfPagesInProcess(onePagePdf(content), { geometry: 'none', content: true, colour: true });
  return result.content[0].shapes ?? [];
}

/** The segments of a path shape as [x0, y0, x1, y1] (codes 0 and 1, then their coordinates). */
function segmentsOf(shape: PdfContentShape): number[][] {
  const path = shape.path ?? [];
  const segments: number[][] = [];
  for (let at = 0, from: number[] = []; at < path.length; at += 3) {
    const to = [path[at + 1], path[at + 2]];
    if (path[at] !== 0) segments.push([...from, ...to]);
    from = to;
  }
  return segments;
}

describe('slanted lines of a stroked path', () => {
  it('keeps a single slanted segment as a stroked path with its colour and width', async () => {
    const shapes = await shapesOf('1 0 0 RG 1 w 10 10 m 100 100 l S');
    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toMatchObject({ kind: 'path', stroke: RED, strokeWidth: 1 });
    expect(shapes[0].fill).toBeUndefined();
    expect(segmentsOf(shapes[0])).toEqual([[10, 190, 100, 100]]);
  });

  it('keeps a line drawn there and back, and a hairline width under a quarter point', async () => {
    const shapes = await shapesOf('1 0 0 RG 0.16 w 10 10 m 100 100 l 10 10 l h S');
    expect(shapes).toHaveLength(1);
    expect(shapes[0].strokeWidth).toBeCloseTo(0.16, 3);
    // The stroke goes out and back over the same line, which is how the page draws it.
    expect(segmentsOf(shapes[0])).toEqual([
      [10, 190, 100, 100],
      [100, 100, 10, 190],
    ]);
  });

  it('keeps a white stroke: it is drawn over dark art, and only a white fill that covers the page is paper', async () => {
    const shapes = await shapesOf('1 1 1 RG 2 w 10 10 m 100 100 l S');
    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toMatchObject({ kind: 'path', stroke: 0xffffff, strokeWidth: 2 });
  });

  it('writes the slanted lines of one stroke operator as one shape, whatever their number', async () => {
    const lines = Array.from({ length: 60 }, (_, index) => `${10 + index * 4} 10 m ${40 + index * 4} 150 l`).join(' ');
    const shapes = await shapesOf(`1 0 0 RG 0.16 w ${lines} S`);
    expect(shapes).toHaveLength(1);
    expect(segmentsOf(shapes[0])).toHaveLength(60);
  });

  it('leaves the horizontal and vertical lines to the rules and drops no other segment', async () => {
    const shapes = await shapesOf('1 0 0 RG 1 w 10 10 m 100 10 l 10 20 m 10 90 l 20 20 m 90 90 l S');
    expect(shapes).toHaveLength(1);
    expect(segmentsOf(shapes[0])).toEqual([[20, 180, 90, 110]]);
  });

  it('writes the lines into the slide as a stroked path with no fill', async () => {
    const pptx = (await convertFile(onePagePdf(`BT /F1 14 Tf 150 100 Td (Hatch) Tj ET ${HATCH}`, { resources: FONT }), 'pdf', 'pptx', {}, 'slanted.pdf')).buffer;
    const slide = await (await JSZip.loadAsync(pptx)).file('ppt/slides/slide1.xml')!.async('string');
    expect(slide.match(/<a:moveTo>/g)).toHaveLength(2);
    expect(slide).toContain('<a:noFill/><a:ln w="2032"><a:solidFill><a:srgbClr val="FF0000"/>');
  });
});
