/**
 * Clean-room implementation of Excel `XLOOKUP` and `XMATCH` lookup functions
 * per the Microsoft Excel function specification (docs/policy-decisions.md, entry 365).
 */
import FormulaParser from './vendor/fast-formula-parser';

const { FormulaError, WildCard } = FormulaParser;

type MatchMode = -1 | 0 | 1 | 2;
type SearchMode = -2 | -1 | 1 | 2;
type FormulaErr = InstanceType<typeof FormulaError>;

interface CellArg {
  value?: unknown;
  omitted?: boolean;
}

const VALID_MATCH_MODES: ReadonlySet<number> = new Set([-1, 0, 1, 2]);
const VALID_SEARCH_MODES: ReadonlySet<number> = new Set([-2, -1, 1, 2]);

/** Excel value type sort order: numbers < text < booleans < everything else. */
function typeRank(value: unknown): number {
  switch (typeof value) {
    case 'number':
      return 0;
    case 'string':
      return 1;
    case 'boolean':
      return 2;
    default:
      return 3;
  }
}

/** Coerces an empty cell (`null`/`undefined`) to the zero value matching the peer cell's type. */
function coerceEmpty(candidate: unknown, peer: unknown): unknown {
  if (candidate !== null && candidate !== undefined) return candidate;
  if (typeof peer === 'string') return '';
  if (typeof peer === 'boolean') return false;
  return 0;
}

/** Compares two spreadsheet cell values using Excel's cross-type ordering and case-insensitive text rules. */
function compareCells(rawLeft: unknown, rawRight: unknown): -1 | 0 | 1 {
  const left = coerceEmpty(rawLeft, rawRight);
  const right = coerceEmpty(rawRight, left);

  const leftRank = typeRank(left);
  const rightRank = typeRank(right);
  if (leftRank !== rightRank) return leftRank < rightRank ? -1 : 1;

  if (typeof left === 'number') {
    const rightNum = right as number;
    if (Math.abs(rightNum - left) < Number.EPSILON) return 0;
    return left < rightNum ? -1 : 1;
  }

  if (typeof left === 'string') {
    const a = left.toUpperCase();
    const b = (right as string).toUpperCase();
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }

  if (typeof left === 'boolean') {
    const rightBool = right as boolean;
    if (left === rightBool) return 0;
    return left ? 1 : -1;
  }

  return 0;
}

/** Flattens a 1-row, 1-column, or scalar formula argument into a 1D array; rejects 2D matrices. */
function extractVector(arg: CellArg | null): unknown[] | null {
  const val = arg?.value;
  if (!Array.isArray(val)) return [val];
  const matrix = val as unknown[][];
  if (matrix.length === 1) return matrix[0];
  const column: unknown[] = [];
  for (const row of matrix) {
    if (!Array.isArray(row) || row.length !== 1) return null;
    column.push(row[0]);
  }
  return column;
}

function parseOptionalInt(arg: CellArg | null | undefined): number | undefined | FormulaErr {
  if (!arg || arg.omitted) return undefined;
  const raw = arg.value;
  if (raw instanceof FormulaError) return raw;
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  const num = typeof raw === 'string' && raw.trim().length > 0 ? Number(raw) : raw;
  if (typeof num !== 'number' || !Number.isFinite(num)) return FormulaError.VALUE;
  return Math.floor(num);
}

function parseLookupModes(
  matchArg?: CellArg | null,
  searchArg?: CellArg | null
): { matchMode: MatchMode; searchMode: SearchMode } | FormulaErr {
  const match = parseOptionalInt(matchArg);
  if (match instanceof FormulaError) return match;
  const search = parseOptionalInt(searchArg);
  if (search instanceof FormulaError) return search;

  const matchMode = match ?? 0;
  const searchMode = search ?? 1;
  if (!VALID_MATCH_MODES.has(matchMode) || !VALID_SEARCH_MODES.has(searchMode)) {
    return FormulaError.VALUE;
  }
  return { matchMode: matchMode as MatchMode, searchMode: searchMode as SearchMode };
}

function findMatchingIndex(
  needle: unknown,
  haystack: readonly unknown[],
  matchMode: MatchMode,
  searchMode: SearchMode
): number {
  const reverse = searchMode === -1 || searchMode === -2;
  const start = reverse ? haystack.length - 1 : 0;
  const step = reverse ? -1 : 1;

  if (matchMode === 0) {
    for (let i = start; i >= 0 && i < haystack.length; i += step) {
      if (compareCells(haystack[i], needle) === 0) return i;
    }
    return -1;
  }

  if (matchMode === 2) {
    const wildcardRe = typeof needle === 'string' ? WildCard.toExactRegex(needle) : null;
    for (let i = start; i >= 0 && i < haystack.length; i += step) {
      const cell = haystack[i];
      const matched = wildcardRe !== null ? typeof cell === 'string' && wildcardRe.test(cell) : compareCells(cell, needle) === 0;
      if (matched) return i;
    }
    return -1;
  }

  // Exact match preferred; otherwise closest value in direction `matchMode` (-1 = next smaller, +1 = next larger).
  let bestFallback = -1;
  for (let i = start; i >= 0 && i < haystack.length; i += step) {
    const candidate = haystack[i];
    const cmp = compareCells(candidate, needle);
    if (cmp === 0) return i;
    if (cmp === matchMode && (bestFallback < 0 || compareCells(haystack[bestFallback], candidate) === matchMode)) {
      bestFallback = i;
    }
  }
  return bestFallback;
}

/** `XLOOKUP(lookup_value, lookup_array, return_array, [if_not_found], [match_mode], [search_mode])`. */
export function xlookup(...args: Array<CellArg | null>): unknown {
  if (args.length < 3 || args.length > 6) return FormulaError.NA;
  const needle = args[0]?.value;
  if (needle instanceof FormulaError) return needle;

  const modes = parseLookupModes(args[4], args[5]);
  if (modes instanceof FormulaError) return modes;

  const lookupVec = extractVector(args[1]);
  const returnVec = extractVector(args[2]);
  if (!lookupVec || !returnVec || lookupVec.length !== returnVec.length) return FormulaError.VALUE;

  const hit = findMatchingIndex(needle, lookupVec, modes.matchMode, modes.searchMode);
  if (hit >= 0) return returnVec[hit];

  const fallbackArg = args[3];
  return fallbackArg && !fallbackArg.omitted ? fallbackArg.value : FormulaError.NA;
}

/** `XMATCH(lookup_value, lookup_array, [match_mode], [search_mode])`. */
export function xmatch(...args: Array<CellArg | null>): unknown {
  if (args.length < 2 || args.length > 4) return FormulaError.NA;
  const needle = args[0]?.value;
  if (needle instanceof FormulaError) return needle;

  const modes = parseLookupModes(args[2], args[3]);
  if (modes instanceof FormulaError) return modes;

  const lookupVec = extractVector(args[1]);
  if (!lookupVec) return FormulaError.VALUE;

  const hit = findMatchingIndex(needle, lookupVec, modes.matchMode, modes.searchMode);
  return hit >= 0 ? hit + 1 : FormulaError.NA;
}
