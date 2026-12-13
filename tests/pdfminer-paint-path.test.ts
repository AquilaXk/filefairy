/* eslint-disable camelcase -- matches public API names of pdfminer-paint-path.ts */
import { describe, expect, it } from 'vitest';
import {
  apply_matrix_pt,
  get_bound,
  LTContainer,
  LTCurve,
  LTLine,
  LTRect,
  mult_matrix,
  PDFGraphicState,
  PDFLayoutAnalyzer,
  type Matrix,
  type PathSegment,
  type Point,
} from '../src/lib/conversions/pdfminer-paint-path';

function makeAnalyzer(ctm: Matrix = [1, 0, 0, 1, 0, 0]): PDFLayoutAnalyzer {
  const analyzer = new PDFLayoutAnalyzer();
  analyzer.set_ctm(ctm);
  analyzer.cur_item = new LTContainer([0, 0, 1000, 1000]);
  return analyzer;
}

function classify(path: PathSegment[], ctm: Matrix = [1, 0, 0, 1, 0, 0]): LTContainer {
  const analyzer = makeAnalyzer(ctm);
  analyzer.paint_path(new PDFGraphicState(), true, false, false, path);
  return analyzer.cur_item;
}

describe('PDFLayoutAnalyzer.paint_path', () => {
  it('ignores empty paths, paths not starting with moveto, and bare moveto/close subpaths', () => {
    expect(classify([]).length).toBe(0);
    expect(classify([['l', 5, 5]]).length).toBe(0);
    expect(classify([['m', 5, 5]]).length).toBe(0);
    expect(classify([['m', 5, 5], ['h']]).length).toBe(0);
  });

  it('classifies open and closed two-point segments as LTLine', () => {
    const open = classify([['m', 12, 24], ['l', 90, 24]]);
    expect(open.length).toBe(1);
    expect(open._objs[0]).toBeInstanceOf(LTLine);
    expect((open._objs[0] as LTLine).pts).toEqual([[12, 24], [90, 24]]);

    const closed = classify([['m', 12, 24], ['l', 12, 80], ['h']]);
    expect(closed.length).toBe(1);
    expect(closed._objs[0]).toBeInstanceOf(LTLine);
  });

  it('classifies closed axis-aligned four-sided loops (mlllh, mllll, and redundant mllllh) as LTRect', () => {
    const variants: PathSegment[][] = [
      [['m', 10, 20], ['l', 60, 20], ['l', 60, 70], ['l', 10, 70], ['h']],
      [['m', 10, 20], ['l', 60, 20], ['l', 60, 70], ['l', 10, 70], ['l', 10, 20]],
      [['m', 10, 20], ['l', 60, 20], ['l', 60, 70], ['l', 10, 70], ['l', 10, 20], ['h']],
      // Clockwise vertical-first traversal
      [['m', 10, 20], ['l', 10, 70], ['l', 60, 70], ['l', 60, 20], ['h']],
    ];
    for (const path of variants) {
      const items = classify(path)._objs;
      expect(items).toHaveLength(1);
      expect(items[0]).toBeInstanceOf(LTRect);
      expect(items[0].bbox).toEqual([10, 20, 60, 70]);
    }
  });

  it('classifies non-rectangular quadrilaterals, open 4-edge chains, pentagons, and curves as LTCurve', () => {
    // Crossing bowtie
    expect(classify([['m', 0, 0], ['l', 40, 40], ['l', 40, 0], ['l', 0, 40], ['h']])._objs[0]).toBeInstanceOf(LTCurve);
    expect(classify([['m', 0, 0], ['l', 40, 40], ['l', 40, 0], ['l', 0, 40], ['h']])._objs[0]).not.toBeInstanceOf(LTRect);

    // Slanted trapezoid
    expect(classify([['m', 0, 0], ['l', 40, 10], ['l', 40, 50], ['l', 0, 50], ['h']])._objs[0]).not.toBeInstanceOf(LTRect);

    // Unclosed 4-line chain (endpoint != start)
    expect(classify([['m', 0, 0], ['l', 40, 0], ['l', 40, 40], ['l', 0, 40], ['l', 5, 0]])._objs[0]).not.toBeInstanceOf(LTRect);

    // Pentagon
    expect(classify([['m', 0, 0], ['l', 20, 0], ['l', 30, 15], ['l', 10, 30], ['l', 0, 15], ['h']])._objs[0]).not.toBeInstanceOf(LTRect);

    // Cubic Bézier curve
    const bezier = classify([['m', 0, 0], ['c', 10, 30, 40, 30, 50, 0]])._objs[0] as LTCurve;
    expect(bezier).toBeInstanceOf(LTCurve);
    expect(bezier).not.toBeInstanceOf(LTLine);
    expect(bezier.original_path).toEqual([['m', [0, 0]], ['c', [10, 30], [40, 30], [50, 0]]]);
  });

  it('splits compound paths containing multiple moveto operators into separate primitives', () => {
    const compound: PathSegment[] = [
      ['m', 0, 0], ['l', 50, 0], ['l', 50, 20], ['l', 0, 20], ['h'],
      ['m', 10, 30], ['l', 80, 30],
      ['m', 100, 0], ['l', 120, 40], ['l', 100, 40], ['h'],
    ];
    const types = classify(compound)._objs.map((o) => o.constructor);
    expect(types).toEqual([LTRect, LTLine, LTCurve]);
  });

  it('applies CTM scale and translation to vertices and original_path operands', () => {
    const ctm: Matrix = [2, 0, 0, -2, 10, 200];
    const items = classify([['m', 5, 10], ['l', 25, 10]], ctm)._objs;
    expect(items[0]).toBeInstanceOf(LTLine);
    const line = items[0] as LTLine;
    expect(line.pts).toEqual([[20, 180], [60, 180]]);
    expect(line.original_path).toEqual([['m', [20, 180]], ['l', [60, 180]]]);
  });
});

describe('affine matrix and bounding-box helpers', () => {
  it('composes 2D affine matrices and applies them to points consistently', () => {
    const translate: Matrix = [1, 0, 0, 1, 15, -5];
    const scale: Matrix = [3, 0, 0, 2, 0, 0];
    const composed = mult_matrix(translate, scale);
    const pt: Point = [4, 7];
    expect(apply_matrix_pt(composed, pt)).toEqual(apply_matrix_pt(scale, apply_matrix_pt(translate, pt)));
  });

  it('computes the tight axis-aligned bounding box of a point set', () => {
    expect(get_bound([[12, -3], [-4, 8], [5, 2]])).toEqual([-4, -3, 12, 8]);
  });
});
