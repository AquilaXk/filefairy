/*
 * Port of crates/ezdwf-core/src/w2d/ascii.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 */
import { dwfErrors, type DwfError } from './dwf-error';
import type { ParseOptions } from './dwf-options';
import { parseF64 } from './rust-parse';

export type Node = { kind: 'atom'; value: string } | { kind: 'string'; value: string } | { kind: 'list'; values: Node[] };

export function nodeText(node: Node | undefined): string | undefined {
  return node === undefined || node.kind === 'list' ? undefined : node.value;
}

export function nodeList(node: Node | undefined): Node[] | undefined {
  return node !== undefined && node.kind === 'list' ? node.values : undefined;
}

export function nodeNumbers(node: Node, output: number[]): void {
  if (node.kind === 'atom') {
    const value = parseF64(node.value);
    if (value !== null) output.push(value);
  } else if (node.kind === 'list') {
    for (const child of node.values) nodeNumbers(child, output);
  }
}

export function parseRecord(data: Uint8Array, resource: string, sourceOffset: number, options: ParseOptions): Node {
  const parser = new Parser(data, resource, sourceOffset, options);
  parser.skipSeparators();
  const value = parser.parseValue(0);
  parser.skipSeparators();
  if (parser.position !== data.length) throw parser.error('unexpected bytes after extended ASCII record');
  return value;
}

const isAsciiWhitespace = (byte: number): boolean => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d;
const isHexDigit = (byte: number): boolean => (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66);

/** `String::from_utf8_lossy`. */
function utf8Lossy(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/** `String::from_utf16_lossy`. */
function utf16Lossy(units: Uint16Array): string {
  let text = '';
  const chunk = 8192;
  for (let start = 0; start < units.length; start += chunk) text += String.fromCharCode(...units.subarray(start, Math.min(start + chunk, units.length)));
  return text.toWellFormed();
}

class Parser {
  position = 0;

  constructor(
    private readonly data: Uint8Array,
    private readonly resource: string,
    private readonly sourceOffset: number,
    private readonly options: ParseOptions
  ) {}

  parseValue(depth: number): Node {
    if (depth > this.options.maxW2dNestingDepth) {
      throw dwfErrors.w2dNestingLimitExceeded(this.resource, this.sourceOffset + this.position, this.options.maxW2dNestingDepth);
    }
    const byte = this.data[this.position];
    if (byte === undefined) throw this.error('unexpected end of extended ASCII record');
    switch (byte) {
      case 0x28: // (
        return this.parseList(depth);
      case 0x27: // '
        return this.parseQuotedString(0x27);
      case 0x22: // "
        return this.parseHexString();
      case 0x29: // )
        throw this.error('unexpected closing parenthesis');
      case 0x7b: // {
        return this.parseBinaryString();
      case 0x7d: // }
        throw this.error('unexpected closing brace in decoded ASCII operand');
      default:
        return this.parseAtom();
    }
  }

  private parseList(depth: number): Node {
    this.position += 1;
    const values: Node[] = [];
    for (;;) {
      this.skipSeparators();
      const byte = this.data[this.position];
      if (byte === 0x29) {
        this.position += 1;
        return { kind: 'list', values };
      }
      if (byte !== undefined) {
        values.push(this.parseValue(depth + 1));
      } else {
        throw this.error('unterminated extended ASCII record');
      }
    }
  }

  private parseQuotedString(quote: number): Node {
    const start = this.position;
    this.position += 1;
    const output: number[] = [];
    let escaped = false;
    for (let byte = this.data[this.position]; byte !== undefined; byte = this.data[this.position]) {
      this.position += 1;
      if (escaped) {
        output.push(byte);
        escaped = false;
      } else if (byte === 0x5c) {
        escaped = true;
      } else if (byte === quote) {
        return { kind: 'string', value: utf8Lossy(Uint8Array.from(output)) };
      } else {
        output.push(byte);
      }
      if (output.length > this.options.maxW2dStringSize) {
        throw dwfErrors.w2dStringLimitExceeded(this.resource, this.sourceOffset + start, this.options.maxW2dStringSize);
      }
    }
    throw this.error('unterminated quoted string');
  }

  /**
   * WHIP! binary Unicode string operand: `{` + int32 character count + UTF-16LE code units + `}` (used e.g. by `(FontExtension {..} {..})` and
   * `(Title {..})` in ePlot streams).
   */
  private parseBinaryString(): Node {
    const start = this.position;
    this.position += 1;
    if (this.position + 4 > this.data.length) throw this.error('truncated binary Unicode string length');
    const count = new DataView(this.data.buffer, this.data.byteOffset + this.position, 4).getInt32(0, true);
    if (count < 0) throw this.error('binary Unicode string length cannot be negative');
    this.position += 4;
    const byteCount = count * 2;
    if (byteCount > this.options.maxW2dStringSize) {
      throw dwfErrors.w2dStringLimitExceeded(this.resource, this.sourceOffset + start, this.options.maxW2dStringSize);
    }
    if (this.position + byteCount > this.data.length) throw this.error('truncated binary Unicode string');
    const units = new Uint16Array(count);
    for (let index = 0; index < count; index += 1) {
      units[index] = this.data[this.position + 2 * index] | (this.data[this.position + 2 * index + 1] << 8);
    }
    this.position += byteCount;
    if (this.data[this.position] !== 0x7d) throw this.error('binary Unicode string has no closing brace');
    this.position += 1;
    return { kind: 'string', value: utf16Lossy(units) };
  }

  private parseHexString(): Node {
    const start = this.position;
    this.position += 1;
    const digitsStart = this.position;
    while (this.data[this.position] !== 0x22) {
      const byte = this.data[this.position];
      if (byte === undefined) throw this.error('unterminated Unicode hex string');
      if (!isHexDigit(byte)) throw this.error('Unicode string contains a non-hex digit');
      this.position += 1;
      if (this.position - digitsStart > this.options.maxW2dStringSize * 4) {
        throw dwfErrors.w2dStringLimitExceeded(this.resource, this.sourceOffset + start, this.options.maxW2dStringSize);
      }
    }
    const digits = this.data.subarray(digitsStart, this.position);
    this.position += 1;
    if (digits.length % 4 !== 0) throw this.error('Unicode hex string length is not divisible by four');
    const units = new Uint16Array(digits.length / 4);
    for (let index = 0; index < units.length; index += 1) {
      units[index] = Number.parseInt(String.fromCharCode(...digits.subarray(4 * index, 4 * index + 4)), 16);
    }
    return { kind: 'string', value: utf16Lossy(units) };
  }

  private parseAtom(): Node {
    const start = this.position;
    for (let byte = this.data[this.position]; byte !== undefined; byte = this.data[this.position]) {
      if (isAsciiWhitespace(byte) || byte === 0x2c || byte === 0x28 || byte === 0x29) break;
      this.position += 1;
      if (this.position - start > this.options.maxW2dStringSize) {
        throw dwfErrors.w2dStringLimitExceeded(this.resource, this.sourceOffset + start, this.options.maxW2dStringSize);
      }
    }
    if (this.position === start) throw this.error('expected an ASCII operand');
    return { kind: 'atom', value: utf8Lossy(this.data.subarray(start, this.position)) };
  }

  skipSeparators(): void {
    for (let byte = this.data[this.position]; byte !== undefined && (isAsciiWhitespace(byte) || byte === 0x2c); byte = this.data[this.position]) {
      this.position += 1;
    }
  }

  error(context: string): DwfError {
    return dwfErrors.invalidW2d(this.resource, this.sourceOffset + this.position, context);
  }
}
