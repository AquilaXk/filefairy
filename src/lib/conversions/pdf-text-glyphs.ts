/** How far ahead in the glyph stream to look for an item's glyphs after a mismatch. */
const GLYPH_RESYNC_WINDOW = 256;
/** After this many items in a row whose glyphs cannot be matched, matching stops for the rest of the page. */
const MAX_CONSECUTIVE_MISMATCHES = 16;
/** Glyph comparisons one item's matching may make per character of the item, resync attempts included ... */
const MATCH_STEPS_PER_CHAR = 8;
/** ... but at least this many, so short items can still search their whole resync window. */
const MATCH_STEPS_MIN = 4096;
/** Glyph comparisons all the matching of one page may make; beyond it items get equal shares. */
const MATCH_STEPS_PER_PAGE = 50_000_000;
/** PDF glyph widths are in thousandths of an em. */
const GLYPH_UNITS_PER_EM = 1000;
/** Weight of a gap pdfjs turned into a space, in em. */
const SYNTHETIC_SPACE_EM = 0.25;
const PERCENT_SCALE = 100;
const CH_SPACE = 0x20;
const CH_NBSP = 0xa0;
const FIRST_UNICODE_SPACE = 0x2000;
const LAST_UNICODE_SPACE = 0x200a;
const CH_IDEOGRAPHIC_SPACE = 0x3000;

/** One shown glyph: its text as the font maps it and in compatibility form, its advance in text-space units, and its width in em for vertical text. */
export interface Glyph {
  /** The glyph's text as the font reports it (a ligature stays one character). */
  text: string;
  /** The same text after NFKC normalisation, which is how pdfjs reports some characters in the item text. */
  folded: string;
  advance: number;
  cross: number;
  /** One em in text-space units (font size times horizontal scaling), used to weigh a synthetic space. */
  em: number;
  /** Text-space units a TJ adjustment of one thousandth moves the next glyph; negative for vertical text, which advances downwards. */
  adjustment: number;
}

/** The code point at `index` (0 past the end, which counts as white space). */
export function codeAt(text: string, index: number): number {
  return text.codePointAt(index) ?? 0;
}

export function isWordSpace(code: number): boolean {
  return (
    code <= CH_SPACE ||
    code === CH_NBSP ||
    (code >= FIRST_UNICODE_SPACE && code <= LAST_UNICODE_SPACE) ||
    code === CH_IDEOGRAPHIC_SPACE
  );
}

// ---------------------------------------------------------------------------------------------
// Glyph stream
// ---------------------------------------------------------------------------------------------

export interface OperatorList {
  fnArray: number[];
  argsArray: unknown[][];
}

interface TextState {
  fontSize: number;
  charSpacing: number;
  wordSpacing: number;
  scale: number;
}

/** A glyph as pdfjs lists it in the operator list. */
interface ShownGlyph {
  unicode: string;
  width: number;
  isSpace?: unknown;
  vmetric?: unknown;
}

function isShownGlyph(entry: unknown): entry is ShownGlyph {
  const glyph = entry as Partial<ShownGlyph> | null;
  return typeof glyph === 'object' && glyph !== null && typeof glyph.unicode === 'string' && typeof glyph.width === 'number';
}

/** The glyph for a shown character, with its advance under the text state. */
function glyphFor(entry: ShownGlyph, state: TextState): Glyph {
  const em = state.fontSize * state.scale;
  const vertical = Array.isArray(entry.vmetric) && typeof entry.vmetric[0] === 'number';
  let advance: number;
  if (vertical) {
    advance = (Math.abs((entry.vmetric as number[])[0]) / GLYPH_UNITS_PER_EM) * state.fontSize;
  } else {
    const spacing = state.charSpacing + (entry.isSpace === true ? state.wordSpacing : 0);
    advance = ((entry.width / GLYPH_UNITS_PER_EM) * state.fontSize + spacing) * state.scale;
  }
  const adjustment = (vertical ? -state.fontSize : em) / GLYPH_UNITS_PER_EM;
  return { text: entry.unicode, folded: entry.unicode.normalize('NFKC'), advance, cross: entry.width / GLYPH_UNITS_PER_EM, em, adjustment };
}

/** The glyphs and TJ adjustments of one text-showing operator. */
function showGlyphs(shown: unknown, state: TextState, glyphs: Glyph[]): void {
  if (!Array.isArray(shown)) return;
  for (const entry of shown) {
    if (typeof entry === 'number') {
      // A TJ adjustment moves the next glyph back by thousandths of an em; it is part of the previous advance.
      const previous = glyphs.at(-1);
      if (previous) previous.advance -= entry * previous.adjustment;
    } else if (isShownGlyph(entry)) {
      glyphs.push(glyphFor(entry, state));
    }
  }
}

type OperatorArguments = unknown[] | undefined;

function numberAt(args: OperatorArguments, index: number): number | undefined {
  const value = args?.[index];
  if (typeof value === 'number') return value;
  return undefined;
}

type StateUpdate = (state: TextState, args: OperatorArguments) => TextState;

const setFontSize: StateUpdate = (state, args) => {
  const fontSize = numberAt(args, 1);
  if (fontSize === undefined) return state;
  return { ...state, fontSize };
};

const setCharSpacing: StateUpdate = (state, args) => {
  const charSpacing = numberAt(args, 0);
  if (charSpacing === undefined) return state;
  return { ...state, charSpacing };
};

const setWordSpacing: StateUpdate = (state, args) => {
  const wordSpacing = numberAt(args, 0);
  if (wordSpacing === undefined) return state;
  return { ...state, wordSpacing };
};

const setHorizontalScale: StateUpdate = (state, args) => {
  const percent = numberAt(args, 0);
  if (percent === undefined) return state;
  return { ...state, scale: percent / PERCENT_SCALE };
};

/** The `"` operator sets word and character spacing, then shows its string. */
const setSpacingPair: StateUpdate = (state, args) => {
  const wordSpacing = numberAt(args, 0);
  const charSpacing = numberAt(args, 1);
  if (wordSpacing === undefined || charSpacing === undefined) return state;
  return { ...state, wordSpacing, charSpacing };
};

/** Which operand holds the shown string for each operator that shows text. */
const SHOWN_OPERAND_DEFAULT = 0;
const SHOWN_OPERAND_AFTER_SPACING = 2;

/** The glyphs of every text-showing operator on the page in drawing order, with their advances. */
export function collectGlyphs(operatorList: OperatorList, ops: Record<string, number>): Glyph[] {
  const updates = new Map<number, StateUpdate>([
    [ops.setFont, setFontSize],
    [ops.setCharSpacing, setCharSpacing],
    [ops.setWordSpacing, setWordSpacing],
    [ops.setHScale, setHorizontalScale],
    [ops.nextLineSetSpacingShowText, setSpacingPair],
  ]);
  const shownOperand = new Map<number, number>([
    [ops.showText, SHOWN_OPERAND_DEFAULT],
    [ops.showSpacedText, SHOWN_OPERAND_DEFAULT],
    [ops.nextLineShowText, SHOWN_OPERAND_DEFAULT],
    [ops.nextLineSetSpacingShowText, SHOWN_OPERAND_AFTER_SPACING],
  ]);
  const glyphs: Glyph[] = [];
  const saved: TextState[] = [];
  let state: TextState = { fontSize: 1, charSpacing: 0, wordSpacing: 0, scale: 1 };

  operatorList.fnArray.forEach((fn, index) => {
    const args = operatorList.argsArray[index];
    if (fn === ops.save) {
      saved.push({ ...state });
      return;
    }
    if (fn === ops.restore) {
      state = saved.pop() ?? state;
      return;
    }
    state = updates.get(fn)?.(state, args) ?? state;
    const operand = shownOperand.get(fn);
    if (operand !== undefined) showGlyphs(args?.[operand], state, glyphs);
  });
  return glyphs;
}

interface Match {
  /** Advance per UTF-16 unit of the matched string. */
  advance: number[];
  /** Glyph width in em per unit (vertical text). */
  cross: number[];
  next: number;
}

interface MatchBudget {
  left: number;
}

/** The text of `glyph` that `target` has at `at`: as the font reports it, else in compatibility form, else null. */
function glyphTextAt(target: string, glyph: Glyph, at: number): string | null {
  if (target.startsWith(glyph.text, at)) return glyph.text;
  if (glyph.folded !== glyph.text && target.startsWith(glyph.folded, at)) return glyph.folded;
  return null;
}

/** Writes the share of one matched glyph into the per-unit arrays, if they are wanted. */
function spreadGlyph(out: MatchSpread | null, at: number, glyph: Glyph, shown: string): void {
  if (!out) return;
  for (let i = 0; i < shown.length; i++) {
    out.advance[at + i] = glyph.advance / shown.length;
    out.cross[at + i] = glyph.cross;
  }
}

/** Writes the weight of a space pdfjs added between glyphs; it is not a glyph of its own. */
function spreadSyntheticSpace(out: MatchSpread | null, at: number, glyph: Glyph): void {
  if (!out) return;
  out.advance[at] = SYNTHETIC_SPACE_EM * glyph.em;
  out.cross[at] = SYNTHETIC_SPACE_EM;
}

interface MatchSpread {
  advance: number[];
  cross: number[];
}

/**
 * Walks the glyphs from `start` over `target`, writing each unit's advance and width into `out` when given.
 * Returns the index after the last glyph used, or -1 when the glyphs do not spell `target` or the budget
 * ran out. Allocates nothing, so a failed attempt costs only its steps.
 */
function walkGlyphs(target: string, glyphs: Glyph[], start: number, budget: MatchBudget, out: MatchSpread | null): number {
  let at = 0;
  let index = start;
  while (at < target.length) {
    if (index >= glyphs.length || budget.left-- <= 0) return -1;
    const glyph = glyphs[index];
    const shown = glyphTextAt(target, glyph, at);
    if (shown === '') {
      index++;
    } else if (shown !== null) {
      spreadGlyph(out, at, glyph, shown);
      at += shown.length;
      index++;
    } else if (isWordSpace(codeAt(target, at))) {
      spreadSyntheticSpace(out, at, glyph);
      at++;
    } else {
      return -1;
    }
  }
  return index;
}

export interface Cursor {
  glyphs: Glyph[];
  next: number;
  failures: number;
  /** Glyph comparisons made so far on this page. */
  steps: number;
}

/** Spreads the glyphs from the cursor over `target` (searching ahead after a mismatch), or null when they do not spell it. */
export function matchFromCursor(target: string, cursor: Cursor): Match | null {
  if (cursor.glyphs.length === 0 || cursor.failures >= MAX_CONSECUTIVE_MISMATCHES) return null;
  const budget: MatchBudget = {
    left: Math.min(Math.max(MATCH_STEPS_MIN, MATCH_STEPS_PER_CHAR * target.length), MATCH_STEPS_PER_PAGE - cursor.steps),
  };
  const allowed = budget.left;
  let found = -1;
  let from = cursor.next;
  for (let offset = 0; offset <= GLYPH_RESYNC_WINDOW && budget.left > 0; offset++) {
    from = cursor.next + offset;
    found = walkGlyphs(target, cursor.glyphs, from, budget, null);
    if (found >= 0) break;
  }
  cursor.steps += allowed - Math.max(budget.left, 0);
  if (found < 0) {
    cursor.failures++;
    return null;
  }
  const matched: Match = { advance: new Array<number>(target.length).fill(0), cross: new Array<number>(target.length).fill(0), next: found };
  walkGlyphs(target, cursor.glyphs, from, { left: Number.POSITIVE_INFINITY }, matched);
  cursor.steps += target.length;
  cursor.failures = 0;
  cursor.next = found;
  return matched;
}

