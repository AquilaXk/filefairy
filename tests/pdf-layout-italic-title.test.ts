import { describe, expect, it } from 'vitest';
import { paragraphsOfFlow } from '../src/lib/conversions/pdf-layout/paragraphs';
import type { LayoutLine } from '../src/lib/conversions/pdf-layout/types';

/**
 * A line that names a title in italics among regular text is italic when the title is the longer part. The paragraph builder starts a
 * paragraph where the style of a line changes, so the last line of a paragraph of `govdocs1-003702` page 13 ("NSF/ASA booklet <i>Your
 * Stay at United States Antarctic Program Stations</i>, pp. 29-40.") was a paragraph of its own, stood at its place as a frame, and
 * printed over the paragraph that followed.
 */

describe('the last line of a paragraph that holds an italic title', () => {
  const run = (text: string, italic: boolean) => ({ text, bold: false, italic, monospace: false });
  /** A full-width line of 10 point type that starts at the left edge; `runs` are its pieces, and it is italic when they are mostly so. */
  function fullLine(runs: ReturnType<typeof run>[], baseline: number): LayoutLine {
    const text = runs.map((piece) => piece.text).join('');
    const italicChars = runs.filter((piece) => piece.italic).reduce((sum, piece) => sum + piece.text.length, 0);
    return { runs, text, box: { x0: 38, x1: 376, y0: baseline - 8, y1: baseline + 2 }, baseline, size: 10, bold: false, italic: italicChars * 2 > text.length, monospace: false, rtl: false, fontKey: 'Body', vertical: false };
  }
  const regular = (baseline: number): LayoutLine => fullLine([run('The safety of each individual and the existence of the community as a whole depends on strict adherence to the rules', false)], baseline);

  it('stays in its paragraph, though the title makes most of its letters italic', () => {
    const mixed = fullLine([run('NSF/ASA booklet ', false), run('Your Stay at United States Antarctic Program Stations', true), run(', pp. 29-40.', false)], 360);
    expect(paragraphsOfFlow([regular(324), regular(336), regular(348), mixed], 1, 1, false)).toHaveLength(1);
  });

  it('still starts a paragraph of its own when the whole line is italic', () => {
    const quote = fullLine([run('Your Stay at United States Antarctic Program Stations, pp. 29-40, and what they say of it', true)], 360);
    expect(paragraphsOfFlow([regular(324), regular(336), regular(348), quote], 1, 1, false)).toHaveLength(2);
  });

  it('starts a paragraph where the line before it stops short of the width, as the lines of an equation do', () => {
    const mixed = fullLine([run('NSF/ASA booklet ', false), run('Your Stay at United States Antarctic Program Stations', true), run(', pp. 29-40.', false)], 360);
    const short: LayoutLine = { ...regular(348), box: { x0: 38, x1: 200, y0: 340, y1: 350 } };
    expect(paragraphsOfFlow([regular(324), regular(336), short, mixed], 1, 1, false)).toHaveLength(2);
  });
});
