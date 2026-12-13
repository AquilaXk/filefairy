import { describe, expect, it } from 'vitest';
import { LayoutBudget } from '../src/lib/conversions/pdf-layout/limits';
import { detectLatticeTables } from '../src/lib/conversions/pdf-layout/tables';

/**
 * A map sheet is framed by lines: a big cell that holds the map, and cells for the title, the legend and the scale below it. The map is
 * the page's vector paths, and its labels lie anywhere on it, some on one baseline with a map's width between them. A cell cannot
 * hold them where they stand: the writer sets the lines of a cell one under the other, joins the labels of a baseline into one line
 * and grows the cell by the lines that wrap (`govdocs1-000152` sheets B.2 to B.9: a page more for most of them). The labels of such a
 * cell are the page's text, at the places the page drew them.
 */

const fonts = [{ name: 'Helvetica', bold: false, italic: false, monospace: false, serif: false }];

function run(text: string, x: number, baseline: number, width = 40, size = 6) {
  return { text, x, baseline, width, size, font: 0, rtl: false, angled: false, vertical: false };
}

/** A 500 x 600 frame with its map above the line at 450, and the title and the legend in two cells below it. */
const rules = [
  { x0: 0, y0: 0, x1: 500, y1: 0, thickness: 1 },
  { x0: 0, y0: 450, x1: 500, y1: 450, thickness: 1 },
  { x0: 0, y0: 600, x1: 500, y1: 600, thickness: 1 },
  { x0: 0, y0: 0, x1: 0, y1: 600, thickness: 1 },
  { x0: 500, y0: 0, x1: 500, y1: 600, thickness: 1 },
  { x0: 250, y0: 450, x1: 250, y1: 600, thickness: 1 },
];

/** Fourteen labels on a map: a name and a height, side by side on one baseline and one under the other, at places across the cell. */
const labels = Array.from({ length: 14 }, (_, index) => [run(`KMSC-0${index % 10}-0${index}`, 30 + ((index * 97) % 400), 40 + index * 28), run(`${20 + index}.5 ft`, 30 + ((index * 97) % 400), 48 + index * 28, 30)]).flat();
const title = [run('Hancock County, Mississippi', 20, 480, 150, 10), run('Coastal - Surge Only', 270, 480, 100, 10)];

/** Boxes of the paths a map is made of. */
const paths = (count: number, inside = { x0: 10, y0: 10, x1: 480, y1: 430 }) =>
  Array.from({ length: count }, (_, index) => {
    const x0 = inside.x0 + ((index * 53) % (inside.x1 - inside.x0 - 20));
    const y0 = inside.y0 + ((index * 37) % (inside.y1 - inside.y0 - 20));
    return { x0, y0, x1: x0 + 15, y1: y0 + 12 };
  });

const textOf = (cell: { paragraphs: { text: string }[] }): string => cell.paragraphs.map((paragraph) => paragraph.text).join(' ');

describe('a framed cell that holds a map', () => {
  it('leaves the labels with the text of the page and keeps the cells that hold the title and the legend', () => {
    const { tables, remaining } = detectLatticeTables(rules, [...labels, ...title], fonts, new LayoutBudget(1), 1, { figures: paths(150) });
    expect(tables).toHaveLength(1);
    expect(remaining.map((item) => item.text).sort()).toEqual(labels.map((item) => item.text).sort());
    const cells = tables[0].rows.flat().filter((cell) => !cell.continuation);
    expect(cells.some((cell) => textOf(cell).includes('KMSC'))).toBe(false);
    expect(cells.some((cell) => textOf(cell).includes('Hancock County'))).toBe(true);
    expect(cells.some((cell) => textOf(cell).includes('Surge Only'))).toBe(true);
  });

  it('keeps the labels in the cell when the page paints too few paths over it to be a map', () => {
    const { tables, remaining } = detectLatticeTables(rules, [...labels, ...title], fonts, new LayoutBudget(1), 1, { figures: paths(40) });
    expect(remaining).toEqual([]);
    expect(tables[0].rows.flat().some((cell) => textOf(cell).includes('KMSC-00'))).toBe(true);
  });

  it('keeps the text of a cell that the paths only lie behind, as a table of prose does', () => {
    const prose = Array.from({ length: 16 }, (_, index) => run('The clerks who copied the records each evening used a careful administration that left little to chance in the winter', 5, 30 + index * 26, 480, 12));
    const { tables, remaining } = detectLatticeTables(rules, [...prose, ...title], fonts, new LayoutBudget(1), 1, { figures: paths(150) });
    expect(remaining).toEqual([]);
    expect(tables[0].rows.flat().some((cell) => textOf(cell).includes('clerks'))).toBe(true);
  });

  it('keeps the labels where the paths are outside the cell', () => {
    const { remaining } = detectLatticeTables(rules, [...labels, ...title], fonts, new LayoutBudget(1), 1, { figures: paths(150, { x0: 10, y0: 460, x1: 240, y1: 590 }) });
    expect(remaining).toEqual([]);
  });

  it('excludes contiguous word-spaced runs crossing outside the lattice side bounds while keeping tight cell text and zero-width items safe', () => {
    const boxRules = [
      { x0: 200, y0: 100, x1: 420, y1: 100, thickness: 1 },
      { x0: 200, y0: 140, x1: 420, y1: 140, thickness: 1 },
      { x0: 200, y0: 180, x1: 420, y1: 180, thickness: 1 },
      { x0: 200, y0: 100, x1: 200, y1: 180, thickness: 1 },
      { x0: 310, y0: 100, x1: 310, y1: 180, thickness: 1 },
      { x0: 420, y0: 100, x1: 420, y1: 180, thickness: 1 },
    ];
    const items = [
      run('From the', 145, 125, 42, 10),
      run('LFA 2 Home', 190, 125, 58, 10),
      run('packet.', 251, 125, 34, 10),
      run('Right cell', 320, 125, 50, 10),
      run('Slightly wide', 199, 165, 65, 10),
      run('', 205, 165, 0, 10),
    ];
    const { tables, remaining } = detectLatticeTables(boxRules, items, fonts, new LayoutBudget(1), 1);
    expect(tables).toHaveLength(1);
    expect(remaining.map((entry) => entry.text)).toEqual(['From the', 'LFA 2 Home', 'packet.']);
    const cellTexts = tables[0].rows.flat().map((cell) => textOf(cell));
    expect(cellTexts.some((txt) => txt.includes('Slightly wide'))).toBe(true);
    expect(cellTexts.some((txt) => txt.includes('Right cell'))).toBe(true);
    expect(cellTexts.some((txt) => txt.includes('LFA 2 Home'))).toBe(false);
  });

  it('trims empty leading and trailing rows lacking outer vertical borders while keeping open-sided, enclosed, and row-spanned rows', () => {
    const trimmedRules = [
      { x0: 100, y0: 60, x1: 400, y1: 60, thickness: 1 },
      { x0: 100, y0: 100, x1: 400, y1: 100, thickness: 1 },
      { x0: 100, y0: 140, x1: 400, y1: 140, thickness: 1 },
      { x0: 100, y0: 180, x1: 400, y1: 180, thickness: 1 },
      { x0: 100, y0: 240, x1: 400, y1: 240, thickness: 1 },
      // Inner divider spans all four rows, but outer walls only enclose rows 1..2 (y=100..180).
      { x0: 250, y0: 60, x1: 250, y1: 240, thickness: 1 },
      { x0: 100, y0: 100, x1: 100, y1: 180, thickness: 1 },
      { x0: 400, y0: 100, x1: 400, y1: 180, thickness: 1 },
    ];
    const items = [
      run('Col A', 110, 125, 40, 10),
      run('Col B', 260, 125, 40, 10),
      run('Val 1', 110, 165, 40, 10),
      run('Val 2', 260, 165, 40, 10),
    ];
    const trimmed = detectLatticeTables(trimmedRules, items, fonts, new LayoutBudget(1), 1);
    expect(trimmed.tables).toHaveLength(1);
    expect(trimmed.tables[0].rows).toHaveLength(2);
    expect(trimmed.tables[0].box.y0).toBe(100);
    expect(trimmed.tables[0].box.y1).toBe(180);
    expect(trimmed.tables[0].rowEdges).toEqual([100, 140, 180]);

    // Open-sided table (outer vertical ticks cover < EDGE_COVERAGE of every row, so no row has an enclosed outer side) keeps all 4 rows.
    const openSidedRules = [
      ...trimmedRules.filter((rule) => rule.x0 === 250 || rule.y0 === rule.y1),
      { x0: 100, y0: 100, x1: 100, y1: 108, thickness: 1 },
      { x0: 400, y0: 100, x1: 400, y1: 108, thickness: 1 },
    ];
    const openSided = detectLatticeTables(openSidedRules, items, fonts, new LayoutBudget(1), 1);
    expect(openSided.tables).toHaveLength(1);
    expect(openSided.tables[0].rows).toHaveLength(4);
    expect(openSided.tables[0].box.y0).toBe(60);
    expect(openSided.tables[0].box.y1).toBe(240);

    // Enclosed trailing empty row (outer border spans y=180..240) stays intact.
    const enclosedTailRules = [
      ...trimmedRules,
      { x0: 100, y0: 180, x1: 100, y1: 240, thickness: 1 },
    ];
    const enclosedTail = detectLatticeTables(enclosedTailRules, items, fonts, new LayoutBudget(1), 1);
    expect(enclosedTail.tables).toHaveLength(1);
    expect(enclosedTail.tables[0].rows).toHaveLength(3);
    expect(enclosedTail.tables[0].box.y0).toBe(100);
    expect(enclosedTail.tables[0].box.y1).toBe(240);

    // Trailing row holding a rowSpan continuation from row above (no horizontal separator in col 0 at y=180) is not trimmed.
    const spannedTailRules = [
      { x0: 100, y0: 100, x1: 400, y1: 100, thickness: 1 },
      { x0: 100, y0: 140, x1: 400, y1: 140, thickness: 1 },
      { x0: 250, y0: 180, x1: 400, y1: 180, thickness: 1 },
      { x0: 100, y0: 240, x1: 400, y1: 240, thickness: 1 },
      { x0: 250, y0: 100, x1: 250, y1: 240, thickness: 1 },
      { x0: 100, y0: 100, x1: 100, y1: 180, thickness: 1 },
      { x0: 400, y0: 100, x1: 400, y1: 180, thickness: 1 },
    ];
    const spannedTail = detectLatticeTables(spannedTailRules, items, fonts, new LayoutBudget(1), 1);
    expect(spannedTail.tables).toHaveLength(1);
    expect(spannedTail.tables[0].rows).toHaveLength(3);
    expect(spannedTail.tables[0].box.y1).toBe(240);
  });
});
