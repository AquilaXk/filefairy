/**
 * Clean-room RFC 4180 delimited-text (CSV / TSV) parser and serializer.
 * Browser-safe (zero Node.js dependencies) and single-pass for high throughput.
 */

export interface DelimitedParseError {
  type: 'Quotes';
  code: 'InvalidQuotes' | 'MissingQuotes';
  message: string;
  row: number;
  index: number;
}

export interface DelimitedParseMeta {
  delimiter: string;
  linebreak: '\n' | '\r\n' | '\r';
  truncated: boolean;
  cursor: number;
}

export interface DelimitedParseResult {
  data: string[][];
  errors: DelimitedParseError[];
  meta: DelimitedParseMeta;
}

export interface DelimitedParseOptions {
  delimiter?: string;
  newline?: '\n' | '\r\n' | '\r';
  preview?: number;
  skipEmptyLines?: boolean | 'greedy';
}

export interface DelimitedUnparseOptions {
  delimiter?: string;
  newline?: string;
  escapeFormulae?: boolean | RegExp;
  quotes?: boolean | ((value: unknown, columnIndex: number) => boolean);
}

export type DelimitedUnparseInput =
  | readonly (readonly unknown[])[]
  | readonly Record<string, unknown>[]
  | { fields: readonly string[]; data: readonly (readonly unknown[])[] };

interface ScanConfig {
  delimCode: number;
  nlLen: number;
  nlCode0: number;
  nlCode1: number;
}

const DEFAULT_FORMULA_PATTERN = /^[=+\-@\t\r]/;
const QUOTE_CHAR = '"';
const QUOTE_CODE = 0x22;
const SPACE_CODE = 0x20;
const CR_CODE = 0x0d;
const LF_CODE = 0x0a;
const BOM_CODE = 0xfeff;
const GUESS_WINDOW_CHARS = 1024 * 1024;

/** Infers the record separator from the first 1 MiB outside quoted spans in a single pass. */
export function inferLineBreak(text: string): '\n' | '\r\n' | '\r' {
  const limit = Math.min(text.length, GUESS_WINDOW_CHARS);
  let firstCr = -1;
  let firstLf = -1;
  let crCount = 0;
  let crlfCount = 0;
  for (let i = 0; i < limit; i += 1) {
    const code = text.charCodeAt(i);
    if (code === QUOTE_CODE) {
      const close = text.indexOf(QUOTE_CHAR, i + 1);
      if (close !== -1 && close < limit) {
        i = close;
        continue;
      }
      // Unclosed quote: regex `/"([^]*?)"/gm` does not match it, so continue scanning.
    } else if (code === CR_CODE) {
      if (firstCr === -1) firstCr = i;
      crCount += 1;
      // Match original `byCr.filter((piece) => piece[0] === '\n')` after stripping quoted spans:
      // skip over any immediately following matched quoted span(s) to check if the next non-quoted char is `\n`.
      let nextPos = i + 1;
      while (nextPos < limit && text.charCodeAt(nextPos) === QUOTE_CODE) {
        const close = text.indexOf(QUOTE_CHAR, nextPos + 1);
        if (close !== -1 && close < limit) nextPos = close + 1;
        else break;
      }
      if (nextPos < limit && text.charCodeAt(nextPos) === LF_CODE) {
        crlfCount += 1;
      }
    } else if (code === LF_CODE) {
      if (firstLf === -1) firstLf = i;
    }
  }
  const lfAppearsFirst = firstLf !== -1 && (firstCr === -1 || firstLf < firstCr);
  if (crCount === 0 || lfAppearsFirst) return '\n';
  return crlfCount >= (crCount + 1) / 2 ? '\r\n' : '\r';
}

function isLineBreakAt(text: string, pos: number, cfg: ScanConfig): boolean {
  if (text.charCodeAt(pos) !== cfg.nlCode0) return false;
  return cfg.nlLen === 1 || (pos + 1 < text.length && text.charCodeAt(pos + 1) === cfg.nlCode1);
}

function isSkippablePostQuoteSpace(text: string, pos: number, cfg: ScanConfig): boolean {
  const code = text.charCodeAt(pos);
  if (code === cfg.delimCode || isLineBreakAt(text, pos, cfg)) return false;
  return code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0b || code === 0x0c;
}

const ENDED_BY_EOF = 0;
const ENDED_BY_DELIM = 1;
const ENDED_BY_NEWLINE = 2;

/** Reusable scratch for `readQuotedFieldInto` so parsing allocates zero per-cell token objects. */
interface ScanCursorState {
  value: string;
  nextCursor: number;
  endedBy: number;
}

function readQuotedFieldInto(
  text: string,
  start: number,
  rowIndex: number,
  cfg: ScanConfig,
  errors: DelimitedParseError[],
  out: ScanCursorState
): void {
  const len = text.length;
  let cursor = start + 1;
  let value = '';
  let chunkStart = cursor;

  while (cursor < len) {
    const qPos = text.indexOf(QUOTE_CHAR, cursor);
    if (qPos === -1) break;
    const afterQuote = qPos + 1;

    if (afterQuote < len && text.charCodeAt(afterQuote) === QUOTE_CODE) {
      value += text.slice(chunkStart, qPos) + QUOTE_CHAR;
      cursor = afterQuote + 1;
      chunkStart = cursor;
      continue;
    }

    if (afterQuote >= len) {
      out.value = value + text.slice(chunkStart, qPos);
      out.nextCursor = len;
      out.endedBy = ENDED_BY_EOF;
      return;
    }

    let probe = afterQuote;
    while (probe < len && isSkippablePostQuoteSpace(text, probe, cfg)) probe += 1;

    if (probe < len && text.charCodeAt(probe) === cfg.delimCode) {
      out.value = value + text.slice(chunkStart, qPos);
      out.nextCursor = probe + 1;
      out.endedBy = ENDED_BY_DELIM;
      return;
    }
    if (probe < len && isLineBreakAt(text, probe, cfg)) {
      out.value = value + text.slice(chunkStart, qPos);
      out.nextCursor = probe + cfg.nlLen;
      out.endedBy = ENDED_BY_NEWLINE;
      return;
    }

    errors.push({
      type: 'Quotes',
      code: 'InvalidQuotes',
      message: 'Trailing quote on quoted field is malformed',
      row: rowIndex,
      index: qPos,
    });
    cursor = afterQuote;
  }

  errors.push({
    type: 'Quotes',
    code: 'MissingQuotes',
    message: 'Quoted field unterminated',
    row: rowIndex,
    index: start,
  });
  out.value = value + text.slice(chunkStart);
  out.nextCursor = len;
  out.endedBy = ENDED_BY_EOF;
}

/** Parses RFC 4180 delimited text into string rows with quote diagnostics and optional preview truncation. */
export function parseDelimited(text: string, options: DelimitedParseOptions = {}): DelimitedParseResult {
  const delimiter = options.delimiter || ',';
  const linebreak = options.newline ?? inferLineBreak(text);
  const preview = options.preview ?? 0;
  const skipEmpty = options.skipEmptyLines ?? false;

  const data: string[][] = [];
  const errors: DelimitedParseError[] = [];
  const len = text.length;
  let cursor = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (cursor >= len) {
    return { data, errors, meta: { delimiter, linebreak, truncated: false, cursor } };
  }

  const delimChar = delimiter[0];
  const nlLen = linebreak.length;
  const cfg: ScanConfig = {
    delimCode: delimiter.charCodeAt(0),
    nlLen,
    nlCode0: linebreak.charCodeAt(0),
    nlCode1: nlLen > 1 ? linebreak.charCodeAt(1) : -1,
  };

  let rowIndex = 0;
  let truncated = false;
  let row: string[] = [];
  const scratch: ScanCursorState = { value: '', nextCursor: 0, endedBy: ENDED_BY_EOF };

  const finishRow = (endedByNewline: boolean): boolean => {
    const isBlank =
      skipEmpty === 'greedy'
        ? row.every((cell) => cell.trim() === '')
        : row.length === 1 && row[0] === '';
    if (!(skipEmpty && isBlank)) data.push(row);
    row = [];
    rowIndex += 1;
    if (preview > 0 && data.length >= preview) {
      truncated = endedByNewline || cursor < len;
      return true;
    }
    return false;
  };

  let nextDelim = text.indexOf(delimChar, cursor);
  let nextNl = text.indexOf(linebreak, cursor);

  while (cursor < len) {
    let endedBy: number;
    if (text.charCodeAt(cursor) === QUOTE_CODE) {
      readQuotedFieldInto(text, cursor, rowIndex, cfg, errors, scratch);
      row.push(scratch.value);
      cursor = scratch.nextCursor;
      endedBy = scratch.endedBy;
    } else {
      if (nextDelim !== -1 && nextDelim < cursor) {
        nextDelim = text.indexOf(delimChar, cursor);
      }
      if (nextNl !== -1 && nextNl < cursor) {
        nextNl = text.indexOf(linebreak, cursor);
      }
      if (nextDelim !== -1 && (nextNl === -1 || nextDelim < nextNl)) {
        row.push(text.slice(cursor, nextDelim));
        cursor = nextDelim + 1;
        endedBy = ENDED_BY_DELIM;
      } else if (nextNl !== -1) {
        row.push(text.slice(cursor, nextNl));
        cursor = nextNl + nlLen;
        endedBy = ENDED_BY_NEWLINE;
      } else {
        row.push(text.slice(cursor, len));
        cursor = len;
        endedBy = ENDED_BY_EOF;
      }
    }

    if (endedBy === ENDED_BY_DELIM) {
      if (cursor === len) {
        row.push('');
        finishRow(false);
        break;
      }
      continue;
    }
    if (finishRow(endedBy === ENDED_BY_NEWLINE)) break;
    if (endedBy === ENDED_BY_NEWLINE && cursor === len && !skipEmpty) {
      row.push('');
      finishRow(false);
    }
  }

  return { data, errors, meta: { delimiter, linebreak, truncated, cursor } };
}

function cellToString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? value : String(value);
}

function needsQuoting(text: string, delimiter: string): boolean {
  if (text.length === 0) return false;
  if (text.charCodeAt(0) === SPACE_CODE || text.charCodeAt(text.length - 1) === SPACE_CODE) return true;
  if (text.includes(QUOTE_CHAR) || text.includes(delimiter)) return true;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === CR_CODE || code === LF_CODE || code === BOM_CODE) return true;
  }
  return false;
}

interface SerializeConfig {
  delimiter: string;
  formulaPattern: RegExp | null;
  quotesOption: DelimitedUnparseOptions['quotes'];
}

function serializeCell(rawValue: unknown, colIndex: number, cfg: SerializeConfig): string {
  let str = cellToString(rawValue);
  let forceQuote = false;

  if (cfg.formulaPattern !== null && cfg.formulaPattern.test(str)) {
    str = `'${str}`;
    forceQuote = true;
  } else if (cfg.quotesOption === true) {
    forceQuote = true;
  } else if (typeof cfg.quotesOption === 'function') {
    forceQuote = cfg.quotesOption(rawValue, colIndex);
  }

  if (forceQuote || needsQuoting(str, cfg.delimiter)) {
    return `${QUOTE_CHAR}${str.replace(/"/g, '""')}${QUOTE_CHAR}`;
  }
  return str;
}

function serializeRow(row: readonly unknown[], cfg: SerializeConfig): string {
  const parts = new Array<string>(row.length);
  for (let i = 0; i < row.length; i += 1) {
    parts[i] = serializeCell(row[i], i, cfg);
  }
  return parts.join(cfg.delimiter);
}

function resolveFormulaPattern(opt: DelimitedUnparseOptions['escapeFormulae']): RegExp | null {
  if (opt instanceof RegExp) return opt;
  return opt === true ? DEFAULT_FORMULA_PATTERN : null;
}

function normalizeUnparseInput(input: DelimitedUnparseInput): { fields: readonly string[] | null; rows: readonly (readonly unknown[])[] } {
  if (!Array.isArray(input)) {
    const structured = input as { fields: readonly string[]; data: readonly (readonly unknown[])[] };
    return { fields: structured.fields, rows: structured.data };
  }
  if (input.length === 0) return { fields: null, rows: [] };
  if (Array.isArray(input[0])) {
    return { fields: null, rows: input as readonly (readonly unknown[])[] };
  }
  const records = input as readonly Record<string, unknown>[];
  const fieldSet = new Set<string>();
  const fields: string[] = [];
  for (const rec of records) {
    for (const key of Object.keys(rec)) {
      if (!fieldSet.has(key)) {
        fieldSet.add(key);
        fields.push(key);
      }
    }
  }
  const rows = records.map((rec) => fields.map((field) => (Object.prototype.hasOwnProperty.call(rec, field) ? rec[field] : undefined)));
  return { fields, rows };
}

/** Serializes arrays, object records, or `{ fields, data }` tables into RFC 4180 delimited text. */
export function unparseDelimited(input: DelimitedUnparseInput, options: DelimitedUnparseOptions = {}): string {
  const cfg: SerializeConfig = {
    delimiter: options.delimiter || ',',
    formulaPattern: resolveFormulaPattern(options.escapeFormulae),
    quotesOption: options.quotes,
  };
  const newline = options.newline ?? '\r\n';
  const { fields, rows } = normalizeUnparseInput(input);
  const lines: string[] = [];

  if (fields !== null && fields.length > 0) {
    const headerLine = serializeRow(fields, cfg);
    if (rows.length === 0) return `${headerLine}${newline}`;
    lines.push(headerLine);
  }
  for (const row of rows) {
    lines.push(serializeRow(row, cfg));
  }
  return lines.join(newline);
}
