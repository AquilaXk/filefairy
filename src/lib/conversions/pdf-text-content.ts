import { BLACK, GlyphColours, ItemColours, parseColour, type Rgb } from './pdf-content-colours';
import { extentOf, isLightColour, markFillBehindLightText, ShapeCollector, type Paint, type Subpath } from './pdf-content-shapes';
import { hasUnmappedGlyphs, isNamedByCharacters, recoverUnmappedGlyphs, type RecoverableFont } from './pdf-glyph-recovery';
import { mapOpenSymbolAccent } from './pdf-opensymbol-map';
import { isSequentialBitmapType3Differences } from './pdf-type3-tounicode';
import { MAX_STENCIL_PLACEMENTS, type PaintBox } from './pdf-stencil-tiles';
import { ImageExtractor, type ImageSource } from './pdf-text-images';
import {
  attachDropShadows,
  resolveTilingPattern,
  tilingPatternOperand,
  type ResolvedTilingPattern,
  type SoftMaskShadowCandidate,
  type TilingPatternRef,
} from './pdf-text-pattern';
import {
  boxDisjointFromClip,
  boxFromList,
  clipBoxOfSubpaths,
  clipRule,
  intersectClip,
  isEmptyClip,
  matrixFromList,
  resolveShadingGradient,
  shadingViewportBox,
  subpathHullBox,
  transformBBoxToClip,
  type ClipBox,
  type RectBox,
  type ShadingRef,
} from './pdf-text-shading';
import {
  PDF_CONTENT_MAX_FONTS,
  PDF_CONTENT_MAX_IMAGES_PER_PAGE,
  PDF_CONTENT_MAX_OPERATORS_PER_PAGE,
  PDF_CONTENT_MAX_RULES_PER_PAGE,
  PDF_CONTENT_MAX_SHAPES_PER_PAGE,
  PDF_CONTENT_MAX_STATE_DEPTH,
  PDF_TEXT_MAX_ITEM_CHARS,
  PDF_TEXT_MAX_CHARS_PER_PAGE,
  PDF_TEXT_MAX_ITEMS_PER_PAGE,
  PdfTextGeometryError,
  type PdfContentFont,
  type PdfContentImage,
  type PdfContentItem,
  type PdfContentRule,
  type PdfContentShape,
  type PdfContentTurn,
  type PdfPageContent,
  visibleGlyphsOf,
} from './pdf-text-types';

/**
 * Positioned text, ruling lines and images of one PDF page, read with pdfjs inside the text worker thread
 * (ISO 32000-2 sections 9.4 and 9.10 define the text model the items follow).
 *
 * Text comes from `getTextContent()`, so fonts' ToUnicode maps, ligatures and /ActualText are pdfjs's: every run
 * is already Unicode, and right-to-left runs are already in logical order. Everything is converted with the page
 * viewport (scale 1), which applies /Rotate and flips y, so coordinates are the page as displayed.
 *
 * Rules and images come from the page's operator list under a current-transformation-matrix walk. They only serve
 * the layout (tables, figures), so a page whose operator list is too large keeps its text and loses them, flagged.
 */

/** pdfjs encodes path data as a flat number array with these opcodes (pdfjs `DrawOPS`). */
const PATH_MOVE_TO = 0;
const PATH_LINE_TO = 1;
const PATH_CURVE_TO = 2;
const PATH_QUADRATIC_TO = 3;
const PATH_CLOSE = 4;
const CURVE_OPERANDS = 6;
const QUADRATIC_OPERANDS = 4;
const POINT_OPERANDS = 2;

/** A baseline this many radians off the horizontal still counts as horizontal (about 1.7 degrees). */
const HORIZONTAL_TOLERANCE_RAD = 0.03;
/** A baseline this many radians off the vertical still counts as a quarter turn (the same tolerance as the horizontal one). */
const QUARTER_TURN_TOLERANCE_RAD = HORIZONTAL_TOLERANCE_RAD;
/** A run turned a quarter has at least this many glyphs: a page that draws a turned word glyph by glyph (an axis spelled in letters) has a run for each, which stay as they were drawn, apart. */
const MIN_TURNED_GLYPHS = 2;
/** Ruling lines: at most this thick, at least this long, and straight to within this many points. */
const RULE_MAX_THICKNESS = 3;
const RULE_MIN_LENGTH = 4;
const AXIS_TOLERANCE = 0.5;
const TRANSFORM_VALUES = 6;
const MATRIX_IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** Stroked lines of this width or less count as hairlines, drawn at one device pixel by viewers. */
const HAIRLINE_FLOOR = 0.25;
/** pdfjs `getTilingPatternIR` `args[7]` (`PaintType`): `1` = coloured pattern (ignores `args[1]`), `2` = uncoloured pattern painted with `args[1]`. */
const TILING_PAINT_UNCOLORED = 2;
/** Private-use code points the Symbol and Wingdings families give bullets, mapped to what they draw. */
const SYMBOL_BULLETS: ReadonlyMap<number, string> = new Map([
  [0xf0b7, '•'],
  [0xf0a7, '▪'],
  [0xf076, '❖'],
  [0xf0d8, '➢'],
  [0xf0fc, '✓'],
  [0xf0a8, '□'],
  [0xf06e, '■'],
  [0xf09f, '•'],
  [0xf8f4, '\u23aa'],
]);

type Matrix = [number, number, number, number, number, number];

interface Viewport {
  width: number;
  height: number;
  convertToViewportPoint(x: number, y: number): [number, number];
}

interface TextItemLike {
  str: string;
  dir: string;
  transform: number[];
  width: number;
  height: number;
  fontName: string;
  /** Set on the items the annotation walk adds (pdf-annotation-text.ts). */
  annotation?: true;
}

interface PageStyle {
  fontFamily?: string;
  vertical?: boolean;
}

interface PageTextContent {
  items: unknown[];
  styles: Record<string, PageStyle>;
}

export interface OperatorListLike {
  fnArray: number[];
  argsArray: unknown[][];
}

/** The slice of a pdfjs page this module reads. */
export interface ContentPage {
  getViewport(options: { scale: number }): Viewport;
  getOperatorList(): Promise<OperatorListLike>;
  commonObjs: { has(id: string): boolean; get(id: string, callback?: (data: unknown) => void): unknown };
  objs: { has(id: string): boolean; get(id: string, callback?: (data: unknown) => void): unknown };
}

/** Per-document table of fonts; items refer to entries by index. */
export class FontTable {
  readonly fonts: PdfContentFont[] = [];
  private readonly byName = new Map<string, number>();

  /** Index for a pdfjs font id, adding it on first sight; -1 once the table is full. */
  indexOf(fontId: string, make: () => PdfContentFont): number {
    const known = this.byName.get(fontId);
    if (known !== undefined) return known;
    if (this.fonts.length >= PDF_CONTENT_MAX_FONTS) return -1;
    const index = this.fonts.length;
    this.fonts.push(make());
    this.byName.set(fontId, index);
    return index;
  }
}

function isTextItem(candidate: unknown): candidate is TextItemLike {
  const item = candidate as Partial<TextItemLike> | null;
  return (
    typeof item === 'object' &&
    item !== null &&
    typeof item.str === 'string' &&
    Array.isArray(item.transform) &&
    item.transform.length === TRANSFORM_VALUES &&
    item.transform.every((value) => Number.isFinite(value)) &&
    typeof item.width === 'number' &&
    Number.isFinite(item.width)
  );
}

const RTL_LETTER = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
/** Leading optional whitespace followed by a Unicode base letter and any existing combining marks. */
const LEADING_BASE_LETTER = /^(\s*\p{L}\p{M}*)/u;
/** Geometric tolerances (multiples of font size) for attaching a standalone OpenSymbol over-accent to its base letter. */
const ACCENT_BASELINE_TOLERANCE = 0.5;
const ACCENT_X_TOLERANCE = 0.6;
const ACCENT_CENTER_PAD = 0.35;
const ACCENT_MIN_BASE_WIDTH = 0.6;
const ACCENT_NEIGHBOR_OFFSETS: readonly number[] = [0, 1, -1, -2];
/** Most positioned accents that may attach to a single text item (prevents hostile combining-mark stacking). */
const MAX_ACCENTS_PER_ITEM = 4;

interface PendingOpenSymbolAccent {
  mark: string;
  x: number;
  baseline: number;
  width: number;
  size: number;
  itemIndex: number;
  annotation: boolean;
}

/** Maps the private-use bullets of the Symbol and Wingdings families to the characters they draw. */
export function normalizeSymbolBullets(text: string): string {
  let result = text;
  for (const [code, replacement] of SYMBOL_BULLETS) {
    const symbol = String.fromCodePoint(code);
    if (result.includes(symbol)) result = result.split(symbol).join(replacement);
  }
  return result;
}

const BOLD_NAME = /bold|black|heavy|demi|extrabd|semibd|\bbd\b|-bd/i;
const ITALIC_NAME = /italic|oblique|-it\b|\bital\b/i;
const MONO_NAME = /mono|courier|consolas|typewriter|menlo/i;
const SUBSET_TAG = /^[A-Z]{6}\+/;
const TYPE3_FONT = 'Type3';

function describeFont(page: ContentPage, fontId: string, style: PageStyle | undefined): PdfContentFont {
  let name = '';
  if (page.commonObjs.has(fontId)) {
    const font = page.commonObjs.get(fontId) as { name?: unknown } | null;
    if (typeof font?.name === 'string') name = font.name.replace(SUBSET_TAG, '');
  }
  const family = style?.fontFamily ?? '';
  return {
    name,
    bold: BOLD_NAME.test(name),
    italic: ITALIC_NAME.test(name),
    monospace: family === 'monospace' || MONO_NAME.test(name),
    serif: family === 'serif',
  };
}

function pageCharactersError(pageNumber: number): PdfTextGeometryError {
  return new PdfTextGeometryError(`PDF page ${pageNumber} has more than ${PDF_TEXT_MAX_CHARS_PER_PAGE} characters of text.`);
}

/** Throws when the page holds more items, or more text, than the limits allow. */
function checkItemLimits(content: PageTextContent, pageNumber: number): void {
  if (content.items.length > PDF_TEXT_MAX_ITEMS_PER_PAGE) {
    throw new PdfTextGeometryError(`PDF page ${pageNumber} has more than ${PDF_TEXT_MAX_ITEMS_PER_PAGE} text items.`);
  }
  let characters = 0;
  for (const item of content.items) {
    if (!isTextItem(item)) continue;
    if (item.str.length > PDF_TEXT_MAX_ITEM_CHARS) {
      throw new PdfTextGeometryError(`PDF page ${pageNumber} has a text item longer than ${PDF_TEXT_MAX_ITEM_CHARS} characters.`);
    }
    characters += item.str.length;
    if (characters > PDF_TEXT_MAX_CHARS_PER_PAGE) {
      throw pageCharactersError(pageNumber);
    }
  }
}

interface ItemGeometry {
  x: number;
  baseline: number;
  width: number;
  angled: boolean;
  turn?: PdfContentTurn;
}

/** The direction of a run turned a quarter: the angle of its baseline in the page viewport (y grows downwards), up is -90 degrees. */
function turnOf(dx: number, dy: number): PdfContentTurn | undefined {
  const angle = Math.atan2(dy, dx);
  if (Math.abs(angle + Math.PI / 2) <= QUARTER_TURN_TOLERANCE_RAD) return 'up';
  return Math.abs(angle - Math.PI / 2) <= QUARTER_TURN_TOLERANCE_RAD ? 'down' : undefined;
}

function geometryOf(item: TextItemLike, viewport: Viewport, vertical: boolean): ItemGeometry {
  const [a, b, , , e, f] = item.transform;
  const scale = Math.hypot(a, b) || 1;
  const [x0, y0] = viewport.convertToViewportPoint(e, f);
  const [x1, y1] = viewport.convertToViewportPoint(e + (item.width * a) / scale, f + (item.width * b) / scale);
  if (vertical) {
    // A vertical run advances downwards from its origin; its glyph cells are centred on the origin.
    return { x: x0, baseline: Math.min(y0, y1), width: Math.abs(y1 - y0), angled: false };
  }
  const angled = Math.abs(Math.atan2(y1 - y0, x1 - x0)) > HORIZONTAL_TOLERANCE_RAD && Math.hypot(x1 - x0, y1 - y0) > 0;
  const turn = angled ? turnOf(x1 - x0, y1 - y0) : undefined;
  return { x: Math.min(x0, x1), baseline: y0, width: Math.hypot(x1 - x0, y1 - y0), angled, ...(turn ? { turn } : {}) };
}

/** The font pdfjs resolved for a font id; it is there once the operator list has been read (pdfjs resolves fonts while it runs). */
function resolvedFont(page: ContentPage, fontId: string): RecoverableFont | null {
  return page.commonObjs.has(fontId) ? (page.commonObjs.get(fontId) as RecoverableFont | null) : null;
}

/**
 * The size a run is shown at. A Type 3 font has no em: its glyphs are drawn in the units of the font's own `FontMatrix`, and a producer
 * of bitmap fonts (dvips) sets such a font at a font size of 0.12 with a matrix of `[1 0 0 -1 0 0]` and glyphs a hundred units tall. pdf.js
 * sets the height of the run's matrix to the glyph height of the font (`FontBBox` height times `FontMatrix[3]`, for a font size of 1
 * or less, `getCurrentTextTransform` in the worker's evaluator), so the vertical scale of the matrix is the size on the page, where its
 * horizontal scale is the font size alone and read as 0.12 gives lines 3 twips apart. Only a font whose glyphs are named by the characters
 * they draw (`isNamedByCharacters`) is set text: the others draw figures (a map is one "font" of 9,500 runs), and a size for their runs
 * makes lines that were never text rows.
 */
function runSize(transform: readonly number[], isType3: boolean): number {
  const [a, b, c, d] = transform;
  return (isType3 && Math.hypot(c, d)) || Math.hypot(a, b);
}

function accentFitsBase(accent: PendingOpenSymbolAccent, base: PdfContentItem): boolean {
  if (base.angled || base.vertical || (base.annotation === true) !== accent.annotation) return false;
  const refSize = Math.max(accent.size, base.size);
  const accentCenter = accent.x + accent.width / 2;
  if (!Number.isFinite(refSize) || refSize <= 0 || !Number.isFinite(accentCenter)) return false;
  if (!(Math.abs(accent.baseline - base.baseline) <= refSize * ACCENT_BASELINE_TOLERANCE)) return false;
  if (!(Math.abs(accent.x - base.x) <= refSize * ACCENT_X_TOLERANCE)) return false;
  const baseEnd = base.x + Math.max(base.width, refSize * ACCENT_MIN_BASE_WIDTH);
  return accentCenter >= base.x - refSize * ACCENT_CENTER_PAD && accentCenter <= baseEnd + refSize * ACCENT_CENTER_PAD && LEADING_BASE_LETTER.test(base.text);
}

function findAccentBaseIndex(accent: PendingOpenSymbolAccent, items: readonly PdfContentItem[], attachedCounts: readonly number[]): number {
  for (const offset of ACCENT_NEIGHBOR_OFFSETS) {
    const index = accent.itemIndex + offset;
    const base = items[index];
    if (base !== undefined && (attachedCounts[index] ?? 0) < MAX_ACCENTS_PER_ITEM && accentFitsBase(accent, base)) {
      return index;
    }
  }
  return -1;
}

function attachPendingOpenSymbolAccents(
  pending: readonly PendingOpenSymbolAccent[],
  items: PdfContentItem[],
  itemCandidates: TextItemLike[],
  characters: number,
  pageNumber: number
): number {
  let unmapped = 0;
  let totalChars = characters;
  const attachedCounts = new Array<number>(items.length).fill(0);
  for (const accent of pending) {
    const baseIndex = findAccentBaseIndex(accent, items, attachedCounts);
    if (baseIndex < 0) {
      unmapped++;
      continue;
    }
    totalChars += accent.mark.length;
    if (totalChars > PDF_TEXT_MAX_CHARS_PER_PAGE) throw pageCharactersError(pageNumber);
    const base = items[baseIndex];
    const insertAt = (LEADING_BASE_LETTER.exec(base.text) as RegExpExecArray)[1].length;
    base.text = base.text.slice(0, insertAt) + accent.mark + base.text.slice(insertAt);
    itemCandidates[baseIndex].str = base.text;
    if (base.colors) {
      for (const stretch of base.colors) {
        if (stretch.end >= insertAt) stretch.end += accent.mark.length;
      }
    }
    attachedCounts[baseIndex]++;
  }
  return unmapped;
}

function resolveUnmappedCandidateText(params: {
  page: ContentPage;
  candidate: TextItemLike;
  geometry: ReturnType<typeof geometryOf>;
  vertical: boolean;
  text: string;
  remainingChars: number;
  unmappedMark: string;
  itemIndex: number;
  pendingAccents: PendingOpenSymbolAccent[];
  unmappedFonts: Set<string>;
}): { text: string; unmapped: number; unmappedType3: number; deferredAccent: boolean } {
  const { page, candidate, geometry, vertical, text, remainingChars, unmappedMark, itemIndex, pendingAccents, unmappedFonts } = params;
  const font = resolvedFont(page, candidate.fontName);
  const accentMark =
    unmappedMark === '' && !vertical && !geometry.angled && text.length === 1 && typeof font?.name === 'string'
      ? mapOpenSymbolAccent(font.name, text.charCodeAt(0))
      : undefined;
  if (accentMark !== undefined) {
    const [a, b] = candidate.transform;
    pendingAccents.push({
      mark: accentMark,
      x: geometry.x,
      baseline: geometry.baseline,
      width: geometry.width,
      size: Math.hypot(a, b),
      itemIndex,
      annotation: candidate.annotation === true,
    });
    candidate.str = '';
    return { text: '', unmapped: 0, unmappedType3: 0, deferredAccent: true };
  }
  const recovered = recoverUnmappedGlyphs(text, font, remainingChars, unmappedMark);
  if (recovered.unmapped > 0) unmappedFonts.add(candidate.fontName);
  return {
    text: recovered.text,
    unmapped: recovered.unmapped,
    unmappedType3: font?.type === TYPE3_FONT ? recovered.unmapped : 0,
    deferredAccent: false,
  };
}

/**
 * The items of the page. The glyphs of an item that no Unicode value was found for are read from the names of the font's
 * encoding where they have one and left out (or written as `unmappedMark`) otherwise; `content.items` gets the same text, so
 * the word geometry and the density analysis that read it afterwards see no glyph that is not text.
 */
function textItemsOf(
  page: ContentPage,
  content: PageTextContent,
  viewport: Viewport,
  fonts: FontTable,
  pageNumber: number,
  reading: { unmappedMark: string; colours: ItemColours | null }
): { items: PdfContentItem[]; unmapped: number; unmappedType3: number; bitmapType3Glyphs: number } {
  const { unmappedMark, colours } = reading;
  checkItemLimits(content, pageNumber);
  const items: PdfContentItem[] = [];
  const itemCandidates: TextItemLike[] = [];
  const pendingAccents: PendingOpenSymbolAccent[] = [];
  let unmapped = 0;
  let unmappedType3 = 0;
  const type3Fonts = new Map<string, boolean>();
  const unmappedFonts = new Set<string>();
  // The font of each item, for the pass over a page that is mostly unmapped.
  const itemFonts: string[] = [];
  // A ligature name makes a glyph several characters long, so the page limit is read again over the recovered text.
  let characters = 0;
  for (const candidate of content.items) {
    if (!isTextItem(candidate) || candidate.str.length === 0) continue;
    const style = content.styles[candidate.fontName];
    const vertical = style?.vertical === true || candidate.dir === 'ttb';
    const geometry = geometryOf(candidate, viewport, vertical);
    let text = normalizeSymbolBullets(candidate.str);
    if (hasUnmappedGlyphs(text)) {
      const resolved = resolveUnmappedCandidateText({
        page,
        candidate,
        geometry,
        vertical,
        text,
        remainingChars: PDF_TEXT_MAX_CHARS_PER_PAGE - characters,
        unmappedMark,
        itemIndex: items.length,
        pendingAccents,
        unmappedFonts,
      });
      if (resolved.deferredAccent) continue;
      text = resolved.text;
      unmapped += resolved.unmapped;
      unmappedType3 += resolved.unmappedType3;
    }
    characters += text.length;
    if (characters > PDF_TEXT_MAX_CHARS_PER_PAGE) {
      throw pageCharactersError(pageNumber);
    }
    candidate.str = text;
    if (text.length === 0) continue;
    const reading = candidate.annotation === true ? undefined : colours?.read(text);
    const colors = reading?.colors;
    if (!type3Fonts.has(candidate.fontName)) {
      const font = resolvedFont(page, candidate.fontName);
      type3Fonts.set(candidate.fontName, font !== null && font.type === TYPE3_FONT && isNamedByCharacters(font));
    }
    items.push({
      text,
      x: geometry.x,
      baseline: geometry.baseline,
      width: geometry.width,
      size: runSize(candidate.transform, type3Fonts.get(candidate.fontName) === true) * (reading?.sizeRatio ?? 1),
      font: fonts.indexOf(candidate.fontName, () => describeFont(page, candidate.fontName, style)),
      rtl: candidate.dir === 'rtl' || RTL_LETTER.test(text),
      angled: geometry.angled,
      ...(geometry.turn && Array.from(text.trim()).length >= MIN_TURNED_GLYPHS ? { turn: geometry.turn } : {}),
      vertical,
      ...(candidate.annotation === true ? { annotation: true } : {}),
      ...(colors ? { colors } : {}),
    });
    itemCandidates.push(candidate);
    itemFonts.push(candidate.fontName);
  }
  if (pendingAccents.length > 0) {
    unmapped += attachPendingOpenSymbolAccents(pendingAccents, items, itemCandidates, characters, pageNumber);
  }
  if (unmapped > 0 && unmapped > visibleGlyphsOf(items)) markType3Items(page, items, itemFonts);
  const bitmapType3Glyphs = unmappedFonts.size > 0 ? markBitmapType3Items(page, items, itemFonts, unmappedFonts) : 0;
  return { items, unmapped, unmappedType3, bitmapType3Glyphs };
}

/**
 * Marks items drawn with a sequential bitmap Type 3 font (`a0..aN` / `i0..iN`, no character names) that emitted unmapped
 * control codes on the page, and returns the count of visible mojibake glyphs they hold for OCR routing.
 */
function markBitmapType3Items(
  page: ContentPage,
  items: PdfContentItem[],
  itemFonts: readonly string[],
  unmappedFonts: ReadonlySet<string>
): number {
  const isBitmapType3 = new Map<string, boolean>();
  const marked: PdfContentItem[] = [];
  items.forEach((item, index) => {
    const name = itemFonts[index];
    if (!isBitmapType3.has(name)) {
      const font = unmappedFonts.has(name) ? resolvedFont(page, name) : null;
      isBitmapType3.set(
        name,
        font !== null && font.type === TYPE3_FONT && !isNamedByCharacters(font) && isSequentialBitmapType3Differences(font.differences)
      );
    }
    if (isBitmapType3.get(name) === true) {
      item.bitmapType3 = true;
      marked.push(item);
    }
  });
  return marked.length > 0 ? visibleGlyphsOf(marked) : 0;
}

/**
 * Marks the items set in Type 3 fonts, on a page where glyphs without a Unicode value outnumber the others and a reader may
 * keep the text of the other fonts (pdf-text-document.ts). `itemFonts[i]` is the font of `items[i]`.
 */
function markType3Items(page: ContentPage, items: PdfContentItem[], itemFonts: readonly string[]): void {
  const isType3 = new Map<string, boolean>();
  items.forEach((item, index) => {
    const name = itemFonts[index];
    if (!isType3.has(name)) isType3.set(name, resolvedFont(page, name)?.type === TYPE3_FONT);
    if (isType3.get(name) === true) item.type3Font = true;
  });
}

// ---------------------------------------------------------------------------------------------
// Operator list: rules and images
// ---------------------------------------------------------------------------------------------

function multiply(m: Matrix, n: Matrix): Matrix {
  // m is applied first, then n (PDF concatenation: a new transform goes in front of the current matrix).
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

interface Point {
  x: number;
  y: number;
}

/** Whether the value is a flat list of numbers (an array or a typed array). */
function isNumberList(data: unknown): data is ArrayLike<number> {
  if (data === null || typeof data !== 'object') return false;
  const candidate = data as ArrayLike<unknown>;
  return typeof candidate.length === 'number' && (candidate.length === 0 || typeof candidate[0] === 'number');
}

/** The path arrays of a `constructPath` operand: pdfjs wraps them in a list, each one a typed array of path data. */
function pathArrays(operand: unknown): ArrayLike<number>[] {
  if (isNumberList(operand)) return [operand];
  if (!Array.isArray(operand)) return [];
  return operand.filter(isNumberList);
}

const SUBPATH_OPERANDS: Readonly<Record<number, number>> = {
  [PATH_MOVE_TO]: POINT_OPERANDS,
  [PATH_LINE_TO]: POINT_OPERANDS,
  [PATH_CURVE_TO]: CURVE_OPERANDS,
  [PATH_QUADRATIC_TO]: QUADRATIC_OPERANDS,
  [PATH_CLOSE]: 0,
};

/**
 * Subpaths (lists of points, with a closed flag) of a pdfjs path array; curves are reduced to their end points. With `keepSegments`
 * each subpath also keeps its segments as pdf.js encodes them, for the shapes of the page.
 */
function subpathsOf(data: ArrayLike<number>, limit: number, keepSegments: boolean): Subpath[] {
  const subpaths: Subpath[] = [];
  let current: Subpath | null = null;
  let at = 0;
  const keep = (code: number, count: number): void => {
    if (!current?.segments) return;
    current.segments.push(code);
    for (let i = 0; i < count; i++) current.segments.push(data[at + i]);
  };
  while (at < data.length && subpaths.length < limit) {
    const op = data[at++];
    const count = SUBPATH_OPERANDS[op];
    if (count === undefined || at + count > data.length) break;
    if (op === PATH_MOVE_TO) {
      current = { points: [{ x: data[at], y: data[at + 1] }], closed: false, ...(keepSegments ? { segments: [] } : {}) };
      subpaths.push(current);
    } else if (op === PATH_CLOSE) {
      if (current) current.closed = true;
    } else if (current) {
      current.points.push({ x: data[at + count - 2], y: data[at + count - 1] });
      if (op === PATH_CURVE_TO || op === PATH_QUADRATIC_TO) current.curved = true;
    }
    keep(op, count);
    at += count;
  }
  return subpaths;
}

interface PaintKinds {
  stroke: Set<number>;
  fill: Set<number>;
}

function paintKinds(ops: Record<string, number>): PaintKinds {
  return {
    stroke: new Set([ops.stroke, ops.closeStroke, ops.fillStroke, ops.eoFillStroke, ops.closeFillStroke, ops.closeEOFillStroke]),
    fill: new Set([ops.fill, ops.eoFill, ops.fillStroke, ops.eoFillStroke, ops.closeFillStroke, ops.closeEOFillStroke]),
  };
}

interface PageObjectsLike {
  has?(id: string): boolean;
  get?(id: string): unknown;
}

interface GraphicsState {
  ctm: Matrix;
  /** Initial transform of the page or innermost Form XObject (for Pattern Space). */
  baseTransform: Matrix;
  lineWidth: number;
  /** Fill and stroke colour for shapes and text; null when a pattern, shading or transparent colour is in force. */
  fill: Rgb | null;
  stroke: Rgb | null;
  /** Fill and stroke colour used for rule emission and light-fill suppression (retains uncoloured `PaintType: 2` tiling colour while `fill`/`stroke` stay null). */
  ruleFill: Rgb | null;
  ruleStroke: Rgb | null;
  /** Active pattern-space shading fill when `setFillColorN` chose `Shading`, or null. */
  fillShading: ShadingRef | null;
  /** Active pattern-space Type 1 tiling pattern fill when `setFillColorN` chose `TilingPattern`, or null. */
  fillTiling: TilingPatternRef | null;
  /** Whether `setFillColorN` chose `Shading` (which never produces a rule). */
  fillPatternSuppressed: boolean;
  /** Whether `setStrokeColorN` chose `Shading` rather than a tiling pattern. */
  strokeShading: boolean;
  /** Opacity of fills (`ca` of the graphics state). */
  fillAlpha: number;
  /** Opacity of strokes (`CA` of the graphics state). */
  strokeAlpha: number;
  /** Whether strokes use a non-empty dash pattern (`setDash` / `D`). */
  dashed: boolean;
  /** Explicit transparent fill or stroke colour (`setFillTransparent` / `setStrokeTransparent`). */
  fillTransparent: boolean;
  strokeTransparent: boolean;
  /** Text render mode (`Tr`). */
  textMode: number;
  /** Font size (`Tf`). */
  fontSize: number;
  /** Active clip bounding box in viewport points, or null when unclipped. */
  clip: ClipBox | null;
  /** Nesting depth inside soft-mask definition groups (`beginGroup` with `smask`). */
  smaskDepth: number;
  /** Active soft mask enabled by `setGState([['SMask', true]])`. */
  softMaskActive: boolean;
  /** Inside a transparency group composited through an outer soft mask (`beginGroup` while `softMaskActive`). */
  inSoftMaskGroup: boolean;
}

/** What a rule is painted with: its colour (left out for black) and, in a job that reads colour, its place in the paint order. */
interface RuleInk {
  color: Rgb | null;
  strokeAlpha?: number;
  dashed?: boolean;
  z?: number;
  inShape?: true;
}

class RuleCollector {
  readonly rules: PdfContentRule[] = [];
  truncated = false;

  constructor(
    private readonly viewport: Viewport,
    private readonly colour: boolean
  ) {}

  private toPage(point: Point, ctm: Matrix): Point {
    const x = ctm[0] * point.x + ctm[2] * point.y + ctm[4];
    const y = ctm[1] * point.x + ctm[3] * point.y + ctm[5];
    const [vx, vy] = this.viewport.convertToViewportPoint(x, y);
    return { x: vx, y: vy };
  }

  clip: ClipBox | null = null;

  pagePoint(point: Point, ctm: Matrix): Point {
    return this.toPage(point, ctm);
  }

  private add(from: Point, to: Point, thickness: number, ink: RuleInk): void {
    if (this.rules.length >= PDF_CONTENT_MAX_RULES_PER_PAGE) {
      this.truncated = true;
      return;
    }
    const horizontal = Math.abs(from.y - to.y) <= AXIS_TOLERANCE;
    const vertical = Math.abs(from.x - to.x) <= AXIS_TOLERANCE;
    if (horizontal === vertical) return;
    if (Math.hypot(to.x - from.x, to.y - from.y) < RULE_MIN_LENGTH) return;
    const x0 = Math.min(from.x, to.x);
    const y0 = Math.min(from.y, to.y);
    const x1 = Math.max(from.x, to.x);
    const y1 = Math.max(from.y, to.y);
    const clipped = this.clip !== null ? clipRule(x0, y0, x1, y1, this.clip, RULE_MIN_LENGTH) : null;
    if (this.clip !== null && clipped === null) return;
    this.rules.push({
      x0: clipped ? clipped[0] : x0,
      y0: clipped ? clipped[1] : y0,
      x1: clipped ? clipped[2] : x1,
      y1: clipped ? clipped[3] : y1,
      thickness,
      ...(this.colour && ink.color !== null && ink.color !== BLACK ? { color: ink.color } : {}),
      ...(this.colour && ink.strokeAlpha !== undefined && ink.strokeAlpha < 1 ? { strokeAlpha: ink.strokeAlpha } : {}),
      ...(this.colour && ink.dashed ? { dashed: true } : {}),
      ...(ink.z === undefined ? {} : { z: ink.z }),
      ...(ink.inShape ? { inShape: true as const } : {}),
    });
  }

  /** Scale of line width and rectangle sides under the matrix and the viewport (which only rotates and flips). */
  private static scaleOf(ctm: Matrix): number {
    return Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]));
  }

  /** `inShape[i]` tells that subpath `i` is drawn by a shape of its own. */
  stroke(subpaths: Subpath[], state: GraphicsState, z: number | undefined, inShape: readonly boolean[] = []): void {
    if (state.strokeShading) return;
    const thickness = Math.max(state.lineWidth * RuleCollector.scaleOf(state.ctm), HAIRLINE_FLOOR);
    const strokeAlpha = state.strokeAlpha < 1 ? state.strokeAlpha : undefined;
    subpaths.forEach((subpath, index) => {
      const ink: RuleInk = {
        color: state.ruleStroke,
        ...(strokeAlpha === undefined ? {} : { strokeAlpha }),
        ...(state.dashed ? { dashed: true } : {}),
        z,
        ...(inShape[index] ? { inShape: true as const } : {}),
      };
      const points = subpath.points.map((point) => this.toPage(point, state.ctm));
      for (let i = 1; i < points.length; i++) this.add(points[i - 1], points[i], thickness, ink);
      if (subpath.closed && points.length > 2) this.add(points[points.length - 1], points[0], thickness, ink);
    });
  }

  /** A filled rectangle thin enough to be a line is a rule; larger fills are backgrounds and are ignored. */
  fill(subpaths: Subpath[], state: GraphicsState, z: number | undefined, inShape: readonly boolean[] = []): void {
    if (state.fillPatternSuppressed || state.fillShading !== null || (state.ruleFill !== null && isLightColour(state.ruleFill))) return;
    subpaths.forEach((subpath, index) => {
      if (subpath.curved) return;
      const ink: RuleInk = { color: state.ruleFill, z, ...(inShape[index] ? { inShape: true as const } : {}) };
      this.addFilled(subpath, state, ink);
    });
  }

  private addFilled(subpath: Subpath, state: GraphicsState, ink: RuleInk): void {
    if (subpath.points.length < 4 || subpath.points.length > 5) return;
    const points = subpath.points.map((point) => this.toPage(point, state.ctm));
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    const width = Math.max(...xs) - Math.min(...xs);
    const height = Math.max(...ys) - Math.min(...ys);
    const thin = Math.min(width, height);
    if (thin > RULE_MAX_THICKNESS || Math.max(width, height) < RULE_MIN_LENGTH) return;
    const centre = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
    if (width >= height) {
      this.add({ x: Math.min(...xs), y: centre.y }, { x: Math.max(...xs), y: centre.y }, Math.max(thin, HAIRLINE_FLOOR), ink);
    } else {
      this.add({ x: centre.x, y: Math.min(...ys) }, { x: centre.x, y: Math.max(...ys) }, Math.max(thin, HAIRLINE_FLOOR), ink);
    }
  }
}

interface OperatorScan {
  rules: PdfContentRule[];
  images: PdfContentImage[];
  /** For each image, how the operator list paints it. */
  sources: ImageSource[];
  rulesTruncated: boolean;
  /** In a job that reads colour: the shapes, and the glyphs of the page with their colours. */
  shapes?: PdfContentShape[];
  glyphs?: GlyphColours;
}

function imageBox(viewport: Viewport, ctm: Matrix): { x: number; y: number; width: number; height: number } {
  const corners = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ].map(([u, v]) => viewport.convertToViewportPoint(ctm[0] * u + ctm[2] * v + ctm[4], ctm[1] * u + ctm[3] * v + ctm[5]));
  const xs = corners.map((corner) => corner[0]);
  const ys = corners.map((corner) => corner[1]);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

/** A clip that cuts less than this (points) from an edge of an image leaves it whole to the eye. */
const IMAGE_CROP_MIN_PT = 1;
/** How far (points) the sides of an image may lean for it to stand square to the page. */
const IMAGE_SQUARE_TOLERANCE_PT = 0.01;

/** Whether an image whose unit square has its corner at (x0, y0), its first row's end at (x1, y1) and its first column's end at (x2, y2) stands square to the page: no turn, no shear. */
function isSquare(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number): boolean {
  return Math.abs(y1 - y0) <= IMAGE_SQUARE_TOLERANCE_PT && Math.abs(x2 - x0) <= IMAGE_SQUARE_TOLERANCE_PT;
}

/** Whether the image the matrix places stands square to the page. */
function standsSquare(viewport: Viewport, ctm: Matrix): boolean {
  const at = (u: number, v: number): [number, number] => viewport.convertToViewportPoint(ctm[0] * u + ctm[2] * v + ctm[4], ctm[1] * u + ctm[3] * v + ctm[5]);
  const [x0, y0] = at(0, 0);
  const [x1, y1] = at(1, 0);
  const [x2, y2] = at(0, 1);
  return isSquare(x0, y0, x1, y1, x2, y2);
}

/**
 * How an image that stands square to the page (no turn, no shear) is laid on it: whether its first row is at the bottom or its first
 * column at the right, which a producer that stores a picture upside down and flips it with the matrix does, and the shares of its width
 * and height that the clip cuts away at each edge as the page shows it (none for a cut under a point). Undefined for a turned or
 * sheared image, which has no rectangle to cut and is placed as before.
 */
function imageLayout(viewport: Viewport, ctm: Matrix, placed: { x: number; y: number; width: number; height: number }, clip: ClipBox | null): Pick<PdfContentImage, 'crop' | 'flipH' | 'flipV'> {
  if (placed.width <= 0 || placed.height <= 0) return {};
  const at = (u: number, v: number): [number, number] => viewport.convertToViewportPoint(ctm[0] * u + ctm[2] * v + ctm[4], ctm[1] * u + ctm[3] * v + ctm[5]);
  const [x0, y0] = at(0, 0);
  const [x1, y1] = at(1, 0);
  const [x2, y2] = at(0, 1);
  if (!isSquare(x0, y0, x1, y1, x2, y2)) return {};
  const flips = { ...(x1 < x0 ? { flipH: true as const } : {}), ...(y2 > y0 ? { flipV: true as const } : {}) };
  if (clip === null) return flips;
  const cut = (edge: number): number => (edge >= IMAGE_CROP_MIN_PT ? edge : 0);
  const left = cut(clip.x0 - placed.x) / placed.width;
  const right = cut(placed.x + placed.width - clip.x1) / placed.width;
  const top = cut(clip.y0 - placed.y) / placed.height;
  const bottom = cut(placed.y + placed.height - clip.y1) / placed.height;
  if (left + right >= 1 || top + bottom >= 1 || left + right + top + bottom === 0) return flips;
  return { ...flips, crop: { left, top, right, bottom } };
}

function isSupportedShadingIr(ir: unknown): boolean {
  return Array.isArray(ir) && ir[0] === 'RadialAxial' && (ir[1] === 'axial' || ir[1] === 'radial');
}

function shadingOperand(args: unknown[] | undefined): ShadingRef | null {
  if (args?.[0] !== 'Shading' || typeof args[1] !== 'string') return null;
  return { objId: args[1], matrix: matrixFromList(args[2]) };
}

function uncoloredTilingRgb(args: unknown[] | undefined): Rgb | null {
  if (args?.[0] !== 'TilingPattern' || args[7] !== TILING_PAINT_UNCOLORED) return null;
  return parseColour(args[1]);
}

function applyGState(entries: unknown, state: GraphicsState): GraphicsState {
  if (!Array.isArray(entries)) return state;
  let next = state;
  for (const entry of entries) {
    if (!Array.isArray(entry)) continue;
    const [key, value] = entry;
    if (key === 'ca' && typeof value === 'number' && Number.isFinite(value)) {
      next = { ...next, fillAlpha: Math.min(1, Math.max(0, value)) };
    } else if (key === 'CA' && typeof value === 'number' && Number.isFinite(value)) {
      next = { ...next, strokeAlpha: Math.min(1, Math.max(0, value)) };
    } else if (key === 'LW' && typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      next = { ...next, lineWidth: value };
    } else if (key === 'D' && Array.isArray(value)) {
      next = { ...next, dashed: isNumberList(value[0]) && value[0].length > 0 };
    } else if (key === 'SMask') {
      next = { ...next, softMaskActive: Boolean(value) };
    }
  }
  return next;
}

function withPatternOrRgbColour(fn: number, args: unknown[] | undefined, ops: Record<string, number>, state: GraphicsState): GraphicsState | null {
  if (fn === ops.setFillRGBColor || fn === ops.setFillGray) {
    const rgb = parseColour(args?.[0]) ?? state.fill;
    return { ...state, fill: rgb, ruleFill: rgb, fillShading: null, fillTiling: null, fillPatternSuppressed: false, fillTransparent: false };
  }
  if (fn === ops.setStrokeRGBColor || fn === ops.setStrokeGray) {
    const rgb = parseColour(args?.[0]) ?? state.stroke;
    return { ...state, stroke: rgb, ruleStroke: rgb, strokeShading: false, strokeTransparent: false };
  }
  if (fn === ops.setFillColorN) {
    return {
      ...state,
      fill: null,
      ruleFill: uncoloredTilingRgb(args),
      fillShading: shadingOperand(args),
      fillTiling: tilingPatternOperand(args),
      fillPatternSuppressed: args?.[0] === 'Shading',
      fillTransparent: false,
    };
  }
  if (fn === ops.setStrokeColorN) {
    return {
      ...state,
      stroke: null,
      ruleStroke: uncoloredTilingRgb(args),
      strokeShading: args?.[0] === 'Shading',
      strokeTransparent: false,
    };
  }
  return null;
}

/** The operators that set a colour or dash/opacity graphics state. */
function withColour(fn: number, args: unknown[] | undefined, ops: Record<string, number>, state: GraphicsState, colour: boolean): GraphicsState | null {
  const painted = withPatternOrRgbColour(fn, args, ops, state);
  if (painted !== null) return painted;
  if (fn === ops.setFillTransparent) {
    return { ...state, fill: null, ruleFill: null, fillShading: null, fillTiling: null, fillPatternSuppressed: false, fillTransparent: true };
  }
  if (fn === ops.setStrokeTransparent) {
    return { ...state, stroke: null, ruleStroke: null, strokeShading: false, strokeTransparent: true };
  }
  if (fn === ops.setGState) return applyGState(args?.[0], state);
  if (fn === ops.setDash) return { ...state, dashed: isNumberList(args?.[0]) && args[0].length > 0 };
  if (!colour) return null;
  if (fn === ops.setTextRenderingMode && typeof args?.[0] === 'number') return { ...state, textMode: args[0] };
  return null;
}

interface GroupOperand {
  matrix?: unknown;
  bbox?: unknown;
  smask?: unknown;
  isolated?: boolean;
  knockout?: boolean;
}

function beginGroupState(raw: unknown, state: GraphicsState, collector: RuleCollector): GraphicsState {
  if (raw === null || typeof raw !== 'object') return state;
  const group = raw as GroupOperand;
  let next = state;
  const groupMatrix = matrixFromList(group.matrix);
  const clipBBox = boxFromList(group.bbox);
  if (clipBBox !== null) {
    const clipCtm = groupMatrix !== null ? multiply(groupMatrix, state.ctm) : state.ctm;
    const clipped = transformBBoxToClip(clipBBox, (pt) => collector.pagePoint(pt, clipCtm));
    if (clipped !== null) next = { ...next, clip: intersectClip(next.clip, clipped) };
  }
  if (group.smask || group.isolated || group.knockout) {
    next = { ...next, fillAlpha: 1, strokeAlpha: 1 };
  }
  if (group.smask) {
    next = { ...next, smaskDepth: next.smaskDepth + 1, softMaskActive: false };
  } else if (state.softMaskActive) {
    next = { ...next, inSoftMaskGroup: true };
  }
  return next;
}

/** Walks the operator list of a page with the graphics state it keeps (matrix, line width, colours, clip, groups), collecting rules, images and, with colour, shapes and glyph colours. */
class OperatorScanner {
  private readonly kinds: PaintKinds;
  private readonly collector: RuleCollector;
  private readonly shapes: ShapeCollector | null;
  private readonly glyphs: GlyphColours | null;
  private readonly showsText: ReadonlySet<number>;
  private readonly stencilOps: ReadonlySet<number>;
  private readonly images: PdfContentImage[] = [];
  private readonly sources: ImageSource[] = [];
  /** How many of `images` are stencils: they have a limit of their own, since the stencils that stand side by side are one picture in the end (pdf-stencil-tiles.ts). */
  private stencilPlacements = 0;
  private readonly softMaskShadows: SoftMaskShadowCandidate[] = [];
  private readonly stack: GraphicsState[] = [];
  private overflowDepth = 0;
  private readonly overflowSmaskAtDepth: number[] = [];
  private pendingClip = false;
  /** The scale of the text matrix (`Tm`), which a producer of small capitals changes for each size instead of the font size. */
  private textScale = 1;
  private state: GraphicsState = {
    ctm: MATRIX_IDENTITY,
    baseTransform: MATRIX_IDENTITY,
    lineWidth: 1,
    fill: BLACK,
    stroke: BLACK,
    ruleFill: BLACK,
    ruleStroke: BLACK,
    fillShading: null,
    fillTiling: null,
    fillPatternSuppressed: false,
    strokeShading: false,
    fillAlpha: 1,
    strokeAlpha: 1,
    dashed: false,
    fillTransparent: false,
    strokeTransparent: false,
    textMode: 0,
    fontSize: 1,
    clip: null,
    smaskDepth: 0,
    softMaskActive: false,
    inSoftMaskGroup: false,
  };

  constructor(
    private readonly ops: Record<string, number>,
    private readonly viewport: Viewport,
    private readonly colour: boolean,
    private readonly pageObjs: PageObjectsLike | null
  ) {
    this.kinds = paintKinds(ops);
    this.collector = new RuleCollector(viewport, colour);
    this.shapes = colour ? new ShapeCollector(viewport) : null;
    this.glyphs = colour ? new GlyphColours() : null;
    this.showsText = new Set([ops.showText, ops.showSpacedText, ops.nextLineShowText, ops.nextLineSetSpacingShowText]);
    this.stencilOps = new Set([ops.paintImageMaskXObject, ops.paintImageMaskXObjectRepeat, ops.paintImageMaskXObjectGroup]);
  }

  private pushState(): void {
    if (this.stack.length < PDF_CONTENT_MAX_STATE_DEPTH) this.stack.push(this.state);
    else this.overflowDepth++;
  }

  private popState(): void {
    this.pendingClip = false;
    if (this.overflowDepth > 0) {
      if (this.overflowSmaskAtDepth.at(-1) === this.overflowDepth) {
        this.overflowSmaskAtDepth.pop();
        this.state = { ...this.state, smaskDepth: Math.max(0, this.state.smaskDepth - 1) };
      }
      this.overflowDepth--;
      return;
    }
    this.state = this.stack.pop() ?? this.state;
  }

  private enterGroup(raw: unknown): void {
    const prevSmaskDepth = this.state.smaskDepth;
    this.pushState();
    const next = beginGroupState(raw, this.state, this.collector);
    if (this.overflowDepth > 0 && next.smaskDepth > prevSmaskDepth) {
      if (this.overflowSmaskAtDepth.length < PDF_CONTENT_MAX_STATE_DEPTH) {
        this.overflowSmaskAtDepth.push(this.overflowDepth);
      } else {
        next.smaskDepth = prevSmaskDepth;
      }
    }
    this.state = next;
    this.pendingClip = false;
  }

  private subpathBox(subpath: Subpath): RectBox | null {
    return subpathHullBox(subpath, (pt) => this.collector.pagePoint(pt, this.state.ctm));
  }

  private resolveShading(shading: ShadingRef, box: RectBox) {
    if (!this.pageObjs?.has?.(shading.objId)) return null;
    const ir = this.pageObjs.get?.(shading.objId);
    const patternCtm = shading.matrix ? multiply(shading.matrix, this.state.baseTransform) : this.state.baseTransform;
    return resolveShadingGradient(ir, box, (pt) => this.collector.pagePoint(pt, patternCtm), this.state.fillAlpha);
  }

  private resolveTiling(tiling: TilingPatternRef): ResolvedTilingPattern | null {
    const patternCtm = multiply(tiling.matrix, this.state.baseTransform);
    return resolveTilingPattern(tiling, this.ops, (pt) => this.collector.pagePoint(pt, patternCtm), this.state.fillAlpha);
  }

  private applyResolvedTiling(shape: PdfContentShape, resolved: ResolvedTilingPattern): boolean {
    const box = shape.path ? extentOf(shape.path) : shape;
    if (!Number.isFinite(box.x0)) return false;
    // Thin axis-aligned tiling bars belong to RuleCollector so lattice tables keep exact rules without duplicate shapes.
    if (shape.kind === 'rect' && Math.min(box.x1 - box.x0, box.y1 - box.y0) <= RULE_MAX_THICKNESS) return false;
    if (resolved.kind === 'pattern') {
      delete shape.fill;
      delete shape.alpha;
      shape.pattern = resolved.pattern;
      return true;
    }
    shape.fill = resolved.color;
    if (resolved.alpha < 1) shape.alpha = resolved.alpha;
    else delete shape.alpha;
    return true;
  }

  private finishTiledShapes(before: number, prevFillMissing: boolean, resolved: ResolvedTilingPattern): void {
    if (!this.shapes) return;
    const list = this.shapes.shapes;
    if (prevFillMissing && before > 0) {
      const prev = list[before - 1];
      if (prev.fill !== undefined && !this.applyResolvedTiling(prev, resolved)) {
        if (prev.stroke !== undefined) {
          delete prev.fill;
          delete prev.alpha;
        } else {
          list.splice(before - 1, 1);
          before--;
        }
      }
    }
    for (let i = list.length - 1; i >= before; i--) {
      const shape = list[i];
      if (shape.fill !== undefined && !this.applyResolvedTiling(shape, resolved)) {
        if (shape.stroke !== undefined) {
          delete shape.fill;
          delete shape.alpha;
        } else {
          list.splice(i, 1);
        }
      }
    }
  }

  private applyResolvedShading(shape: PdfContentShape, shading: ShadingRef): boolean {
    const box = shape.path ? extentOf(shape.path) : shape;
    if (!Number.isFinite(box.x0)) return false;
    const resolved = this.resolveShading(shading, box);
    if (resolved?.kind === 'gradient') {
      delete shape.fill;
      delete shape.alpha;
      shape.gradient = resolved.gradient;
      return true;
    }
    if (resolved?.kind === 'solid') {
      shape.fill = resolved.color;
      if (resolved.alpha < 1) shape.alpha = resolved.alpha;
      else delete shape.alpha;
      return true;
    }
    if (shape.stroke !== undefined) {
      delete shape.fill;
      delete shape.alpha;
      return true;
    }
    return false;
  }

  private finishShadedShapes(before: number, prevFillMissing: boolean, shading: ShadingRef): void {
    if (!this.shapes) return;
    const list = this.shapes.shapes;
    if (prevFillMissing && before > 0) {
      const prev = list[before - 1];
      if (prev.fill !== undefined && !this.applyResolvedShading(prev, shading)) {
        list.splice(before - 1, 1);
        before--;
      }
    }
    for (let i = list.length - 1; i >= before; i--) {
      const shape = list[i];
      if (shape.fill !== undefined && !this.applyResolvedShading(shape, shading)) {
        list.splice(i, 1);
      }
    }
  }

  private captureSoftMaskShadow(subpaths: readonly Subpath[], place: number): boolean {
    if (!this.colour || (!this.state.softMaskActive && !this.state.inSoftMaskGroup)) return false;
    if (this.state.fill === null || isLightColour(this.state.fill)) return false;
    if (this.softMaskShadows.length >= PDF_CONTENT_MAX_SHAPES_PER_PAGE) return true;
    for (const sp of subpaths) {
      const box = this.subpathBox(sp);
      if (box && box.x1 - box.x0 > RULE_MAX_THICKNESS && box.y1 - box.y0 > RULE_MAX_THICKNESS) {
        this.softMaskShadows.push({ box, color: this.state.fill, alpha: this.state.fillAlpha, z: place });
      }
    }
    return true;
  }

  private previousShapeMissingFill(before: number): boolean {
    if (!this.shapes || before <= 0) return false;
    const prev = this.shapes.shapes[before - 1];
    return prev.fill === undefined && prev.gradient === undefined && prev.pattern === undefined;
  }

  private resolveFillPatternPaint(painted: Paint): {
    shadingRef: ShadingRef | null;
    useShading: boolean;
    resolvedTiling: ResolvedTilingPattern | null;
    useTiling: boolean;
  } {
    const shadingRef = this.colour && painted.fill ? this.state.fillShading : null;
    const shadingIr = shadingRef && this.pageObjs?.has?.(shadingRef.objId) ? this.pageObjs.get?.(shadingRef.objId) : undefined;
    const useShading = isSupportedShadingIr(shadingIr);
    const tilingRef = this.colour && painted.fill && !useShading ? this.state.fillTiling : null;
    const resolvedTiling = tilingRef ? this.resolveTiling(tilingRef) : null;
    return { shadingRef, useShading, resolvedTiling, useTiling: resolvedTiling !== null };
  }

  private paintSubpaths(subpaths: Subpath[], painted: Paint, place: number, z: number | undefined): void {
    const clip = this.state.clip;
    const visible = clip
      ? subpaths.filter((sp) => {
          const box = this.subpathBox(sp);
          return box !== null && !boxDisjointFromClip(box, clip);
        })
      : subpaths;
    if (visible.length === 0) return;
    if (painted.fill && !painted.stroke && this.captureSoftMaskShadow(visible, place)) return;
    const { shadingRef, useShading, resolvedTiling, useTiling } = this.resolveFillPatternPaint(painted);
    const paintState = useShading || useTiling ? { ...this.state, fill: BLACK, shading: true } : this.state;
    const before = this.shapes?.shapes.length ?? 0;
    const prevFillMissing = this.previousShapeMissingFill(before);
    const drawn = this.shapes?.paint(visible, painted, paintState, place);
    if (useShading && shadingRef) this.finishShadedShapes(before, prevFillMissing, shadingRef);
    else if (useTiling && resolvedTiling) this.finishTiledShapes(before, prevFillMissing, resolvedTiling);
    this.collector.clip = this.state.clip;
    if (painted.stroke) this.collector.stroke(visible, this.state, z, drawn?.stroke);
    // Keep tiling rules unmarked (`inShape` omitted) so RuleCollector emits identical lattice rules across colour: false and colour: true.
    if (painted.fill && !useShading) this.collector.fill(visible, this.state, z, useTiling ? undefined : drawn?.fill);
  }

  /** A painted path: its shapes and the rules its subpaths make. `place` is the operator's place in the paint order. */
  private path(args: unknown[] | undefined, place: number): void {
    const paint = args?.[0];
    const clipTarget = this.pendingClip;
    this.pendingClip = false;
    if (typeof paint !== 'number') return;
    const arrays = pathArrays(args?.[1]);
    const canPaint = this.state.smaskDepth === 0 && !isEmptyClip(this.state.clip);
    const fillAllowed = canPaint && this.kinds.fill.has(paint) && !this.state.fillTransparent && this.state.fillAlpha > 0;
    const strokeAllowed = canPaint && this.kinds.stroke.has(paint) && !this.state.strokeTransparent && this.state.strokeAlpha > 0;
    const z = this.colour ? place : undefined;
    const clippedSubpaths: Subpath[] | null = clipTarget ? [] : null;
    for (const data of arrays) {
      const subpaths = subpathsOf(data, PDF_CONTENT_MAX_RULES_PER_PAGE, this.colour || clipTarget);
      if (fillAllowed || strokeAllowed) this.paintSubpaths(subpaths, { fill: fillAllowed, stroke: strokeAllowed }, place, z);
      if (clippedSubpaths !== null) for (const sp of subpaths) clippedSubpaths.push(sp);
    }
    if (clippedSubpaths !== null) {
      const nextClip = clipBoxOfSubpaths(clippedSubpaths, (pt) => this.collector.pagePoint(pt, this.state.ctm));
      if (nextClip !== null) this.state = { ...this.state, clip: intersectClip(this.state.clip, nextClip) };
    }
  }

  private shading(args: unknown[] | undefined, place: number): void {
    if (!this.colour || !this.shapes || this.state.smaskDepth > 0 || isEmptyClip(this.state.clip)) return;
    if (this.state.fillAlpha <= 0 || this.shapes.shapes.length >= PDF_CONTENT_MAX_SHAPES_PER_PAGE) return;
    const objId = args?.[0];
    if (typeof objId !== 'string' || !this.pageObjs?.has?.(objId)) return;
    const ir = this.pageObjs.get?.(objId);
    const toPage = (pt: { x: number; y: number }): { x: number; y: number } => this.collector.pagePoint(pt, this.state.ctm);
    const box = shadingViewportBox(ir, this.state.clip, this.viewport.width, this.viewport.height, toPage);
    if (box === null) return;
    const resolved = resolveShadingGradient(ir, box, toPage, this.state.fillAlpha);
    if (resolved === null) return;
    this.shapes.shapes.push(
      resolved.kind === 'gradient'
        ? { kind: 'rect', ...box, gradient: resolved.gradient, z: place }
        : { kind: 'rect', ...box, fill: resolved.color, ...(resolved.alpha < 1 ? { alpha: resolved.alpha } : {}), z: place }
    );
  }

  private image(fn: number, args: unknown[] | undefined, place: number): void {
    if (this.state.smaskDepth > 0 || isEmptyClip(this.state.clip)) return;
    const named = fn === this.ops.paintImageXObject;
    const target = named ? (args as unknown[]) : [undefined, (args?.[0] as { width?: number })?.width, (args?.[0] as { height?: number })?.height];
    const pixelWidth = target[1];
    const pixelHeight = target[2];
    if (typeof pixelWidth !== 'number' || typeof pixelHeight !== 'number') return;
    this.addImage(this.state.ctm, pixelWidth, pixelHeight, place, named ? { objId: String(args?.[0]) } : { inline: args?.[0] });
  }

  /** Places an image of `pixelWidth` by `pixelHeight` on the unit square of `ctm`; `place` is the operator's place in the paint order. */
  private addImage(ctm: Matrix, pixelWidth: number, pixelHeight: number, place: number, source: ImageSource): void {
    const stencil = source.stencil !== undefined;
    if (stencil ? this.stencilPlacements >= MAX_STENCIL_PLACEMENTS : this.images.length - this.stencilPlacements >= PDF_CONTENT_MAX_IMAGES_PER_PAGE) return;
    const placed = imageBox(this.viewport, ctm);
    if (boxDisjointFromClip({ x0: placed.x, y0: placed.y, x1: placed.x + placed.width, y1: placed.y + placed.height }, this.state.clip)) return;
    this.images.push({ ...placed, pixelWidth, pixelHeight, ...(this.colour ? { z: place } : {}), ...imageLayout(this.viewport, ctm, placed, this.state.clip) });
    this.sources.push(source);
    if (stencil) this.stencilPlacements++;
  }

  /**
   * A stencil (image mask) paints the current fill colour where its sample is 0, so it is placed as a picture of that colour and
   * opacity, as pdf.js draws it (`paintImageMaskXObject` and its two folded forms in src/display/canvas.js). A fill that is a
   * pattern or a shading has no colour to give it and the stencil is left out.
   */
  private stencils(fn: number, args: unknown[] | undefined, place: number): void {
    const { ops, state } = this;
    const rgb = state.fill ?? state.ruleFill;
    if (state.smaskDepth > 0 || isEmptyClip(state.clip) || state.fillTransparent || state.fillAlpha <= 0 || rgb === null) return;
    const stencil = { rgb, alpha: state.fillAlpha };
    const placeMask = (ctm: Matrix, mask: unknown): void => {
      const { data, width, height } = (mask ?? {}) as { data?: unknown; width?: unknown; height?: unknown };
      if (typeof width !== 'number' || typeof height !== 'number') return;
      this.addImage(ctm, width, height, place, { ...(typeof data === 'string' ? { objId: data } : { inline: mask }), stencil, square: standsSquare(this.viewport, ctm) });
    };
    if (fn === ops.paintImageMaskXObject) {
      placeMask(state.ctm, args?.[0]);
    } else if (fn === ops.paintImageMaskXObjectRepeat) {
      const matrix = matrixFromList([args?.[1], args?.[2], args?.[3], args?.[4], 0, 0]);
      const positions = args?.[5];
      if (matrix === null || !isNumberList(positions)) return;
      for (let i = 0; i + 1 < positions.length; i += 2) placeMask(multiply([matrix[0], matrix[1], matrix[2], matrix[3], positions[i], positions[i + 1]], state.ctm), args?.[0]);
    } else if (fn === ops.paintImageMaskXObjectGroup) {
      for (const mask of Array.isArray(args?.[0]) ? (args[0] as { transform?: unknown }[]) : []) {
        const matrix = matrixFromList(mask.transform);
        if (matrix !== null) placeMask(multiply(matrix, state.ctm), mask);
      }
    }
  }

  /** A stencil of one painted pixel (`paintSolidColorImageMask`) fills its unit square, so it is the filled rectangle `0 0 1 1 re f`, and a thin one a rule. */
  private solidStencil(place: number): void {
    const square = [PATH_MOVE_TO, 0, 0, PATH_LINE_TO, 1, 0, PATH_LINE_TO, 1, 1, PATH_LINE_TO, 0, 1, PATH_CLOSE];
    this.path([this.ops.fill, square], place);
  }

  /** Follows the font size and the scale of the text matrix, which together are the size glyphs are shown at; whether `fn` is an operator that sets either. */
  private followTextSize(fn: number, args: unknown[] | undefined): boolean {
    const { ops } = this;
    if (fn === ops.setFont) {
      const size = args?.[1];
      if (typeof size === 'number' && Number.isFinite(size)) this.state = { ...this.state, fontSize: size };
    } else if (fn === ops.setTextMatrix) {
      // pdf.js passes the matrix as one typed array of six numbers, not as six operands.
      const matrix = args?.[0];
      if (isNumberList(matrix) && matrix.length >= 2) this.textScale = Math.hypot(matrix[0], matrix[1]);
    } else if (fn === ops.beginText) {
      this.textScale = 1;
    } else {
      return false;
    }
    return true;
  }

  private apply(fn: number, args: unknown[] | undefined): void {
    const { ops, state } = this;
    if (fn === ops.save) {
      this.pushState();
    } else if (fn === ops.restore) {
      this.popState();
    } else if (fn === ops.transform) {
      const m = matrixFromList(args);
      if (m !== null) this.state = { ...state, ctm: multiply(m, state.ctm) };
    } else if (fn === ops.paintFormXObjectBegin) {
      this.pushState();
      const formMatrix = matrixFromList(args?.[0]);
      const nextCtm = formMatrix !== null ? multiply(formMatrix, state.ctm) : state.ctm;
      let nextClip = state.clip;
      const formBBox = boxFromList(args?.[1]);
      if (formBBox !== null) {
        const clipped = transformBBoxToClip(formBBox, (pt) => this.collector.pagePoint(pt, nextCtm));
        if (clipped !== null) nextClip = intersectClip(nextClip, clipped);
      }
      this.state = { ...state, ctm: nextCtm, baseTransform: nextCtm, clip: nextClip };
      this.pendingClip = false;
    } else if (fn === ops.paintFormXObjectEnd || fn === ops.endGroup) {
      this.popState();
    } else if (fn === ops.beginGroup) {
      this.enterGroup(args?.[0]);
    } else if (fn === ops.clip || fn === ops.eoClip) {
      this.pendingClip = true;
    } else if (fn === ops.setLineWidth) {
      const width = args?.[0];
      if (typeof width === 'number' && Number.isFinite(width)) this.state = { ...state, lineWidth: width };
    } else if (this.glyphs && this.followTextSize(fn, args)) {
      // the operator set the size glyphs are shown at
    } else if (this.glyphs && this.showsText.has(fn)) {
      this.glyphs.show(args?.[fn === ops.nextLineSetSpacingShowText ? 2 : 0], state.fill, state.stroke, state.textMode, state.fontSize * this.textScale);
    } else {
      this.state = withColour(fn, args, ops, state, this.colour) ?? state;
    }
  }

  scan(list: OperatorListLike): OperatorScan {
    const { ops } = this;
    for (let i = 0; i < list.fnArray.length; i++) {
      const fn = list.fnArray[i];
      const args = list.argsArray[i];
      if (fn === ops.constructPath) this.path(args, i);
      else if (fn === ops.shadingFill) this.shading(args, i);
      else if (fn === ops.paintImageXObject || fn === ops.paintInlineImageXObject) this.image(fn, args, i);
      else if (fn === ops.paintSolidColorImageMask) this.solidStencil(i);
      else if (this.stencilOps.has(fn)) this.stencils(fn, args, i);
      else this.apply(fn, args);
    }
    if (this.shapes) attachDropShadows(this.shapes.shapes, this.images, this.softMaskShadows);
    return {
      rules: this.collector.rules,
      images: this.images,
      sources: this.sources,
      rulesTruncated: this.collector.truncated,
      ...(this.shapes ? { shapes: this.shapes.shapes } : {}),
      ...(this.glyphs ? { glyphs: this.glyphs } : {}),
    };
  }
}

function scanOperators(list: OperatorListLike, ops: Record<string, number>, viewport: Viewport, colour: boolean, pageObjs: PageObjectsLike | null = null): OperatorScan {
  return new OperatorScanner(ops, viewport, colour, pageObjs).scan(list);
}

/** The shapes and rules of a page (those with a place in the paint order) as the paint boxes that a run of stencil tiles must not be painted over. */
function paintBoxes(scan: OperatorScan): PaintBox[] {
  const boxes: PaintBox[] = (scan.shapes ?? []).map((shape) => ({ x0: shape.x0, y0: shape.y0, x1: shape.x1, y1: shape.y1, order: shape.z }));
  for (const rule of scan.rules) {
    if (rule.z === undefined) continue;
    const half = rule.thickness / 2;
    boxes.push({ x0: rule.x0 - half, y0: rule.y0 - half, x1: rule.x1 + half, y1: rule.y1 + half, order: rule.z });
  }
  return boxes;
}

/** How one page's content is read: whether its operator list is walked, where its images go, what an unmapped glyph becomes. */
export interface PageContentReading {
  readOperators: boolean;
  imageExtractor: ImageExtractor | null;
  /** The text a glyph without a Unicode value becomes; empty leaves it out. */
  unmappedMark: string;
  /** Also read the colours of the text and the shapes, and the paint order of rules and images. */
  colour?: boolean;
}

/**
 * Reads one page: its positioned text and, when the operator list is affordable, its fonts, ruling lines and images.
 * @throws PdfTextGeometryError when the page exceeds the item or text limits.
 */
export async function readPageContent(
  ops: Record<string, number>,
  page: ContentPage,
  content: PageTextContent,
  pageNumber: number,
  fonts: FontTable,
  { readOperators, imageExtractor, unmappedMark, colour = false }: PageContentReading
): Promise<PdfPageContent> {
  const viewport = page.getViewport({ scale: 1 });
  let scan: OperatorScan = { rules: [], images: [], sources: [], rulesTruncated: false };
  let operatorsSkipped = !readOperators;
  if (readOperators) {
    const list = await page.getOperatorList();
    if (list.fnArray.length > PDF_CONTENT_MAX_OPERATORS_PER_PAGE) operatorsSkipped = true;
    else scan = scanOperators(list, ops, viewport, colour, (page as { objs?: PageObjectsLike }).objs ?? null);
  }
  if (imageExtractor) await imageExtractor.attach(pageNumber - 1, page, scan.images, scan.sources, paintBoxes(scan));
  else if (scan.images.length > PDF_CONTENT_MAX_IMAGES_PER_PAGE) scan.images.length = PDF_CONTENT_MAX_IMAGES_PER_PAGE;
  // Fonts are described after the operator list is read: pdfjs resolves their names while it runs.
  const { items, unmapped, unmappedType3, bitmapType3Glyphs } = textItemsOf(page, content, viewport, fonts, pageNumber, { unmappedMark, colours: scan.glyphs ? new ItemColours(scan.glyphs.glyphs) : null });
  if (scan.shapes) markFillBehindLightText(items, scan.shapes);
  return {
    pageNumber,
    width: viewport.width,
    height: viewport.height,
    items,
    rules: scan.rules,
    images: scan.images,
    ...(scan.shapes ? { shapes: scan.shapes } : {}),
    unmappedGlyphs: unmapped,
    ...(unmappedType3 > 0 ? { unmappedType3Glyphs: unmappedType3 } : {}),
    ...(bitmapType3Glyphs > 0 ? { bitmapType3Glyphs } : {}),
    operatorsSkipped,
    rulesTruncated: scan.rulesTruncated,
  };
}
