import { inspectCustomHeaders } from './security/http-headers';
import { UnsupportedOptionError } from './types';

export interface WebsiteCaptureCookie {
  name: string;
  value: string;
  /** Optional host binding; when supplied it must exactly equal the capture target hostname (no subdomain wildcard or cross-origin domain). */
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export type WebsiteCaptureCssMediaType = 'screen' | 'print';

/** How a `capture.website` node loads and draws the page; every field has a default. */
export interface WebsiteCaptureOptions {
  /** The browser window of a PNG or JPEG: width 200 to 3840 (1280), height 200 to 16384 (800). */
  viewport?: { width?: number; height?: number };
  /** PNG and JPEG: the whole height of the page (up to 16384 px) instead of the window. */
  fullPage?: boolean;
  /** `load` (default) draws when the page has loaded; `idle` also waits until it has made no request for half a second. */
  waitUntil?: 'load' | 'idle';
  /** Extra time to wait after that, 0 to 30000 ms. */
  delayMs?: number;
  /** JPEG quality, 1 to 100 (85). */
  quality?: number;
  userAgent?: string;
  /** The time the page has to load and be drawn, 1000 to 120000 ms (60000). */
  timeoutMs?: number;
  /** Cookies scoped strictly to the target origin (never sent cross-origin). */
  cookies?: WebsiteCaptureCookie[];
  /** Custom HTTP request headers sent only to the target origin; hop-by-hop, Host, Cookie, and Authorization are rejected. */
  headers?: Record<string, string>;
  /** CSS media type emulated during capture (`screen` or `print`). */
  cssMediaType?: WebsiteCaptureCssMediaType;
  /** CSS selector to wait for before drawing. */
  waitForElement?: string;
  /** Best-effort dismissal of common cookie consent banners before capture. */
  closeCookieBanners?: boolean;
  /** Additional CSS injected into the page before capture (bounded, no `@import` or unsafe URL schemes). */
  addCss?: string;
  pdf?: WebsiteCapturePdfOptions;
}

export interface WebsiteCapturePdfOptions {
  paper?: 'A3' | 'A4' | 'A5' | 'Letter' | 'Legal' | 'Tabloid';
  /** The page size in millimetres; both set, they take the place of `paper`. */
  width?: number;
  height?: number;
  landscape?: boolean;
  /** Uniform margin on every side, millimetres (10); overridden per side by `marginTop`/`marginRight`/`marginBottom`/`marginLeft`. */
  margin?: number;
  marginTop?: number;
  marginRight?: number;
  marginBottom?: number;
  marginLeft?: number;
  printBackground?: boolean;
  /** Zoom of the page, 0.1 to 2 (1). */
  scale?: number;
  /** Render running header and footer templates on each PDF page. */
  displayHeaderFooter?: boolean;
  /** HTML/text template for the PDF page header (supports pageNumber, totalPages, title, url, date tokens). */
  headerTemplate?: string;
  /** HTML/text template for the PDF page footer. */
  footerTemplate?: string;
  /** 1-based page ranges to keep in the rendered PDF (e.g. `1-3,5`). */
  pageRanges?: string;
}

export interface QueuedCaptureJobPayload {
  url?: string;
  sealedUrl?: string;
  format: 'pdf' | 'png' | 'jpg';
  options?: WebsiteCaptureOptions;
}

export const MAX_CAPTURE_COOKIES = 32;
export const MAX_CAPTURE_COOKIE_NAME_CHARS = 128;
export const MAX_CAPTURE_COOKIE_VALUE_CHARS = 4096;
export const MAX_CAPTURE_COOKIE_PATH_CHARS = 256;
export const MAX_CAPTURE_HEADERS = 32;
export const MAX_CAPTURE_HEADER_NAME_CHARS = 128;
export const MAX_CAPTURE_HEADER_VALUE_CHARS = 4096;
export const MAX_CAPTURE_WAIT_SELECTOR_CHARS = 512;
export const MAX_CAPTURE_ADD_CSS_CHARS = 32_768;
export const MAX_CAPTURE_TEMPLATE_CHARS = 4096;
export const MAX_CAPTURE_PAGE_RANGES_CHARS = 128;
export const MAX_CAPTURE_MARGIN_MM = 50;

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_VALUE_RE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;
const COOKIE_PATH_RE = /^\/[^\x00-\x1f\x7f;]*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CAPTURE_EXTRA_FORBIDDEN_HEADERS: ReadonlySet<string> = new Set(['authorization', 'proxy-connection']);
const CSS_DISALLOWED_IMPORT = /@(?:import|namespace)\b/i;
const CSS_DISALLOWED_ESCAPE = /\\/;
const CSS_DISALLOWED_ACTIVE =
  /\b(?:expression|image-set|-webkit-image-set|cross-fade|element|src)\s*\(|(?:-moz-binding|behavior)\s*:/i;
const CSS_URL_HEAD_RE = /(?:^|[^A-Za-z0-9_-])url\s*\(/gi;
const CSS_SAFE_DATA_IMAGE_URL = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;
const TEMPLATE_DISALLOWED_SCRIPT = /<\s*\/?\s*(?:script|iframe|object|embed|link|meta|base)\b|on[a-z]+\s*=|javascript\s*:/i;
const PAGE_RANGE_SPEC_RE = /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/;
const ALLOWED_SAMESITE: ReadonlySet<string> = new Set(['Strict', 'Lax', 'None']);

function refuse(message: string): never {
  throw new UnsupportedOptionError(message);
}

function validateMarginSide(name: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_CAPTURE_MARGIN_MM) {
    refuse(`capture.pdf.${name} must be a finite number between 0 and ${MAX_CAPTURE_MARGIN_MM} mm.`);
  }
}

function validateTemplate(name: 'headerTemplate' | 'footerTemplate', value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== 'string') refuse(`capture.pdf.${name} must be a string.`);
  if (value.length > MAX_CAPTURE_TEMPLATE_CHARS) {
    refuse(`capture.pdf.${name} exceeds the ${MAX_CAPTURE_TEMPLATE_CHARS} character limit.`);
  }
  if (value.includes('\0')) refuse(`capture.pdf.${name} must not contain NUL bytes.`);
  if (TEMPLATE_DISALLOWED_SCRIPT.test(value)) {
    refuse(`capture.pdf.${name} contains disallowed active markup or script handlers.`);
  }
}

function validatePageRanges(value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CAPTURE_PAGE_RANGES_CHARS) {
    refuse(`capture.pdf.pageRanges must be a non-empty string up to ${MAX_CAPTURE_PAGE_RANGES_CHARS} characters.`);
  }
  if (!PAGE_RANGE_SPEC_RE.test(value)) {
    refuse(`capture.pdf.pageRanges "${value}" must be comma-separated 1-based page numbers or ranges (e.g. "1-3,5").`);
  }
  for (const part of value.split(',')) {
    const [startStr, endStr] = part.split('-');
    const start = Number(startStr);
    const end = endStr !== undefined ? Number(endStr) : start;
    if (start < 1 || end < start || end > 10_000) {
      refuse(`capture.pdf.pageRanges contains invalid range "${part}".`);
    }
  }
}

function validateCaptureHeaders(headers: unknown): void {
  const headerIssues = inspectCustomHeaders(headers, {
    maxHeaders: MAX_CAPTURE_HEADERS,
    maxNameChars: MAX_CAPTURE_HEADER_NAME_CHARS,
    maxValueChars: MAX_CAPTURE_HEADER_VALUE_CHARS,
  });
  if (headerIssues.length > 0) {
    const first = headerIssues[0];
    refuse(
      first.headerName
        ? `capture.headers["${first.headerName}"]: ${first.reason}.`
        : `capture.headers: ${first.reason}.`
    );
  }
  for (const key of Object.keys(headers as Record<string, string>)) {
    if (CAPTURE_EXTRA_FORBIDDEN_HEADERS.has(key.trim().toLowerCase())) {
      refuse(`capture.headers["${key}"]: header is not permitted in website capture.`);
    }
  }
}

function validateCaptureCookieFlags(cookie: WebsiteCaptureCookie, index: number, parsedUrl: URL | undefined): void {
  if (cookie.secure !== undefined && typeof cookie.secure !== 'boolean') {
    refuse(`capture.cookies[${index}].secure must be a boolean.`);
  }
  if (parsedUrl?.protocol === 'https:' && cookie.secure === false) {
    refuse(`capture.cookies[${index}].secure cannot be false for an HTTPS target origin.`);
  }
  if (cookie.httpOnly !== undefined && typeof cookie.httpOnly !== 'boolean') {
    refuse(`capture.cookies[${index}].httpOnly must be a boolean.`);
  }
  if (cookie.sameSite !== undefined && (typeof cookie.sameSite !== 'string' || !ALLOWED_SAMESITE.has(cookie.sameSite))) {
    refuse(`capture.cookies[${index}].sameSite must be "Strict", "Lax", or "None".`);
  }
}

function validateCaptureCookieDomain(domain: unknown, index: number, parsedUrl: URL | undefined): void {
  const targetHost = parsedUrl?.hostname.toLowerCase();
  if (typeof domain !== 'string' || domain.trim() === '' || domain.startsWith('.')) {
    refuse(`capture.cookies[${index}].domain must match the exact target hostname without a leading dot.`);
  }
  if (targetHost && domain.trim().toLowerCase() !== targetHost) {
    refuse(`capture.cookies[${index}].domain "${domain}" does not match capture target host "${targetHost}"; cross-origin cookies are forbidden.`);
  }
}

function validateCaptureCookieItem(c: unknown, index: number, parsedUrl: URL | undefined): void {
  if (!c || typeof c !== 'object' || Array.isArray(c)) {
    refuse(`capture.cookies[${index}] must be an object.`);
  }
  const cookie = c as WebsiteCaptureCookie;
  if (typeof cookie.name !== 'string' || cookie.name.length === 0 || cookie.name.length > MAX_CAPTURE_COOKIE_NAME_CHARS || !COOKIE_NAME_RE.test(cookie.name)) {
    refuse(`capture.cookies[${index}].name is not a valid RFC 6265 cookie name.`);
  }
  if (typeof cookie.value !== 'string' || cookie.value.length > MAX_CAPTURE_COOKIE_VALUE_CHARS || !COOKIE_VALUE_RE.test(cookie.value)) {
    refuse(`capture.cookies[${index}].value is not a valid RFC 6265 cookie value.`);
  }
  if (cookie.path !== undefined && (typeof cookie.path !== 'string' || cookie.path.length > MAX_CAPTURE_COOKIE_PATH_CHARS || !COOKIE_PATH_RE.test(cookie.path))) {
    refuse(`capture.cookies[${index}].path must start with "/" and contain no control characters or semicolons.`);
  }
  validateCaptureCookieFlags(cookie, index, parsedUrl);
  if (cookie.domain !== undefined) {
    validateCaptureCookieDomain(cookie.domain, index, parsedUrl);
  }
}

function validateCaptureCookies(cookies: unknown, parsedUrl: URL | undefined): void {
  if (!Array.isArray(cookies)) {
    refuse('capture.cookies must be an array of cookie objects.');
  }
  if (cookies.length > MAX_CAPTURE_COOKIES) {
    refuse(`capture.cookies exceeds the limit of ${MAX_CAPTURE_COOKIES} cookies.`);
  }
  for (let i = 0; i < cookies.length; i++) {
    validateCaptureCookieItem(cookies[i], i, parsedUrl);
  }
}

function stripCssCommentsStrict(css: string): string {
  let out = '';
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const end = css.indexOf(ch, i + 1);
      if (end === -1) refuse('capture.addCss contains an unterminated string literal.');
      out += css.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) refuse('capture.addCss contains an unterminated CSS comment.');
      out += ' ';
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseCssUrlArgument(css: string, startAfterParen: number): string {
  let pos = startAfterParen;
  while (pos < css.length && /\s/.test(css[pos])) pos += 1;
  if (pos >= css.length) refuse('capture.addCss contains an unterminated url() expression.');
  const quote = css[pos];
  if (quote === '"' || quote === "'") {
    const closeQuote = css.indexOf(quote, pos + 1);
    if (closeQuote === -1) refuse('capture.addCss contains an unterminated quoted url() string.');
    const value = css.slice(pos + 1, closeQuote);
    let after = closeQuote + 1;
    while (after < css.length && /\s/.test(css[after])) after += 1;
    if (css[after] !== ')') refuse('capture.addCss url() must not include extra modifiers or unclosed parentheses.');
    return value;
  }
  const closeParen = css.indexOf(')', pos);
  if (closeParen === -1) refuse('capture.addCss contains an unterminated url() expression.');
  const value = css.slice(pos, closeParen).trim();
  if (/["'()\s]/.test(value)) refuse('capture.addCss unquoted url() contains invalid token characters.');
  return value;
}

function validateCaptureAddCss(addCss: unknown): void {
  if (typeof addCss !== 'string' || addCss.length > MAX_CAPTURE_ADD_CSS_CHARS) {
    refuse(`capture.addCss must be a string up to ${MAX_CAPTURE_ADD_CSS_CHARS} characters.`);
  }
  if (addCss.includes('\0')) {
    refuse('capture.addCss must not contain NUL bytes.');
  }
  if (CSS_DISALLOWED_ESCAPE.test(addCss)) {
    refuse('capture.addCss must not use CSS escapes.');
  }
  const stripped = stripCssCommentsStrict(addCss);
  if (CSS_DISALLOWED_IMPORT.test(stripped) || CSS_DISALLOWED_ACTIVE.test(stripped)) {
    refuse('capture.addCss must not use @import, @namespace, image-set(), or active CSS expressions.');
  }
  for (const match of stripped.matchAll(CSS_URL_HEAD_RE)) {
    const startAfterParen = (match.index ?? 0) + match[0].length;
    const target = parseCssUrlArgument(stripped, startAfterParen).trim();
    if (!CSS_SAFE_DATA_IMAGE_URL.test(target)) {
      refuse('capture.addCss url() references are restricted to inline base64 data:image/ URIs.');
    }
  }
}

function validateCapturePdf(pdf: unknown): void {
  if (typeof pdf !== 'object' || pdf === null || Array.isArray(pdf)) {
    refuse('capture.pdf must be an object.');
  }
  const spec = pdf as WebsiteCapturePdfOptions;
  validateMarginSide('margin', spec.margin);
  validateMarginSide('marginTop', spec.marginTop);
  validateMarginSide('marginRight', spec.marginRight);
  validateMarginSide('marginBottom', spec.marginBottom);
  validateMarginSide('marginLeft', spec.marginLeft);
  if (spec.displayHeaderFooter !== undefined && typeof spec.displayHeaderFooter !== 'boolean') {
    refuse('capture.pdf.displayHeaderFooter must be a boolean.');
  }
  validateTemplate('headerTemplate', spec.headerTemplate);
  validateTemplate('footerTemplate', spec.footerTemplate);
  validatePageRanges(spec.pageRanges);
}

/**
 * Validates `capture.website` options fail-closed against SSRF, header injection, cross-origin cookie leakage,
 * active template injection, and resource exhaustion bounds.
 */
export function validateCaptureOptions(options: WebsiteCaptureOptions | undefined, targetUrl?: URL | string): void {
  if (options === undefined) return;
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    refuse('Capture options must be a JSON object.');
  }

  let parsedUrl: URL | undefined;
  if (targetUrl instanceof URL) {
    parsedUrl = targetUrl;
  } else if (typeof targetUrl === 'string' && targetUrl !== '') {
    try {
      parsedUrl = new URL(targetUrl);
    } catch {
      // URL validation itself reports malformed URLs separately.
    }
  }

  if (options.headers !== undefined) validateCaptureHeaders(options.headers);
  if (options.cookies !== undefined) validateCaptureCookies(options.cookies, parsedUrl);
  if (options.cssMediaType !== undefined && options.cssMediaType !== 'screen' && options.cssMediaType !== 'print') {
    refuse(`capture.cssMediaType must be "screen" or "print"; got ${JSON.stringify(options.cssMediaType)}.`);
  }
  if (options.waitForElement !== undefined) {
    if (
      typeof options.waitForElement !== 'string' ||
      options.waitForElement.trim().length === 0 ||
      options.waitForElement.length > MAX_CAPTURE_WAIT_SELECTOR_CHARS ||
      CONTROL_CHAR_RE.test(options.waitForElement)
    ) {
      refuse(`capture.waitForElement must be a non-empty CSS selector up to ${MAX_CAPTURE_WAIT_SELECTOR_CHARS} characters without control characters.`);
    }
  }
  if (options.closeCookieBanners !== undefined && typeof options.closeCookieBanners !== 'boolean') {
    refuse('capture.closeCookieBanners must be a boolean.');
  }
  if (options.addCss !== undefined) validateCaptureAddCss(options.addCss);
  if (options.pdf !== undefined) validateCapturePdf(options.pdf);
}
