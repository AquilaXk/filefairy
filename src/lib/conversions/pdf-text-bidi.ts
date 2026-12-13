// ---------------------------------------------------------------------------------------------
// Bidirectional order
// ---------------------------------------------------------------------------------------------

/** Scripts written right to left; the lookahead keeps their digits and marks out of the letter tests. */
const RIGHT_TO_LEFT_SCRIPT = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
export const RIGHT_TO_LEFT_LETTER = /(?=\p{L})[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
/** Scripts whose letters are Arabic letters (bidirectional class AL): a number after one is an Arabic number. */
const ARABIC_SCRIPT = /[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}]/u;
export const ANY_LETTER = /\p{L}/u;
const COMBINING_MARK = /\p{M}/u;
/** Arabic-Indic digits and the Arabic decimal and thousands separators (class AN). */
const ARABIC_NUMBER = /[\u0660-\u0669\u066b\u066c]/;
/** Digits of the European and extended Arabic-Indic sets (class EN). */
const EUROPEAN_NUMBER = /[0-9\u06f0-\u06f9]/;
/** Separators that stay part of a number between two digits: , . / : and the no-break space. */
const COMMON_SEPARATORS = new Set([',', '.', '/', ':', '\u00a0']);
/** Signs that stay part of a number between two digits. */
const NUMBER_SIGNS = new Set(['+', '-']);
/** Currency, percent and similar symbols that cling to an adjacent number. */
const NUMBER_TERMINATORS = /[\p{Sc}%#\u00b0\u00b1\u2030\u2032\u2033]/u;

/** Bidirectional classes of Unicode Annex 9 that matter here; N stands for every neutral. */
type BidiType = 'L' | 'R' | 'AL' | 'EN' | 'AN' | 'ES' | 'ET' | 'CS' | 'N' | 'M';

function asciiBidiType(code: number): BidiType {
  if (code >= 0x30 && code <= 0x39) return 'EN';
  if ((code | 32) >= 0x61 && (code | 32) <= 0x7a) return 'L';
  if (code === 0x2c || code === 0x2e || code === 0x2f || code === 0x3a) return 'CS';
  if (code === 0x2b || code === 0x2d) return 'ES';
  return code >= 0x23 && code <= 0x25 ? 'ET' : 'N';
}

function bidiType(unit: string): BidiType {
  const code = unit.charCodeAt(0);
  if (code <= 0x7f) return asciiBidiType(code);
  if (ARABIC_NUMBER.test(unit)) return 'AN';
  if (EUROPEAN_NUMBER.test(unit)) return 'EN';
  if (COMBINING_MARK.test(unit)) return 'M';
  if (ARABIC_SCRIPT.test(unit)) return 'AL';
  if (RIGHT_TO_LEFT_SCRIPT.test(unit)) return 'R';
  if (ANY_LETTER.test(unit)) return 'L';
  if (COMMON_SEPARATORS.has(unit)) return 'CS';
  if (NUMBER_SIGNS.has(unit)) return 'ES';
  if (NUMBER_TERMINATORS.test(unit)) return 'ET';
  return 'N';
}

function isNumberType(type: BidiType): boolean {
  return type === 'EN' || type === 'AN';
}

/** W2 and W3: a European number after an Arabic letter is an Arabic number; Arabic letters then count as right-to-left. */
function resolveArabicContext(types: BidiType[], base: BidiType): void {
  let lastStrong: BidiType = base;
  for (let i = 0; i < types.length; i++) {
    const type = types[i];
    if (type === 'L' || type === 'R' || type === 'AL') lastStrong = type;
    if (type === 'EN' && lastStrong === 'AL') types[i] = 'AN';
  }
  for (let i = 0; i < types.length; i++) {
    if (types[i] === 'AL') types[i] = 'R';
  }
}

/** W4: a single separator between two numbers of its kind joins them. */
function resolveSeparators(types: BidiType[]): void {
  for (let i = 1; i < types.length - 1; i++) {
    const before = types[i - 1];
    const type = types[i];
    if (before !== types[i + 1]) continue;
    if (before === 'EN' && (type === 'CS' || type === 'ES')) types[i] = 'EN';
    else if (before === 'AN' && type === 'CS') types[i] = 'AN';
  }
}

/** W5: a run of terminators next to a European number is part of it. */
function resolveTerminators(types: BidiType[]): void {
  for (let i = 0; i < types.length; ) {
    if (types[i] !== 'ET') {
      i++;
      continue;
    }
    let end = i;
    while (end < types.length && types[end] === 'ET') end++;
    const touchesNumber = (i > 0 && types[i - 1] === 'EN') || (end < types.length && types[end] === 'EN');
    if (touchesNumber) types.fill('EN', i, end);
    i = end;
  }
}

/** W6 and W7: leftover separators and terminators are neutral, and a European number after left-to-right text is left-to-right. */
function resolveRemainingWeak(types: BidiType[], base: BidiType): void {
  let lastStrong: BidiType = base;
  for (let i = 0; i < types.length; i++) {
    const type = types[i];
    if (type === 'L' || type === 'R') lastStrong = type;
    else if (type === 'EN' && lastStrong === 'L') types[i] = 'L';
    else if (type === 'CS' || type === 'ES' || type === 'ET') types[i] = 'N';
  }
}

/** The direction a neighbour counts as for neutrals: numbers count as right-to-left (N1). */
function strongDirection(type: BidiType): BidiType {
  if (isNumberType(type)) return 'R';
  return type;
}

/** N1 and N2: a run of neutrals takes the direction of the strong types on both sides when they agree, otherwise the paragraph's. */
function resolveNeutrals(types: BidiType[], base: BidiType): BidiType[] {
  const resolved = types.slice();
  for (let i = 0; i < types.length; ) {
    if (types[i] !== 'N') {
      i++;
      continue;
    }
    let end = i;
    while (end < types.length && types[end] === 'N') end++;
    const before = i > 0 ? strongDirection(types[i - 1]) : base;
    const after = end < types.length ? strongDirection(types[end]) : base;
    resolved.fill(before === after ? before : base, i, end);
    i = end;
  }
  return resolved;
}

/** Embedding levels: even levels run left to right, odd ones right to left; a number or left-to-right text inside right-to-left text sits one level higher. */
const LEVEL_LTR = 0;
const LEVEL_RTL = 1;
const LEVEL_NUMBER = 2;

/** The level of a resolved strong or number type in a paragraph of the given direction (rules I1 and I2). */
function levelOf(type: BidiType, baseRightToLeft: boolean): number {
  if (type === 'R') return LEVEL_RTL;
  if (isNumberType(type)) return LEVEL_NUMBER;
  if (baseRightToLeft) return LEVEL_NUMBER;
  return LEVEL_LTR;
}

/** The lowest level whose runs are reversed (rule L2): the lowest odd level, or none when there is no odd level. */
function lowestReversedLevel(baseRightToLeft: boolean, lowestOdd: number, highest: number): number {
  if (baseRightToLeft) return LEVEL_RTL;
  if (Number.isFinite(lowestOdd)) return lowestOdd;
  return highest + 1;
}

/** Reverses, from the highest level down to `floor`, every run of units at that level or above. */
function reverseByLevels(levels: number[], floor: number, highest: number): number[] {
  const order = Array.from({ length: levels.length }, (_, i) => i);
  for (let level = highest; level >= floor; level--) {
    for (let i = 0; i < order.length; ) {
      if (levels[order[i]] < level) {
        i++;
        continue;
      }
      let end = i;
      while (end < order.length && levels[order[end]] >= level) end++;
      for (let a = i, b = end - 1; a < b; a++, b--) [order[a], order[b]] = [order[b], order[a]];
      i = end;
    }
  }
  return order;
}

export interface VisualOrder {
  /** Logical unit index of each visual position. */
  order: number[];
  hasRight: boolean;
  hasLeft: boolean;
}

/** W1 and the initial classes: a mark takes the class of the unit before it. */
function initialTypes(text: string, base: BidiType): BidiType[] {
  const types: BidiType[] = new Array<BidiType>(text.length);
  let previous: BidiType = base;
  for (let i = 0; i < text.length; i++) {
    let type = bidiType(text[i]);
    if (type === 'M') type = previous;
    types[i] = type;
    previous = type;
  }
  return types;
}

/**
 * Visual order of `text` by a compact form of the Unicode bidirectional algorithm (Annex 9, one paragraph,
 * no embeddings or isolates): weak types (W1 to W7), neutrals (N1, N2), levels (I1, I2) and reversal (L2).
 */
export function visualOrder(text: string, baseRightToLeft: boolean): VisualOrder {
  const base: BidiType = baseRightToLeft ? 'R' : 'L';
  const types = initialTypes(text, base);
  const hasRight = types.some((type) => type === 'R' || type === 'AL');
  const hasLeft = types.includes('L');
  resolveArabicContext(types, base);
  resolveSeparators(types);
  resolveTerminators(types);
  resolveRemainingWeak(types, base);
  const levels = resolveNeutrals(types, base).map((type) => levelOf(type, baseRightToLeft));
  let highest = LEVEL_LTR;
  let lowestOdd = Number.POSITIVE_INFINITY;
  for (const level of levels) {
    highest = Math.max(highest, level);
    if (level % 2 === 1) lowestOdd = Math.min(lowestOdd, level);
  }
  const order = reverseByLevels(levels, lowestReversedLevel(baseRightToLeft, lowestOdd, highest), highest);
  return { order, hasRight, hasLeft };
}

