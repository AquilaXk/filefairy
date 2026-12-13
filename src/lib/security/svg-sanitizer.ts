import { SvgSanitizationError } from '../types';
import { MAX_SVG_INPUT_CHARS } from '../conversions/svg-geometry';
import {
  MAX_STRIP_PASSES,
  ASCII_UPPER_A,
  ASCII_UPPER_Z,
  ASCII_CASE_OFFSET,
  EVENT_PREFIX,
  STYLE_ATTRIBUTE,
  STYLE_ELEMENT,
  ANIMATION_VALUE_SEPARATOR,
  RASTER_DATA_URI,
  FORM_ATTRIBUTES,
  ANIMATION_ELEMENTS,
  ANIMATION_VALUE_ATTRIBUTES,
  LINK_ATTRIBUTES,
  PRESENTATION_URL_ATTRIBUTES,
  HTML_BREAKOUT_ELEMENTS,
  HTML_FONT_BREAKOUT_ATTRS,
  SVG_HTML_INTEGRATION_POINTS,
  PAIRED_DANGEROUS_ELEMENTS,
  VOID_DANGEROUS_ELEMENTS,
  RE_OTHER_DANGEROUS,
  RE_EVENT_PREFILTER,
  CSS_URL_FUNCTION_START,
  IMAGE_SET_SUFFIX,
  SAFE_FRAGMENT_ID,
  SAFE_IMAGE_SET_DESCRIPTOR,
  IMAGE_SET_URL_AT,
  CSS_EXPRESSION_PROBE,
  SCRIPT_URI_PROBE,
  CHAR_TAB,
  CHAR_LF,
  CHAR_FF,
  CHAR_CR,
  CHAR_SPACE,
  CHAR_BANG,
  CHAR_DOUBLE_QUOTE,
  CHAR_HASH,
  CHAR_AMPERSAND,
  CHAR_SINGLE_QUOTE,
  CHAR_OPEN_PAREN,
  CHAR_CLOSE_PAREN,
  CHAR_STAR,
  CHAR_SLASH,
  CHAR_DIGIT_0,
  CHAR_DIGIT_9,
  CHAR_SEMICOLON,
  CHAR_UPPER_F,
  CHAR_UPPER_X,
  CHAR_BACKSLASH,
  CHAR_LOWER_A,
  CHAR_LOWER_F,
  CHAR_LOWER_G,
  CHAR_LOWER_L,
  CHAR_LOWER_Q,
  CHAR_LOWER_X,
  HEX_RADIX,
  DECIMAL_RADIX,
  XML_VALUE_SATURATION,
  XML_NAME_MAX_LENGTH,
  CDATA_OPEN,
  CDATA_CLOSE,
  XML_PREDEFINED_ENTITIES,
  HEX_LETTER_OFFSET,
  CSS_ESCAPE_MAX_HEX_DIGITS,
  MAX_CODE_POINT,
  BMP_MAX,
  SURROGATE_MIN,
  SURROGATE_MAX,
  HIGH_SURROGATE_BASE,
  LOW_SURROGATE_BASE,
  SURROGATE_SHIFT,
  SURROGATE_LOW_MASK,
  lowerKeepingLength,
  isAsciiAlphaAt,
  isWhitespaceCode,
  isWordCharAt,
  isScriptUri,
  isDangerousUri,
  isDangerousLinkUri,
  normalizeUriText,
  findTagEnd,
  tagOpenBefore,
  skipClosingOrBogusMarkup,
  findCloseTag,
  stripElement,
  stripDoctype,
  stripProcessingInstructions,
  stripComments,
  isTagNameStart,
  trySkipEmptyTagEnd,
  readTag,
  skipNonTagMarkup,
  decodeHtmlEntities,
  type TagAttribute,
  type TagToken,
} from './svg-sanitizer-lex';
export { decodeHtmlEntities } from './svg-sanitizer-lex';



interface CssEdit { start: number; end: number; replacement: string; }

/** CSS text with comments removed and escapes decoded, plus the original span of every decoded code unit. */
interface DecodedCss { text: string; starts: Uint32Array; ends: Uint32Array; escaped: Uint8Array; }

function isHexDigitCode(code: number): boolean {
  return (code >= CHAR_DIGIT_0 && code <= CHAR_DIGIT_9) || (code >= CHAR_LOWER_A && code <= CHAR_LOWER_F) || (code >= ASCII_UPPER_A && code <= CHAR_UPPER_F);
}
function hexDigitValue(code: number): number {
  if (code <= CHAR_DIGIT_9) return code - CHAR_DIGIT_0;
  return code >= CHAR_LOWER_A ? code - CHAR_LOWER_A + HEX_LETTER_OFFSET : code - ASCII_UPPER_A + HEX_LETTER_OFFSET;
}
const isCssNewlineCode = (code: number): boolean => code === CHAR_LF || code === CHAR_CR || code === CHAR_FF;
const isCssWhitespaceCode = (code: number): boolean => isCssNewlineCode(code) || code === CHAR_SPACE || code === CHAR_TAB;
const cssNewlineLength = (css: string, index: number): number => (css.charCodeAt(index) === CHAR_CR && css.charCodeAt(index + 1) === CHAR_LF ? 2 : 1);

/** Fixed-capacity buffer of decoded UTF-16 units that remembers the source span of every unit. */
class DecodeBuffer {
  private readonly units: Uint16Array;
  private readonly starts: Uint32Array;
  private readonly ends: Uint32Array;
  private readonly escaped: Uint8Array;
  private count = 0;

  constructor(capacity: number) {
    this.units = new Uint16Array(capacity);
    this.starts = new Uint32Array(capacity);
    this.ends = new Uint32Array(capacity);
    this.escaped = new Uint8Array(capacity);
  }

  push(unit: number, start: number, end: number, escaped = false): void {
    this.units[this.count] = unit; this.starts[this.count] = start; this.ends[this.count] = end;
    this.escaped[this.count++] = escaped ? 1 : 0;
  }

  /** Appends a code point (two units when astral). Invalid code points fail closed. */
  pushCodePoint(codePoint: number, start: number, end: number, what: string, escaped = false): void {
    if (codePoint === 0 || (codePoint >= SURROGATE_MIN && codePoint <= SURROGATE_MAX) || codePoint > MAX_CODE_POINT) {
      throw new SvgSanitizationError(`SVG contains ${what} that decodes to an invalid code point.`);
    }
    if (codePoint <= BMP_MAX) { this.push(codePoint, start, end, escaped); return; }
    const offset = codePoint - BMP_MAX - 1;
    this.push(HIGH_SURROGATE_BASE + (offset >> SURROGATE_SHIFT), start, end, escaped);
    this.push(LOW_SURROGATE_BASE + (offset & SURROGATE_LOW_MASK), start, end, escaped);
  }

  finish(): DecodedCss {
    const text = Buffer.from(this.units.buffer, 0, this.count * Uint16Array.BYTES_PER_ELEMENT).toString('utf16le');
    return { text, starts: this.starts.subarray(0, this.count), ends: this.ends.subarray(0, this.count), escaped: this.escaped.subarray(0, this.count) };
  }

  /** True when the decoded units just emitted spell an ASCII `url` identifier token (CSS Syntax Level 3 §4.3.3). */
  endsWithUrlIdent(): boolean {
    if (this.count < 3) return false;
    if ((this.units[this.count - 3] | ASCII_CASE_OFFSET) !== 0x75 || (this.units[this.count - 2] | ASCII_CASE_OFFSET) !== 0x72 || (this.units[this.count - 1] | ASCII_CASE_OFFSET) !== 0x6c) return false;
    if (this.count === 3) return true;
    if (this.escaped[this.count - 4] === 1) return false;
    const prev = this.units[this.count - 4];
    return !((prev >= CHAR_DIGIT_0 && prev <= CHAR_DIGIT_9) || (prev >= ASCII_UPPER_A && prev <= ASCII_UPPER_Z) || (prev >= CHAR_LOWER_A && prev <= 0x7a) || prev === 0x5f || prev === 0x2d || prev >= 0x80);
  }
}

function startsQuotedUrlArg(css: string, afterOpenParen: number): boolean {
  let k = afterOpenParen;
  while (k < css.length && isCssWhitespaceCode(css.charCodeAt(k))) k++;
  if (k >= css.length) return false;
  const code = css.charCodeAt(k);
  return code === CHAR_DOUBLE_QUOTE || code === CHAR_SINGLE_QUOTE;
}

/**
 * Decodes CSS comments and escapes (CSS Syntax 4.3.7) in one linear pass so keywords can be matched the way a
 * CSS parser sees them, honouring quoted strings (`<string-token>` / `<bad-string-token>`, CSS Syntax 4.3.4) and
 * unquoted `url(...)` tokens (`<url-token>` / `<bad-url-token>`, CSS Syntax 4.3.6 & 4.3.14) so comment markers or
 * stray quotes inside literals cannot mask later rules. Returns null when the text has neither `\` nor `/*`.
 * Escapes that decode to NUL, a surrogate or a code point above U+10FFFF throw (fail closed).
 */
function decodeCss(css: string): DecodedCss | null {
  if (!css.includes('\\') && !css.includes('/*')) return null;
  const length = css.length;
  const out = new DecodeBuffer(length);

  let quote = 0;
  let inUnquotedUrl = false;
  let i = 0;
  while (i < length) {
    const code = css.charCodeAt(i);
    if (quote === 0 && !inUnquotedUrl && code === CHAR_SLASH && css.charCodeAt(i + 1) === CHAR_STAR) {
      const close = css.indexOf('*/', i + 2);
      i = close === -1 ? length : close + 2;
      continue;
    }
    if (code !== CHAR_BACKSLASH) {
      if (quote !== 0) {
        if (code === quote || isCssNewlineCode(code)) quote = 0;
      } else if (inUnquotedUrl) {
        if (code === CHAR_CLOSE_PAREN) inUnquotedUrl = false;
      } else if (code === CHAR_DOUBLE_QUOTE || code === CHAR_SINGLE_QUOTE) {
        quote = code;
      } else if (code === CHAR_OPEN_PAREN && out.endsWithUrlIdent() && !startsQuotedUrlArg(css, i + 1)) {
        inUnquotedUrl = true;
      }
      out.push(code, i, i + 1);
      i++;
      continue;
    }

    const escapeStart = i;
    i++;
    if (i >= length) break;
    const next = css.charCodeAt(i);
    if (isCssNewlineCode(next)) {
      i += cssNewlineLength(css, i);
      continue;
    }
    if (!isHexDigitCode(next)) {
      out.push(next, escapeStart, i + 1, true);
      i++;
      continue;
    }

    let codePoint = 0;
    let digits = 0;
    while (digits < CSS_ESCAPE_MAX_HEX_DIGITS && i < length && isHexDigitCode(css.charCodeAt(i))) {
      codePoint = codePoint * HEX_RADIX + hexDigitValue(css.charCodeAt(i));
      i++;
      digits++;
    }
    if (i < length && isCssWhitespaceCode(css.charCodeAt(i))) {
      i += isCssNewlineCode(css.charCodeAt(i)) ? cssNewlineLength(css, i) : 1;
    }
    out.pushCodePoint(codePoint, escapeStart, i, 'a CSS escape', true);
  }
  return out.finish();
}

/**
 * Parses an XML character reference or predefined entity whose `&` is at `amp`. Returns the code point and the
 * index just past the `;`, or null when the text there is not a well-formed reference (it then stays literal).
 * A numeric value is saturated above the Unicode range so huge digit runs stay linear and are rejected later.
 */
function readXmlReference(text: string, amp: number): { codePoint: number; end: number } | null {
  const length = text.length;
  let i = amp + 1;
  if (i >= length) return null;
  const first = text.charCodeAt(i);
  if (first === CHAR_HASH) {
    i++;
    const hex = text.charCodeAt(i) === CHAR_LOWER_X || text.charCodeAt(i) === CHAR_UPPER_X;
    if (hex) i++;
    const digitsStart = i;
    let value = 0;
    while (i < length) {
      const code = text.charCodeAt(i);
      const isDigit = hex ? isHexDigitCode(code) : code >= CHAR_DIGIT_0 && code <= CHAR_DIGIT_9;
      if (!isDigit) break;
      value = Math.min(value * (hex ? HEX_RADIX : DECIMAL_RADIX) + hexDigitValue(code), XML_VALUE_SATURATION);
      i++;
    }
    if (i === digitsStart || text.charCodeAt(i) !== CHAR_SEMICOLON) return null;
    return { codePoint: value, end: i + 1 };
  }
  if (first !== CHAR_LOWER_A && first !== CHAR_LOWER_G && first !== CHAR_LOWER_L && first !== CHAR_LOWER_Q) return null;
  // Bounded look-ahead: an unbounded indexOf here would rescan the rest of the text for every '&'.
  const nameLimit = Math.min(i + XML_NAME_MAX_LENGTH, length - 1);
  let semicolon = i;
  while (semicolon <= nameLimit && text.charCodeAt(semicolon) !== CHAR_SEMICOLON) semicolon++;
  if (semicolon > nameLimit) return null;
  const replacement = XML_PREDEFINED_ENTITIES.get(text.slice(i, semicolon));
  return replacement === undefined ? null : { codePoint: replacement, end: semicolon + 1 };
}

/**
 * Resolves XML character and predefined entity references the way a parser does for element text or an
 * attribute value, in one linear pass. With `cdata`, `<![CDATA[ ... ]]>` sections are literal (markers removed,
 * content copied verbatim). Returns null when there is nothing to resolve.
 */
function decodeXmlText(text: string, cdata: boolean): DecodedCss | null {
  const hasCdata = cdata && text.includes(CDATA_OPEN);
  if (!hasCdata && !text.includes('&')) return null;
  const length = text.length;
  const out = new DecodeBuffer(length);

  let i = 0;
  while (i < length) {
    if (hasCdata && text.startsWith(CDATA_OPEN, i)) {
      const contentStart = i + CDATA_OPEN.length;
      const close = text.indexOf(CDATA_CLOSE, contentStart);
      const contentEnd = close === -1 ? length : close;
      for (let k = contentStart; k < contentEnd; k++) out.push(text.charCodeAt(k), k, k + 1);
      i = close === -1 ? length : close + CDATA_CLOSE.length;
      continue;
    }
    const code = text.charCodeAt(i);
    const reference = code === CHAR_AMPERSAND ? readXmlReference(text, i) : null;
    if (reference === null) {
      out.push(code, i, i + 1);
      i++;
      continue;
    }
    out.pushCodePoint(reference.codePoint, i, reference.end, 'an XML character reference');
    i = reference.end;
  }
  return out.finish();
}

/**
 * Decodes what a browser sees: XML references first, then CSS comments and escapes. The result maps every
 * decoded unit back to its span in the original text. Returns null when the text needs no decoding.
 */
function decodeForMatching(raw: string, cdata: boolean): DecodedCss | null {
  const entities = decodeXmlText(raw, cdata);
  const css = decodeCss(entities === null ? raw : entities.text);
  if (css === null) return entities;
  if (entities === null) return css;
  const starts = new Uint32Array(css.starts.length);
  const ends = new Uint32Array(css.ends.length);
  for (let k = 0; k < starts.length; k++) {
    starts[k] = entities.starts[css.starts[k]];
    ends[k] = entities.ends[css.ends[k] - 1];
  }
  return { text: css.text, starts, ends, escaped: css.escaped };
}

/**
 * Index just past the parenthesis closing the one opened right before `from`, or the end of text when it never
 * closes. Quoted strings are skipped; quotes and parentheses produced by CSS escapes are plain characters.
 */
function findClosingParen(text: string, from: number, escaped: Uint8Array | null, allowQuotes = true): number {
  let depth = 1;
  let quote = 0;
  for (let i = from; i < text.length; i++) {
    if (escaped !== null && escaped[i] === 1) continue;
    const code = text.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (allowQuotes && (code === CHAR_DOUBLE_QUOTE || code === CHAR_SINGLE_QUOTE)) {
      quote = code;
    } else if (code === CHAR_OPEN_PAREN) {
      depth++;
    } else if (code === CHAR_CLOSE_PAREN && --depth === 0) {
      return i + 1;
    }
  }
  return text.length;
}

/** Strict allowlist: clean `#fragment` IDs and safe raster `data:image/(png|jpeg|gif|webp)` URIs only. */
function isAllowedCssTarget(text: string, from: number, to: number, escaped: Uint8Array | null): boolean {
  const raw = text.slice(from, to), s = raw.trim();
  if (!s) return false;
  let token: string | null = s;
  const q = s.charCodeAt(0), lead = raw.indexOf(s);
  const esc = escaped !== null && (escaped[from + lead] === 1 || escaped[from + lead + s.length - 1] === 1);
  if ((q === CHAR_DOUBLE_QUOTE || q === CHAR_SINGLE_QUOTE) && !esc && s.length >= 2 && s.charCodeAt(s.length - 1) === q) {
    token = s.slice(1, -1).includes(s[0]) ? null : s.slice(1, -1).trim();
  }
  if (!token) return false;
  if (SAFE_FRAGMENT_ID.test(token)) return true;
  // eslint-disable-next-line no-control-regex -- strip ignored ASCII control characters before checking data URI scheme
  const stripped = token.replace(/[\x00-\x1f\x7f]/g, ''), comma = stripped.indexOf(',');
  return comma >= 0 && RASTER_DATA_URI.test(stripped.slice(0, comma + 1).toLowerCase()) && !/[<>"'()\\]/.test(stripped.slice(comma + 1));
}
function isAllowedImageSetItem(text: string, from: number, to: number, escaped: Uint8Array | null): boolean {
  const slice = text.slice(from, to), trimmed = slice.trimStart();
  if (!trimmed) return false;
  let pos = from + (slice.length - trimmed.length), code = text.charCodeAt(pos);
  if ((code === CHAR_DOUBLE_QUOTE || code === CHAR_SINGLE_QUOTE) && escaped?.[pos] !== 1) {
    let qEnd = pos + 1;
    while (qEnd < to && (text.charCodeAt(qEnd) !== code || escaped?.[qEnd] === 1)) qEnd++;
    if (qEnd >= to || !isAllowedCssTarget(text, pos, qEnd + 1, escaped)) return false;
    pos = qEnd + 1;
  } else {
    IMAGE_SET_URL_AT.lastIndex = pos;
    const match = IMAGE_SET_URL_AT.exec(text), argsAt = match ? pos + match[0].length : -1;
    const uEnd = argsAt >= 0 ? findClosingParen(text, argsAt, escaped) : -1;
    if (uEnd < 0 || uEnd > to || text.charCodeAt(uEnd - 1) !== CHAR_CLOSE_PAREN || !isAllowedCssTarget(text, argsAt, uEnd - 1, escaped)) return false;
    pos = uEnd;
  }
  const tail = text.slice(pos, to).trim();
  return tail.length === 0 || SAFE_IMAGE_SET_DESCRIPTOR.test(tail);
}
function isAllowedImageSet(text: string, from: number, to: number, escaped: Uint8Array | null): boolean {
  for (let i = from, depth = 0, quote = 0, itemStart = from; i <= to; i++) {
    if (i === to) return quote === 0 && depth === 0 && isAllowedImageSetItem(text, itemStart, to, escaped);
    if (escaped?.[i] === 1) continue;
    const c = text.charCodeAt(i);
    if (quote !== 0) { if (c === quote) quote = 0; continue; }
    if (c === CHAR_DOUBLE_QUOTE || c === CHAR_SINGLE_QUOTE) quote = c;
    else if (c === CHAR_OPEN_PAREN) depth++;
    else if (c === CHAR_CLOSE_PAREN) { if (depth-- === 0) return false; }
    else if (c === 0x2c && depth === 0) { if (!isAllowedImageSetItem(text, itemStart, i, escaped)) return false; itemStart = i + 1; }
  }
  return false;
}
/** Neutralize every url(), src(), and image-set() call outside the `#fragment` + safe raster `data:` allowlist to `none`. */
function collectExternalReferenceEdits(text: string, escaped: Uint8Array | null): CssEdit[] {
  const edits: CssEdit[] = [];
  for (let scanned = 0, it = text.matchAll(CSS_URL_FUNCTION_START), step = it.next(); !step.done; step = it.next()) {
    const match = step.value;
    if (match.index < scanned) continue;
    const argsStart = match.index + match[0].length, isImageSet = match[1].toLowerCase().endsWith(IMAGE_SET_SUFFIX);
    let p = argsStart;
    while (!isImageSet && p < text.length && text.charCodeAt(p) <= CHAR_SPACE) p++;
    const allowQuotes = isImageSet || ((text.charCodeAt(p) === CHAR_DOUBLE_QUOTE || text.charCodeAt(p) === CHAR_SINGLE_QUOTE) && escaped?.[p] !== 1);
    const end = scanned = findClosingParen(text, argsStart, escaped, allowQuotes);
    const ok = end > argsStart && text.charCodeAt(end - 1) === CHAR_CLOSE_PAREN && (isImageSet ? isAllowedImageSet(text, argsStart, end - 1, escaped) : isAllowedCssTarget(text, argsStart, end - 1, escaped));
    if (!ok) edits.push({ start: match.index, end, replacement: 'none' });
  }
  return edits;
}

const CSS_IMPORT_KEYWORD = /@import/gi;
const CHAR_CLOSE_BRACE = 0x7d;

/** Finds the end of an `@import` rule starting at `from`, skipping `;` inside quotes or parentheses. */
function findImportRuleEnd(text: string, from: number, escaped: Uint8Array | null): number {
  let quote = 0, parenDepth = 0;
  for (let i = from; i < text.length; i++) {
    if (escaped !== null && escaped[i] === 1) continue;
    const code = text.charCodeAt(i);
    if (quote !== 0) { if (code === quote || isCssNewlineCode(code)) quote = 0; }
    else if (code === CHAR_DOUBLE_QUOTE || code === CHAR_SINGLE_QUOTE) quote = code;
    else if (code === CHAR_OPEN_PAREN) parenDepth++;
    else if (code === CHAR_CLOSE_PAREN) { if (parenDepth > 0) parenDepth--; }
    else if (parenDepth === 0 && code === CHAR_SEMICOLON) return i + 1;
    else if (parenDepth === 0 && code === CHAR_CLOSE_BRACE) return i;
  }
  return text.length;
}

function collectImportEdits(text: string, escaped: Uint8Array | null): CssEdit[] {
  const edits: CssEdit[] = [];
  let scanned = 0;
  for (const match of text.matchAll(CSS_IMPORT_KEYWORD)) {
    if (match.index < scanned) continue;
    const end = findImportRuleEnd(text, match.index + match[0].length, escaped);
    edits.push({ start: match.index, end, replacement: '' }); scanned = end;
  }
  return edits;
}

/** Finds the `@import` rules and external references in already decoded CSS. */
function collectCssEdits(text: string, escaped: Uint8Array | null): CssEdit[] {
  const edits: CssEdit[] = [];
  let lastEnd = 0;
  for (const edit of [...collectImportEdits(text, escaped), ...collectExternalReferenceEdits(text, escaped)].sort((a, b) => a.start - b.start)) {
    if (edit.start < lastEnd) continue;
    edits.push(edit); lastEnd = edit.end;
  }
  return edits;
}

/**
 * Removes `@import` rules and replaces external url() references with `none`. Matching runs on the comment-free,
 * escape-decoded text, but the edits are applied to the original so benign CSS is returned byte-for-byte.
 */
function sanitizeCss(css: string, cdata: boolean): string {
  const decoded = decodeForMatching(css, cdata);
  const edits = collectCssEdits(decoded === null ? css : decoded.text, decoded === null ? null : decoded.escaped);
  if (edits.length === 0) return css;
  let out = '';
  let last = 0;
  for (const edit of edits) {
    const start = decoded === null ? edit.start : decoded.starts[edit.start];
    const end = decoded === null ? edit.end : decoded.ends[edit.end - 1];
    out += css.slice(last, start) + edit.replacement;
    last = end;
  }
  return out + css.slice(last);
}

interface StyleClose {
  close: [number, number] | null;
  /** True when the body ends inside a CDATA section that never terminates. */
  openCdata: boolean;
}

/**
 * Finds the close tag of a style element whose body starts at `from`, ignoring close tags inside CDATA
 * sections. A CDATA section that never terminates runs to the end of input, so no close tag is found. Each
 * region of the input is searched at most once, so the scan stays linear.
 */
function findStyleCloseTag(src: string, lower: string, from: number): StyleClose {
  let close = findCloseTag(lower, STYLE_ELEMENT, from);
  let position = from;
  while (close !== null) {
    const cdataStart = src.indexOf(CDATA_OPEN, position);
    if (cdataStart === -1 || close[0] < cdataStart) return { close, openCdata: false };
    const cdataClose = src.indexOf(CDATA_CLOSE, cdataStart + CDATA_OPEN.length);
    if (cdataClose === -1) return { close: null, openCdata: true };
    position = cdataClose + CDATA_CLOSE.length;
    if (close[0] < position) close = findCloseTag(lower, STYLE_ELEMENT, position);
  }
  // No close tag: a CDATA section opened after the last one that was skipped would still be open at the end.
  const trailingCdata = src.indexOf(CDATA_OPEN, position);
  const openCdata = trailingCdata !== -1 && src.indexOf(CDATA_CLOSE, trailingCdata + CDATA_OPEN.length) === -1;
  return { close: null, openCdata };
}

/** Rewrites every <style> element so its body is sanitized; an unterminated element is closed at end of input. */
function sanitizeStyleElements(src: string, lower: string = lowerKeepingLength(src)): string {
  if (!lower.includes('yle')) return src;
  const parts: string[] = [];
  let copied = 0, search = 0;

  for (;;) {
    const nameIndex = lower.indexOf(STYLE_ELEMENT, search);
    if (nameIndex === -1) break;
    const start = tagOpenBefore(lower, nameIndex, false), afterName = nameIndex + STYLE_ELEMENT.length;
    if (start < copied || isWordCharAt(src, afterName)) { search = nameIndex + 1; continue; }
    parts.push(src.slice(copied, start));
    const tagEnd = findTagEnd(src, afterName);
    if (tagEnd === -1) { copied = src.length; break; }
    // The qualified name (including any namespace prefix) is kept so the element stays in its namespace.
    const qualifiedName = src.slice(start + 1, afterName);
    const { close, openCdata } = findStyleCloseTag(src, lower, tagEnd);
    const bodyEnd = close === null ? src.length : close[0];
    // An unterminated CDATA section is closed so that the output is a fixed point of this rewrite.
    const cdataTerminator = openCdata ? CDATA_CLOSE : '';
    parts.push(`<${qualifiedName}>${sanitizeCss(src.slice(tagEnd, bodyEnd), true)}${cdataTerminator}</${qualifiedName}>`);
    copied = close === null ? src.length : close[1];
    search = copied;
  }
  if (copied === 0 && parts.length === 0) return src;
  parts.push(src.slice(copied));
  return parts.join('');
}



/** True for an on* event handler or a form attribute (`action`, `formaction`), by its local name whatever the prefix. */
function isForbiddenAttributeName(attributeName: string): boolean {
  const lowered = attributeName.replace(/^["'=]+/, '').toLowerCase();
  const local = lowered.slice(lowered.lastIndexOf(':') + 1);
  return (local.length > EVENT_PREFIX.length && local.startsWith(EVENT_PREFIX)) || FORM_ATTRIBUTES.has(local);
}

function localNameOf(qualified: string): string {
  const lowered = qualified.toLowerCase();
  return lowered.slice(lowered.lastIndexOf(':') + 1);
}

/** True when a value written into `style` would import, fetch externally or execute once parsed as CSS. */
function isHostileStyleValue(raw: string): boolean {
  let text = raw;
  let hasCssReference = false;
  try {
    const decoded = decodeForMatching(raw, false);
    text = decoded?.text ?? raw;
    hasCssReference = collectCssEdits(text, decoded === null ? null : decoded.escaped).length > 0;
  } catch (error) {
    if (error instanceof SvgSanitizationError) return true;
    throw error;
  }
  return hasCssReference || CSS_EXPRESSION_PROBE.test(text) || text.replace(/[\s\x00-\x1f]/g, '').toLowerCase().includes(SCRIPT_URI_PROBE);
}

/** True when a value written into a presentation attribute holds an external url(), src() or image-set(). */
function hasExternalReference(raw: string): boolean {
  try {
    return sanitizeCss(raw, false) !== raw;
  } catch (error) {
    if (error instanceof SvgSanitizationError) return true;
    throw error;
  }
}

/** True when any `;`-separated item of an animation value is a dangerous URI (entities decoded before split). */
function hasDangerousUriItem(raw: string, isDangerous: (normalized: string) => boolean = isDangerousUri): boolean {
  return decodeHtmlEntities(raw).split(ANIMATION_VALUE_SEPARATOR).some((item) => isDangerous(normalizeUriText(item)));
}

/** True when any `;`-separated item of an animation value is a script-capable URI, whatever attribute it targets. */
function hasScriptUriItem(raw: string): boolean {
  return decodeHtmlEntities(raw).split(ANIMATION_VALUE_SEPARATOR).some((item) => isScriptUri(normalizeUriText(item)));
}

/** True when `isHostile` accepts the raw value of any to/from/by/values attribute. */
function hasAnimationValue(tag: TagToken, isHostile: (value: string) => boolean): boolean {
  return tag.attributes.some((attribute) => ANIMATION_VALUE_ATTRIBUTES.has(attribute.name.toLowerCase()) && isHostile(attribute.value));
}

/** True for animation elements targeting event handlers or dangerous URIs (e.g. `<set attributeName="onclick" to="alert(1)"/>`). */
function isHostileAnimation(tag: TagToken): boolean {
  if (tag.attributes.length === 0 || !ANIMATION_ELEMENTS.has(localNameOf(tag.name))) return false;
  const target = tag.attributes.find((attribute) => attribute.name.toLowerCase() === 'attributename');
  if (target === undefined) return hasAnimationValue(tag, hasScriptUriItem);
  const targetName = localNameOf(normalizeUriText(target.value));
  if (isForbiddenAttributeName(targetName)) return true;
  if (targetName === STYLE_ATTRIBUTE) return hasAnimationValue(tag, isHostileStyleValue);
  if (PRESENTATION_URL_ATTRIBUTES.has(targetName)) return hasAnimationValue(tag, (v) => hasExternalReference(v) || hasScriptUriItem(v));
  if (LINK_ATTRIBUTES.has(targetName)) return hasAnimationValue(tag, (value) => hasDangerousUriItem(value, isDangerousLinkUri));
  return hasAnimationValue(tag, hasScriptUriItem);
}

/** Removes every on* and form attribute and hostile animation element in linear time while leaving non-tag text untouched. */
function stripEventHandlerAttributes(src: string, lower: string): string {
  if (!RE_EVENT_PREFILTER.test(lower)) return src;
  const parts: string[] = [];
  let copied = 0, search = 0;
  for (;;) {
    const lt = src.indexOf('<', search);
    if (lt === -1) break;
    const skipTo = skipNonTagMarkup(src, lt);
    if (skipTo !== -1) { search = skipTo; continue; }
    const bogusEnd = skipClosingOrBogusMarkup(src, lt);
    if (bogusEnd !== -1) { search = bogusEnd; continue; }
    if (!isTagNameStart(src, lt + 1)) { search = lt + 1; continue; }
    const emptyEnd = trySkipEmptyTagEnd(src, lt);
    if (emptyEnd !== -1) { search = emptyEnd; continue; }
    const tag = readTag(src, lt);
    if (isHostileAnimation(tag)) { parts.push(src.slice(copied, lt)); copied = tag.end; search = tag.end; continue; }
    for (const attribute of tag.attributes) {
      if (!isForbiddenAttributeName(attribute.name)) continue;
      let removeStart = attribute.start;
      while (removeStart > copied && isWhitespaceCode(src.charCodeAt(removeStart - 1))) removeStart--;
      parts.push(src.slice(copied, removeStart));
      copied = attribute.end;
    }
    search = tag.end;
  }
  if (copied === 0 && parts.length === 0) return src;
  parts.push(src.slice(copied));
  return parts.join('');
}

const IMAGE_ELEMENT = 'image';
const HREF_ATTRIBUTE = 'href';
const DATA_SVG_MIME_PREFIX = 'data:image/svg+xml';
const MAX_EMBEDDED_SVG_DEPTH = 2;
const MAX_EMBEDDED_SVG_COUNT = 32;
const MAX_TOTAL_EMBEDDED_SVG_CHARS = MAX_SVG_INPUT_CHARS;
const BASE64_PAYLOAD_PATTERN = /^[A-Za-z0-9+/]+=*$/;

interface EmbeddedSvgBudget {
  count: number;
  totalChars: number;
  /** Canonical `data:image/svg+xml;base64,...` attribute values already sanitized in this run. */
  sanitizedValues: Set<string>;
}

function attributeLocalName(attributeName: string): string {
  return localNameOf(attributeName.replace(/^["'=]+/, ''));
}

/** Decodes the body of a `data:image/svg+xml` URI (base64 or URL-encoded text), or returns null when malformed. */
function decodeEmbeddedSvgPayload(rawValue: string): string | null {
  const decodedValue = decodeHtmlEntities(rawValue).trim();
  const comma = decodedValue.indexOf(',');
  if (comma === -1) return null;
  const header = decodedValue.slice(0, comma).replace(/[\s\x00-\x1f]/g, '').toLowerCase();
  if (!header.startsWith(DATA_SVG_MIME_PREFIX)) return null;
  const suffix = header.slice(DATA_SVG_MIME_PREFIX.length);
  if (suffix !== '' && !suffix.startsWith(';')) return null;

  const rawPayload = decodedValue.slice(comma + 1);
  const params = suffix.split(';').filter(Boolean);
  if (params.includes('base64')) {
    const cleanBase64 = rawPayload.replace(/[\s\x00-\x1f]+/g, '');
    if (cleanBase64.length === 0 || cleanBase64.length > MAX_SVG_INPUT_CHARS * 2 || !BASE64_PAYLOAD_PATTERN.test(cleanBase64)) return null;
    return Buffer.from(cleanBase64, 'base64').toString('utf-8');
  }
  try { return rawPayload.includes('%') ? decodeURIComponent(rawPayload) : rawPayload; } catch { return null; }
}

/** Sanitizes an embedded `data:image/svg+xml` URI on an `<image>` element, or neutralizes it to `href="#"`. */
function sanitizeEmbeddedSvgHref(attribute: TagAttribute, depth: number, budget: EmbeddedSvgBudget): string | null {
  if (budget.sanitizedValues.has(attribute.value)) return null;
  if (depth >= MAX_EMBEDDED_SVG_DEPTH || budget.count >= MAX_EMBEDDED_SVG_COUNT) return 'href="#"';
  const innerSvg = decodeEmbeddedSvgPayload(attribute.value);
  if (innerSvg === null || innerSvg.length === 0 || innerSvg.length > MAX_SVG_INPUT_CHARS || budget.totalChars + innerSvg.length > MAX_TOTAL_EMBEDDED_SVG_CHARS || !isSvg(innerSvg)) {
    return 'href="#"';
  }
  budget.count += 1;
  budget.totalChars += innerSvg.length;
  const cleanInner = sanitizeSvgStringAtDepth(innerSvg, depth + 1, budget);
  if (!isSvg(cleanInner)) return 'href="#"';
  const encodedValue = `data:image/svg+xml;base64,${Buffer.from(cleanInner, 'utf-8').toString('base64')}`;
  budget.sanitizedValues.add(encodedValue);
  const canonicalName = /^xlink:href$/i.test(attribute.name) ? attribute.name : HREF_ATTRIBUTE;
  return `${canonicalName}="${encodedValue}"`;
}

/** Replacement for an attribute whose value is a dangerous URI, or null when it is left alone. */
function neutralizedAttribute(attribute: TagAttribute, tagName: string, depth: number, src: string, budget: EmbeddedSvgBudget): string | null {
  const local = attributeLocalName(attribute.name);
  if (LINK_ATTRIBUTES.has(local)) {
    const normalizedUri = normalizeUriText(attribute.value);
    if (local === HREF_ATTRIBUTE && localNameOf(tagName) === IMAGE_ELEMENT && normalizedUri.startsWith(DATA_SVG_MIME_PREFIX)) {
      const rewritten = sanitizeEmbeddedSvgHref(attribute, depth, budget);
      return rewritten === null || rewritten === src.slice(attribute.start, attribute.end) ? null : rewritten;
    }
    return isDangerousLinkUri(normalizedUri) ? 'href="#"' : null;
  }
  if (ANIMATION_VALUE_ATTRIBUTES.has(local)) return hasDangerousUriItem(attribute.value) ? `${local}="#"` : null;
  if (PRESENTATION_URL_ATTRIBUTES.has(local)) {
    const sanitized = sanitizeCss(attribute.value, false);
    return sanitized === attribute.value ? null : `${attribute.name}="${sanitized.replace(/"/g, '&quot;')}"`;
  }
  if (local === STYLE_ATTRIBUTE) {
    // Output is always double-quoted, so a `"` that came from a single-quoted or unquoted value must be escaped.
    const sanitized = sanitizeCss(attribute.value, false);
    if (
      sanitized === attribute.value &&
      src.startsWith('style="', attribute.start) &&
      attribute.end === attribute.start + 8 + attribute.value.length &&
      src.charCodeAt(attribute.end - 1) === CHAR_DOUBLE_QUOTE
    ) return null;
    return `style="${sanitized.replace(/"/g, '&quot;')}"`;
  }
  return null;
}

/** Rewrites href/src, animation value, presentation and style attributes on real tags while leaving non-tag text untouched. */
function rewriteAttributes(src: string, lower: string, depth: number, budget: EmbeddedSvgBudget): string {
  if (!src.includes('--') && !src.includes('=') && !lower.includes('yle')) return src;
  const parts: string[] = [];
  let copied = 0, search = 0;
  for (;;) {
    const lt = src.indexOf('<', search);
    if (lt === -1) break;
    const skipTo = skipNonTagMarkup(src, lt);
    if (skipTo !== -1) { search = skipTo; continue; }
    const bogusEnd = skipClosingOrBogusMarkup(src, lt);
    if (bogusEnd !== -1) { search = bogusEnd; continue; }
    if (!isTagNameStart(src, lt + 1)) { search = lt + 1; continue; }
    const emptyEnd = trySkipEmptyTagEnd(src, lt);
    if (emptyEnd !== -1) { search = emptyEnd; continue; }
    const tag = readTag(src, lt);
    for (const attribute of tag.attributes) {
      const replacement = neutralizedAttribute(attribute, tag.name, depth, src, budget);
      if (replacement === null) continue;
      parts.push(src.slice(copied, attribute.start), replacement);
      copied = attribute.end;
    }
    search = tag.end;
  }
  if (copied === 0 && parts.length === 0) return src;
  parts.push(src.slice(copied));
  return parts.join('');
}

interface CdataHtmlState { svgDepth: number; integrationDepth: number; htmlInIntegration: boolean }

function advanceCdataTagState(src: string, lt: number, state: CdataHtmlState): number {
  const tag = readTag(src, lt), lower = tag.name.toLowerCase();
  const lastEnd = tag.attributes.length > 0 ? tag.attributes[tag.attributes.length - 1].end : lt + 1 + tag.name.length;
  const selfClosing = tag.terminated && src.charCodeAt(tag.end - 2) === CHAR_SLASH && lastEnd <= tag.end - 2;
  if (state.svgDepth === 0) { if (lower === 'svg' && !selfClosing) state.svgDepth = 1; return tag.end; }
  if (state.integrationDepth > 0) { state.htmlInIntegration = true; return tag.end; }
  const isFontBreakout = lower === 'font' && tag.attributes.some((a) => HTML_FONT_BREAKOUT_ATTRS.has(a.name.toLowerCase()));
  if (HTML_BREAKOUT_ELEMENTS.has(lower) || isFontBreakout) { state.svgDepth = 0; state.integrationDepth = 0; state.htmlInIntegration = false; }
  else if (SVG_HTML_INTEGRATION_POINTS.has(lower) && !selfClosing) state.integrationDepth++;
  else if (lower === 'svg' && !selfClosing) state.svgDepth++;
  return tag.end;
}

function advanceCdataCloseState(src: string, lt: number, state: CdataHtmlState): number {
  if (!isAsciiAlphaAt(src, lt + 2)) { const gt = src.indexOf('>', lt + 2); return gt === -1 ? src.length : gt + 1; }
  const tag = readTag(src, lt + 1), lower = tag.name.toLowerCase();
  if (state.svgDepth > 0 && (lower === 'p' || lower === 'br')) { state.svgDepth = 0; state.integrationDepth = 0; state.htmlInIntegration = false; }
  else if (lower === 'svg' && state.svgDepth > 0) { if (!state.htmlInIntegration && --state.svgDepth === 0) state.integrationDepth = 0; }
  else if (state.integrationDepth > 0 && SVG_HTML_INTEGRATION_POINTS.has(lower)) state.integrationDepth--;
  return tag.end;
}

/** Rejects CDATA outside safe SVG foreign content (HTML5 §13.2.6.2, §13.2.6.5) so XML/HTML differentials fail closed. */
function assertSafeCdataContext(src: string): void {
  if (!src.includes('[')) return;
  const state: CdataHtmlState = { svgDepth: 0, integrationDepth: 0, htmlInIntegration: false };
  for (let search = 0; search < src.length; ) {
    const lt = src.indexOf('<', search);
    if (lt === -1) break;
    if (src.startsWith(CDATA_OPEN, lt)) {
      if (state.svgDepth <= 0 || state.htmlInIntegration) throw new SvgSanitizationError('SVG contains a CDATA section outside safe SVG foreign content.');
      const close = src.indexOf(CDATA_CLOSE, lt + CDATA_OPEN.length);
      search = close === -1 ? src.length : close + CDATA_CLOSE.length;
      continue;
    }
    const skipTo = skipNonTagMarkup(src, lt);
    if (skipTo !== -1) { search = skipTo; continue; }
    if (src.charCodeAt(lt + 1) === CHAR_BANG) { const gt = src.indexOf('>', lt + 2); search = gt === -1 ? src.length : gt + 1; }
    else if (src.charCodeAt(lt + 1) === CHAR_SLASH) search = advanceCdataCloseState(src, lt, state);
    else if (isAsciiAlphaAt(src, lt + 1)) search = advanceCdataTagState(src, lt, state);
    else search = lt + 1;
  }
}

const OTHER_DANGEROUS_LOWER_NAMES = [
  ...PAIRED_DANGEROUS_ELEMENTS.slice(1).map((n) => n.toLowerCase()),
  ...VOID_DANGEROUS_ELEMENTS.map((n) => n.toLowerCase()),
];

/** One pass of dangerous markup removal; callers repeat until stable to defeat split-opener tricks. */
function stripDangerousMarkupPass(input: string): { result: string; lower: string } {
  let result = input;
  let lower = lowerKeepingLength(result);
  let lowerDirty = false;
  const syncLower = () => {
    if (lowerDirty) { lower = lowerKeepingLength(result); lowerDirty = false; }
    return lower;
  };
  const afterDoctype = stripDoctype(result, lower);
  if (afterDoctype !== result) { result = afterDoctype; lowerDirty = true; }
  const afterPi = stripProcessingInstructions(result);
  if (afterPi !== result) { result = afterPi; lowerDirty = true; }
  const afterScript = stripElement(result, syncLower(), 'script', true);
  if (afterScript !== result) { result = afterScript; lowerDirty = true; }
  if (RE_OTHER_DANGEROUS.test(syncLower())) {
    for (let i = 0; i < OTHER_DANGEROUS_LOWER_NAMES.length; i++) {
      const next = stripElement(result, syncLower(), OTHER_DANGEROUS_LOWER_NAMES[i], i < PAIRED_DANGEROUS_ELEMENTS.length - 1);
      if (next !== result) { result = next; lowerDirty = true; }
    }
  }
  const afterEvents = stripEventHandlerAttributes(result, syncLower());
  if (afterEvents !== result) { result = afterEvents; lowerDirty = true; }
  assertSafeCdataContext(result);
  return { result, lower: syncLower() };
}



/** How much of a payload `isSvg` inspects: large binary images must not be decoded into strings. */
const SVG_SNIFF_BYTES = 256 * 1024;
const SVG_SNIFF_CHARS = SVG_SNIFF_BYTES;
/** Bytes decoded first to see whether a payload can be markup at all; a longer run of whitespace falls through to the full sniff. */
const SVG_HEAD_BYTES = 64;

/** True when a payload starts with the signature of a raster format: such a payload is never SVG text. */
function startsWithRasterSignature(input: Buffer): boolean {
  if (input.length >= 3 && input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff) return true; // JPG
  if (input.length >= 8 && input[0] === 0x89 && input[1] === 0x50 && input[2] === 0x4e && input[3] === 0x47) return true; // PNG
  return input.length >= 4 && input[0] === 0x47 && input[1] === 0x49 && input[2] === 0x46 && input[3] === 0x38; // GIF
}

/** False when the head after whitespace does not start with `<`: a raster or non-markup payload never decodes all 256 KiB. */
function mayBeMarkup(input: Buffer): boolean {
  const head = input.toString('utf-8', 0, SVG_HEAD_BYTES).trim();
  return head === '' || head.startsWith('<');
}

/** Checks whether the given buffer or text represents an SVG document. */
export function isSvg(input: string | Buffer): boolean {
  if (!input) return false;
  // Raster payloads are turned away from their signature and their first character, before any of them is decoded as text.
  if (typeof input !== 'string' && (startsWithRasterSignature(input) || !mayBeMarkup(input))) return false;
  // The root element follows only an XML declaration, comments and a doctype, so the start decides.
  const str = typeof input === 'string' ? input.slice(0, SVG_SNIFF_CHARS) : input.toString('utf-8', 0, SVG_SNIFF_BYTES);
  const trimmed = str.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return false; // JSON
  if (trimmed.startsWith('GIF87a') || trimmed.startsWith('GIF89a')) return false;
  // Strip leading XML declaration, DOCTYPE/internal subsets, then comments so `"<!--"` in DOCTYPE doesn't mask the document.
  const stripped = stripComments(stripDoctype(trimmed.replace(/^<\?xml(?:\s[^<>]*)?\?>/i, ''))).trim();
  return /^<svg\b/i.test(stripped);
}

/** One full sanitation pass: dangerous markup removal followed by URI and style rewrites. */
function sanitizePass(input: string, depth: number, budget: EmbeddedSvgBudget): string {
  // 1-3. Strip DOCTYPE/ENTITY declarations, executable and embedding elements, and on* event handlers.
  const stripped = stripDangerousMarkupPass(input);
  // 4-6. Rewrite href-like, animation value and style attributes of real tags against dangerous URIs, SSRF and
  // data exfiltration, then clean <style> element bodies.
  const afterAttrs = rewriteAttributes(stripped.result, stripped.lower, depth, budget);
  const lower = afterAttrs === stripped.result ? stripped.lower : lowerKeepingLength(afterAttrs);
  return sanitizeStyleElements(afterAttrs, lower);
}

function sanitizeSvgStringAtDepth(svg: string, depth: number, budget: EmbeddedSvgBudget): string {
  if (!svg || typeof svg !== 'string') return '';
  // Every pass strips dangerous markup and then rewrites URIs and styles. A rewrite can join fragments into
  // new dangerous markup (for example `<scr@import x;ipt>` inside <style>), so the pipeline repeats until its
  // output is a fixed point; payloads that need more passes than any real document are rejected (fail closed).
  let result = svg;
  let stable = false;
  for (let pass = 0; pass < MAX_STRIP_PASSES; pass++) {
    const next = sanitizePass(result, depth, budget);
    if (next === result) { stable = true; break; }
    result = next;
  }
  if (!stable) throw new SvgSanitizationError('SVG contains nested markup that cannot be sanitized safely.');
  return result.trim();
}

/** Sanitizes an SVG string by stripping dangerous tags, attributes, and script execution vectors. */
export function sanitizeSvgString(svg: string): string {
  return sanitizeSvgStringAtDepth(svg, 0, { count: 0, totalChars: 0, sanitizedValues: new Set() });
}

function sanitizeWithin(svg: string, maxChars: number): string {
  if (typeof svg === 'string' && svg.length > maxChars) {
    throw new SvgSanitizationError(`SVG input exceeds the ${maxChars}-character limit.`);
  }
  return sanitizeSvgString(svg);
}

/** Sanitizes an SVG document after enforcing `MAX_SVG_INPUT_CHARS`; generic XML callers use {@link sanitizeSvgString}. */
export function sanitizeSvgDocument(svg: string): string {
  return sanitizeWithin(svg, MAX_SVG_INPUT_CHARS);
}

/**
 * The largest SVG a program of this service writes: the output bound of the raster tracer, three times its measured 16 MP
 * poster trace (docs/policy-decisions.md, entry 142).
 */
export const MAX_GENERATED_SVG_CHARS = 32 * 1024 * 1024;

/** Sanitizes an SVG that a program run by this service wrote, after enforcing {@link MAX_GENERATED_SVG_CHARS}. */
export function sanitizeGeneratedSvg(svg: string): string {
  return sanitizeWithin(svg, MAX_GENERATED_SVG_CHARS);
}

/** Sanitizes an SVG buffer and returns a sanitized Buffer. */
export function sanitizeSvgBuffer(buffer: Buffer): Buffer {
  return Buffer.from(sanitizeSvgDocument(buffer.toString('utf-8')), 'utf-8');
}
