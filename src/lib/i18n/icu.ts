import { cloneElement, isValidElement, type ReactNode } from 'react';
import type { RichTagRenderer, RichTranslationValues, TranslationValues } from './types';

export type IcuNode =
  | { readonly kind: 'literal'; readonly text: string }
  | { readonly kind: 'argument'; readonly name: string }
  | { readonly kind: 'number'; readonly name: string; readonly style?: string }
  | {
      readonly kind: 'plural';
      readonly name: string;
      readonly offset: number;
      readonly options: Readonly<Record<string, readonly IcuNode[]>>;
    }
  | {
      readonly kind: 'select';
      readonly name: string;
      readonly options: Readonly<Record<string, readonly IcuNode[]>>;
    }
  | { readonly kind: 'pound' }
  | { readonly kind: 'tag'; readonly name: string; readonly children: readonly IcuNode[] };

const MAX_MESSAGE_LENGTH = 65_536;
const MAX_NESTING_DEPTH = 16;
const MAX_AST_CACHE_SIZE = 4_096;

const astCache = new Map<string, readonly IcuNode[]>();
const numberFormatCache = new Map<string, Intl.NumberFormat>();
const pluralRulesCache = new Map<string, Intl.PluralRules>();

function getNumberFormat(locale: string, style?: string): Intl.NumberFormat {
  const key = style ? `${locale}:${style}` : locale;
  let fmt = numberFormatCache.get(key);
  if (!fmt) {
    let options: Intl.NumberFormatOptions | undefined;
    if (style === 'percent') options = { style: 'percent' };
    else if (style === 'integer') options = { maximumFractionDigits: 0 };
    fmt = new Intl.NumberFormat(locale, options);
    numberFormatCache.set(key, fmt);
  }
  return fmt;
}

function getPluralRules(locale: string): Intl.PluralRules {
  let rules = pluralRulesCache.get(locale);
  if (!rules) {
    rules = new Intl.PluralRules(locale);
    pluralRulesCache.set(locale, rules);
  }
  return rules;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 95;
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isArgNameChar(code: number): boolean {
  return !isWhitespace(code) && code !== 123 && code !== 125 && code !== 44 && code !== 35;
}

class IcuParser {
  private pos = 0;

  constructor(private readonly src: string) {}

  parse(): IcuNode[] {
    const nodes = this.parseSequence(0, false, null);
    if (this.pos < this.src.length) {
      throw new SyntaxError(`Unexpected character "${this.src[this.pos]}" at offset ${this.pos} in ICU message`);
    }
    return nodes;
  }

  private parseSequence(depth: number, inPlural: boolean, closingTag: string | null): IcuNode[] {
    if (depth > MAX_NESTING_DEPTH) {
      throw new RangeError(`ICU message exceeds maximum nesting depth of ${MAX_NESTING_DEPTH}`);
    }
    const nodes: IcuNode[] = [];
    let literal = '';

    const flushLiteral = () => {
      if (literal.length > 0) {
        nodes.push({ kind: 'literal', text: literal });
        literal = '';
      }
    };

    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];

      if (ch === '}') {
        if (depth === 0) {
          throw new SyntaxError(`Unmatched "}" at offset ${this.pos} in ICU message`);
        }
        break;
      }

      if (ch === '#') {
        if (inPlural) {
          flushLiteral();
          nodes.push({ kind: 'pound' });
          this.pos++;
          continue;
        }
        literal += ch;
        this.pos++;
        continue;
      }

      if (ch === "'") {
        literal += this.parseApostrophe(inPlural);
        continue;
      }

      if (ch === '{') {
        flushLiteral();
        nodes.push(this.parsePlaceholder(depth));
        continue;
      }

      if (ch === '<') {
        const tag = this.tryParseTag(depth, inPlural, closingTag);
        if (tag === 'close') {
          break;
        }
        if (tag !== null) {
          flushLiteral();
          nodes.push(tag);
          continue;
        }
        literal += ch;
        this.pos++;
        continue;
      }

      literal += ch;
      this.pos++;
    }

    flushLiteral();
    return nodes;
  }

  private parseApostrophe(inPlural: boolean): string {
    const next = this.src[this.pos + 1];
    if (next === "'") {
      this.pos += 2;
      return "'";
    }
    const isEscapable =
      next === '{' || next === '}' || next === '<' || next === '>' || (inPlural && next === '#');
    if (!isEscapable) {
      this.pos++;
      return "'";
    }
    // Quoted literal section until matching unescaped apostrophe or end of string.
    this.pos++;
    let out = '';
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];
      if (ch === "'") {
        if (this.src[this.pos + 1] === "'") {
          out += "'";
          this.pos += 2;
          continue;
        }
        this.pos++;
        break;
      }
      out += ch;
      this.pos++;
    }
    return out;
  }

  private tryParseTag(depth: number, inPlural: boolean, closingTag: string | null): IcuNode | 'close' | null {
    const start = this.pos;
    if (this.src[start + 1] === '/') {
      const nameStart = start + 2;
      if (nameStart >= this.src.length || !isAsciiLetter(this.src.charCodeAt(nameStart))) {
        return null;
      }
      let end = nameStart;
      while (end < this.src.length && isTagNameChar(this.src.charCodeAt(end))) end++;
      if (this.src[end] !== '>') return null;
      const closeName = this.src.slice(nameStart, end);
      if (closingTag === closeName) {
        return 'close';
      }
      throw new SyntaxError(`Unexpected closing tag "</${closeName}>" at offset ${start} in ICU message`);
    }

    const nameStart = start + 1;
    if (nameStart >= this.src.length || !isAsciiLetter(this.src.charCodeAt(nameStart))) {
      return null;
    }
    let end = nameStart;
    while (end < this.src.length && isTagNameChar(this.src.charCodeAt(end))) end++;
    if (this.src[end] !== '>') return null;

    const tagName = this.src.slice(nameStart, end);
    this.pos = end + 1;
    const children = this.parseSequence(depth + 1, inPlural, tagName);
    const expectedClose = `</${tagName}>`;
    if (!this.src.startsWith(expectedClose, this.pos)) {
      throw new SyntaxError(`Unclosed tag "<${tagName}>" opened at offset ${start} in ICU message`);
    }
    this.pos += expectedClose.length;
    return { kind: 'tag', name: tagName, children };
  }

  private parsePlaceholder(depth: number): IcuNode {
    const start = this.pos;
    this.pos++; // consume '{'
    this.skipWhitespace();
    const name = this.readToken();
    if (!name) {
      throw new SyntaxError(`Empty placeholder at offset ${start} in ICU message`);
    }
    this.skipWhitespace();

    if (this.src[this.pos] === '}') {
      this.pos++;
      return { kind: 'argument', name };
    }

    if (this.src[this.pos] !== ',') {
      throw new SyntaxError(`Expected "," or "}" after "${name}" at offset ${this.pos} in ICU message`);
    }
    this.pos++; // consume ','
    this.skipWhitespace();
    const formatType = this.readToken();
    this.skipWhitespace();

    if (formatType === 'number') {
      let style: string | undefined;
      if (this.src[this.pos] === ',') {
        this.pos++;
        this.skipWhitespace();
        const styleStart = this.pos;
        while (this.pos < this.src.length && this.src[this.pos] !== '}') this.pos++;
        style = this.src.slice(styleStart, this.pos).trim();
      }
      this.expectChar('}', start);
      return { kind: 'number', name, style };
    }

    if (formatType === 'plural' || formatType === 'select') {
      if (this.src[this.pos] !== ',') {
        throw new SyntaxError(`Expected "," after "${formatType}" at offset ${this.pos} in ICU message`);
      }
      this.pos++; // consume ','
      return this.parseBranching(formatType, name, depth, start);
    }

    throw new SyntaxError(`Unsupported ICU placeholder format "${formatType}" at offset ${start}`);
  }

  private parseBranching(kind: 'plural' | 'select', name: string, depth: number, start: number): IcuNode {
    let offset = 0;
    this.skipWhitespace();

    if (kind === 'plural' && this.src.startsWith('offset:', this.pos)) {
      this.pos += 'offset:'.length;
      const numStart = this.pos;
      while (this.pos < this.src.length && this.src.charCodeAt(this.pos) >= 48 && this.src.charCodeAt(this.pos) <= 57) {
        this.pos++;
      }
      if (this.pos === numStart) {
        throw new SyntaxError(`Expected numeric offset at offset ${this.pos} in ICU message`);
      }
      offset = Number.parseInt(this.src.slice(numStart, this.pos), 10);
      this.skipWhitespace();
    }

    const options: Record<string, readonly IcuNode[]> = Object.create(null) as Record<string, readonly IcuNode[]>;

    while (this.pos < this.src.length && this.src[this.pos] !== '}') {
      const selector = this.readToken();
      if (!selector) {
        throw new SyntaxError(`Expected selector key at offset ${this.pos} in ICU message`);
      }
      this.skipWhitespace();
      if (this.src[this.pos] !== '{') {
        throw new SyntaxError(`Expected "{" after selector "${selector}" at offset ${this.pos} in ICU message`);
      }
      this.pos++; // consume '{'
      const body = this.parseSequence(depth + 1, kind === 'plural', null);
      this.expectChar('}', start);
      options[selector] = body;
      this.skipWhitespace();
    }

    this.expectChar('}', start);

    if (!Object.hasOwn(options, 'other')) {
      throw new SyntaxError(`ICU ${kind} "${name}" at offset ${start} must define an "other" branch`);
    }

    return kind === 'plural'
      ? { kind: 'plural', name, offset, options }
      : { kind: 'select', name, options };
  }

  private readToken(): string {
    const start = this.pos;
    while (this.pos < this.src.length && isArgNameChar(this.src.charCodeAt(this.pos))) {
      this.pos++;
    }
    return this.src.slice(start, this.pos);
  }

  private skipWhitespace(): void {
    while (this.pos < this.src.length && isWhitespace(this.src.charCodeAt(this.pos))) {
      this.pos++;
    }
  }

  private expectChar(expected: string, openPos: number): void {
    if (this.src[this.pos] !== expected) {
      throw new SyntaxError(`Unclosed placeholder opened at offset ${openPos} in ICU message`);
    }
    this.pos++;
  }
}

export function parseIcuMessage(message: string): readonly IcuNode[] {
  if (message.length > MAX_MESSAGE_LENGTH) {
    throw new RangeError(`ICU message exceeds maximum length of ${MAX_MESSAGE_LENGTH} characters`);
  }
  const cached = astCache.get(message);
  if (cached) return cached;

  const parsed = new IcuParser(message).parse();
  if (astCache.size >= MAX_AST_CACHE_SIZE) {
    astCache.clear();
  }
  astCache.set(message, parsed);
  return parsed;
}

export function extractIcuArgumentNames(message: string): string[] {
  const names = new Set<string>();
  const visit = (nodes: readonly IcuNode[]) => {
    for (const node of nodes) {
      if (node.kind === 'argument' || node.kind === 'number') {
        names.add(node.name);
      } else if (node.kind === 'tag') {
        names.add(node.name);
        visit(node.children);
      } else if (node.kind === 'plural' || node.kind === 'select') {
        names.add(node.name);
        for (const branch of Object.values(node.options)) {
          visit(branch);
        }
      }
    }
  };
  visit(parseIcuMessage(message));
  return [...names].sort((a, b) => a.localeCompare(b));
}

function parseNumericValue(rawValue: unknown): number {
  if (typeof rawValue === 'number') return rawValue;
  if (rawValue === null || rawValue === undefined || rawValue === '') return Number.NaN;
  return Number(rawValue);
}

function selectPluralBranch(
  node: Extract<IcuNode, { kind: 'plural' }>,
  locale: string,
  rawValue: unknown
): { branch: readonly IcuNode[]; adjusted: number } {
  const numeric = parseNumericValue(rawValue);
  const adjusted = numeric - node.offset;
  if (Number.isFinite(numeric)) {
    const exactKey = `=${numeric}`;
    if (Object.hasOwn(node.options, exactKey)) {
      return { branch: node.options[exactKey], adjusted };
    }
  }
  const category = Number.isFinite(adjusted) ? getPluralRules(locale).select(adjusted) : 'other';
  const branch = Object.hasOwn(node.options, category) ? node.options[category] : node.options.other;
  return { branch, adjusted };
}

function selectOptionBranch(
  node: Extract<IcuNode, { kind: 'select' }>,
  rawValue: unknown
): readonly IcuNode[] {
  const key = rawValue === null || rawValue === undefined ? '' : String(rawValue);
  return Object.hasOwn(node.options, key) ? node.options[key] : node.options.other;
}

function formatScalarValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function formatNumberValue(locale: string, value: unknown, style?: string): string {
  const numeric = parseNumericValue(value);
  return Number.isFinite(numeric) ? getNumberFormat(locale, style).format(numeric) : formatScalarValue(value);
}

export function formatIcuToString(
  nodes: readonly IcuNode[],
  locale: string,
  values?: TranslationValues,
  pluralValue?: number
): string {
  let out = '';
  for (const node of nodes) {
    switch (node.kind) {
      case 'literal':
        out += node.text;
        break;
      case 'argument':
        out += values && Object.hasOwn(values, node.name) ? formatScalarValue(values[node.name]) : `{${node.name}}`;
        break;
      case 'number':
        out += values && Object.hasOwn(values, node.name) ? formatNumberValue(locale, values[node.name], node.style) : `{${node.name}}`;
        break;
      case 'pound':
        out += pluralValue !== undefined ? formatNumberValue(locale, pluralValue) : '#';
        break;
      case 'plural': {
        const { branch, adjusted } = selectPluralBranch(node, locale, values?.[node.name]);
        out += formatIcuToString(branch, locale, values, adjusted);
        break;
      }
      case 'select': {
        const branch = selectOptionBranch(node, values?.[node.name]);
        out += formatIcuToString(branch, locale, values, pluralValue);
        break;
      }
      case 'tag':
        out += `<${node.name}>${formatIcuToString(node.children, locale, values, pluralValue)}</${node.name}>`;
        break;
    }
  }
  return out;
}

function pushText(parts: ReactNode[], text: string): void {
  if (text.length === 0) return;
  const lastIndex = parts.length - 1;
  if (lastIndex >= 0 && typeof parts[lastIndex] === 'string') {
    parts[lastIndex] = `${parts[lastIndex] as string}${text}`;
  } else {
    parts.push(text);
  }
}

function formatRichNodes(
  nodes: readonly IcuNode[],
  locale: string,
  values: RichTranslationValues | undefined,
  pluralValue: number | undefined,
  keyCounter: { next: number }
): ReactNode[] {
  const parts: ReactNode[] = [];
  for (const node of nodes) {
    switch (node.kind) {
      case 'literal':
        pushText(parts, node.text);
        break;
      case 'argument': {
        const raw = values && Object.hasOwn(values, node.name) ? values[node.name] : `{${node.name}}`;
        pushText(parts, formatScalarValue(raw));
        break;
      }
      case 'number': {
        const raw = values && Object.hasOwn(values, node.name) ? values[node.name] : undefined;
        pushText(parts, raw !== undefined ? formatNumberValue(locale, raw, node.style) : `{${node.name}}`);
        break;
      }
      case 'pound':
        pushText(parts, pluralValue !== undefined ? formatNumberValue(locale, pluralValue) : '#');
        break;
      case 'plural': {
        const { branch, adjusted } = selectPluralBranch(node, locale, values?.[node.name]);
        for (const piece of formatRichNodes(branch, locale, values, adjusted, keyCounter)) {
          if (typeof piece === 'string') pushText(parts, piece);
          else parts.push(piece);
        }
        break;
      }
      case 'select': {
        const branch = selectOptionBranch(node, values?.[node.name]);
        for (const piece of formatRichNodes(branch, locale, values, pluralValue, keyCounter)) {
          if (typeof piece === 'string') pushText(parts, piece);
          else parts.push(piece);
        }
        break;
      }
      case 'tag': {
        const childParts = formatRichNodes(node.children, locale, values, pluralValue, keyCounter);
        let childNode: ReactNode = childParts;
        if (childParts.length === 0) childNode = '';
        else if (childParts.length === 1) childNode = childParts[0];
        const renderer = values && Object.hasOwn(values, node.name) ? values[node.name] : undefined;
        if (typeof renderer === 'function') {
          const rendered = (renderer as RichTagRenderer)(childNode);
          if (isValidElement(rendered) && rendered.key === null) {
            parts.push(cloneElement(rendered, { key: `t${keyCounter.next++}` }));
          } else {
            parts.push(rendered);
          }
        } else {
          pushText(parts, `<${node.name}>`);
          for (const piece of childParts) {
            if (typeof piece === 'string') pushText(parts, piece);
            else parts.push(piece);
          }
          pushText(parts, `</${node.name}>`);
        }
        break;
      }
    }
  }
  return parts;
}

export function formatIcuToRich(
  nodes: readonly IcuNode[],
  locale: string,
  values?: RichTranslationValues
): ReactNode {
  const parts = formatRichNodes(nodes, locale, values, undefined, { next: 0 });
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  return parts;
}
