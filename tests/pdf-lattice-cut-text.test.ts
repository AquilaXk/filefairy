import { describe, expect, it } from 'vitest';
import { LayoutBudget } from '../src/lib/conversions/pdf-layout/limits';
import { detectLatticeTables } from '../src/lib/conversions/pdf-layout/tables';

/**
 * A page frame draws a box at the top whose sides stop at its bottom edge, and lines down the page's sides. The text below the box runs
 * under the box's sides, so a line of it must not be cut in two cells by a side that is not drawn there, and a line that starts outside
 * the grid is a line of the page's text and not of a cell.
 */

const fonts = [{ name: 'Helvetica', bold: false, italic: false, monospace: false, serif: false }];

function run(text: string, x: number, width: number, baseline: number) {
  return { text, x, baseline, width, size: 10, font: 0, rtl: false, angled: false, vertical: false };
}

/** A 300 x 120 frame; a box of 100 to 200 over the top 20 points whose sides and bottom are drawn; nothing else between the frame's sides. */
const rules = [
  { x0: 0, y0: 0, x1: 300, y1: 0, thickness: 1 },
  { x0: 100, y0: 20, x1: 200, y1: 20, thickness: 1 },
  { x0: 0, y0: 120, x1: 300, y1: 120, thickness: 1 },
  { x0: 0, y0: 0, x1: 0, y1: 120, thickness: 1 },
  { x0: 300, y0: 0, x1: 300, y1: 120, thickness: 1 },
  { x0: 100, y0: 0, x1: 100, y1: 20, thickness: 1 },
  { x0: 200, y0: 0, x1: 200, y1: 20, thickness: 1 },
];

const textOf = (cell: { paragraphs: { text: string }[] }): string => cell.paragraphs.map((paragraph) => paragraph.text).join(' ');

describe('a lattice whose inner side is drawn over a part of its height', () => {
  it('keeps the lines of the text below the box in one cell', () => {
    const items = [run('Box', 130, 20, 14), run('Alpha beta gamma', 10, 150, 50), run('delta epsilon zeta eta theta', 10, 250, 65)];
    const { tables } = detectLatticeTables(rules, items, fonts, new LayoutBudget(1), 1);
    expect(tables).toHaveLength(1);
    const cells = tables[0].rows.flat().filter((cell) => !cell.continuation && cell.paragraphs.length > 0);
    const body = cells.filter((cell) => textOf(cell).includes('Alpha') || textOf(cell).includes('delta'));
    expect(body).toHaveLength(1);
    expect(textOf(body[0])).toContain('Alpha');
    expect(textOf(body[0])).toContain('delta');
  });

  it('still makes columns of text that sits under header cells whose sides stop at the header', () => {
    const items = [run('Name', 20, 30, 14), run('Qty', 130, 20, 14), run('apples', 20, 40, 50), run('three', 130, 30, 50)];
    const { tables } = detectLatticeTables(rules, items, fonts, new LayoutBudget(1), 1);
    expect(tables).toHaveLength(1);
    const cells = tables[0].rows.flat();
    const apples = cells.find((cell) => textOf(cell).includes('apples'));
    const three = cells.find((cell) => textOf(cell).includes('three'));
    expect(textOf(apples!)).not.toContain('three');
    expect(textOf(three!)).not.toContain('apples');
  });
});

describe('a lattice that a line of text runs out of', () => {
  it('leaves the line outside the table, with its paragraph, when it starts well left of the grid', () => {
    const items = [run('Box', 130, 20, 14), run('Alpha beta gamma delta epsilon zeta', -60, 220, 50), run('inside the frame', 10, 80, 65)];
    const { tables, remaining } = detectLatticeTables(rules, items, fonts, new LayoutBudget(1), 1);
    expect(tables).toHaveLength(1);
    expect(remaining.map((item) => item.text)).toEqual(['Alpha beta gamma delta epsilon zeta']);
    expect(tables[0].rows.flat().some((cell) => textOf(cell).includes('inside the frame'))).toBe(true);
  });

  it('keeps a line that sticks out of the grid by a point or two', () => {
    const items = [run('Box', 130, 20, 14), run('wider than its cell', -2, 94, 50)];
    const { tables, remaining } = detectLatticeTables(rules, items, fonts, new LayoutBudget(1), 1);
    expect(remaining.map((item) => item.text)).toEqual([]);
    expect(tables[0].rows.flat().some((cell) => textOf(cell).includes('wider'))).toBe(true);
  });
});
