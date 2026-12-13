/**
 * SVG Security Sanitizer & Stored XSS Defense Engine
 *
 * Implements strict sanitization against SVG-based Stored XSS, XXE, and script injection vectors:
 * - Strips DOCTYPE declarations and external entity definitions.
 * - Strips <script>, <foreignObject>, <iframe>, <object>, <embed> tags (both self-closing and block).
 * - Strips inline event handlers (onload, onclick, onerror, on*) and the form attributes action and formaction.
 * - Strips every processing instruction but the XML declaration at the start (<?xml-stylesheet?> loads a style sheet).
 * - Sanitizes dangerous URI schemes (javascript:, vbscript:, data:text/html) in href/xlink:href/src attributes.
 * - Preserves authentic vector geometry (path, rect, circle, g, svg, text, defs, use, etc.).
 *
 * Element, comment and DOCTYPE stripping uses linear indexOf scanners instead of lazy regexes so that
 * unterminated openers cannot trigger quadratic backtracking.
 */

import { MAX_SVG_INPUT_CHARS } from '../conversions/svg-geometry';
import { SvgSanitizationError } from '../types';

export const MAX_STRIP_PASSES = 16;
export const ASCII_UPPER_A = 0x41;
export const ASCII_UPPER_Z = 0x5a;
export const ASCII_CASE_OFFSET = 0x20;
export const COMMENT_OPEN = '<!--';
export const COMMENT_CLOSE = '-->';
export const COMMENT_OPEN_LENGTH = COMMENT_OPEN.length;
export const DOCTYPE_OPEN = '<!doctype';
export const EVENT_PREFIX = 'on';
export const STYLE_ATTRIBUTE = 'style';
export const STYLE_ELEMENT = 'style';
export const ANIMATION_VALUE_SEPARATOR = ';';

/** Lowercase, whitespace-free prefixes of URIs that execute or render active content. */
export const SCRIPT_URI_PREFIXES = ['javascript:', 'vbscript:', 'data:text/html', 'data:image/svg+xml', 'data:application/javascript'] as const;

/** Lowercase, whitespace-free URI prefixes that are never allowed in href-like or animation values. */
export const DANGEROUS_URI_PREFIXES = [...SCRIPT_URI_PREFIXES, 'http:', 'https:', 'file:', 'ftp:', '//', '/'] as const;

/**
 * The only `data:` URIs a link may carry (after normalization): a raster picture. Any other type is active content or markup that a
 * viewer may parse (`data:text/xml`, `data:application/xhtml+xml`), and an `<image>` takes an embedded SVG through its own path.
 */
export const RASTER_DATA_URI = /^data:image\/(?:png|jpeg|gif|webp)(?:;[a-z0-9=._+-]+)*,/;
export const DATA_URI_PREFIX = 'data:';
/** Attributes of an HTML form, which no SVG element has: they send a submission to an address. */
export const FORM_ATTRIBUTES = new Set(['action', 'formaction']);

/** Animation elements that can retarget an attribute (including event handlers and links) at run time. */
export const ANIMATION_ELEMENTS = new Set(['set', 'animate', 'animatetransform', 'animatemotion']);
/** Animation attributes carrying the value(s) written into the targeted attribute. */
export const ANIMATION_VALUE_ATTRIBUTES = new Set(['to', 'from', 'by', 'values']);
export const LINK_ATTRIBUTES = new Set(['href', 'src']);
/** Presentation attributes whose value is a paint, filter, mask, marker or cursor reference that may fetch a URL. */
export const PRESENTATION_URL_ATTRIBUTES = new Set(['fill', 'stroke', 'filter', 'clip-path', 'mask', 'marker-start', 'marker-mid', 'marker-end', 'cursor']);
/** HTML5 §13.2.6.5 foreign-content breakout tags (plus math integration) whose opening closes `<svg>` in HTML parsing. */
export const HTML_BREAKOUT_ELEMENTS = new Set([
  'b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt',
  'em', 'embed', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li',
  'listing', 'menu', 'meta', 'nobr', 'ol', 'p', 'pre', 'ruby', 'rp', 'rt', 'rtc', 's',
  'small', 'span', 'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul', 'var',
  'math', 'annotation-xml',
]);
export const HTML_FONT_BREAKOUT_ATTRS = new Set(['color', 'face', 'size']);
export const SVG_HTML_INTEGRATION_POINTS = new Set(['desc', 'title']);

/** Elements removed together with their content when a matching close tag exists. */
export const PAIRED_DANGEROUS_ELEMENTS = ['script', 'foreignObject', 'iframe', 'object', 'embed', 'form'] as const;
/** Elements removed as a single opening tag. */
export const VOID_DANGEROUS_ELEMENTS = ['meta', 'link', '!ENTITY'] as const;
export const RE_HAS_SPECIAL = /["']|--|<!\[CDATA\[|\?/;
export const RE_OTHER_DANGEROUS = /foreignobject|iframe|object|embed|form|meta|link|!entity/;
export const RE_EVENT_PREFILTER = /--|on|set|animate/;

/** ASCII tab and newlines, which URL parsers drop from anywhere inside a URL. */
export const CSS_URL_FUNCTION_START = /(url|src|(?:-webkit-)?image-set)\s*\(/gi;
export const IMAGE_SET_SUFFIX = 'image-set';
export const SAFE_FRAGMENT_ID = /^#[A-Za-z0-9_.:-]+$/;
export const SAFE_IMAGE_SET_DESCRIPTOR = /^(?:\d+(?:\.\d+)?(?:x|dppx|dpi|dpcm))$/i;
export const IMAGE_SET_URL_AT = /url\s*\(/iy;
export const CSS_EXPRESSION_PROBE = /expression\s*\(/i;
export const SCRIPT_URI_PROBE = 'javascript:';

export const CHAR_TAB = 0x09, CHAR_LF = 0x0a, CHAR_FF = 0x0c, CHAR_CR = 0x0d, CHAR_SPACE = 0x20;
export const CHAR_BANG = 0x21, CHAR_DOUBLE_QUOTE = 0x22, CHAR_HASH = 0x23, CHAR_AMPERSAND = 0x26, CHAR_SINGLE_QUOTE = 0x27;
export const CHAR_OPEN_PAREN = 0x28, CHAR_CLOSE_PAREN = 0x29, CHAR_STAR = 0x2a, CHAR_HYPHEN = 0x2d, CHAR_DOT = 0x2e;
export const CHAR_SLASH = 0x2f, CHAR_DIGIT_0 = 0x30, CHAR_DIGIT_9 = 0x39, CHAR_COLON = 0x3a, CHAR_SEMICOLON = 0x3b;
export const CHAR_LT = 0x3c, CHAR_EQUALS = 0x3d, CHAR_GT = 0x3e, CHAR_QUESTION = 0x3f;
export const CHAR_UPPER_F = 0x46, CHAR_UPPER_X = 0x58, CHAR_LBRACKET = 0x5b, CHAR_BACKSLASH = 0x5c, CHAR_RBRACKET = 0x5d;
export const CHAR_UNDERSCORE = 0x5f, CHAR_LOWER_A = 0x61, CHAR_LOWER_F = 0x66, CHAR_LOWER_G = 0x67, CHAR_LOWER_L = 0x6c;
export const CHAR_LOWER_Q = 0x71, CHAR_LOWER_X = 0x78, CHAR_LOWER_Z = 0x7a;
export const HEX_RADIX = 16, DECIMAL_RADIX = 10, XML_VALUE_SATURATION = 0x110000, XML_NAME_MAX_LENGTH = 4;
export const CDATA_OPEN = '<![CDATA[', CDATA_CLOSE = ']]>', PI_OPEN = '<?', PI_CLOSE = '?>';
export const XML_DECLARATION_OPEN = '<?xml', BYTE_ORDER_MARK = 0xfeff;
export const XML_PREDEFINED_ENTITIES = new Map<string, number>([['amp', 0x26], ['lt', 0x3c], ['gt', 0x3e], ['quot', 0x22], ['apos', 0x27]]);
export const HEX_LETTER_OFFSET = 10, CSS_ESCAPE_MAX_HEX_DIGITS = 6, MAX_CODE_POINT = 0x10ffff, BMP_MAX = 0xffff;
export const SURROGATE_MIN = 0xd800, SURROGATE_MAX = 0xdfff, HIGH_SURROGATE_BASE = 0xd800, LOW_SURROGATE_BASE = 0xdc00;
export const SURROGATE_SHIFT = 10, SURROGATE_LOW_MASK = 0x3ff;

/**
 * Lowercases while keeping every index aligned with the original string. Native lowercasing is used when it
 * preserves length; otherwise only ASCII letters are folded.
 */
export function lowerKeepingLength(str: string): string {
  const native = str.toLowerCase();
  if (native.length === str.length) return native;
  return str.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + ASCII_CASE_OFFSET));
}

export function isAsciiAlphaCode(code: number): boolean {
  return (code >= ASCII_UPPER_A && code <= ASCII_UPPER_Z) || (code >= CHAR_LOWER_A && code <= CHAR_LOWER_Z);
}
export const isAsciiAlphaAt = (str: string, index: number): boolean => index < str.length && isAsciiAlphaCode(str.charCodeAt(index));

export function isWhitespaceCode(code: number): boolean {
  if (code <= CHAR_SPACE) return code === CHAR_SPACE || (code >= CHAR_TAB && code <= CHAR_CR);
  if (code < 0xa0) return false;
  return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}
export const isWhitespaceAt = (str: string, index: number): boolean => isWhitespaceCode(str.charCodeAt(index));

export function isWordCharCode(code: number): boolean {
  if (code >= 0x80) return !isWhitespaceCode(code);
  return (code >= CHAR_DIGIT_0 && code <= CHAR_DIGIT_9) || isAsciiAlphaCode(code) || code === CHAR_UNDERSCORE;
}
export const isWordCharAt = (str: string, index: number): boolean => index < str.length && isWordCharCode(str.charCodeAt(index));

/** Takes a URI after entity decoding, whitespace/control removal and lowercasing; true for script-capable URIs. */
export const isScriptUri = (normalized: string): boolean => SCRIPT_URI_PREFIXES.some((prefix) => normalized.startsWith(prefix));
/** Takes a URI after entity decoding, whitespace/control removal and lowercasing. */
export const isDangerousUri = (normalized: string): boolean => DANGEROUS_URI_PREFIXES.some((prefix) => normalized.startsWith(prefix));
/** The same for what a link (href, src) may point to: also refuses every `data:` URI that is not a raster picture. */
export const isDangerousLinkUri = (normalized: string): boolean =>
  isDangerousUri(normalized) || (normalized.startsWith(DATA_URI_PREFIX) && !RASTER_DATA_URI.test(normalized));
export const normalizeUriText = (raw: string): string => decodeHtmlEntities(raw).replace(/[\s\x00-\x1f]/g, '').toLowerCase();

export function skipTokenUntil(src: string, from: number, stopSlash: boolean, stopEq: boolean, stopOnLt: boolean): number {
  let i = from;
  for (const len = src.length; i < len; i++) {
    const code = src.charCodeAt(i);
    if (isWhitespaceCode(code) || code === CHAR_GT || (stopSlash && code === CHAR_SLASH) || (stopEq && code === CHAR_EQUALS) || (stopOnLt && code === CHAR_LT)) break;
  }
  return i;
}

export function findTailLtOrEnd(src: string, from: number): number {
  const lt = src.indexOf('<', from);
  return lt === -1 ? src.length : lt;
}

/** Scans tag attributes: returns >0 (end pos) when closed by `>`, -1 when unclosed with stopOnLt=false, or ~nextPos (<0) when unclosed with stopOnLt=true. */
export function scanTagAttributesEnd(src: string, from: number, stopOnLt: boolean): number {
  const len = src.length;
  for (let i = from; i < len; ) {
    while (i < len && (isWhitespaceCode(src.charCodeAt(i)) || src.charCodeAt(i) === CHAR_SLASH)) i++;
    if (i >= len) return stopOnLt ? ~len : -1;
    const code = src.charCodeAt(i);
    if (code === CHAR_GT) return i + 1;
    if (stopOnLt && code === CHAR_LT) return ~i;
    i = skipTokenUntil(src, i + 1, true, true, stopOnLt);
    const afterName = skipWhitespace(src, i);
    if (afterName >= len || src.charCodeAt(afterName) !== CHAR_EQUALS) { i = afterName; continue; }
    const valueStart = skipWhitespace(src, afterName + 1);
    if (valueStart >= len) return stopOnLt ? ~len : -1;
    const quote = src.charCodeAt(valueStart);
    if (quote === CHAR_DOUBLE_QUOTE || quote === CHAR_SINGLE_QUOTE) {
      const close = src.indexOf(quote === CHAR_DOUBLE_QUOTE ? '"' : "'", valueStart + 1);
      if (close === -1) return stopOnLt ? ~findTailLtOrEnd(src, valueStart + 1) : -1;
      i = close + 1;
    } else {
      i = skipTokenUntil(src, valueStart, false, false, stopOnLt);
    }
  }
  return stopOnLt ? ~len : -1;
}

/** Past `>` closing the tag whose body starts at `from`, honouring `=`-quoted values, or -1 if unterminated. */
export const findTagEnd = (src: string, from: number): number => scanTagAttributesEnd(src, from, false);

export function advanceOtherTag(src: string, lt: number): number {
  const nameEnd = skipTokenUntil(src, lt + 1, true, false, true);
  if (nameEnd < src.length && src.charCodeAt(nameEnd) === CHAR_LT) return ~nameEnd;
  return scanTagAttributesEnd(src, nameEnd, true);
}

export function isPrefixCharCode(code: number): boolean {
  return isWordCharCode(code) || code === CHAR_HYPHEN || code === CHAR_DOT;
}

/** Given an element local name index, returns the opening `<` index accepting an optional `prefix:`, or -1. */
export function tagOpenBefore(src: string, nameIndex: number, closing: boolean): number {
  let nameStart = nameIndex;
  if (src.charCodeAt(nameIndex - 1) === CHAR_COLON) {
    let prefixStart = nameIndex - 1;
    while (prefixStart > 0 && isPrefixCharCode(src.charCodeAt(prefixStart - 1))) prefixStart--;
    if (prefixStart === nameIndex - 1) return -1;
    nameStart = prefixStart;
  }
  if (closing) return src.charCodeAt(nameStart - 1) === CHAR_SLASH && src.charCodeAt(nameStart - 2) === CHAR_LT ? nameStart - 2 : -1;
  return src.charCodeAt(nameStart - 1) === CHAR_LT ? nameStart - 1 : -1;
}

export function isTagEndDelimiterAt(src: string, index: number): boolean {
  if (index >= src.length) return true;
  const code = src.charCodeAt(index);
  return code === CHAR_SLASH || code === CHAR_GT || isWhitespaceCode(code);
}

export function advanceScannerAtOtherLt(src: string, lt: number, currentlyUnclosed: boolean): number {
  if (isTagNameStart(src, lt + 1)) return advanceOtherTag(src, lt);
  const nextCode = src.charCodeAt(lt + 1);
  if (nextCode === CHAR_SLASH) {
    if (isAsciiAlphaAt(src, lt + 2)) return advanceOtherTag(src, lt + 1);
    if (src.charCodeAt(lt + 2) === CHAR_GT) return lt + 3;
    return ~(lt + 2);
  }
  if (nextCode === CHAR_BANG) return ~(lt + 2);
  return currentlyUnclosed ? ~(lt + 1) : lt + 1;
}

export function skipTagEndOnly(src: string, lt: number): number {
  let i = lt + 1;
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (isWhitespaceCode(c) || c === CHAR_SLASH || c === CHAR_GT) break;
    i++;
  }
  const end = findTagEnd(src, i);
  return end === -1 ? src.length : end;
}

export function skipClosingOrBogusMarkup(src: string, lt: number): number {
  const next = src.charCodeAt(lt + 1);
  if (next === CHAR_BANG) { const gt = src.indexOf('>', lt + 2); return gt === -1 ? src.length : gt + 1; }
  if (next !== CHAR_SLASH) return -1;
  if (isAsciiAlphaAt(src, lt + 2)) return skipTagEndOnly(src, lt + 1);
  const gt = src.indexOf('>', lt + 2);
  return gt === -1 ? src.length : gt + 1;
}

/** Finds `</name ...>` (optionally namespace-prefixed) at or after `from`, returning [start, end) or null. */
export function findCloseTag(lower: string, lowerName: string, from: number): [number, number] | null {
  let search = from;
  for (;;) {
    const nameIndex = lower.indexOf(lowerName, search);
    if (nameIndex === -1) return null;
    const start = tagOpenBefore(lower, nameIndex, true);
    const afterName = nameIndex + lowerName.length;
    if (start >= from && isTagEndDelimiterAt(lower, afterName)) {
      const end = findTagEnd(lower, afterName);
      return end === -1 ? null : [start, end];
    }
    search = nameIndex + 1;
  }
}

export function isMatchedTagEnd(src: string, afterIdx: number, closing: boolean): boolean {
  return closing ? isTagEndDelimiterAt(src, afterIdx) : !isWordCharAt(src, afterIdx);
}

/** Matches `<name`, `<prefix:name`, or closing `</...name` at `<` index `lt`; returns index right after name, or -1. */
export function matchQualifiedTagAt(
  src: string,
  lower: string,
  lt: number,
  lowerName: string,
  closing: boolean,
  mayHavePrefix: boolean
): number {
  let pos = lt + 1;
  if (closing) {
    if (src.charCodeAt(pos) !== CHAR_SLASH) return -1;
    pos++;
  }
  const directEnd = pos + lowerName.length;
  if (lower.startsWith(lowerName, pos) && isMatchedTagEnd(src, directEnd, closing)) return directEnd;
  if (!mayHavePrefix) return -1;
  let colon = pos;
  while (colon < src.length && isPrefixCharCode(src.charCodeAt(colon))) colon++;
  const afterPrefixed = colon + 1 + lowerName.length;
  return colon > pos && src.charCodeAt(colon) === CHAR_COLON && lower.startsWith(lowerName, colon + 1) && isMatchedTagEnd(src, afterPrefixed, closing)
    ? afterPrefixed
    : -1;
}

export const SPECIAL_NEEDLES = ['"', "'", COMMENT_OPEN, CDATA_OPEN, PI_OPEN] as const;

export function nextSpecialPos(src: string, from: number, cached: Int32Array): number {
  const len = src.length;
  let best = len;
  for (let i = 0; i < 5; i++) {
    let pos = cached[i];
    if (pos < from) { pos = src.indexOf(SPECIAL_NEEDLES[i], from); cached[i] = pos === -1 ? len : pos; pos = cached[i]; }
    if (pos < best) best = pos;
  }
  return best;
}

export function indexOfOrLen(haystack: string, needle: string, from: number): number {
  const idx = haystack.indexOf(needle, from);
  return idx === -1 ? haystack.length : idx;
}

export function fastJumpBefore(src: string, lt: number, stop: number): number {
  if (stop - lt <= 64) return -1;
  const prevLt = src.lastIndexOf('<', stop - 1);
  const prevGt = src.lastIndexOf('>', stop - 1);
  if (prevGt >= lt && prevGt > prevLt) return stop;
  if (prevLt > lt) {
    const code = src.charCodeAt(prevLt + 1);
    if (isTagNameStart(src, prevLt + 1) || code === CHAR_SLASH || code === CHAR_BANG) return ~prevLt;
  }
  return -1;
}

/** Pushes matched open/close span and returns >0 next search pos, <0 (~nextPos) when unclosed, or 0 to break on EOF open tag. */
export function scanMatchedElement(
  src: string,
  lt: number,
  afterName: number,
  starts: number[],
  ends: number[],
  isClose: boolean[],
): number {
  if (src.charCodeAt(lt + 1) === CHAR_SLASH) {
    const closeStep = scanTagAttributesEnd(src, afterName, true);
    if (closeStep <= 0) return closeStep;
    starts.push(lt);
    ends.push(closeStep);
    isClose.push(true);
    return closeStep;
  }
  const tagEnd = findTagEnd(src, afterName);
  starts.push(lt);
  ends.push(tagEnd === -1 ? src.length : tagEnd);
  isClose.push(false);
  return tagEnd === -1 ? 0 : tagEnd;
}

/** The cursor and caches of one `collectElementSpans` pass; created once per pass, never per element. */
export interface ElementScan {
  src: string; lower: string; lowerName: string; paired: boolean;
  mayHavePrefix: boolean; firstCode: number; len: number; cachedSpecial: Int32Array | null;
  nextCand: number; search: number; unclosedTag: boolean; cachedGt: number;
  starts: number[]; ends: number[]; isClose: boolean[];
}

/** Moves the cursor from a step code: >0 is the next search position, <0 (~nextPos) means the tag stayed unclosed. */
export function applyScanStep(scan: ElementScan, step: number): void {
  scan.unclosedTag = step < 0;
  scan.search = step < 0 ? ~step : step;
}

/** The position just after the name of an element at `lt` that the scan is looking for, or -1. */
export function matchedNameEnd(scan: ElementScan, lt: number, nextCode: number): number {
  const { src, lower, lowerName, mayHavePrefix } = scan;
  const isCloseTag = nextCode === CHAR_SLASH;
  const mayMatch = (!isCloseTag || scan.paired) && (mayHavePrefix || lower.charCodeAt(lt + (isCloseTag ? 2 : 1)) === scan.firstCode);
  return mayMatch ? matchQualifiedTagAt(src, lower, lt, lowerName, isCloseTag, mayHavePrefix) : -1;
}

/** Clears `unclosedTag` once the `>` that ends the unclosed tag lies before `lt`. */
export function refreshUnclosedTag(scan: ElementScan, lt: number): void {
  if (!scan.unclosedTag) return;
  if (scan.cachedGt < scan.search) scan.cachedGt = indexOfOrLen(scan.src, '>', scan.search);
  if (scan.cachedGt < lt) scan.unclosedTag = false;
}

/** Runs one step of the pass; returns false when the pass is over. */
export function stepElementScan(scan: ElementScan): boolean {
  const { src, lower, lowerName, len } = scan;
  const lt = src.indexOf('<', scan.search);
  if (lt === -1) return false;
  if (scan.nextCand < lt) scan.nextCand = indexOfOrLen(lower, lowerName, lt);
  const nextSpec = scan.cachedSpecial === null ? len : nextSpecialPos(src, lt, scan.cachedSpecial);
  if (scan.nextCand >= len && nextSpec >= len) return false;
  const jump = fastJumpBefore(src, lt, Math.min(scan.nextCand, nextSpec));
  if (jump >= 0) { scan.unclosedTag = false; scan.search = jump; return true; }
  if (jump <= -2) { scan.search = ~jump; return true; }
  refreshUnclosedTag(scan, lt);
  const nextCode = src.charCodeAt(lt + 1);
  if (!scan.unclosedTag && (nextCode === CHAR_BANG || nextCode === CHAR_QUESTION)) {
    const skipTo = skipNonTagMarkup(src, lt);
    if (skipTo !== -1) { scan.search = skipTo; return true; }
  }
  const afterName = matchedNameEnd(scan, lt, nextCode);
  if (afterName === -1) {
    applyScanStep(scan, advanceScannerAtOtherLt(src, lt, scan.unclosedTag));
    return true;
  }
  const spanStep = scanMatchedElement(src, lt, afterName, scan.starts, scan.ends, scan.isClose);
  if (spanStep === 0) return false;
  applyScanStep(scan, spanStep);
  return true;
}

export function collectElementSpans(src: string, lower: string, lowerName: string, paired: boolean): [number[], number[], boolean[]] {
  const scan: ElementScan = {
    src, lower, lowerName, paired,
    mayHavePrefix: lower.includes(`:${lowerName}`), firstCode: lowerName.charCodeAt(0), len: src.length,
    cachedSpecial: RE_HAS_SPECIAL.test(src) ? new Int32Array(5).fill(-1) : null,
    nextCand: -1, search: 0, unclosedTag: false, cachedGt: -1, starts: [], ends: [], isClose: [],
  };
  // Each step advances `search`; the pass ends at the end of the source or when a step reports it is over.
  while (scan.search < scan.len && stepElementScan(scan));
  return [scan.starts, scan.ends, scan.isClose];
}

/** Removes `<name>` or `<prefix:name>` elements in linear time, skipping comments, CDATA, PIs, and quoted attributes. */
export function stripElement(src: string, lower: string, lowerName: string, paired: boolean): string {
  if (!lower.includes(lowerName)) return src;
  const [starts, ends, isClose] = collectElementSpans(src, lower, lowerName, paired);
  if (starts.length === 0) return src;

  const spanEnds = new Int32Array(starts.length).fill(-1);
  const openStack: number[] = [];
  for (let t = 0; t < starts.length; t++) {
    if (!paired || !isClose[t]) {
      spanEnds[t] = ends[t];
      if (paired && ends[t] < src.length) openStack.push(t);
    } else if (openStack.length > 0) spanEnds[openStack.pop()!] = ends[t];
    else spanEnds[t] = ends[t];
  }

  const parts: string[] = [];
  let copied = 0;
  for (let t = 0; t < starts.length; t++) {
    if (spanEnds[t] === -1 || starts[t] < copied) continue;
    parts.push(src.slice(copied, starts[t]));
    copied = spanEnds[t];
  }
  parts.push(src.slice(copied));
  return parts.join('');
}

/** Advances past a quoted literal, comment, or subset PI inside DOCTYPE; returns -1 if unterminated, null otherwise. */
export function skipDoctypeToken(src: string, pos: number, allowPi: boolean, code: number): number | null {
  if (code === CHAR_DOUBLE_QUOTE || code === CHAR_SINGLE_QUOTE) {
    const close = src.indexOf(code === CHAR_DOUBLE_QUOTE ? '"' : "'", pos + 1);
    return close === -1 ? -1 : close + 1;
  }
  if (code === CHAR_LT) {
    if (src.startsWith(COMMENT_OPEN, pos)) {
      const close = src.indexOf(COMMENT_CLOSE, pos + COMMENT_OPEN_LENGTH);
      return close === -1 ? -1 : close + COMMENT_CLOSE.length;
    }
    if (allowPi && src.startsWith(PI_OPEN, pos)) {
      const close = src.indexOf(PI_CLOSE, pos + PI_OPEN.length);
      return close === -1 ? -1 : close + PI_CLOSE.length;
    }
  }
  return null;
}

export function findDoctypeEnd(src: string, afterName: number): number {
  let pos = afterName;
  let depth = 0;
  const len = src.length;
  while (pos < len) {
    const code = src.charCodeAt(pos);
    if (code === CHAR_DOUBLE_QUOTE || code === CHAR_SINGLE_QUOTE || code === CHAR_LT) {
      const jumped = skipDoctypeToken(src, pos, depth > 0, code);
      if (jumped !== null) {
        if (jumped === -1) return -1;
        pos = jumped; continue;
      }
    }
    if (code === CHAR_LBRACKET) depth++;
    else if (depth > 0 && code === CHAR_RBRACKET && --depth === 0) {
      const k = skipWhitespace(src, pos + 1);
      return src.charCodeAt(k) === CHAR_GT ? k + 1 : -1;
    } else if (depth === 0 && code === CHAR_GT) {
      return pos + 1;
    }
    pos++;
  }
  return -1;
}

/** Removes DOCTYPE declarations including quoted literals, comments, and internal subsets in linear time (fail closed on EOF). */
export function stripDoctype(src: string, lower: string = lowerKeepingLength(src)): string {
  if (!lower.includes('doctype')) return src;
  const parts: string[] = [];
  let copied = 0, search = 0, unclosedTag = false, cachedGt = -1;
  while (search < src.length) {
    const lt = src.indexOf('<', search);
    if (lt === -1) break;
    if (unclosedTag) {
      if (cachedGt < search) { const gt = src.indexOf('>', search); cachedGt = gt === -1 ? src.length : gt; }
      if (cachedGt < lt) unclosedTag = false;
    }
    const afterName = lt + DOCTYPE_OPEN.length;
    if (lower.startsWith(DOCTYPE_OPEN, lt) && !isWordCharAt(src, afterName)) {
      unclosedTag = false; parts.push(src.slice(copied, lt));
      const end = findDoctypeEnd(src, afterName);
      if (end === -1) return parts.join('');
      copied = end; search = end; continue;
    }
    if (!unclosedTag) {
      const nextCode = src.charCodeAt(lt + 1);
      if (nextCode === CHAR_BANG || nextCode === CHAR_QUESTION) {
        const skipTo = skipNonTagMarkup(src, lt, false);
        if (skipTo !== -1) { search = skipTo; continue; }
      }
    }
    const step = advanceScannerAtOtherLt(src, lt, unclosedTag);
    unclosedTag = step < 0; search = step < 0 ? ~step : step;
  }
  if (copied === 0 && parts.length === 0) return src;
  parts.push(src.slice(copied));
  return parts.join('');
}

/** Removes processing instructions in linear time except a safe start XML declaration (BOM allowed); unterminated ones strip to EOF. */
export function stripProcessingInstructions(src: string): string {
  if (!src.includes('?')) return src;
  const parts: string[] = [];
  let copied = 0, search = 0;
  for (;;) {
    const lt = src.indexOf('<', search);
    if (lt === -1) break;
    if (!src.startsWith(PI_OPEN, lt)) {
      const skipTo = skipNonTagMarkup(src, lt);
      if (skipTo !== -1) { search = skipTo; continue; }
      const bogusEnd = skipClosingOrBogusMarkup(src, lt);
      if (bogusEnd !== -1) {
        search = bogusEnd;
      } else {
        search = isTagNameStart(src, lt + 1) ? skipTagEndOnly(src, lt) : lt + 1;
      }
      continue;
    }
    const close = src.indexOf(PI_CLOSE, lt + PI_OPEN.length);
    const end = close === -1 ? src.length : close + PI_CLOSE.length;
    if (!isXmlDeclarationAt(src, lt, close)) { parts.push(src.slice(copied, lt)); copied = end; }
    search = end;
  }
  if (copied === 0 && parts.length === 0) return src;
  parts.push(src.slice(copied));
  return parts.join('');
}

/** True for `<?xml` followed by white space or `?>` at document start without embedded `<`/`>` (BOM may come first). */
export function isXmlDeclarationAt(src: string, lt: number, close: number): boolean {
  if (close === -1 || (lt !== 0 && !(lt === 1 && src.charCodeAt(0) === BYTE_ORDER_MARK))) return false;
  const afterTarget = lt + XML_DECLARATION_OPEN.length;
  if (!src.startsWith(XML_DECLARATION_OPEN, lt)) return false;
  if (!isWhitespaceAt(src, afterTarget) && afterTarget !== close) return false;
  const body = src.slice(afterTarget, close);
  return !body.includes('<') && !body.includes('>');
}

/** Removes XML comments in linear time; an unterminated comment is removed through the end of input. */
export function stripComments(src: string): string {
  const parts: string[] = [];
  let copied = 0;
  for (;;) {
    const start = src.indexOf(COMMENT_OPEN, copied);
    if (start === -1) break;
    parts.push(src.slice(copied, start));
    const close = src.indexOf(COMMENT_CLOSE, start + COMMENT_OPEN_LENGTH);
    if (close === -1) { copied = src.length; break; }
    copied = close + COMMENT_CLOSE.length;
  }
  if (copied === 0 && parts.length === 0) return src;
  parts.push(src.slice(copied));
  return parts.join('');
}

export interface TagAttribute { name: string; start: number; end: number; value: string; }
export interface TagToken { name: string; attributes: TagAttribute[]; end: number; terminated: boolean; }

export function isTagNameStart(src: string, index: number): boolean {
  if (index >= src.length) return false;
  const code = src.charCodeAt(index);
  return code >= 0x80 ? !isWhitespaceCode(code) : code === CHAR_UNDERSCORE || code === CHAR_COLON || isAsciiAlphaCode(code);
}

export function skipWhitespace(src: string, from: number): number {
  let i = from;
  while (i < src.length && isWhitespaceCode(src.charCodeAt(i))) i++;
  return i;
}

/** Returns tag end (>0) when the tag at `lt` has no attributes, or -1 if attributes may follow. */
export function trySkipEmptyTagEnd(src: string, lt: number): number {
  const len = src.length;
  let i = lt + 1;
  while (i < len) { const c = src.charCodeAt(i); if (isWhitespaceCode(c) || c === CHAR_SLASH || c === CHAR_GT) break; i++; }
  while (i < len && (isWhitespaceCode(src.charCodeAt(i)) || src.charCodeAt(i) === CHAR_SLASH)) i++;
  if (i >= len) return len;
  return src.charCodeAt(i) === CHAR_GT ? i + 1 : -1;
}

/**
 * Tokenizes the tag opening at `lt` the way an HTML/XML parser does: whitespace, '/' and the end of a quoted
 * value all separate attributes, so `<svg/onload=x>` and `<svg a="b"onload=x>` expose an `onload` attribute.
 */
export function readTag(src: string, lt: number): TagToken {
  const length = src.length;
  let i = lt + 1;
  while (i < length) { const c = src.charCodeAt(i); if (isWhitespaceCode(c) || c === CHAR_SLASH || c === CHAR_GT) break; i++; }
  const name = src.slice(lt + 1, i), attributes: TagAttribute[] = [];

  for (;;) {
    while (i < length && (isWhitespaceCode(src.charCodeAt(i)) || src.charCodeAt(i) === CHAR_SLASH)) i++;
    if (i >= length) return { name, attributes, end: length, terminated: false };
    if (src.charCodeAt(i) === CHAR_GT) return { name, attributes, end: i + 1, terminated: true };

    const start = i;
    i++;
    while (i < length) { const c = src.charCodeAt(i); if (isWhitespaceCode(c) || c === CHAR_SLASH || c === CHAR_GT || c === CHAR_EQUALS) break; i++; }
    const attrName = src.slice(start, i), afterName = skipWhitespace(src, i);
    if (afterName >= length || src.charCodeAt(afterName) !== CHAR_EQUALS) { attributes.push({ name: attrName, start, end: i, value: '' }); continue; }

    const valueStart = skipWhitespace(src, afterName + 1);
    if (valueStart >= length) { attributes.push({ name: attrName, start, end: length, value: '' }); return { name, attributes, end: length, terminated: false }; }
    const quote = src.charCodeAt(valueStart);
    if (quote === CHAR_DOUBLE_QUOTE || quote === CHAR_SINGLE_QUOTE) {
      const close = src.indexOf(quote === CHAR_DOUBLE_QUOTE ? '"' : "'", valueStart + 1);
      if (close === -1) { attributes.push({ name: attrName, start, end: length, value: src.slice(valueStart + 1) }); return { name, attributes, end: length, terminated: false }; }
      attributes.push({ name: attrName, start, end: close + 1, value: src.slice(valueStart + 1, close) }); i = close + 1;
    } else {
      let valueEnd = valueStart;
      while (valueEnd < length && !isWhitespaceCode(src.charCodeAt(valueEnd)) && src.charCodeAt(valueEnd) !== CHAR_GT) valueEnd++;
      attributes.push({ name: attrName, start, end: valueEnd, value: src.slice(valueStart, valueEnd) }); i = valueEnd;
    }
  }
}

/**
 * When the markup at `lt` is a comment, CDATA section or processing instruction, returns the index just past
 * its terminator (the end of input when unterminated), so its contents are never tokenized as tags. Returns -1
 * for anything else. The HTML-only shorthands `<!-->` and `<!--->` are parsed differently by XML and HTML
 * parsers, so they are rejected (fail closed).
 */
export function skipNonTagMarkup(src: string, lt: number, rejectShorthand = true): number {
  const next = src.charCodeAt(lt + 1);
  if (next === CHAR_BANG) {
    if (src.startsWith(COMMENT_OPEN, lt)) {
      const bodyStart = lt + COMMENT_OPEN_LENGTH;
      if (rejectShorthand && (src.startsWith('>', bodyStart) || src.startsWith('->', bodyStart))) {
        throw new SvgSanitizationError('SVG contains a malformed comment that parsers disagree on.');
      }
      const close = src.indexOf(COMMENT_CLOSE, bodyStart);
      return close === -1 ? src.length : close + COMMENT_CLOSE.length;
    }
    if (src.startsWith(CDATA_OPEN, lt)) {
      const close = src.indexOf(CDATA_CLOSE, lt + CDATA_OPEN.length);
      return close === -1 ? src.length : close + CDATA_CLOSE.length;
    }
    return -1;
  }
  if (next === CHAR_QUESTION && src.startsWith(PI_OPEN, lt)) {
    const close = src.indexOf(PI_CLOSE, lt + PI_OPEN.length);
    return close === -1 ? src.length : close + PI_CLOSE.length;
  }
  return -1;
}

export const HTML_ENTITY_PATTERN = /&(?:#x([0-9a-fA-F]+);|#([0-9]+);|(quot|apos|lt|gt|amp);)/gi;
export const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' };

/** Decodes standard and numerical HTML entities (hex and decimal) in a single linear pass. */
export function decodeHtmlEntities(str: string): string {
  return str.replace(HTML_ENTITY_PATTERN, (full, hex?: string, dec?: string, named?: string) => {
    if (named) return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? full;
    const codePoint = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10);
    if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > MAX_CODE_POINT || (codePoint >= SURROGATE_MIN && codePoint <= SURROGATE_MAX)) {
      return '\uFFFD';
    }
    return String.fromCodePoint(codePoint);
  });
}
