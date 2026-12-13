import { describe, expect, it } from 'vitest';
import { visibleRules } from '../src/lib/conversions/pdf-layout/hidden-rules';
import type { PdfContentRule, PdfContentShape } from '../src/lib/conversions/pdf-text-types';

/** A ruling line that a later opaque filled rectangle paints over is not a line of the page, and a grid made of it cuts the text it never cut. */

const vertical = (x: number, y0: number, y1: number, z?: number): PdfContentRule => ({ x0: x, y0, x1: x, y1, thickness: 0.5, ...(z === undefined ? {} : { z }) });
const rect = (x0: number, y0: number, x1: number, y1: number, z: number, extra: Partial<PdfContentShape> = {}): PdfContentShape => ({ kind: 'rect', x0, y0, x1, y1, fill: 0xffffff, z, ...extra });

describe('the ruling lines a page shows', () => {
  it('cuts out the stretch a later opaque rectangle covers and keeps the rest', () => {
    const shown = visibleRules([vertical(50, 0, 100, 1)], [rect(20, 20, 80, 70, 2)]);
    expect(shown.map((rule) => [rule.y0, rule.y1])).toEqual([
      [0, 20],
      [70, 100],
    ]);
  });

  it('keeps a line painted after the rectangle, one beside it and one outside its width', () => {
    expect(visibleRules([vertical(50, 0, 100, 3)], [rect(20, 20, 80, 70, 2)])).toHaveLength(1);
    expect(visibleRules([vertical(90, 0, 100, 1)], [rect(20, 20, 80, 70, 2)])).toHaveLength(1);
    expect(visibleRules([vertical(50, 0, 100, 1)], [rect(20, 20, 80, 70, 2)])[0]).toMatchObject({ y0: 0, y1: 20 });
  });

  it('keeps the lines when the cover is not opaque, is a gradient, or the paint order is unknown', () => {
    const line = vertical(50, 0, 100, 1);
    expect(visibleRules([line], [rect(20, 20, 80, 70, 2, { alpha: 0.5 })])).toEqual([line]);
    expect(visibleRules([line], [rect(20, 20, 80, 70, 2, { gradient: { type: 'axial', stops: [], x0: 0, y0: 0, x1: 1, y1: 1 } as never })])).toEqual([line]);
    expect(visibleRules([vertical(50, 0, 100)], [rect(20, 20, 80, 70, 2)])).toHaveLength(1);
    expect(visibleRules([line], undefined)).toEqual([line]);
  });

  it('covers a horizontal line the same way', () => {
    const shown = visibleRules([{ x0: 0, y0: 50, x1: 100, y1: 50, thickness: 0.5, z: 1 }], [rect(30, 40, 60, 60, 2)]);
    expect(shown.map((rule) => [rule.x0, rule.x1])).toEqual([
      [0, 30],
      [60, 100],
    ]);
  });
});
