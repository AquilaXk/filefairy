import { DataLimitExceededError, DataParseError } from '../types';
function positionOf(text: string, index: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: index - lineStart + 1 };
}

/**
 * Clean-room TOML v1.0.0 parser and serializer written directly from the TOML v1.0.0 ABNF
 * specification. Preserves 64-bit signed integers (BigInt outside safe JS integer range),
 * negative zero (-0.0), RFC 3339 offset/local dates and times, and enforces strict TOML 1.0
 * grammar, table-redefinition rules, and nesting-depth bounds.
 */

export interface TomlParseOptions {
  maxDepth?: number;
}

export interface TomlStringifyOptions {
  maxDepth?: number;
}

const DEFAULT_MAX_DEPTH = 64;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;
const DECIMAL_INT_RE = /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/;
const HEX_INT_RE = /^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/;
const OCT_INT_RE = /^0o[0-7](?:_?[0-7])*$/;
const BIN_INT_RE = /^0b[01](?:_?[01])*$/;
const FLOAT_RE = /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)$/;
const OFFSET_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})([Tt ])(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})([Tt ])(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/;
const LOCAL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const SIMPLE_ESCAPES: Record<string, string> = {
  b: '\b',
  t: '\t',
  n: '\n',
  f: '\f',
  r: '\r',
  '"': '"',
  '\\': '\\',
};

type TableOrigin = 'root' | 'explicit' | 'implicit' | 'dotted' | 'inline';

interface TableMeta {
  origin: TableOrigin;
  /** Table scope that created this dotted table (dotted tables can only be extended within their owning scope). */
  dottedScope?: Record<string, unknown>;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12) return false;
  const maxDay = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1];
  return day >= 1 && day <= maxDay;
}

function isValidTime(hour: number, minute: number, second: number): boolean {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function isBareKeyChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x5f ||
    code === 0x2d
  );
}

function isWs(code: number): boolean {
  return code === 0x20 || code === 0x09;
}

function isDisallowedControl(code: number): boolean {
  return (code <= 0x08) || (code >= 0x0a && code <= 0x1f) || code === 0x7f;
}

function isDisallowedMultilineControl(code: number): boolean {
  return (code <= 0x08) || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f;
}

function normalizeFracSeconds(frac: string | undefined): string {
  if (frac === undefined) return '';
  const trimmed = frac.length > 3 ? frac.slice(0, 3) : frac;
  return `.${trimmed}`;
}

function makeTable(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function isPlainTable(val: unknown): val is Record<string, unknown> {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function hasKey(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

class Toml10Parser {
  private pos = 0;
  private readonly len: number;
  private readonly maxDepth: number;
  private readonly root: Record<string, unknown> = makeTable();
  private currentTable: Record<string, unknown>;
  private readonly tableMeta = new WeakMap<Record<string, unknown>, TableMeta>();
  private readonly aotArrays = new WeakSet<unknown[]>();

  constructor(private readonly text: string, maxDepth: number) {
    this.len = text.length;
    this.maxDepth = maxDepth;
    this.currentTable = this.root;
    this.tableMeta.set(this.root, { origin: 'root' });
  }

  private fail(at: number, reason: string): never {
    const { line, column } = positionOf(this.text, at);
    throw new DataParseError(`TOML parsing failed: ${reason} at line ${line}, column ${column}.`, { line, column });
  }

  private skipWs(): void {
    while (this.pos < this.len && isWs(this.text.charCodeAt(this.pos))) this.pos += 1;
  }

  private skipComment(): void {
    this.pos += 1; // skip '#'
    while (this.pos < this.len) {
      const code = this.text.charCodeAt(this.pos);
      if (code === 0x0a) return;
      if (code === 0x0d) {
        if (this.pos + 1 < this.len && this.text.charCodeAt(this.pos + 1) === 0x0a) return;
        this.fail(this.pos, 'bare carriage return in comment is not allowed');
      }
      if (isDisallowedControl(code)) {
        this.fail(this.pos, `invalid control character U+${code.toString(16).toUpperCase().padStart(4, '0')} in comment`);
      }
      this.pos += 1;
    }
  }

  private consumeNewline(): boolean {
    if (this.pos >= this.len) return false;
    const code = this.text.charCodeAt(this.pos);
    if (code === 0x0a) {
      this.pos += 1;
      return true;
    }
    if (code === 0x0d) {
      if (this.pos + 1 < this.len && this.text.charCodeAt(this.pos + 1) === 0x0a) {
        this.pos += 2;
        return true;
      }
      this.fail(this.pos, 'bare carriage return is not allowed');
    }
    return false;
  }

  private skipWsAndNewlines(): void {
    while (this.pos < this.len) {
      this.skipWs();
      if (this.pos >= this.len) break;
      const code = this.text.charCodeAt(this.pos);
      if (code === 0x23) {
        this.skipComment();
      } else if (!this.consumeNewline()) {
        break;
      }
    }
  }

  private expectLineEnd(): void {
    this.skipWs();
    if (this.pos >= this.len) return;
    const code = this.text.charCodeAt(this.pos);
    if (code === 0x23) {
      this.skipComment();
    }
    if (this.pos >= this.len) return;
    if (!this.consumeNewline()) {
      this.fail(this.pos, 'expected newline or end of file');
    }
  }

  parse(): Record<string, unknown> {
    while (this.pos < this.len) {
      this.skipWsAndNewlines();
      if (this.pos >= this.len) break;
      const ch = this.text.charCodeAt(this.pos);
      if (ch === 0x5b) {
        this.parseTableHeader();
      } else {
        this.parseKeyValue(this.currentTable, 0);
        this.expectLineEnd();
      }
    }
    return this.root;
  }

  private parseTableHeader(): void {
    const start = this.pos;
    const isArrayTable = this.pos + 1 < this.len && this.text.charCodeAt(this.pos + 1) === 0x5b;
    this.pos += isArrayTable ? 2 : 1;
    this.skipWs();
    const keys = this.parseKeyPath();
    this.skipWs();
    if (isArrayTable) {
      if (this.pos + 1 >= this.len || this.text.charCodeAt(this.pos) !== 0x5d || this.text.charCodeAt(this.pos + 1) !== 0x5d) {
        this.fail(this.pos, 'expected "]]" to close array table header');
      }
      this.pos += 2;
    } else {
      if (this.pos >= this.len || this.text.charCodeAt(this.pos) !== 0x5d) {
        this.fail(this.pos, 'expected "]" to close table header');
      }
      this.pos += 1;
    }
    this.expectLineEnd();
    if (keys.length > this.maxDepth) {
      throw new DataLimitExceededError(`TOML nesting depth exceeds maximum of ${this.maxDepth}.`);
    }
    this.currentTable = isArrayTable ? this.openArrayTable(keys, start) : this.openStandardTable(keys, start);
  }

  private traverseHeaderParents(keys: readonly string[], start: number): Record<string, unknown> {
    let node = this.root;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const seg = keys[i];
      if (!hasKey(node, seg)) {
        const child = makeTable();
        this.tableMeta.set(child, { origin: 'implicit' });
        node[seg] = child;
        node = child;
        continue;
      }
      const existing = node[seg];
      if (Array.isArray(existing)) {
        if (!this.aotArrays.has(existing) || existing.length === 0) {
          this.fail(start, `cannot define table under static array "${seg}"`);
        }
        node = existing[existing.length - 1] as Record<string, unknown>;
      } else if (isPlainTable(existing)) {
        const meta = this.tableMeta.get(existing);
        if (meta?.origin === 'inline') {
          this.fail(start, `cannot extend inline table "${seg}"`);
        }
        node = existing;
      } else {
        this.fail(start, `key "${seg}" is already defined as a non-table value`);
      }
    }
    return node;
  }

  private openStandardTable(keys: readonly string[], start: number): Record<string, unknown> {
    const parent = this.traverseHeaderParents(keys, start);
    const leaf = keys[keys.length - 1];
    if (!hasKey(parent, leaf)) {
      const table = makeTable();
      this.tableMeta.set(table, { origin: 'explicit' });
      parent[leaf] = table;
      return table;
    }
    const existing = parent[leaf];
    if (!isPlainTable(existing)) {
      this.fail(start, `cannot redefine key "${leaf}" as a table`);
    }
    const meta = this.tableMeta.get(existing);
    if (!meta || meta.origin !== 'implicit') {
      this.fail(start, `table "${keys.join('.')}" cannot be redefined`);
    }
    meta.origin = 'explicit';
    return existing;
  }

  private openArrayTable(keys: readonly string[], start: number): Record<string, unknown> {
    const parent = this.traverseHeaderParents(keys, start);
    const leaf = keys[keys.length - 1];
    let list: unknown[];
    if (!hasKey(parent, leaf)) {
      list = [];
      this.aotArrays.add(list);
      parent[leaf] = list;
    } else {
      const existing = parent[leaf];
      if (!Array.isArray(existing) || !this.aotArrays.has(existing)) {
        this.fail(start, `cannot append array table to "${leaf}"`);
      }
      list = existing;
    }
    const item = makeTable();
    this.tableMeta.set(item, { origin: 'explicit' });
    list.push(item);
    return item;
  }

  private parseKeyValue(target: Record<string, unknown>, depth: number): void {
    const start = this.pos;
    const keys = this.parseKeyPath();
    this.skipWs();
    if (this.pos >= this.len || this.text.charCodeAt(this.pos) !== 0x3d) {
      this.fail(this.pos, 'expected "=" after key');
    }
    this.pos += 1;
    this.skipWs();
    if (depth + keys.length > this.maxDepth) {
      throw new DataLimitExceededError(`TOML nesting depth exceeds maximum of ${this.maxDepth}.`);
    }
    const value = this.parseValue(depth + keys.length);

    let dest = target;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const seg = keys[i];
      if (!hasKey(dest, seg)) {
        const created = makeTable();
        this.tableMeta.set(created, { origin: 'dotted', dottedScope: target });
        dest[seg] = created;
        dest = created;
        continue;
      }
      const existing = dest[seg];
      if (!isPlainTable(existing)) {
        this.fail(start, `cannot index into non-table key "${seg}"`);
      }
      const meta = this.tableMeta.get(existing);
      if (meta?.origin === 'inline' || meta?.origin === 'explicit') {
        this.fail(start, `cannot extend table "${seg}" via dotted key`);
      }
      if (meta?.origin === 'dotted' && meta.dottedScope !== target) {
        this.fail(start, `cannot extend dotted table "${seg}" from another table`);
      }
      if (meta?.origin === 'implicit') {
        // Dotted key into an implicit super-table defines it via dotted key;
        // subsequent [table] headers for this super-table are forbidden in TOML 1.0.
        meta.origin = 'dotted';
        meta.dottedScope = target;
      }
      dest = existing;
    }

    const leaf = keys[keys.length - 1];
    if (hasKey(dest, leaf)) {
      this.fail(start, `duplicate key "${leaf}"`);
    }
    dest[leaf] = value;
  }

  private parseKeyPath(): string[] {
    const parts: string[] = [this.parseKeySegment()];
    while (true) {
      this.skipWs();
      if (this.pos >= this.len || this.text.charCodeAt(this.pos) !== 0x2e) break;
      this.pos += 1;
      this.skipWs();
      parts.push(this.parseKeySegment());
    }
    return parts;
  }

  private parseKeySegment(): string {
    if (this.pos >= this.len) this.fail(this.pos, 'expected key');
    const code = this.text.charCodeAt(this.pos);
    if (code === 0x22) return this.parseBasicSingleLineString();
    if (code === 0x27) return this.parseLiteralSingleLineString();
    const start = this.pos;
    while (this.pos < this.len && isBareKeyChar(this.text.charCodeAt(this.pos))) this.pos += 1;
    if (this.pos === start) this.fail(start, 'expected bare or quoted key');
    return this.text.slice(start, this.pos);
  }

  private parseValue(depth: number): unknown {
    if (this.pos >= this.len) this.fail(this.pos, 'expected value');
    const code = this.text.charCodeAt(this.pos);
    if (code === 0x22) {
      return this.text.startsWith('"""', this.pos)
        ? this.parseMultilineBasicString()
        : this.parseBasicSingleLineString();
    }
    if (code === 0x27) {
      return this.text.startsWith("'''", this.pos)
        ? this.parseMultilineLiteralString()
        : this.parseLiteralSingleLineString();
    }
    if (code === 0x5b) return this.parseArray(depth);
    if (code === 0x7b) return this.parseInlineTable(depth);
    return this.parseScalarValue();
  }

  private readEscapeSequence(multiline: boolean): string {
    const escPos = this.pos;
    this.pos += 1; // skip '\'
    if (this.pos >= this.len) this.fail(escPos, 'unterminated escape sequence');
    const ch = this.text[this.pos];
    if (ch in SIMPLE_ESCAPES) {
      this.pos += 1;
      return SIMPLE_ESCAPES[ch];
    }
    if (ch === 'u' || ch === 'U') {
      const hexLen = ch === 'u' ? 4 : 8;
      this.pos += 1;
      const hex = this.text.slice(this.pos, this.pos + hexLen);
      if (hex.length !== hexLen || !/^[0-9A-Fa-f]+$/.test(hex)) {
        this.fail(escPos, 'malformed unicode escape');
      }
      const cp = Number.parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        this.fail(escPos, 'unicode escape is not a valid scalar value');
      }
      this.pos += hexLen;
      return String.fromCodePoint(cp);
    }
    if (multiline) {
      const wsStart = this.pos;
      this.skipWs();
      if (this.consumeNewline()) {
        while (this.pos < this.len) {
          this.skipWs();
          if (!this.consumeNewline()) break;
        }
        return '';
      }
      this.pos = wsStart;
    }
    this.fail(escPos, `the escape \\${ch} is not a TOML 1.0 escape`);
  }

  private parseBasicSingleLineString(): string {
    const start = this.pos;
    this.pos += 1;
    let out = '';
    let chunkStart = this.pos;
    while (this.pos < this.len) {
      const code = this.text.charCodeAt(this.pos);
      if (code === 0x22) {
        if (this.pos > chunkStart) out += this.text.slice(chunkStart, this.pos);
        this.pos += 1;
        return out;
      }
      if (code === 0x5c) {
        if (this.pos > chunkStart) out += this.text.slice(chunkStart, this.pos);
        out += this.readEscapeSequence(false);
        chunkStart = this.pos;
        continue;
      }
      if (isDisallowedControl(code)) {
        this.fail(this.pos, 'invalid control character or newline in basic string');
      }
      this.pos += 1;
    }
    this.fail(start, 'unterminated basic string');
  }

  private parseLiteralSingleLineString(): string {
    const start = this.pos;
    this.pos += 1;
    const contentStart = this.pos;
    while (this.pos < this.len) {
      const code = this.text.charCodeAt(this.pos);
      if (code === 0x27) {
        const out = this.text.slice(contentStart, this.pos);
        this.pos += 1;
        return out;
      }
      if (isDisallowedControl(code)) {
        this.fail(this.pos, 'invalid control character or newline in literal string');
      }
      this.pos += 1;
    }
    this.fail(start, 'unterminated literal string');
  }

  private parseMultilineBasicString(): string {
    const start = this.pos;
    this.pos += 3;
    this.consumeNewline();
    let out = '';
    let chunkStart = this.pos;
    while (this.pos < this.len) {
      const code = this.text.charCodeAt(this.pos);
      if (code === 0x22 && this.text.startsWith('"""', this.pos)) {
        if (this.pos > chunkStart) out += this.text.slice(chunkStart, this.pos);
        let quotes = 0;
        while (this.pos + quotes < this.len && this.text.charCodeAt(this.pos + quotes) === 0x22) quotes += 1;
        if (quotes > 5) this.fail(this.pos, 'too many consecutive quotes at end of multiline basic string');
        this.pos += quotes;
        return out + '"'.repeat(quotes - 3);
      }
      if (code === 0x5c) {
        if (this.pos > chunkStart) out += this.text.slice(chunkStart, this.pos);
        out += this.readEscapeSequence(true);
        chunkStart = this.pos;
        continue;
      }
      if (code === 0x0d) {
        if (this.pos + 1 < this.len && this.text.charCodeAt(this.pos + 1) === 0x0a) {
          if (this.pos > chunkStart) out += this.text.slice(chunkStart, this.pos);
          out += '\n';
          this.pos += 2;
          chunkStart = this.pos;
          continue;
        }
        this.fail(this.pos, 'bare carriage return in multiline basic string');
      }
      if (isDisallowedMultilineControl(code)) {
        this.fail(this.pos, 'invalid control character in multiline basic string');
      }
      this.pos += 1;
    }
    this.fail(start, 'unterminated multiline basic string');
  }

  private parseMultilineLiteralString(): string {
    const start = this.pos;
    this.pos += 3;
    this.consumeNewline();
    let out = '';
    let chunkStart = this.pos;
    while (this.pos < this.len) {
      const code = this.text.charCodeAt(this.pos);
      if (code === 0x27 && this.text.startsWith("'''", this.pos)) {
        if (this.pos > chunkStart) out += this.text.slice(chunkStart, this.pos);
        let quotes = 0;
        while (this.pos + quotes < this.len && this.text.charCodeAt(this.pos + quotes) === 0x27) quotes += 1;
        if (quotes > 5) this.fail(this.pos, 'too many consecutive quotes at end of multiline literal string');
        this.pos += quotes;
        return out + "'".repeat(quotes - 3);
      }
      if (code === 0x0d) {
        if (this.pos + 1 < this.len && this.text.charCodeAt(this.pos + 1) === 0x0a) {
          if (this.pos > chunkStart) out += this.text.slice(chunkStart, this.pos);
          out += '\n';
          this.pos += 2;
          chunkStart = this.pos;
          continue;
        }
        this.fail(this.pos, 'bare carriage return in multiline literal string');
      }
      if (isDisallowedMultilineControl(code)) {
        this.fail(this.pos, 'invalid control character in multiline literal string');
      }
      this.pos += 1;
    }
    this.fail(start, 'unterminated multiline literal string');
  }

  private parseArray(depth: number): unknown[] {
    if (depth > this.maxDepth) {
      throw new DataLimitExceededError(`TOML nesting depth exceeds maximum of ${this.maxDepth}.`);
    }
    const start = this.pos;
    this.pos += 1; // skip '['
    const items: unknown[] = [];
    this.skipWsAndNewlines();
    if (this.pos < this.len && this.text.charCodeAt(this.pos) === 0x5d) {
      this.pos += 1;
      return items;
    }
    while (this.pos < this.len) {
      items.push(this.parseValue(depth + 1));
      this.skipWsAndNewlines();
      if (this.pos >= this.len) break;
      const code = this.text.charCodeAt(this.pos);
      if (code === 0x5d) {
        this.pos += 1;
        return items;
      }
      if (code !== 0x2c) this.fail(this.pos, 'expected "," or "]" in array');
      this.pos += 1;
      this.skipWsAndNewlines();
      if (this.pos < this.len && this.text.charCodeAt(this.pos) === 0x5d) {
        this.pos += 1;
        return items;
      }
    }
    this.fail(start, 'unterminated array');
  }

  private parseInlineTable(depth: number): Record<string, unknown> {
    if (depth > this.maxDepth) {
      throw new DataLimitExceededError(`TOML nesting depth exceeds maximum of ${this.maxDepth}.`);
    }
    const start = this.pos;
    this.pos += 1; // skip '{'
    const table = makeTable();
    this.tableMeta.set(table, { origin: 'inline' });
    this.skipWs();
    if (this.pos < this.len && this.text.charCodeAt(this.pos) === 0x7d) {
      this.pos += 1;
      return table;
    }
    while (this.pos < this.len) {
      if (this.text.charCodeAt(this.pos) === 0x0a || this.text.charCodeAt(this.pos) === 0x0d) {
        this.fail(this.pos, 'a line break inside an inline table is not allowed (TOML 1.0)');
      }
      this.parseKeyValue(table, depth + 1);
      this.skipWs();
      if (this.pos >= this.len) break;
      const code = this.text.charCodeAt(this.pos);
      if (code === 0x7d) {
        this.pos += 1;
        return table;
      }
      if (code === 0x0a || code === 0x0d) {
        this.fail(this.pos, 'a line break inside an inline table is not allowed (TOML 1.0)');
      }
      if (code !== 0x2c) this.fail(this.pos, 'expected "," or "}" in inline table');
      this.pos += 1;
      this.skipWs();
      if (this.pos < this.len && this.text.charCodeAt(this.pos) === 0x7d) {
        this.fail(this.pos, 'a trailing comma inside an inline table is not allowed (TOML 1.0)');
      }
    }
    this.fail(start, 'unterminated inline table');
  }

  private scanScalarToken(): { token: string; start: number } {
    const start = this.pos;
    while (this.pos < this.len) {
      const code = this.text.charCodeAt(this.pos);
      if (
        code === 0x2c ||
        code === 0x5d ||
        code === 0x7d ||
        code === 0x23 ||
        code === 0x0a ||
        code === 0x0d ||
        code === 0x09
      ) {
        break;
      }
      if (code === 0x20) {
        // Allow a single space separator inside RFC 3339 date-time: YYYY-MM-DD HH:MM:SS...
        if (this.pos - start === 10 && this.pos + 1 < this.len) {
          const nextCode = this.text.charCodeAt(this.pos + 1);
          if (nextCode >= 0x30 && nextCode <= 0x39 && LOCAL_DATE_RE.test(this.text.slice(start, this.pos))) {
            this.pos += 1;
            continue;
          }
        }
        break;
      }
      this.pos += 1;
    }
    return { token: this.text.slice(start, this.pos), start };
  }

  private parseScalarValue(): unknown {
    const { token, start } = this.scanScalarToken();
    if (token.length === 0) this.fail(start, 'expected scalar value');
    if (token === 'true') return true;
    if (token === 'false') return false;
    if (token === 'inf' || token === '+inf') return Number.POSITIVE_INFINITY;
    if (token === '-inf') return Number.NEGATIVE_INFINITY;
    if (token === 'nan' || token === '+nan' || token === '-nan') return Number.NaN;

    const temporal = this.tryParseTemporal(token, start);
    if (temporal !== null) return temporal;

    const intVal = this.tryParseInteger(token, start);
    if (intVal !== null) return intVal;

    if (FLOAT_RE.test(token)) {
      const cleaned = token.replace(/_/g, '');
      const num = Number(cleaned);
      if (num === 0 && cleaned.startsWith('-')) return -0;
      return num;
    }
    this.fail(start, `invalid value "${token}"`);
  }

  private tryParseTemporal(token: string, start: number): string | null {
    const odt = OFFSET_DATETIME_RE.exec(token);
    if (odt) {
      const [, y, mo, d, , h, mi, s, frac, z, sign, oh, om] = odt;
      if (!isValidCalendarDate(Number(y), Number(mo), Number(d))) this.fail(start, `${y}-${mo} has no day ${Number(d)}`);
      if (!isValidTime(Number(h), Number(mi), Number(s))) this.fail(start, 'time component out of range');
      if (oh !== undefined && (Number(oh) > 23 || Number(om) > 59)) this.fail(start, 'time offset out of range');
      const offset = z ? 'Z' : `${sign}${oh}:${om}`;
      return `${y}-${mo}-${d}T${h}:${mi}:${s}${normalizeFracSeconds(frac)}${offset}`;
    }
    const ldt = LOCAL_DATETIME_RE.exec(token);
    if (ldt) {
      const [, y, mo, d, , h, mi, s, frac] = ldt;
      if (!isValidCalendarDate(Number(y), Number(mo), Number(d))) this.fail(start, `${y}-${mo} has no day ${Number(d)}`);
      if (!isValidTime(Number(h), Number(mi), Number(s))) this.fail(start, 'time component out of range');
      return `${y}-${mo}-${d}T${h}:${mi}:${s}${normalizeFracSeconds(frac)}`;
    }
    const ld = LOCAL_DATE_RE.exec(token);
    if (ld) {
      const [, y, mo, d] = ld;
      if (!isValidCalendarDate(Number(y), Number(mo), Number(d))) this.fail(start, `${y}-${mo} has no day ${Number(d)}`);
      return `${y}-${mo}-${d}`;
    }
    const lt = LOCAL_TIME_RE.exec(token);
    if (lt) {
      const [, h, mi, s, frac] = lt;
      if (!isValidTime(Number(h), Number(mi), Number(s))) this.fail(start, 'time component out of range');
      return `${h}:${mi}:${s}${normalizeFracSeconds(frac)}`;
    }
    return null;
  }

  private tryParseInteger(token: string, start: number): number | bigint | null {
    let raw: bigint | null = null;
    if (DECIMAL_INT_RE.test(token)) {
      const cleaned = token.replace(/_/g, '');
      raw = BigInt(cleaned.startsWith('+') ? cleaned.slice(1) : cleaned);
    } else if (HEX_INT_RE.test(token) || OCT_INT_RE.test(token) || BIN_INT_RE.test(token)) {
      raw = BigInt(token.replace(/_/g, ''));
    }
    if (raw === null) return null;
    if (raw < INT64_MIN || raw > INT64_MAX) {
      this.fail(start, `integer ${token} is outside signed 64-bit range`);
    }
    if (raw >= MIN_SAFE_BIGINT && raw <= MAX_SAFE_BIGINT) return Number(raw);
    return raw;
  }
}

/** Parses a TOML v1.0.0 document into a nested object structure. */
export function parseToml10(text: string, options: TomlParseOptions = {}): Record<string, unknown> {
  return new Toml10Parser(text, options.maxDepth ?? DEFAULT_MAX_DEPTH).parse();
}

// ---------------------------------------------------------------------------
// TOML v1.0.0 Serializer
// ---------------------------------------------------------------------------

function escapeBasicString(str: string): string {
  let out = '"';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += '\\\\';
    else if (code === 0x08) out += '\\b';
    else if (code === 0x09) out += '\\t';
    else if (code === 0x0a) out += '\\n';
    else if (code === 0x0c) out += '\\f';
    else if (code === 0x0d) out += '\\r';
    else if (code <= 0x1f || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += str[i];
  }
  return `${out}"`;
}

function formatKey(key: string): string {
  return BARE_KEY_RE.test(key) ? key : escapeBasicString(key);
}

function formatKeyPath(segments: readonly string[]): string {
  return segments.map(formatKey).join('.');
}

function formatNumber(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (value === Number.POSITIVE_INFINITY) return 'inf';
  if (value === Number.NEGATIVE_INFINITY) return '-inf';
  if (Object.is(value, -0)) return '-0.0';
  if (Number.isInteger(value) && Number.isSafeInteger(value)) return String(value);
  const str = String(value);
  return str.includes('.') || str.includes('e') || str.includes('E') ? str : `${str}.0`;
}

function isObjectArray(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => isPlainTable(item));
}

function serializeInlineValue(value: unknown, depth: number, maxDepth: number): string {
  if (depth > maxDepth) {
    throw new DataLimitExceededError(`TOML nesting depth exceeds maximum of ${maxDepth}.`);
  }
  if (typeof value === 'string') return escapeBasicString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'bigint') {
    if (value < INT64_MIN || value > INT64_MAX) {
      throw new DataParseError(`TOML integer ${value} is outside signed 64-bit range.`);
    }
    return String(value);
  }
  if (typeof value === 'number') return formatNumber(value);
  if (value instanceof Date) {
    const year = value.getUTCFullYear();
    if (Number.isNaN(year) || year < 0 || year > 9999) {
      throw new DataParseError('Cannot serialize invalid or out-of-range Date to TOML.');
    }
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeInlineValue(item, depth + 1, maxDepth)).join(', ')}]`;
  }
  if (isPlainTable(value)) {
    const entries = Object.keys(value).map((k) => `${formatKey(k)} = ${serializeInlineValue(value[k], depth + 1, maxDepth)}`);
    return `{ ${entries.join(', ')} }`;
  }
  throw new DataParseError(`Unsupported TOML value of type ${typeof value}.`);
}

function emitTableBody(
  obj: Record<string, unknown>,
  path: readonly string[],
  out: string[],
  depth: number,
  maxDepth: number
): void {
  if (depth > maxDepth) {
    throw new DataLimitExceededError(`TOML nesting depth exceeds maximum of ${maxDepth}.`);
  }
  const keys = Object.keys(obj);
  const subTables: Array<[string, Record<string, unknown>]> = [];
  const arrayTables: Array<[string, Record<string, unknown>[]]> = [];

  for (const key of keys) {
    const val = obj[key];
    if (isPlainTable(val)) {
      subTables.push([key, val]);
    } else if (isObjectArray(val)) {
      arrayTables.push([key, val]);
    } else {
      out.push(`${formatKey(key)} = ${serializeInlineValue(val, depth + 1, maxDepth)}`);
    }
  }

  for (const [key, child] of subTables) {
    const childPath = [...path, key];
    const childKeys = Object.keys(child);
    const hasOnlyNestedTables =
      childKeys.length > 0 && childKeys.every((k) => isPlainTable(child[k]) || isObjectArray(child[k]));
    if (!hasOnlyNestedTables) {
      if (out.length > 0) out.push('');
      out.push(`[${formatKeyPath(childPath)}]`);
    }
    emitTableBody(child, childPath, out, depth + 1, maxDepth);
  }

  for (const [key, list] of arrayTables) {
    const childPath = [...path, key];
    for (const item of list) {
      if (out.length > 0) out.push('');
      out.push(`[[${formatKeyPath(childPath)}]]`);
      emitTableBody(item, childPath, out, depth + 1, maxDepth);
    }
  }
}

/** Serializes a plain table object into valid TOML v1.0.0 text. */
export function stringifyToml10(value: Record<string, unknown>, options: TomlStringifyOptions = {}): string {
  if (!isPlainTable(value)) {
    throw new DataParseError('TOML root value must be a plain table object.');
  }
  const lines: string[] = [];
  emitTableBody(value, [], lines, 0, options.maxDepth ?? DEFAULT_MAX_DEPTH);
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}
