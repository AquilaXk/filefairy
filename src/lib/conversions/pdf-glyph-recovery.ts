import { glyphNameToText, isDingbatsFontName } from './pdf-glyph-names';
import { SPECIAL_PRIVATE_USE_SYMBOLS } from './pdf-glyph-list-pdfjs';
import { piGlyphNameToText } from './pdf-pi-glyph-names';
import { PdfTextGeometryError } from './pdf-text-types';
import { MIN_CHARACTER_NAMES, characterGlyphName } from './pdf-type3-tounicode';
import { isSymbolFontName, mapCorporatePuaSymbol, mapSymbolFontCharacter } from './symbol-font-map';

/**
 * Text for the glyphs pdfjs gives no Unicode value for. pdfjs reads a font's /ToUnicode map first and then the names of
 * its /Encoding; a glyph it cannot map comes out as the character code itself (a control code) or as a private-use
 * character, which is not text. Before such a glyph is left out, two more sources are read:
 *
 *  - the name the font's encoding gives the code (the base encoding and its /Differences), through the Adobe Glyph List
 *    rules of pdf-glyph-names.ts: pdfjs maps `fi`, but not the `s_s` and `e_t_t` that a layout program writes for the
 *    ligatures of a typeface;
 *  - for a Type 3 font that names its glyphs by the characters they draw (a bitmap font that dvips or Ghostscript wrote: `/.`,
 *    `/,`, `/(`, `/2`), the character the name is, which the glyph list does not know;
 *  - for the pi fonts of Adobe (MathematicalPi, Universal-Greek-with-Math-Pi), the catalogue names the glyph list lacks
 *    (`H11001`, `H9262`, pdf-pi-glyph-names.ts);
 *  - for the Symbol (including StandardSymL), Wingdings, Webdings, and OpenSymbol/StarSymbol families, the symbol-font
 *    tables of the office readers (symbol-font-map.ts, pdf-opensymbol-map.ts) for private-use U+F000 + code or U+E080..U+E0DD;
 *  - for the characters of the Adobe private-use area that stand for a symbol with a character of its own (the pieces of the
 *    big brackets and braces of Symbol and CMEX10, the serif and sans copyright, registered and trademark signs), the
 *    equivalents pdf.js maps them to (`SPECIAL_PRIVATE_USE_SYMBOLS`, pdf-glyph-list-pdfjs.ts).
 *
 * A glyph neither source maps has no text: it is left out and counted, never replaced by a guess. A caller that has to keep
 * every glyph in its place (the DXF writer replaces each glyph picture of a bitmap font with text) asks for a mark instead.
 *
 * Code 0 of a simple TrueType or Type 1 font that is not symbolic, where the encoding names no glyph, is the .notdef
 * glyph: no standard encoding names a glyph at 0, so the code selects glyph 0 (pdf.js `src/core/fonts.js`, PR 21487 for
 * issue 17333, where a symbol font draws a checkbox there). That glyph has no character in any reader (Poppler prints
 * nothing, pdf.js the code, MuPDF U+FFFD), so it is left out without being counted: it is no text the reader failed to map.
 * A symbolic font's built-in encoding, and the other codes, may draw any glyph, so they stay counted.
 */

/** Text with at least one character no reader can show: control codes other than white space, U+FFFD, private-use characters. */
// eslint-disable-next-line no-control-regex
const UNMAPPED_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFD\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u;
const PRIVATE_USE_BMP_START = 0xe000;
/** `Asmall` to `Zsmall` of the Adobe Glyph List: U+F700 plus the code of the lowercase letter whose key draws the small capital. */
const SMALL_CAPITAL_FIRST = 0xf761;
const SMALL_CAPITAL_LAST = 0xf77a;
const SMALL_CAPITAL_BASE = 0xf700;
const PRIVATE_USE_BMP_END = 0xf8ff;
/** A control code that is the character code of a glyph of a simple font. */
const SINGLE_BYTE_CODES = 0x100;
const SUBSET_TAG = /^[A-Z]{6}\+/;
const NOTDEF_CODE = 0;
const NOTDEF_NAME = '.notdef';
const TYPE3_FONT = 'Type3';

/** The slice of a pdfjs font object (read with `fontExtraProperties`) that names the glyphs of a simple font. */
export interface RecoverableFont {
  name?: string;
  /** A Type 0 font: its codes are CIDs, which have no glyph names in the font dictionary. */
  composite?: boolean;
  /** `/Differences` of the font's encoding: the glyph name at a character code. */
  differences?: ArrayLike<string | null | undefined>;
  /** The names of the base encoding (or the font's built-in encoding) at a character code. */
  defaultEncoding?: ArrayLike<string | null | undefined>;
  /** The font descriptor's Symbolic flag as pdfjs reads it: the codes select glyphs by the font's built-in encoding. */
  isSymbolicFont?: boolean;
  /** The font type pdfjs gives (`TrueType`, `Type1`, `Type3`, ...). */
  type?: string;
}

export interface RecoveredText {
  text: string;
  /** Characters that had no text and were left out, or written as the mark. */
  unmapped: number;
}

/** Whether the text holds a character that stands for a glyph without a Unicode value. */
export function hasUnmappedGlyphs(text: string): boolean {
  return UNMAPPED_CHARACTER.test(text);
}

function isPrivateUse(codePoint: number): boolean {
  return codePoint >= PRIVATE_USE_BMP_START && codePoint <= PRIVATE_USE_BMP_END;
}

/**
 * The character pdf.js gives a private-use character of the Adobe set in its place, or undefined when it has none; and the lowercase
 * letter of a small capital `Asmall` to `Zsmall`, which no engine maps (pdf.js and Poppler print the private-use character).
 */
function specialPrivateUse(codePoint: number): string | undefined {
  if (codePoint >= SMALL_CAPITAL_FIRST && codePoint <= SMALL_CAPITAL_LAST) return String.fromCharCode(codePoint - SMALL_CAPITAL_BASE);
  const corporate = mapCorporatePuaSymbol(codePoint);
  if (corporate !== undefined) return corporate;
  const equivalent = SPECIAL_PRIVATE_USE_SYMBOLS[codePoint];
  return equivalent === undefined ? undefined : String.fromCodePoint(equivalent);
}

/** The text with each character of the Adobe private-use area that has an equivalent replaced by it. */
function withSpecialPrivateUse(text: string): string {
  let replaced = '';
  for (const character of text) replaced += specialPrivateUse(character.codePointAt(0) as number) ?? character;
  return replaced;
}

function fontNameOf(font: RecoverableFont | null): string {
  return typeof font?.name === 'string' ? font.name.replace(SUBSET_TAG, '') : '';
}

/** The text of a code of a simple font, per font: a font has at most 256 codes, so its names are read at most 256 times. */
const namedGlyphTexts = new WeakMap<RecoverableFont, Map<number, string | null>>();

function glyphNameAt(code: number, font: RecoverableFont): string | null {
  const name = font.differences?.[code] || font.defaultEncoding?.[code];
  return typeof name === 'string' && name !== '' ? name : null;
}

/** Whether the code selects the .notdef glyph: code 0 of a nonsymbolic TrueType or Type 1 font with no glyph name there. */
function isNotdefCode(code: number, font: RecoverableFont): boolean {
  if (code !== NOTDEF_CODE || font.isSymbolicFont === true || font.type === TYPE3_FONT) return false;
  const name = glyphNameAt(code, font);
  return name === null || name === NOTDEF_NAME;
}

const characterNamedFonts = new WeakMap<RecoverableFont, boolean>();

/** Whether the glyphs of a Type 3 font are named by the characters they draw: at least MIN_CHARACTER_NAMES of its codes have a one-character name. */
export function isNamedByCharacters(font: RecoverableFont): boolean {
  let named = characterNamedFonts.get(font);
  if (named === undefined) {
    const names = new Set<string>();
    const differences = font.differences ?? [];
    for (let code = 0; code < differences.length; code++) {
      const name = differences[code];
      if (typeof name === 'string' && characterGlyphName(name) !== null) names.add(name);
    }
    named = font.type === TYPE3_FONT && names.size >= MIN_CHARACTER_NAMES;
    characterNamedFonts.set(font, named);
  }
  return named;
}

function readNamedGlyph(code: number, font: RecoverableFont): string | null {
  if (isNotdefCode(code, font)) return '';
  const name = glyphNameAt(code, font);
  if (name === null) return null;
  const listed =
    glyphNameToText(name, { dingbats: isDingbatsFontName(fontNameOf(font)) }) ??
    piGlyphNameToText(name, fontNameOf(font)) ??
    (isNamedByCharacters(font) ? characterGlyphName(name) : null);
  const text = listed === null ? null : withSpecialPrivateUse(listed);
  return text !== null && !hasUnmappedGlyphs(text) ? text : null;
}

/** The text of a glyph that is the character code of a glyph of a simple font, read from the names of its encoding. */
function textOfNamedGlyph(code: number, font: RecoverableFont): string | null {
  if (font.composite === true) return null;
  let texts = namedGlyphTexts.get(font);
  if (texts === undefined) {
    texts = new Map();
    namedGlyphTexts.set(font, texts);
  }
  if (!texts.has(code)) texts.set(code, readNamedGlyph(code, font));
  return texts.get(code) ?? null;
}

function recoverGlyph(character: string, font: RecoverableFont | null): string | null {
  if (font === null) return null;
  const codePoint = character.codePointAt(0) as number;
  if (isPrivateUse(codePoint)) {
    const mapped = isSymbolFontName(fontNameOf(font)) ? mapSymbolFontCharacter(fontNameOf(font), codePoint) : undefined;
    return mapped ?? specialPrivateUse(codePoint) ?? null;
  }
  return codePoint < SINGLE_BYTE_CODES ? textOfNamedGlyph(codePoint, font) : null;
}

/**
 * `text` with the glyphs that have a name in the font's encoding read, and the others left out (or written as `unmappedMark`)
 * and counted.
 *
 * @param maxChars the most characters the result may hold; a ligature name can make a glyph several characters long.
 * @throws PdfTextGeometryError (400) when the result grows past `maxChars`.
 */
export function recoverUnmappedGlyphs(text: string, font: RecoverableFont | null, maxChars = Number.POSITIVE_INFINITY, unmappedMark = ''): RecoveredText {
  let recovered = '';
  let unmapped = 0;
  for (const character of text) {
    if (!UNMAPPED_CHARACTER.test(character)) {
      recovered += character;
    } else {
      const mapped = recoverGlyph(character, font);
      if (mapped === null) unmapped++;
      recovered += mapped ?? unmappedMark;
    }
    if (recovered.length > maxChars) {
      throw new PdfTextGeometryError(`The text read from glyph names has more than ${maxChars} characters.`);
    }
  }
  return { text: recovered, unmapped };
}
