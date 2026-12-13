import type { CodeText } from './pdf-numeric-glyph-names';
import { type StandardFont, timesAsciiWidths } from './standard-font-glyph-order';

/**
 * The text of a simple Type 1 font whose glyphs are named by their numbers in a TrueType font that the printer driver
 * converted (`G2`, `G54`, `G74`): the CG Times faces of Agfa and Monotype that Windows drivers of the 1990s wrote. The
 * number is the glyph's place in the original font, not a code of a character, so the numeric names of
 * pdf-numeric-glyph-names.ts (Poppler's reading, where the number is the character) read them as the wrong letter: "The
 * tables" is `6JG VCDNGU`. In these fonts glyph 2 is the space and the glyphs of U+0021 to U+007E follow it in order, so
 * the character of glyph n is U+0020 + (n - 2), which is the code plus 30 (govdocs1-001389.pdf: `G54 G74 G71` is "The").
 * Each code of a font of these faces is its glyph number: the /Differences names and the program's own encoding agree.
 *
 * No reference engine reads these names (pdf.js reads `G` and two hexadecimal digits as the character code, pdfminer.six
 * and PDFBox read none), and the order is the font's own, so the widths decide, as they do for the Arial and Times New Roman
 * fonts of standard-font-glyph-order.ts: the font is read this way only when the letters and digits that /Widths lists
 * have, at the character the order gives, the width the Times font of that style has (a CG Times face is metrically a Times
 * face, within 13% of a letter's width: 0.93 to 1.12 of Times across the 62 letters and digits of
 * govdocs1-001389.pdf), for nine in ten of at least ten of them. A font that is not what its name says reads as before.
 */

const CG_TIMES = /^CG\.Times(?<bold>\.Bold)?(?<italic>\.Italic)?\d*$/;
const SUBSET_TAG = /^[A-Z]{6}\+/;
const GLYPH_NUMBER = /^G(\d{1,3})$/;
const GLYPH_TO_CHARACTER = 30;
const FIRST_CODE = 2;
const LAST_CODE = 0x7e - GLYPH_TO_CHARACTER;
const FIRST_CHARACTER = 0x20;
const ALPHANUMERIC = /^[0-9A-Za-z]$/;
/** How far a letter's or digit's width may be from the Times width, as a share of the Times width. */
const WIDTH_TOLERANCE = 0.13;
const MIN_CHECKED = 10;
const MIN_MATCHING_SHARE = 0.9;
/** Advent 3B2 math-symbol Type 1 font (`AdvP4C4E74`, OMS/MTSY slots `C0` = minus, `C1` = periodcentered). */
const ADVP_MATH_SYMBOL_FONT = /^AdvP4C4E74$/;
const MAX_DIFFERENCES = 4096;
const SIMPLE_FONT_CODES = 0x100;
const ADVP_WIDTH_TOLERANCE = 15;
const ADVP_SLOT_MAP: ReadonlyMap<string, readonly [codePoint: number, expectedWidth: number]> = new Map([
  ['C0', [0x2212, 770]], // MINUS SIGN (OMS slot 0 / MTSY minus)
  ['C1', [0x00b7, 270]], // MIDDLE DOT (OMS slot 1 / MTSY periodcentered)
]);

/**
 * The AMS Symbols A fonts (`MSAM5` to `MSAM10`, one design per size) keep the encoding of `msam.enc`: slot 0x04 is `\blacksquare`, the
 * glyph `squaresolid`. The font's program says so in its own encoding (`dup 4 /squaresolid put` in the Type 1 file of
 * pdf-pypdf-geotopo.pdf, whose descriptor lists /CharSet (/angle/measuredangle/squaresolid)), amssymb.sty declares the symbol at that
 * slot (`\DeclareMathSymbol{\blacksquare}{\mathord}{AMSa}{"04}`), and the page draws the filled square that ends a proof. pdf.js reads the
 * built-in encoding but no glyph list has `squaresolid`, so the code reads as itself.
 */
const AMS_SYMBOL_FONT = /^MSAM\d{1,2}$/;
const AMS_BLACK_SQUARE_CODE = 0x04;
const BLACK_SQUARE = 0x25a0;
/**
 * The `PSOwstdutch` fonts (Bitstream Dutch 801 as the PostScript Open driver of an office suite wrote it, roman and `i` italic) name the
 * opening double quote `C0127`, the number of the glyph in the driver's table, and the closing one `quotedbl`. The two quotes are
 * the same width (444 in the italic and 468 in the roman of govdocs1-001299.pdf, where the page draws "reserve" between them: the
 * glyph at `C0127` is the opening quotation mark), so the name is read only for a code whose width is the width of the font's
 * `quotedbl`. The code of the quotedbl is read from the same /Differences array.
 */
const PSOWSTDUTCH_FONT = /^PSOwstdutchi?$/;
const OPENING_QUOTE_NAME = 'C0127';
const CLOSING_QUOTE_NAME = 'quotedbl';
const LEFT_DOUBLE_QUOTE = 0x201c;
const QUOTE_WIDTH_TOLERANCE = 0.5;

/** The slice of a simple font dictionary this reading needs. */
export interface GlyphNumberFont {
  baseFont: string | null;
  differences: ReadonlyArray<number | string | null> | null;
  firstChar: number | null;
  widths: ReadonlyArray<number | null> | null;
}

function timesStyleOf(baseFont: string | null): Extract<StandardFont, `Times-${string}`> | null {
  const style = baseFont === null ? null : CG_TIMES.exec(baseFont.replace(SUBSET_TAG, ''))?.groups;
  if (!style) return null;
  if (style.bold && style.italic) return 'Times-BoldItalic';
  if (style.bold) return 'Times-Bold';
  return style.italic ? 'Times-Italic' : 'Times-Roman';
}

/** Whether every glyph name of the /Differences is the number of its own code (`/G10` at code 10), and there is one. */
function namesAreCodes(differences: ReadonlyArray<number | string | null> | null): boolean {
  if (differences === null) return false;
  let code = 0;
  let names = 0;
  for (const item of differences) {
    if (typeof item === 'number') code = item;
    else if (typeof item === 'string' && Number(GLYPH_NUMBER.exec(item)?.[1]) === code) {
      names++;
      code++;
    } else return false;
  }
  return names > 0;
}

/** The codes `widths` lists (a width above 0) with the code point their glyph number gives. */
function listedCodes({ firstChar, widths }: GlyphNumberFont): Array<{ code: number; width: number }> {
  const listed: Array<{ code: number; width: number }> = [];
  widths?.forEach((width, index) => {
    const code = (firstChar ?? 0) + index;
    if (width !== null && width > 0 && code >= FIRST_CODE && code <= LAST_CODE) listed.push({ code, width });
  });
  return firstChar === null ? [] : listed;
}

/**
 * The characters of the codes of `font`, when it is a CG Times face whose glyph names are the numbers of its codes and
 * whose widths are those of the Times face of its style; none otherwise.
 */
export function glyphNumberTexts(font: GlyphNumberFont): CodeText[] {
  const style = timesStyleOf(font.baseFont);
  if (style === null || !namesAreCodes(font.differences)) return [];
  const times = timesAsciiWidths(style);
  const listed = listedCodes(font);
  let checked = 0;
  let matching = 0;
  for (const { code, width } of listed) {
    const codePoint = code + GLYPH_TO_CHARACTER;
    if (!ALPHANUMERIC.test(String.fromCodePoint(codePoint))) continue;
    const expected = times[codePoint - FIRST_CHARACTER];
    checked++;
    if (Math.abs(width - expected) <= WIDTH_TOLERANCE * expected) matching++;
  }
  if (checked < MIN_CHECKED || matching < checked * MIN_MATCHING_SHARE) return [];
  return listed.map(({ code }): CodeText => [code, code + GLYPH_TO_CHARACTER]);
}

/** Whether `baseFont` (subset tag or not) names the Advent 3B2 math-symbol Type 1 font `AdvP4C4E74`. */
export function isAdvpMathSymbolFont(baseFont: string | null): boolean {
  return baseFont !== null && ADVP_MATH_SYMBOL_FONT.test(baseFont.replace(SUBSET_TAG, ''));
}

/** The glyph name of each code (0 to 255) that the /Differences array gives, later entries winning; null when the array is longer than MAX_DIFFERENCES. */
function namesByCode(differences: ReadonlyArray<number | string | null> | null): Map<number, string> | null {
  if (differences === null || differences.length > MAX_DIFFERENCES) return null;
  const byCode = new Map<number, string>();
  let code = 0;
  for (const item of differences) {
    if (typeof item === 'number') {
      code = Number.isInteger(item) ? item : -1;
      continue;
    }
    const current = code;
    if (code >= 0) code++;
    if (typeof item === 'string' && current >= 0 && current < SIMPLE_FONT_CODES) byCode.set(current, item);
  }
  return byCode;
}

/** The width /Widths gives `code`, or null when it lists none (or one that is not a number above 0). */
function widthOfCode(font: GlyphNumberFont, code: number): number | null {
  const width = font.firstChar === null ? undefined : font.widths?.[code - font.firstChar];
  return typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : null;
}

/**
 * Width-verified `/ToUnicode` entries for the Advent 3B2 math-symbol Type 1 font `AdvP4C4E74`
 * (`C0` = minus U+2212 at ~770 em, `C1` = middle dot U+00B7 at ~270 em), skipping codes already
 * covered by the font's own `/ToUnicode` stream. Fails closed when any slot's width disagrees.
 */
export function advpMathSymbolTexts(font: GlyphNumberFont, covered?: (code: number) => boolean): CodeText[] {
  const byCode = isAdvpMathSymbolFont(font.baseFont) ? namesByCode(font.differences) : null;
  if (byCode === null || font.firstChar === null || font.widths === null) return [];
  const entries: CodeText[] = [];
  for (const current of [...byCode.keys()].sort((first, second) => first - second)) {
    const slot = ADVP_SLOT_MAP.get(byCode.get(current) as string);
    if (slot === undefined || covered?.(current) === true) continue;
    const width = font.widths[current - font.firstChar];
    if (typeof width !== 'number' || !Number.isFinite(width) || Math.abs(width - slot[1]) > ADVP_WIDTH_TOLERANCE) return [];
    entries.push([current, slot[0]]);
  }
  return entries;
}

/** Whether `baseFont` (subset tag or not) names an AMS Symbols A font. */
export function isAmsSymbolFont(baseFont: string | null): boolean {
  return baseFont !== null && AMS_SYMBOL_FONT.test(baseFont.replace(SUBSET_TAG, ''));
}

/**
 * The black square at slot 4 of an AMS Symbols A font whose /Widths lists a glyph there, unless the font's own `/ToUnicode` map covers
 * the code. The widths differ by design size (777.8 at size 10), so only that the slot has a glyph is checked.
 */
export function amsSymbolTexts(font: GlyphNumberFont, covered?: (code: number) => boolean): CodeText[] {
  if (!isAmsSymbolFont(font.baseFont) || font.firstChar === null || font.widths === null) return [];
  if (widthOfCode(font, AMS_BLACK_SQUARE_CODE) === null || covered?.(AMS_BLACK_SQUARE_CODE) === true) return [];
  return [[AMS_BLACK_SQUARE_CODE, BLACK_SQUARE]];
}

/** Whether `baseFont` (subset tag or not) names a `PSOwstdutch` font, roman or italic. */
export function isPsowstdutchFont(baseFont: string | null): boolean {
  return baseFont !== null && PSOWSTDUTCH_FONT.test(baseFont.replace(SUBSET_TAG, ''));
}

/**
 * The left double quotation mark at each code a `PSOwstdutch` font names `C0127`, when its width is the width the font gives its
 * `quotedbl`, unless the font's own `/ToUnicode` map covers the code. Fails closed without a quotedbl or on a width that differs.
 */
export function psowstdutchQuoteTexts(font: GlyphNumberFont, covered?: (code: number) => boolean): CodeText[] {
  const names = isPsowstdutchFont(font.baseFont) ? namesByCode(font.differences) : null;
  if (names === null) return [];
  const closing = [...names].find(([, name]) => name === CLOSING_QUOTE_NAME)?.[0];
  const closingWidth = closing === undefined ? null : widthOfCode(font, closing);
  if (closingWidth === null) return [];
  const entries: CodeText[] = [];
  for (const [code, name] of [...names].sort(([first], [second]) => first - second)) {
    const width = name === OPENING_QUOTE_NAME && covered?.(code) !== true ? widthOfCode(font, code) : null;
    if (width !== null && Math.abs(width - closingWidth) <= QUOTE_WIDTH_TOLERANCE) entries.push([code, LEFT_DOUBLE_QUOTE]);
  }
  return entries;
}

/** Whether the font is one whose slots are read by name and width in this module: `AdvP4C4E74`, an AMS Symbols A font or `PSOwstdutch`. */
export function isSlotFont(baseFont: string | null): boolean {
  return isAdvpMathSymbolFont(baseFont) || isAmsSymbolFont(baseFont) || isPsowstdutchFont(baseFont);
}

/** The entries of a font for which `isSlotFont` holds, skipping the codes the font's own `/ToUnicode` map `covered`. */
export function slotFontTexts(font: GlyphNumberFont, covered?: (code: number) => boolean): CodeText[] {
  if (isAdvpMathSymbolFont(font.baseFont)) return advpMathSymbolTexts(font, covered);
  if (isAmsSymbolFont(font.baseFont)) return amsSymbolTexts(font, covered);
  return psowstdutchQuoteTexts(font, covered);
}
