/**
 * Clean-room W3C XML 1.0 (Fifth Edition) and Namespaces in XML 1.0 (Third Edition)
 * incremental streaming SAX parser. Enforces XML 1.0 well-formedness, Char/Name/NCName
 * validity, line-ending and attribute-value normalization, and namespace prefix resolution
 * without external DTD loading. Parses chunks incrementally in `write()` while tracking exact
 * raw input offsets (`position`) so callers can switch to fast-path tail scanners mid-stream.
 */

export interface XmlSaxOptions {
  xmlns?: boolean;
  position?: boolean;
  defaultXMLVersion?: '1.0';
  forceXMLVersion?: boolean;
}

export interface XmlSaxAttributeNS {
  name: string;
  value: string;
  prefix: string;
  local: string;
  uri: string;
}

export interface XmlSaxTagPlain {
  name: string;
  attributes: Record<string, string>;
  isSelfClosing: boolean;
}

export interface XmlSaxTagNS {
  name: string;
  prefix: string;
  local: string;
  uri: string;
  ns: Record<string, string>;
  attributes: Record<string, XmlSaxAttributeNS>;
  isSelfClosing: boolean;
}

export interface XmlSaxProcessingInstruction {
  target: string;
  body: string;
}

const XML_NS_URI = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS_URI = 'http://www.w3.org/2000/xmlns/';

const DEFAULT_ENTITIES: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
  })
);

const ASCII_FLAG_WS = 1 << 0;
const ASCII_FLAG_XML_CHAR = 1 << 1;
const ASCII_FLAG_NCNAME_START = 1 << 2;
const ASCII_FLAG_NAME_START = 1 << 3;
const ASCII_FLAG_NAME_CHAR = 1 << 4;

const ASCII_CHAR_FLAGS = new Uint8Array(128);
ASCII_CHAR_FLAGS[0x09] = ASCII_FLAG_WS | ASCII_FLAG_XML_CHAR;
ASCII_CHAR_FLAGS[0x0a] = ASCII_FLAG_WS | ASCII_FLAG_XML_CHAR;
ASCII_CHAR_FLAGS[0x0d] = ASCII_FLAG_WS | ASCII_FLAG_XML_CHAR;
for (let c = 0x20; c < 128; c += 1) {
  let flags = ASCII_FLAG_XML_CHAR;
  if (c === 0x20) flags |= ASCII_FLAG_WS;
  if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f) {
    flags |= ASCII_FLAG_NCNAME_START | ASCII_FLAG_NAME_START | ASCII_FLAG_NAME_CHAR;
  } else if (c === 0x3a) {
    flags |= ASCII_FLAG_NAME_START | ASCII_FLAG_NAME_CHAR;
  } else if (c === 0x2d || c === 0x2e || (c >= 0x30 && c <= 0x39)) {
    flags |= ASCII_FLAG_NAME_CHAR;
  }
  ASCII_CHAR_FLAGS[c] = flags;
}

function isXmlWhitespace(code: number): boolean {
  return code < 128 && (ASCII_CHAR_FLAGS[code] & ASCII_FLAG_WS) !== 0;
}

function isValidXmlChar(cp: number): boolean {
  if (cp < 128) return (ASCII_CHAR_FLAGS[cp] & ASCII_FLAG_XML_CHAR) !== 0;
  if (cp <= 0xd7ff) return true;
  if (cp >= 0xe000 && cp <= 0xfffd) return true;
  return cp >= 0x10000 && cp <= 0x10ffff;
}

function isNcNameStartChar(cp: number): boolean {
  if (cp < 128) return (ASCII_CHAR_FLAGS[cp] & ASCII_FLAG_NCNAME_START) !== 0;
  if (cp < 0xc0) return false;
  if (cp <= 0xd6 || (cp >= 0xd8 && cp <= 0xf6) || (cp >= 0xf8 && cp <= 0x2ff)) return true;
  if ((cp >= 0x370 && cp <= 0x37d) || (cp >= 0x37f && cp <= 0x1fff)) return true;
  if (cp === 0x200c || cp === 0x200d || (cp >= 0x2070 && cp <= 0x218f)) return true;
  if ((cp >= 0x2c00 && cp <= 0x2fef) || (cp >= 0x3001 && cp <= 0xd7ff)) return true;
  if ((cp >= 0xf900 && cp <= 0xfdcf) || (cp >= 0xfdf0 && cp <= 0xfffd)) return true;
  return cp >= 0x10000 && cp <= 0xeffff;
}

function isNameStartChar(cp: number): boolean {
  if (cp < 128) return (ASCII_CHAR_FLAGS[cp] & ASCII_FLAG_NAME_START) !== 0;
  return isNcNameStartChar(cp);
}

function isNameChar(cp: number): boolean {
  if (cp < 128) return (ASCII_CHAR_FLAGS[cp] & ASCII_FLAG_NAME_CHAR) !== 0;
  if (isNcNameStartChar(cp)) return true;
  if (cp === 0xb7) return true;
  return (cp >= 0x0300 && cp <= 0x036f) || cp === 0x203f || cp === 0x2040;
}

function isValidEntityName(name: string): boolean {
  if (name.length === 0) return false;
  const first = name.codePointAt(0)!;
  if (!isNameStartChar(first)) return false;
  let i = first > 0xffff ? 2 : 1;
  while (i < name.length) {
    const cp = name.codePointAt(i)!;
    if (!isNameChar(cp)) return false;
    i += cp > 0xffff ? 2 : 1;
  }
  return true;
}

function validateXmlChars(str: string): number {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0x20 && code <= 0xd7ff) continue;
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < str.length) {
        const low = str.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          i += 1;
          continue;
        }
      }
      return i;
    }
    if (code >= 0xe000 && code <= 0xfffd) continue;
    return i;
  }
  return -1;
}

function normalizeLineEndings(str: string): string {
  if (!str.includes('\r')) return str;
  return str.replace(/\r\n?/g, '\n');
}

function normalizeAttrWhitespace(str: string): string {
  const lf = normalizeLineEndings(str);
  return lf.includes('\t') || lf.includes('\n') ? lf.replace(/[\t\n]/g, ' ') : lf;
}

function splitQName(name: string): { prefix: string; local: string } | null {
  const firstColon = name.indexOf(':');
  if (firstColon === -1) {
    return isNcNameStartChar(name.codePointAt(0)!) ? { prefix: '', local: name } : null;
  }
  if (firstColon === 0 || firstColon === name.length - 1) return null;
  if (name.indexOf(':', firstColon + 1) !== -1) return null;
  const prefix = name.slice(0, firstColon);
  const local = name.slice(firstColon + 1);
  if (!isNcNameStartChar(prefix.codePointAt(0)!) || !isNcNameStartChar(local.codePointAt(0)!)) {
    return null;
  }
  return { prefix, local };
}

/** Finds the closing `>` of a start tag outside single/double quotes, or -1 if incomplete. */
function findStartTagEnd(src: string, tagStart: number): number {
  let quote = 0;
  for (let i = tagStart + 1; i < src.length; i += 1) {
    const code = src.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
      else if (code === 0x3c) return i; // illegal '<' inside attribute triggers immediate parse error
    } else if (code === 0x22 || code === 0x27) {
      quote = code;
    } else if (code === 0x3e) {
      return i;
    }
  }
  return -1;
}

/** Finds the closing `>` of a DOCTYPE declaration outside quotes, comments, and `[...]` subset, or -1 if incomplete. */
function findDoctypeEnd(src: string, startAfterKeyword: number): number {
  let inSubset = false;
  let quote = 0;
  let i = startAfterKeyword;
  while (i < src.length) {
    const code = src.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
      i += 1;
      continue;
    }
    if (inSubset && code === 0x3c && src.startsWith('<!--', i)) {
      const endC = src.indexOf('-->', i + 4);
      if (endC === -1) return -1;
      i = endC + 3;
      continue;
    }
    if (inSubset && code === 0x3c && src.startsWith('<?', i)) {
      const endPi = src.indexOf('?>', i + 2);
      if (endPi === -1) return -1;
      i = endPi + 2;
      continue;
    }
    if (code === 0x22 || code === 0x27) {
      quote = code;
    } else if (code === 0x5b && !inSubset) {
      inSubset = true;
    } else if (code === 0x5d && inSubset) {
      inSubset = false;
    } else if (code === 0x3e && !inSubset) {
      return i;
    }
    i += 1;
  }
  return -1;
}

/** Computes a safe text slice end before `<` or chunk-boundary splits (`&ref`, `]]>`, `\r`, surrogate). */
function computeSafeTextEnd(src: string, start: number, eof: boolean): number {
  const lt = src.indexOf('<', start);
  if (lt !== -1) return lt;
  if (eof) return src.length;

  let end = src.length;
  // Hold back an unterminated entity reference at chunk tail.
  const lastAmp = src.lastIndexOf('&', end - 1);
  if (lastAmp >= start && src.indexOf(';', lastAmp + 1) === -1) {
    end = lastAmp;
  }
  // Hold back trailing ']' / ']]' so ']]>' split across chunks is caught.
  while (end > start && src.charCodeAt(end - 1) === 0x5d) {
    end -= 1;
  }
  // Hold back trailing '\r' so '\r\n' split across chunks normalizes as one LF.
  if (end > start && src.charCodeAt(end - 1) === 0x0d) {
    end -= 1;
  }
  // Hold back trailing high surrogate so astral pairs split across chunks validate intact.
  if (end > start) {
    const tail = src.charCodeAt(end - 1);
    if (tail >= 0xd800 && tail <= 0xdbff) {
      end -= 1;
    }
  }
  return end;
}

/** Computes a safe streaming end inside `<!-- ... -->` without splitting `-`, `\r\n`, or surrogate pairs. */
function commentSafeChunkEnd(src: string, start: number): number {
  const end = src.length;
  if (end <= start) return start;
  const tail = src.charCodeAt(end - 1);
  if (tail === 0x2d || tail === 0x0d || (tail >= 0xd800 && tail <= 0xdbff)) {
    return end - 1;
  }
  return end;
}

/** Computes a safe streaming end inside `<![CDATA[ ... ]]>` without splitting `]]>`, `\r\n`, or surrogate pairs. */
function cdataSafeChunkEnd(src: string, start: number): number {
  let end = src.length;
  let heldBrackets = 0;
  while (end > start && heldBrackets < 2 && src.charCodeAt(end - 1) === 0x5d) {
    end -= 1;
    heldBrackets += 1;
  }
  if (heldBrackets === 0 && end > start) {
    const tail = src.charCodeAt(end - 1);
    if (tail === 0x0d || (tail >= 0xd800 && tail <= 0xdbff)) {
      end -= 1;
    }
  }
  return end;
}

interface RawAttr {
  name: string;
  value: string;
}

interface OpenElement {
  name: string;
  nsScope: Record<string, string>;
  tag: XmlSaxTagPlain | XmlSaxTagNS;
}

type EventHandlerMap = {
  opentag?: (tag: XmlSaxTagPlain | XmlSaxTagNS) => void;
  closetag?: (tag: XmlSaxTagPlain | XmlSaxTagNS) => void;
  text?: (text: string) => void;
  cdata?: (text: string) => void;
  doctype?: (doctype: string) => void;
  processinginstruction?: (pi: XmlSaxProcessingInstruction) => void;
  comment?: (comment: string) => void;
  error?: (err: Error) => void;
  end?: () => void;
};

/** Property descriptors of an element's own prefix bindings; defined, not assigned, so a binding can shadow a frozen ancestor's. */
function ownBindings(nsLocal: Record<string, string>): PropertyDescriptorMap {
  const descriptors: PropertyDescriptorMap = {};
  for (const prefix of Object.keys(nsLocal)) descriptors[prefix] = { value: nsLocal[prefix], enumerable: true };
  return descriptors;
}

const ROOT_NS_SCOPE: Record<string, string> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, { '': '' })
);

export class XmlSaxParser<TNs extends boolean = false> {
  line = 1;
  column = 0;
  ENTITIES: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, DEFAULT_ENTITIES);

  private readonly xmlns: boolean;
  private readonly forceXMLVersion: boolean;
  private readonly handlers: EventHandlerMap = {};

  private buf = '';
  private pos = 0;
  private baseOffset = 0;
  private nextNl = -1;
  private nextCr = -1;
  private pendingCr = false;
  private started = false;
  private hadBom = false;
  private stack: OpenElement[] = [];
  private sawRoot = false;
  private closedRoot = false;
  private sawDoctype = false;
  private sawAnyMarkup = false;
  private hadError = false;
  private activeConstruct: 'none' | 'comment' | 'cdata' = 'none';
  private constructChunks: string[] | null = null;
  private readonly scratchAttrs: RawAttr[] = [];
  private readonly scratchSeenAttrs = new Set<string>();

  constructor(options: XmlSaxOptions & { xmlns?: TNs } = {}) {
    this.xmlns = Boolean(options.xmlns);
    this.forceXMLVersion = Boolean(options.forceXMLVersion);
  }

  get position(): number {
    return this.baseOffset + this.pos;
  }

  get tags(): readonly { name: string }[] {
    return this.stack;
  }

  on(event: 'opentag', handler: (tag: TNs extends true ? XmlSaxTagNS : XmlSaxTagPlain) => void): this;
  on(event: 'closetag', handler: (tag: TNs extends true ? XmlSaxTagNS : XmlSaxTagPlain) => void): this;
  on(event: 'text' | 'cdata' | 'doctype' | 'comment', handler: (text: string) => void): this;
  on(event: 'processinginstruction', handler: (pi: XmlSaxProcessingInstruction) => void): this;
  on(event: 'error', handler: (err: Error) => void): this;
  on(event: 'end', handler: () => void): this;
  on(event: keyof EventHandlerMap, handler: (...args: never[]) => void): this {
    (this.handlers as Record<string, unknown>)[event] = handler;
    return this;
  }

  write(chunk: string): this {
    if (this.hadError || chunk.length === 0) return this;
    this.buf = this.buf.length === 0 ? chunk : this.buf + chunk;
    this.refreshLineIndex();
    this.pump(false);
    this.compactBuffer(false);
    return this;
  }

  close(): this {
    if (this.hadError) return this;
    this.refreshLineIndex();
    this.pump(true);
    this.compactBuffer(true);
    if (this.hadError) return this;
    if (this.stack.length > 0) {
      this.emitError(`unclosed tag <${this.stack[this.stack.length - 1].name}>`);
      return this;
    }
    if (!this.sawRoot) {
      this.emitError('document must contain a root element');
      return this;
    }
    this.handlers.end?.();
    return this;
  }

  private refreshLineIndex(): void {
    this.nextNl = this.buf.indexOf('\n', this.pos);
    this.nextCr = this.buf.indexOf('\r', this.pos);
  }

  private compactBuffer(force = true): void {
    if (this.pos === 0) return;
    if (this.pos >= this.buf.length) {
      this.baseOffset += this.pos;
      this.buf = '';
      this.pos = 0;
      this.nextNl = -1;
      this.nextCr = -1;
      return;
    }
    if (!force && this.pos < 65_536 && this.pos * 2 < this.buf.length) {
      return;
    }
    this.baseOffset += this.pos;
    this.buf = this.buf.slice(this.pos);
    this.pos = 0;
    this.nextNl = -1;
    this.nextCr = -1;
  }

  private advance(to: number): void {
    if (to <= this.pos) return;
    const src = this.buf;
    const fast =
      !this.pendingCr &&
      (this.nextNl === -1 || this.nextNl >= to) &&
      (this.nextCr === -1 || this.nextCr >= to);
    if (fast) {
      this.column += to - this.pos;
      this.pos = to;
      return;
    }

    let i = this.pos;
    if (this.pendingCr && i < to) {
      this.pendingCr = false;
      if (src.charCodeAt(i) === 0x0a) i += 1;
    }
    while (i < to) {
      const code = src.charCodeAt(i);
      if (code === 0x0a) {
        this.line += 1;
        this.column = 0;
        i += 1;
      } else if (code === 0x0d) {
        this.line += 1;
        this.column = 0;
        if (i + 1 < to && src.charCodeAt(i + 1) === 0x0a) {
          i += 2;
        } else {
          if (i + 1 === to) this.pendingCr = true;
          i += 1;
        }
      } else {
        this.column += 1;
        i += 1;
      }
    }
    this.pos = to;
    if (this.nextNl !== -1 && this.nextNl < to) this.nextNl = src.indexOf('\n', to);
    if (this.nextCr !== -1 && this.nextCr < to) this.nextCr = src.indexOf('\r', to);
  }

  private emitError(message: string): void {
    this.hadError = true;
    const err = new Error(`${this.line}:${this.column + 1}: ${message}`);
    if (this.handlers.error) {
      this.handlers.error(err);
      return;
    }
    throw err;
  }

  private validateSlice(slice: string, sliceStart: number): boolean {
    const bad = validateXmlChars(slice);
    if (bad === -1) return true;
    this.advance(sliceStart + bad);
    const cp = slice.codePointAt(bad)!;
    this.emitError(`disallowed XML 1.0 character U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
    return false;
  }

  private skipWs(limit: number): boolean {
    const start = this.pos;
    let i = start;
    while (i < limit && isXmlWhitespace(this.buf.charCodeAt(i))) i += 1;
    if (i > start) {
      this.advance(i);
      return true;
    }
    return false;
  }

  private readName(limit: number): string | null {
    if (this.pos >= limit) return null;
    const start = this.pos;
    const firstCp = this.buf.codePointAt(this.pos)!;
    if (!isNameStartChar(firstCp)) return null;
    let i = start + (firstCp > 0xffff ? 2 : 1);
    while (i < limit) {
      const cp = this.buf.codePointAt(i)!;
      if (!isNameChar(cp)) break;
      i += cp > 0xffff ? 2 : 1;
    }
    this.advance(i);
    return this.buf.slice(start, i);
  }

  private decodeReference(boundEnd: number, isAttr: boolean): string {
    // Assumes this.buf[this.pos] === '&'
    const semi = this.buf.indexOf(';', this.pos + 1);
    if (semi === -1 || semi >= boundEnd) {
      this.emitError('unterminated entity reference');
      return '';
    }
    const ref = this.buf.slice(this.pos + 1, semi);
    this.advance(semi + 1);
    if (ref.length === 0) {
      this.emitError('empty entity reference');
      return '';
    }
    if (ref.charCodeAt(0) === 0x23) {
      const isHex = ref.length > 1 && ref.charCodeAt(1) === 0x78;
      const digits = isHex ? ref.slice(2) : ref.slice(1);
      const valid = isHex ? /^[0-9A-Fa-f]+$/.test(digits) : /^[0-9]+$/.test(digits);
      if (!valid) {
        this.emitError(`malformed character reference &${ref};`);
        return '';
      }
      const cp = Number.parseInt(digits, isHex ? 16 : 10);
      if (!Number.isFinite(cp) || !isValidXmlChar(cp)) {
        this.emitError(`disallowed character reference &${ref};`);
        return '';
      }
      return String.fromCodePoint(cp);
    }
    if (!isValidEntityName(ref)) {
      this.emitError(`invalid entity name "${ref}"`);
      return '';
    }
    const resolved = Object.prototype.hasOwnProperty.call(DEFAULT_ENTITIES, ref)
      ? DEFAULT_ENTITIES[ref]
      : this.ENTITIES[ref];
    if (typeof resolved !== 'string') {
      this.emitError(`undefined entity: ${ref}`);
      return '';
    }
    const normalized = normalizeLineEndings(resolved);
    if (validateXmlChars(normalized) !== -1) {
      this.emitError(`entity "${ref}" expands to invalid XML character`);
      return '';
    }
    return isAttr ? normalized.replace(/[\t\n\r]/g, ' ') : normalized;
  }

  private parseAttributeValue(limit: number): string {
    if (this.pos >= limit) {
      this.emitError('unquoted attribute value');
      return '';
    }
    const quote = this.buf.charCodeAt(this.pos);
    if (quote !== 0x22 && quote !== 0x27) {
      this.emitError('attribute value must be quoted');
      return '';
    }
    const quoteChar = quote === 0x22 ? '"' : "'";
    this.advance(this.pos + 1);

    const qIdx = this.buf.indexOf(quoteChar, this.pos);
    if (qIdx === -1 || qIdx >= limit) {
      this.advance(limit);
      this.emitError('unterminated attribute value');
      return '';
    }

    const raw = this.buf.slice(this.pos, qIdx);
    const ltRel = raw.indexOf('<');
    if (ltRel !== -1) {
      this.advance(this.pos + ltRel);
      this.emitError('unexpected "<" inside attribute value');
      return '';
    }
    if (!this.validateSlice(raw, this.pos)) return '';

    const firstAmp = raw.indexOf('&');
    if (firstAmp === -1) {
      this.advance(qIdx + 1);
      return normalizeAttrWhitespace(raw);
    }

    let out = '';
    const basePos = this.pos;
    let rel = 0;
    while (rel < raw.length && !this.hadError) {
      const ampRel = raw.indexOf('&', rel);
      const stopRel = ampRel === -1 ? raw.length : ampRel;
      if (stopRel > rel) {
        const segment = raw.slice(rel, stopRel);
        this.advance(basePos + stopRel);
        out += normalizeAttrWhitespace(segment);
      }
      if (ampRel !== -1) {
        out += this.decodeReference(qIdx, true);
        rel = this.pos - basePos;
      } else {
        rel = raw.length;
      }
    }
    if (!this.hadError) {
      this.advance(qIdx + 1);
    }
    return out;
  }

  private parseXmlDecl(body: string): void {
    if (this.sawAnyMarkup || this.sawRoot || this.sawDoctype) {
      this.emitError('XML declaration is only allowed at the start of the document');
      return;
    }
    const normalized = normalizeLineEndings(body);
    const match =
      /^[ \t\n]+version[ \t\n]*=[ \t\n]*(?:"([^"]*)"|'([^']*)')(?:[ \t\n]+encoding[ \t\n]*=[ \t\n]*(?:"([A-Za-z][A-Za-z0-9._-]*)"|'([A-Za-z][A-Za-z0-9._-]*)'))?(?:[ \t\n]+standalone[ \t\n]*=[ \t\n]*(?:"(yes|no)"|'(yes|no)'))?[ \t\n]*$/.exec(
        normalized
      );
    if (!match) {
      this.emitError('malformed XML declaration');
      return;
    }
    const version = match[1] ?? match[2];
    if (!/^1\.\d+$/.test(version) || (this.forceXMLVersion && version !== '1.0')) {
      this.emitError(`unsupported XML version "${version}"`);
    }
  }

  private parseProcessingInstruction(eof: boolean): boolean {
    const closeIdx = this.buf.indexOf('?>', this.pos + 2);
    if (closeIdx === -1) {
      if (!eof) return false;
      this.advance(this.buf.length);
      this.emitError('unterminated processing instruction');
      return true;
    }
    const startRawOffset = this.position;
    this.advance(this.pos + 2); // skip '<?'
    const target = this.readName(closeIdx);
    if (!target) {
      this.emitError('processing instruction missing target');
      return true;
    }
    const rawBody = this.buf.slice(this.pos, closeIdx);
    if (!this.validateSlice(rawBody, this.pos)) return true;
    if (rawBody.length > 0 && !isXmlWhitespace(rawBody.charCodeAt(0))) {
      this.emitError('missing whitespace after processing instruction target');
      return true;
    }
    this.advance(closeIdx + 2);
    if (target.toLowerCase() === 'xml') {
      const expectedStart = this.hadBom ? 1 : 0;
      if (target !== 'xml' || startRawOffset !== expectedStart) {
        this.emitError('XML declaration must appear at the start of the document with lowercase "xml"');
        return true;
      }
      this.parseXmlDecl(rawBody);
      this.sawAnyMarkup = true;
      return true;
    }
    if (this.xmlns && target.includes(':')) {
      this.emitError('processing instruction target cannot contain ":" in namespace mode');
      return true;
    }
    this.sawAnyMarkup = true;
    this.handlers.processinginstruction?.({ target, body: normalizeLineEndings(rawBody).trimStart() });
    return true;
  }

  private appendConstructChunk(from: number, to: number): boolean {
    if (to <= from) return true;
    const piece = this.buf.slice(from, to);
    if (!this.validateSlice(piece, from)) {
      this.activeConstruct = 'none';
      this.constructChunks = null;
      return false;
    }
    this.constructChunks?.push(normalizeLineEndings(piece));
    this.advance(to);
    return true;
  }

  private emitConstructText(kind: 'comment' | 'cdata', tail: string): void {
    const chunks = this.constructChunks;
    this.constructChunks = null;
    if (!chunks) return;
    if (tail.length > 0) chunks.push(tail);
    const text = chunks.length <= 1 ? (chunks[0] ?? '') : chunks.join('');
    if (kind === 'comment') this.handlers.comment?.(text);
    else this.handlers.cdata?.(text);
  }

  private pumpComment(eof: boolean): boolean {
    const dd = this.buf.indexOf('--', this.pos);
    if (dd !== -1) {
      if (dd + 2 >= this.buf.length) {
        if (!this.appendConstructChunk(this.pos, dd)) return true;
        if (!eof) return false;
        this.advance(this.buf.length);
        this.activeConstruct = 'none';
        this.constructChunks = null;
        this.emitError('unterminated comment');
        return true;
      }
      const closeChar = this.buf.charCodeAt(dd + 2);
      const body = this.buf.slice(this.pos, dd);
      if (!this.validateSlice(body, this.pos)) {
        this.activeConstruct = 'none';
        this.constructChunks = null;
        return true;
      }
      if (closeChar !== 0x3e) {
        this.advance(dd);
        this.activeConstruct = 'none';
        this.constructChunks = null;
        this.emitError('double hyphen "--" is not allowed inside XML comments');
        return true;
      }
      this.advance(dd + 3);
      this.activeConstruct = 'none';
      this.emitConstructText('comment', normalizeLineEndings(body));
      return true;
    }
    if (eof) {
      if (!this.appendConstructChunk(this.pos, this.buf.length)) return true;
      this.activeConstruct = 'none';
      this.constructChunks = null;
      this.emitError('unterminated comment');
      return true;
    }
    const end = commentSafeChunkEnd(this.buf, this.pos);
    this.appendConstructChunk(this.pos, end);
    return this.hadError;
  }

  private pumpCdata(eof: boolean): boolean {
    const closeIdx = this.buf.indexOf(']]>', this.pos);
    if (closeIdx !== -1) {
      const body = this.buf.slice(this.pos, closeIdx);
      if (!this.validateSlice(body, this.pos)) {
        this.activeConstruct = 'none';
        this.constructChunks = null;
        return true;
      }
      this.advance(closeIdx + 3);
      this.activeConstruct = 'none';
      this.emitConstructText('cdata', normalizeLineEndings(body));
      return true;
    }
    if (eof) {
      if (!this.appendConstructChunk(this.pos, this.buf.length)) return true;
      this.activeConstruct = 'none';
      this.constructChunks = null;
      this.emitError('unterminated CDATA section');
      return true;
    }
    const end = cdataSafeChunkEnd(this.buf, this.pos);
    this.appendConstructChunk(this.pos, end);
    return this.hadError;
  }

  private startComment(eof: boolean): boolean {
    this.advance(this.pos + 4); // skip '<!--'
    this.sawAnyMarkup = true;
    this.activeConstruct = 'comment';
    this.constructChunks = this.handlers.comment ? [] : null;
    return this.pumpComment(eof);
  }

  private startCdata(eof: boolean): boolean {
    if (this.stack.length === 0) {
      this.emitError('CDATA section outside root element');
      return true;
    }
    this.advance(this.pos + 9); // skip '<![CDATA['
    this.activeConstruct = 'cdata';
    this.constructChunks = this.handlers.cdata ? [] : null;
    return this.pumpCdata(eof);
  }

  private parseDoctype(eof: boolean): boolean {
    if (this.sawRoot || this.sawDoctype) {
      this.emitError('unexpected DOCTYPE declaration');
      return true;
    }
    const afterKw = this.pos + 9;
    if (afterKw >= this.buf.length) {
      if (!eof) return false;
      this.advance(this.buf.length);
      this.emitError('unterminated DOCTYPE declaration');
      return true;
    }
    if (!isXmlWhitespace(this.buf.charCodeAt(afterKw))) {
      this.advance(afterKw);
      this.emitError('expected whitespace after "<!DOCTYPE"');
      return true;
    }
    const closeIdx = findDoctypeEnd(this.buf, afterKw);
    if (closeIdx === -1) {
      if (!eof) return false;
      this.advance(this.buf.length);
      this.emitError('unterminated DOCTYPE declaration');
      return true;
    }
    this.sawDoctype = true;
    this.sawAnyMarkup = true;
    this.advance(afterKw);
    const body = this.buf.slice(this.pos, closeIdx);
    if (!this.validateSlice(body, this.pos)) return true;
    this.advance(closeIdx + 1);
    this.handlers.doctype?.(normalizeLineEndings(body));
    return true;
  }

  private collectNsDeclarations(rawAttrs: readonly RawAttr[]): { nsLocal: Record<string, string>; hasDecls: boolean } | null {
    const nsLocal: Record<string, string> = Object.create(null) as Record<string, string>;
    let hasDecls = false;
    for (const attr of rawAttrs) {
      if (attr.name === 'xmlns') {
        if (attr.value === XML_NS_URI || attr.value === XMLNS_NS_URI) {
          this.emitError(`reserved namespace URI "${attr.value}" cannot be bound to default namespace`);
          return null;
        }
        nsLocal[''] = attr.value;
        hasDecls = true;
      } else if (attr.name.startsWith('xmlns:')) {
        const pfx = attr.name.slice(6);
        if (pfx.length === 0 || pfx.includes(':') || pfx === 'xmlns' || !isNcNameStartChar(pfx.codePointAt(0)!)) {
          this.emitError(`invalid namespace prefix "${pfx}"`);
          return null;
        }
        if (pfx === 'xml' && attr.value !== XML_NS_URI) {
          this.emitError('prefix "xml" can only bind to http://www.w3.org/XML/1998/namespace');
          return null;
        }
        if (pfx !== 'xml' && (attr.value === XML_NS_URI || attr.value === XMLNS_NS_URI || attr.value === '')) {
          this.emitError(`invalid namespace binding for prefix "${pfx}"`);
          return null;
        }
        nsLocal[pfx] = attr.value;
        hasDecls = true;
      }
    }
    return { nsLocal, hasDecls };
  }

  private resolveNsAttributes(
    rawAttrs: readonly RawAttr[],
    resolvePrefix: (prefix: string) => string | undefined
  ): Record<string, XmlSaxAttributeNS> | null {
    const attributes: Record<string, XmlSaxAttributeNS> = Object.create(null) as Record<string, XmlSaxAttributeNS>;
    const expandedSeen = new Set<string>();
    for (const attr of rawAttrs) {
      let prefix = '';
      let local = attr.name;
      let uri = '';
      if (attr.name === 'xmlns') {
        uri = XMLNS_NS_URI;
      } else if (attr.name.startsWith('xmlns:')) {
        prefix = 'xmlns';
        local = attr.name.slice(6);
        uri = XMLNS_NS_URI;
      } else {
        const split = splitQName(attr.name);
        if (!split) {
          this.emitError(`invalid attribute QName "${attr.name}"`);
          return null;
        }
        prefix = split.prefix;
        local = split.local;
        if (prefix !== '') {
          const resolved = resolvePrefix(prefix);
          if (resolved === undefined) {
            this.emitError(`unbound namespace prefix "${prefix}" on attribute "${attr.name}"`);
            return null;
          }
          uri = resolved;
        }
      }
      if (uri !== '') {
        const expanded = `{${uri}}${local}`;
        if (expandedSeen.has(expanded)) {
          this.emitError(`duplicate expanded attribute "${expanded}"`);
          return null;
        }
        expandedSeen.add(expanded);
      }
      attributes[attr.name] = { name: attr.name, value: attr.value, prefix, local, uri };
    }
    return attributes;
  }

  private buildNsTag(
    name: string,
    rawAttrs: readonly RawAttr[],
    isSelfClosing: boolean
  ): { tag: XmlSaxTagNS; nextScope: Record<string, string> } | null {
    const parentScope = this.stack.length > 0 ? this.stack[this.stack.length - 1].nsScope : ROOT_NS_SCOPE;
    const decls = this.collectNsDeclarations(rawAttrs);
    if (!decls) return null;

    // A scope inherits its parent's bindings through the prototype chain, as saxes does, so an element that declares a prefix
    // costs its own declarations and not a copy of every binding in scope (a copy made N siblings under N bindings quadratic).
    // The chain ends at the null-prototype root, so `in` never sees an Object.prototype member.
    const scope: Record<string, string> = decls.hasDecls
      ? (Object.create(parentScope, ownBindings(decls.nsLocal)) as Record<string, string>)
      : parentScope;
    const resolvePrefix = (prefix: string): string | undefined => {
      if (prefix === 'xml') return XML_NS_URI;
      if (prefix === 'xmlns') return XMLNS_NS_URI;
      return prefix in scope ? scope[prefix] : undefined;
    };

    const elSplit = splitQName(name);
    if (!elSplit) {
      this.emitError(`invalid QName "${name}"`);
      return null;
    }
    if (elSplit.prefix === 'xmlns') {
      this.emitError(`element "${name}" cannot use reserved "xmlns" prefix`);
      return null;
    }
    const elUri = elSplit.prefix === '' ? (scope[''] ?? '') : resolvePrefix(elSplit.prefix);
    if (elUri === undefined) {
      this.emitError(`unbound namespace prefix "${elSplit.prefix}"`);
      return null;
    }

    const attributes = this.resolveNsAttributes(rawAttrs, resolvePrefix);
    if (!attributes) return null;

    return {
      tag: { name, prefix: elSplit.prefix, local: elSplit.local, uri: elUri, ns: decls.nsLocal, attributes, isSelfClosing },
      nextScope: scope,
    };
  }

  private readStartTagAttribute(
    elementName: string,
    limit: number,
    plainAttributes: Record<string, string> | null
  ): boolean {
    const attrName = this.readName(limit);
    if (!attrName) {
      this.emitError(`expected attribute name in <${elementName}>`);
      return false;
    }
    const isDuplicate =
      plainAttributes !== null ? attrName in plainAttributes : this.scratchSeenAttrs.has(attrName);
    if (isDuplicate) {
      this.emitError(`duplicate attribute "${attrName}" on <${elementName}>`);
      return false;
    }
    if (plainAttributes === null) this.scratchSeenAttrs.add(attrName);

    this.skipWs(limit);
    if (this.pos >= limit || this.buf.charCodeAt(this.pos) !== 0x3d) {
      this.emitError(`expected "=" after attribute "${attrName}"`);
      return false;
    }
    this.advance(this.pos + 1);
    this.skipWs(limit);
    const attrValue = this.parseAttributeValue(limit);
    if (this.hadError) return false;
    if (plainAttributes !== null) {
      plainAttributes[attrName] = attrValue;
    } else {
      this.scratchAttrs.push({ name: attrName, value: attrValue });
    }
    return true;
  }

  private emitStartTag(
    name: string,
    plainAttributes: Record<string, string> | null,
    isSelfClosing: boolean
  ): void {
    let emittedTag: XmlSaxTagPlain | XmlSaxTagNS;
    if (this.xmlns) {
      const built = this.buildNsTag(name, this.scratchAttrs, isSelfClosing);
      this.scratchAttrs.length = 0;
      if (this.scratchSeenAttrs.size > 0) this.scratchSeenAttrs.clear();
      if (!built) return;
      emittedTag = built.tag;
      this.stack.push({ name, nsScope: built.nextScope, tag: emittedTag });
      this.handlers.opentag?.(emittedTag);
    } else {
      const parentScope = this.stack.length > 0 ? this.stack[this.stack.length - 1].nsScope : ROOT_NS_SCOPE;
      emittedTag = { name, attributes: plainAttributes!, isSelfClosing };
      this.stack.push({ name, nsScope: parentScope, tag: emittedTag });
      this.handlers.opentag?.(emittedTag);
    }

    if (isSelfClosing) {
      this.stack.pop();
      this.handlers.closetag?.(emittedTag);
      if (this.stack.length === 0) this.closedRoot = true;
    }
  }

  private parseStartTag(eof: boolean): boolean {
    if (this.closedRoot) {
      this.emitError('extra content after closing root element');
      return true;
    }
    const endIdx = findStartTagEnd(this.buf, this.pos);
    if (endIdx === -1 && !eof) return false;
    const limit = endIdx === -1 ? this.buf.length : endIdx + 1;

    this.advance(this.pos + 1); // skip '<'
    const name = this.readName(limit);
    if (!name) {
      this.emitError('expected element name after "<"');
      return true;
    }
    this.sawRoot = true;
    this.sawAnyMarkup = true;

    this.scratchAttrs.length = 0;
    if (this.scratchSeenAttrs.size > 0) this.scratchSeenAttrs.clear();
    const plainAttributes: Record<string, string> | null = this.xmlns ? null : (Object.create(null) as Record<string, string>);
    let isSelfClosing = false;
    let tagClosed = false;

    while (this.pos < limit) {
      const hadWs = this.skipWs(limit);
      if (this.pos >= limit) break;
      const code = this.buf.charCodeAt(this.pos);
      if (code === 0x3e) {
        this.advance(this.pos + 1);
        tagClosed = true;
        break;
      }
      if (code === 0x2f) {
        if (this.pos + 1 >= limit || this.buf.charCodeAt(this.pos + 1) !== 0x3e) {
          this.emitError(`expected ">" after "/" in <${name}/>`);
          return true;
        }
        this.advance(this.pos + 2);
        isSelfClosing = true;
        tagClosed = true;
        break;
      }
      if (!hadWs) {
        this.emitError(`missing whitespace before attribute in <${name}>`);
        return true;
      }
      if (!this.readStartTagAttribute(name, limit, plainAttributes)) return true;
    }

    if (!tagClosed) {
      this.emitError(`unterminated start tag <${name}>`);
      return true;
    }

    this.emitStartTag(name, plainAttributes, isSelfClosing);
    return true;
  }

  private parseCloseTag(eof: boolean): boolean {
    const gt = this.buf.indexOf('>', this.pos + 2);
    if (gt === -1) {
      if (!eof) return false;
      this.advance(this.buf.length);
      this.emitError('unterminated closing tag');
      return true;
    }
    this.advance(this.pos + 2); // skip '</'
    const name = this.readName(gt);
    if (!name) {
      this.emitError('expected tag name after "</"');
      return true;
    }
    this.skipWs(gt);
    if (this.pos !== gt) {
      this.emitError(`expected ">" in closing tag </${name}>`);
      return true;
    }
    this.advance(gt + 1);
    const open = this.stack.pop();
    if (!open || open.name !== name) {
      this.emitError(`unexpected close tag </${name}>${open ? ` (expected </${open.name}>)` : ''}`);
      return true;
    }
    this.handlers.closetag?.(open.tag);
    if (this.stack.length === 0) this.closedRoot = true;
    return true;
  }

  private parseTextSegment(eof: boolean): boolean {
    const end = computeSafeTextEnd(this.buf, this.pos, eof);
    if (end === this.pos) return false;

    const raw = this.buf.slice(this.pos, end);
    if (!this.validateSlice(raw, this.pos)) return true;

    if (this.stack.length === 0) {
      for (let i = 0; i < raw.length; i += 1) {
        if (!isXmlWhitespace(raw.charCodeAt(i))) {
          this.advance(this.pos + i);
          this.emitError('text data outside of root node');
          return true;
        }
      }
      this.advance(end);
      return true;
    }

    const firstAmp = raw.indexOf('&');
    if (firstAmp === -1) {
      const badClose = raw.indexOf(']]>');
      if (badClose !== -1) {
        this.advance(this.pos + badClose);
        this.emitError('"]]" followed by ">" is not allowed in character data');
        return true;
      }
      this.advance(end);
      this.handlers.text?.(normalizeLineEndings(raw));
      return true;
    }

    let out = '';
    const basePos = this.pos;
    let rel = 0;
    while (rel < raw.length && !this.hadError) {
      const ampRel = raw.indexOf('&', rel);
      const stopRel = ampRel === -1 ? raw.length : ampRel;
      if (stopRel > rel) {
        const piece = raw.slice(rel, stopRel);
        const badClose = piece.indexOf(']]>');
        if (badClose !== -1) {
          this.advance(basePos + rel + badClose);
          this.emitError('"]]" followed by ">" is not allowed in character data');
          return true;
        }
        this.advance(basePos + stopRel);
        out += normalizeLineEndings(piece);
      }
      if (ampRel !== -1) {
        out += this.decodeReference(end, false);
        rel = this.pos - basePos;
      } else {
        rel = raw.length;
      }
    }
    if (!this.hadError && out.length > 0) {
      this.handlers.text?.(out);
    }
    return true;
  }

  private parseBangMarkup(eof: boolean): boolean {
    const avail = this.buf.length - this.pos;
    if (this.buf.startsWith('<!--', this.pos)) return this.startComment(eof);
    if (this.buf.startsWith('<![CDATA[', this.pos)) return this.startCdata(eof);
    if (this.buf.startsWith('<!DOCTYPE', this.pos)) return this.parseDoctype(eof);
    if (!eof && avail < 9) {
      const prefix = this.buf.slice(this.pos);
      if ('<!--'.startsWith(prefix) || '<![CDATA['.startsWith(prefix) || '<!DOCTYPE'.startsWith(prefix)) {
        return false;
      }
    }
    this.emitError('unrecognized markup declaration');
    return true;
  }

  private pump(eof: boolean): void {
    if (!this.started) {
      if (this.buf.length === 0) return;
      this.started = true;
      if (this.buf.charCodeAt(0) === 0xfeff) {
        this.hadBom = true;
        this.pos = 1;
      }
    }

    while ((this.pos < this.buf.length || (eof && this.activeConstruct !== 'none')) && !this.hadError) {
      if (this.activeConstruct === 'comment') {
        if (!this.pumpComment(eof)) return;
        continue;
      }
      if (this.activeConstruct === 'cdata') {
        if (!this.pumpCdata(eof)) return;
        continue;
      }
      if (this.buf.charCodeAt(this.pos) !== 0x3c) {
        if (!this.parseTextSegment(eof)) return;
        continue;
      }
      if (this.pos + 1 >= this.buf.length) {
        if (!eof) return;
        this.emitError('unexpected "<" at end of input');
        return;
      }
      const next = this.buf.charCodeAt(this.pos + 1);
      if (next === 0x2f) {
        if (!this.parseCloseTag(eof)) return;
      } else if (next === 0x3f) {
        if (!this.parseProcessingInstruction(eof)) return;
      } else if (next === 0x21) {
        if (!this.parseBangMarkup(eof)) return;
      } else {
        if (!this.parseStartTag(eof)) return;
      }
    }
  }
}
