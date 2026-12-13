import { ADOBE_PI_GLYPH_LIST_LINES } from './pdf-adobe-pi-glyph-list';

/**
 * The text of a glyph of Adobe's pi fonts, which the Adobe Glyph List lacks: MathematicalPi-One to -Six and the Universal
 * families (`Universal-GreekwithMathPi`, `Universal-NewswithCommPi`) number their glyphs in a catalogue (`H11001` is the plus
 * sign, `H9262` the Greek letter mu, `H20849` and `H20850` the parentheses of a formula). The table is the one in
 * pdf-adobe-pi-glyph-list.ts; this file reads it and applies the two changes made after checking its values against the
 * pages of the corpus:
 *
 *  - the table gives the Greek letters as the bold letters of the Mathematical Alphanumeric Symbols block (U+1D6C2 to
 *    U+1D6FF and the capitals before them), which the glyphs of these fonts are drawn as but which no reader of a text wants:
 *    each is written as the Greek letter of its compatibility decomposition (U+1D6CD becomes U+03BC, "1 `H9262`m" is "1 μm");
 *  - `H11002` is the figure dash U+2012 in the table, and the glyph is the minus sign of a formula ("0.04 m s `H11002` 1" is
 *    "m s−1"), so it is U+2212;
 *  - `H11270` is U+2AA1 (double nested less-than) in the table, and the glyph is the relation "much less than" ("when
 *    η `H11270` 1", govdocs1-002707.pdf), whose character is U+226A.
 *
 * A name whose value is a combining mark alone (`H33527`, the double overline) is left out: the glyph is an accent drawn over
 * another one, and a mark that follows the wrong letter in the text is worse than a glyph counted as missing.
 *
 * A name is read only in a font of these families. The catalogue numbers are Adobe's own, and a font of another maker may use
 * a name of this shape for any glyph.
 */

/** The fonts whose glyphs the catalogue names: the MathematicalPi, Universal, and EuropeanPi families. */
const PI_FONT = /^(?:MathematicalPi|Universal-|EuropeanPi-)/;
const SUBSET_TAG = /^[A-Z]{6}\+/;
const BOLD_GREEK_FIRST = 0x1d6a8;
const MATHEMATICAL_GREEK_LAST = 0x1d7cb;
const MINUS_SIGN = '−';
const FIGURE_DASH = '‒';
const MINUS_NAME = 'H11002';
const MUCH_LESS_NAME = 'H11270';
const MUCH_LESS_THAN = '\u226a';
const DOUBLE_NESTED_LESS_THAN = '\u2aa1';
/** `H33527` is listed as combining double overline (U+033F) in `MathematicalPi.dat`, but renders as `=` across all 15 equations of `govdocs1-002737.pdf`. */
const EQUALS_NAME = 'H33527';
const DOUBLE_OVERLINE = '\u033f';
const EQUALS_SIGN = '=';

/**
 * Catalogue names absent from the 503-line `MathematicalPi.dat` copy, each verified against rendered pages of the
 * public-domain corpus (`govdocs1-000839.pdf`, `govdocs1-002707.pdf`, `govdocs1-002737.pdf`, `govdocs1-003424.pdf`,
 * `govdocs1-004161.pdf`, and `pdf-pdfjs-issue6127.pdf`).
 */
const PI_CATALOGUE_SUPPLEMENTS: ReadonlyArray<readonly [name: string, text: string]> = [
  ['H11341', '|'],      // MathematicalPi-One: absolute-value bar `|τ_y|` (govdocs1-004161.pdf p9)
  ['H11509', '\u2202'], // Universal-GreekwithMathPi: partial differential `∂` (govdocs1-002707.pdf p2)
  ['H14067', '\u2016'], // Universal-NewswithCommPi: double vertical line `‖Δy_i‖` (govdocs1-003424.pdf p11)
  ['H17015', '\u00a9'], // Universal-NewswithCommPi: copyright sign `© 2005` (govdocs1-003424.pdf p1)
  ['H17039', '\u25a0'], // MathematicalPi-Six: filled square `■` (govdocs1-002737.pdf p1)
  ['H18528', '\u22c5'], // Universal-NewswithCommPi: dot operator `E(ξ) ⋅ E(ξ)` (govdocs1-000839.pdf p4)
  ['H20848', '\u222b'], // Universal-GreekwithMathPi: integral `∫` (govdocs1-000839.pdf p4)
  ['H20870', '|'],      // MathematicalPi-Three: vertical bar `|D_Pi - D_Pj|` (govdocs1-003424.pdf p3)
  ['H20879', '|'],      // MathematicalPi-Three: vertical bar `|...|` (govdocs1-000839.pdf p6)
  ['L50776', '\u25b6'], // EuropeanPi-Three: black right-pointing triangle `▶` (pdf-pdfjs-issue6127.pdf p1-2)
];

const COMBINING_MARK = /^\p{M}/u;

let texts: Map<string, string> | undefined;

/** The character the table gives a name, as this reader writes it. */
function adaptedText(name: string, codePoints: number[]): string {
  const text = String.fromCodePoint(...codePoints);
  if (name === MINUS_NAME && text === FIGURE_DASH) return MINUS_SIGN;
  if (name === MUCH_LESS_NAME && text === DOUBLE_NESTED_LESS_THAN) return MUCH_LESS_THAN;
  if (name === EQUALS_NAME && text === DOUBLE_OVERLINE) return EQUALS_SIGN;
  const only = codePoints.length === 1 ? codePoints[0] : 0;
  return only >= BOLD_GREEK_FIRST && only <= MATHEMATICAL_GREEK_LAST ? text.normalize('NFKC') : text;
}

function table(): Map<string, string> {
  if (texts === undefined) {
    texts = new Map();
    for (const line of ADOBE_PI_GLYPH_LIST_LINES) {
      const [name, values] = line.split(';');
      const text = adaptedText(name, values.split(' ').map((hex) => Number.parseInt(hex, 16)));
      if (!COMBINING_MARK.test(text)) texts.set(name, text);
    }
    for (const [name, text] of PI_CATALOGUE_SUPPLEMENTS) {
      if (!texts.has(name)) texts.set(name, text);
    }
  }
  return texts;
}

/** Whether the font (a BaseFont name, subset tag or not) is one whose glyphs the catalogue names. */
export function isAdobePiFontName(fontName: string): boolean {
  return PI_FONT.test(fontName.replace(SUBSET_TAG, ''));
}

/** The text of the catalogue name `name` (`H9262`) in a font of the pi families; null for another name or font. */
export function piGlyphNameToText(name: string, fontName: string): string | null {
  return isAdobePiFontName(fontName) ? (table().get(name) ?? null) : null;
}
