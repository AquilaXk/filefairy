import { MAX_SKETCH_LITERAL_DEPTH, MAX_SKETCH_LITERAL_ITEMS, MAX_SKETCH_NAME_CHARS } from './sketch-limits';

/** A literal of a record: a number, a string of bytes (one character for each byte), or a tuple or list of literals. */
export type SkValue = number | string | SkValue[];

/** One record of the file: the call `name(args)`. Keyword arguments are read and dropped. */
export interface SkRecord {
  name: string;
  args: SkValue[];
}

/** A line that is not a record of the grammar; the reader skips the line (or the object it belongs to). */
export class SkSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkSyntaxError';
  }
}

const NUMBER = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const NAME_START = /[A-Za-z_]/;
const NAME_PART = /[A-Za-z0-9_]/;
const OCTAL = /[0-7]/;
const HEX_PAIR = /^[0-9A-Fa-f]{2}$/;
const SPACE_FORM_NAMES: ReadonlySet<string> = new Set(['bs', 'bc']);
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"',
};
const LITERAL_WORDS: Readonly<Record<string, SkValue>> = { None: [], True: 1, False: 0 };
const MAX_OCTAL_DIGITS = 3;
const BYTE_MASK = 0xff;

/**
 * Reads one line as a record. The grammar is literal only: a name, a parenthesised list of numbers, strings, tuples and lists, and
 * nothing else. No text of the file is ever evaluated; whatever the grammar does not name is a syntax error.
 */
class LineScanner {
  private pos = 0;

  constructor(private readonly line: string) {}

  record(): SkRecord | null {
    this.skipSpace();
    if (this.atEnd() || this.peek() === '#') return null;
    const name = this.name();
    this.skipSpace();
    const args = this.peek() === '(' ? this.parenthesised() : this.spaceForm(name);
    this.skipSpace();
    if (!this.atEnd() && this.peek() !== '#') throw new SkSyntaxError(`unexpected text after ${name}(...)`);
    return { name, args };
  }

  private parenthesised(): SkValue[] {
    this.pos++;
    const args: SkValue[] = [];
    for (;;) {
      this.skipSpace();
      if (this.peek() === ')') {
        this.pos++;
        break;
      }
      const keyword = this.keywordPrefix();
      const value = this.literal(0);
      if (!keyword) args.push(value);
      this.skipSpace();
      const next = this.take();
      if (next === ')') break;
      if (next !== ',') throw new SkSyntaxError('expected "," or ")"');
    }
    return args;
  }

  /** `bs 10,20,0`: the space form of the two node records, which some writers use. */
  private spaceForm(name: string): SkValue[] {
    if (!SPACE_FORM_NAMES.has(name)) throw new SkSyntaxError(`expected "(" after ${name}`);
    const args: SkValue[] = [];
    for (;;) {
      this.skipSpace();
      args.push(this.literal(0));
      this.skipSpace();
      if (this.peek() !== ',') return args;
      this.pos++;
    }
  }

  /** True (and the `name=` consumed) when the next argument is a keyword argument. */
  private keywordPrefix(): boolean {
    const start = this.pos;
    if (!NAME_START.test(this.peek())) return false;
    this.name();
    this.skipSpace();
    if (this.peek() === '=') {
      this.pos++;
      this.skipSpace();
      return true;
    }
    this.pos = start;
    return false;
  }

  private literal(depth: number): SkValue {
    const ch = this.peek();
    if (ch === "'" || ch === '"') return this.string();
    if (ch === '(' || ch === '[') return this.sequence(ch === '(' ? ')' : ']', depth + 1);
    if (NAME_START.test(ch)) return this.word();
    return this.number();
  }

  private word(): SkValue {
    const word = this.name();
    if (Object.hasOwn(LITERAL_WORDS, word)) return LITERAL_WORDS[word];
    throw new SkSyntaxError(`${word} is not a literal`);
  }

  private sequence(close: string, depth: number): SkValue[] {
    if (depth > MAX_SKETCH_LITERAL_DEPTH) throw new SkSyntaxError('literal nested too deeply');
    this.pos++;
    const items: SkValue[] = [];
    for (;;) {
      this.skipSpace();
      if (this.peek() === close) {
        this.pos++;
        return items;
      }
      if (items.length >= MAX_SKETCH_LITERAL_ITEMS) throw new SkSyntaxError('literal holds too many items');
      items.push(this.literal(depth));
      this.skipSpace();
      const next = this.take();
      if (next === close) return items;
      if (next !== ',') throw new SkSyntaxError(`expected "," or "${close}"`);
    }
  }

  private number(): number {
    NUMBER.lastIndex = this.pos;
    const match = NUMBER.exec(this.line);
    if (!match) throw new SkSyntaxError('expected a number');
    this.pos += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) throw new SkSyntaxError('number is not finite');
    return value;
  }

  private string(): string {
    const quote = this.take();
    let out = '';
    let runStart = this.pos;
    for (;;) {
      if (this.atEnd()) throw new SkSyntaxError('unterminated string');
      const ch = this.line[this.pos];
      if (ch === quote) {
        out += this.line.slice(runStart, this.pos);
        this.pos++;
        return out;
      }
      if (ch !== '\\') {
        this.pos++;
        continue;
      }
      out += this.line.slice(runStart, this.pos);
      this.pos++;
      out += this.escape();
      runStart = this.pos;
    }
  }

  private escape(): string {
    if (this.atEnd()) throw new SkSyntaxError('unterminated string');
    const ch = this.line[this.pos++];
    if (Object.hasOwn(SIMPLE_ESCAPES, ch)) return SIMPLE_ESCAPES[ch];
    if (ch === 'x') {
      const digits = this.line.slice(this.pos, this.pos + 2);
      if (!HEX_PAIR.test(digits)) throw new SkSyntaxError('bad \\x escape');
      this.pos += 2;
      return String.fromCharCode(parseInt(digits, 16));
    }
    if (OCTAL.test(ch)) {
      let digits = ch;
      while (digits.length < MAX_OCTAL_DIGITS && OCTAL.test(this.line[this.pos] ?? '')) digits += this.line[this.pos++];
      return String.fromCharCode(parseInt(digits, 8) & BYTE_MASK);
    }
    return `\\${ch}`;
  }

  private name(): string {
    if (!NAME_START.test(this.peek())) throw new SkSyntaxError('expected a name');
    const start = this.pos;
    while (NAME_PART.test(this.peek())) this.pos++;
    if (this.pos - start > MAX_SKETCH_NAME_CHARS) throw new SkSyntaxError('name too long');
    return this.line.slice(start, this.pos);
  }

  private skipSpace(): void {
    while (this.pos < this.line.length && (this.line[this.pos] === ' ' || this.line[this.pos] === '\t' || this.line[this.pos] === '\r')) this.pos++;
  }

  private atEnd(): boolean {
    return this.pos >= this.line.length;
  }

  private peek(): string {
    return this.line[this.pos] ?? '';
  }

  private take(): string {
    return this.line[this.pos++] ?? '';
  }
}

/** The record of a line, or null for a blank line or a comment; throws `SkSyntaxError` for any other text. */
export function parseSkRecord(line: string): SkRecord | null {
  return new LineScanner(line).record();
}
