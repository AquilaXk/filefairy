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

interface FieldToken {
  value: string;
  nextCursor: number;
  endedBy: 'delimiter' | 'newline' | 'eof';
  errors?: DelimitedParseError[];
}

const DEFAULT_FORMULA_PATTERN = /^[=+\-@\t\r]/;
const QUOTE_CHAR = '"';
const QUOTE_CODE = 0x22;
const SPACE_CODE = 0x20;
const CR_CODE = 0x0d;
const LF_CODE = 0x0a;
const BOM_CODE = 0xfeff;
const GUESS_WINDOW_CHARS = 1024 * 1024;
const QUOTED_SPAN_PATTERN = /"([^]*?)"/gm;

/** Infers the record separator from the first 1 MiB outside quoted spans. */
export function inferLineBreak(text: string): '\n' | '\r\n' | '\r' {
  const windowText = text.substring(0, GUESS_WINDOW_CHARS).replace(QUOTED_SPAN_PATTERN, '');
  const byCr = windowText.split('\r');
  const byLf = windowText.split('\n');
  const lfAppearsFirst = byLf.length > 1 && byLf[0].length < byCr[0].length;
  if (byCr.length === 1 || lfAppearsFirst) return '\n';
  const piecesStartingWithLf = byCr.filter((piece) => piece[0] === '\n').length;
  return piecesStartingWithLf >= byCr.length / 2 ? '\r\n' : '\r';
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

function readQuotedField(text: string, start: number, rowIndex: number, cfg: ScanConfig): FieldToken {
  const len = text.length;
  const errors: DelimitedParseError[] = [];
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
      return { value: value + text.slice(chunkStart, qPos), nextCursor: len, endedBy: 'eof', errors };
    }

    let probe = afterQuote;
    while (probe < len && isSkippablePostQuoteSpace(text, probe, cfg)) probe += 1;

    if (probe < len && text.charCodeAt(probe) === cfg.delimCode) {
      return { value: value + text.slice(chunkStart, qPos), nextCursor: probe + 1, endedBy: 'delimiter', errors };
    }
    if (probe < len && isLineBreakAt(text, probe, cfg)) {
      return { value: value + text.slice(chunkStart, qPos), nextCursor: probe + cfg.nlLen, endedBy: 'newline', errors };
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
  return { value: value + text.slice(chunkStart), nextCursor: len, endedBy: 'eof', errors };
}

function readUnquotedField(text: string, start: number, cfg: ScanConfig): FieldToken {
  const len = text.length;
  let cursor = start;
  while (cursor < len) {
    const code = text.charCodeAt(cursor);
    if (code === cfg.delimCode) {
      return { value: text.slice(start, cursor), nextCursor: cursor + 1, endedBy: 'delimiter' };
    }
    if (code === cfg.nlCode0 && isLineBreakAt(text, cursor, cfg)) {
      return { value: text.slice(start, cursor), nextCursor: cursor + cfg.nlLen, endedBy: 'newline' };
    }
    cursor += 1;
  }
  return { value: text.slice(start, len), nextCursor: len, endedBy: 'eof' };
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

  const cfg: ScanConfig = {
    delimCode: delimiter.charCodeAt(0),
    nlLen: linebreak.length,
    nlCode0: linebreak.charCodeAt(0),
    nlCode1: linebreak.length > 1 ? linebreak.charCodeAt(1) : -1,
  };

  let rowIndex = 0;
  let truncated = false;
  let row: string[] = [];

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

  while (cursor < len) {
    const token =
      text.charCodeAt(cursor) === QUOTE_CODE
        ? readQuotedField(text, cursor, rowIndex, cfg)
        : readUnquotedField(text, cursor, cfg);
    if (token.errors && token.errors.length > 0) errors.push(...token.errors);
    row.push(token.value);
    cursor = token.nextCursor;

    if (token.endedBy === 'delimiter') {
      if (cursor === len) {
        row.push('');
        finishRow(false);
        break;
      }
      continue;
    }
    if (finishRow(token.endedBy === 'newline')) break;
    if (token.endedBy === 'newline' && cursor === len && !skipEmpty) {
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
