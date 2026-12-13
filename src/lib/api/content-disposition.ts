/**
 * `Content-Disposition` formatting and parsing per RFC 6266 and RFC 5987.
 * Stored and remote filenames are untrusted, so header-splitting characters and path separators
 * are stripped cleanly.
 */

import { getTextDecoder, UTF8_DECODER } from '../text/decoders';

const FIRST_PRINTABLE_ASCII = 0x20;
const LAST_PRINTABLE_ASCII = 0x7e;
const DELETE_CHAR = 0x7f;
const FIRST_SURROGATE = 0xd800;
const LAST_SURROGATE = 0xdfff;
/** Delimiters of the quoted-string `filename` value. */
const QUOTED_STRING_DELIMITERS: ReadonlySet<string> = new Set(['"', '\\']);
const ASCII_FALLBACK_REPLACEMENT = '_';
/** Characters `encodeURIComponent` leaves as-is that are not RFC 5987 attr-char. */
const NON_ATTR_CHAR_PATTERN = /['()*]/g;
const HEX_RADIX = 16;
const MAX_DISPOSITION_HEADER_CHARS = 8192;

function isRemovedCodePoint(codePoint: number): boolean {
  if (codePoint < FIRST_PRINTABLE_ASCII || codePoint === DELETE_CHAR) {
    // Control characters, including CR and LF, which would split the header.
    return true;
  }
  // Iterating by code point leaves only unpaired surrogates in this range; they cannot be UTF-8 encoded.
  return codePoint >= FIRST_SURROGATE && codePoint <= LAST_SURROGATE;
}

function removeUnsafeCharacters(filename: string): string {
  let safe = '';
  for (const char of filename) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (!isRemovedCodePoint(codePoint) && !QUOTED_STRING_DELIMITERS.has(char)) {
      safe += char;
    }
  }
  return safe;
}

function toAsciiFallback(filename: string): string {
  let fallback = '';
  for (const char of filename) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint > LAST_PRINTABLE_ASCII) {
      fallback += ASCII_FALLBACK_REPLACEMENT;
    } else {
      fallback += char;
    }
  }
  return fallback;
}

function encodeExtValue(value: string): string {
  return encodeURIComponent(value).replace(
    NON_ATTR_CHAR_PATTERN,
    (char) => `%${char.charCodeAt(0).toString(HEX_RADIX).toUpperCase()}`
  );
}

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

/** Decodes RFC 5987 `charset'language'value-chars` into a string, returning null on invalid syntax. */
function decodeRfc5987ExtValue(raw: string): string | null {
  const firstQuote = raw.indexOf("'");
  if (firstQuote <= 0) return null;
  const secondQuote = raw.indexOf("'", firstQuote + 1);
  if (secondQuote < 0) return null;

  const charset = raw.slice(0, firstQuote).trim().toLowerCase();
  const encoded = raw.slice(secondQuote + 1);
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i += 1) {
    const code = encoded.charCodeAt(i);
    if (code === 0x25 && i + 2 < encoded.length) {
      const hi = hexNibble(encoded.charCodeAt(i + 1));
      const lo = hexNibble(encoded.charCodeAt(i + 2));
      if (hi >= 0 && lo >= 0) {
        bytes.push((hi << 4) | lo);
        i += 2;
        continue;
      }
    }
    bytes.push(code & 0xff);
  }

  let label = charset;
  if (charset === 'iso-8859-1' || charset === 'latin1') {
    label = 'iso-8859-1';
  } else if (charset === 'utf-8' || charset === 'utf8') {
    label = 'utf-8';
  }
  try {
    return getTextDecoder(label).decode(new Uint8Array(bytes));
  } catch {
    return UTF8_DECODER.decode(new Uint8Array(bytes));
  }
}

/** Parses one parameter value (quoted-string with RFC 7230 escapes or unquoted token) starting at `start`. */
function readParamValue(input: string, start: number): { value: string; next: number } {
  let cursor = start;
  while (cursor < input.length && (input[cursor] === ' ' || input[cursor] === '\t')) cursor += 1;

  if (cursor < input.length && input[cursor] === '"') {
    cursor += 1;
    let out = '';
    while (cursor < input.length) {
      const ch = input[cursor];
      if (ch === '\\' && cursor + 1 < input.length) {
        out += input[cursor + 1];
        cursor += 2;
        continue;
      }
      if (ch === '"') {
        cursor += 1;
        break;
      }
      out += ch;
      cursor += 1;
    }
    const semi = input.indexOf(';', cursor);
    return { value: out, next: semi < 0 ? input.length : semi + 1 };
  }

  const semi = input.indexOf(';', cursor);
  const end = semi < 0 ? input.length : semi;
  return { value: input.slice(cursor, end).trim(), next: semi < 0 ? input.length : semi + 1 };
}

/**
 * Extracts the filename from a `Content-Disposition` header per RFC 6266 §4.3:
 * prefers RFC 5987 `filename*` over ASCII `filename`, unescapes quoted-strings, and returns
 * `''` when absent or malformed.
 */
export function parseContentDispositionFilename(header: string | null): string {
  if (!header || header.length > MAX_DISPOSITION_HEADER_CHARS) return '';
  const firstSemi = header.indexOf(';');
  if (firstSemi < 0) return '';

  let plainFilename = '';
  let extFilename = '';
  let cursor = firstSemi + 1;

  while (cursor < header.length) {
    while (cursor < header.length && (header[cursor] === ' ' || header[cursor] === '\t' || header[cursor] === ';')) {
      cursor += 1;
    }
    if (cursor >= header.length) break;

    const eq = header.indexOf('=', cursor);
    const nextSemi = header.indexOf(';', cursor);
    if (nextSemi >= 0 && (eq < 0 || nextSemi < eq)) {
      cursor = nextSemi + 1;
      continue;
    }
    if (eq < 0) break;
    const key = header.slice(cursor, eq).trim().toLowerCase();
    const { value, next } = readParamValue(header, eq + 1);
    cursor = next;

    if (key === 'filename*' && value.length > 0) {
      const decoded = decodeRfc5987ExtValue(value);
      if (decoded !== null) extFilename = decoded;
    } else if (key === 'filename' && plainFilename.length === 0) {
      plainFilename = value;
    }
  }

  return extFilename || plainFilename;
}

/**
 * Builds a Content-Disposition header (`attachment` or `inline`) with an ASCII `filename` fallback
 * and a UTF-8 `filename*` that carries the full name.
 */
function buildContentDisposition(disposition: 'attachment' | 'inline', filename: string): string {
  const safeName = removeUnsafeCharacters(filename);
  return `${disposition}; filename="${toAsciiFallback(safeName)}"; filename*=UTF-8''${encodeExtValue(safeName)}`;
}

/**
 * Builds an attachment disposition with an ASCII `filename` fallback and a UTF-8 `filename*`
 * that carries the full name.
 */
export function attachmentContentDisposition(filename: string): string {
  return buildContentDisposition('attachment', filename);
}

/**
 * Builds an inline disposition with an ASCII `filename` fallback and a UTF-8 `filename*`
 * that carries the full name. Callers must check `isSafeInlineMimeType` first.
 */
export function inlineContentDisposition(filename: string): string {
  return buildContentDisposition('inline', filename);
}

const SAFE_INLINE_EXACT_MIMES: ReadonlySet<string> = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'text/plain',
]);

/**
 * Whether `mimeType` is safe to render inline in a browser without active-content XSS risk.
 * Active document and script types (`text/html`, `image/svg+xml`, `application/xhtml+xml`,
 * `application/xml`, `application/javascript`) are always refused and stay `attachment`.
 */
export function isSafeInlineMimeType(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const base = mimeType.split(';')[0].trim().toLowerCase();
  if (SAFE_INLINE_EXACT_MIMES.has(base)) return true;
  if (base.startsWith('audio/') || base.startsWith('video/')) return true;
  return false;
}

/**
 * Security headers for untrusted binary download responses: disables inline script/resource loading
 * and cross-origin framing per W3C CSP / Fetch standards.
 */
export const DOWNLOAD_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * Security headers for allowlisted inline preview responses (`?inline=1` on safe non-active MIME types):
 * permits same-origin framing (such as PDF preview inside ResultPreviewModal) while blocking scripts,
 * subresources, MIME sniffing, and cross-origin framing.
 */
export const INLINE_PREVIEW_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'self'",
  'X-Frame-Options': 'SAMEORIGIN',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};
