/**
 * Escaping of text for XML and HTML markup.
 * Plain escapers (`escapeMarkupText`, `escapeMarkupAttribute`, `escapeXmlQuoted`, `escapeHtmlQuoted`)
 * replace markup delimiters only. `escapeXml10` additionally enforces the XML 1.0 Char production
 * (dropping or replacing forbidden C0 controls, lone surrogates, U+FFFE, and U+FFFF) in one pass.
 */

const TEXT_SPECIALS = /[&<>]/g;
const ATTRIBUTE_SPECIALS = /[&<>"]/g;
const QUOTED_SPECIALS = /[&<>"']/g;

const TEXT_ENTITIES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
const ATTRIBUTE_ENTITIES: Readonly<Record<string, string>> = { ...TEXT_ENTITIES, '"': '&quot;' };
const XML_QUOTED_ENTITIES: Readonly<Record<string, string>> = { ...ATTRIBUTE_ENTITIES, "'": '&apos;' };
const HTML_QUOTED_ENTITIES: Readonly<Record<string, string>> = { ...ATTRIBUTE_ENTITIES, "'": '&#39;' };

/** `&`, `<` and `>`: element content. */
export function escapeMarkupText(text: string): string {
  return text.replace(TEXT_SPECIALS, (character) => TEXT_ENTITIES[character]);
}

/** `&`, `<`, `>` and `"`: element content and double-quoted attribute values, in HTML and XML alike. The apostrophe stays. */
export function escapeMarkupAttribute(text: string): string {
  return text.replace(ATTRIBUTE_SPECIALS, (character) => ATTRIBUTE_ENTITIES[character]);
}

/** `&`, `<`, `>`, `"` and `'` (as `&apos;`): XML written by hand, where either quote may delimit an attribute. */
export function escapeXmlQuoted(text: string): string {
  return text.replace(QUOTED_SPECIALS, (character) => XML_QUOTED_ENTITIES[character]);
}

/** Like `escapeXmlQuoted` but the apostrophe is `&#39;`: `&apos;` is not an HTML 4 entity, so older HTML consumers need the numeric form. */
export function escapeHtmlQuoted(text: string): string {
  return text.replace(QUOTED_SPECIALS, (character) => HTML_QUOTED_ENTITIES[character]);
}

/** Alias for `escapeXmlQuoted` commonly used in XML writers. */
export const escapeXmlText = escapeXmlQuoted;

export interface Xml10EscapeOptions {
  /** Escape `'` as `&apos;` (default: true). */
  escapeApostrophe?: boolean;
  /** Encode `\t`, `\n`, `\r` as numeric character references (`&#9;`, `&#10;`, `&#13;`) for XML attributes. */
  escapeWhitespaceChars?: boolean;
  /** Map U+000B (VT) and U+000C (FF) to `\n` instead of passing them to `onDisallowedCodeUnit`. */
  mapLineControlsToLf?: boolean;
  /** Handler for XML-1.0-disallowed code units (C0 controls, lone surrogates, U+FFFE, U+FFFF). Defaults to dropping (`''`). */
  onDisallowedCodeUnit?: (codeUnit: number) => string;
}

const CH_TAB = 0x09;
const CH_LF = 0x0a;
const CH_VT = 0x0b;
const CH_FF = 0x0c;
const CH_CR = 0x0d;
const CH_SPACE = 0x20;
const CH_QUOTE = 0x22;
const CH_AMP = 0x26;
const CH_APOS = 0x27;
const CH_LT = 0x3c;
const CH_GT = 0x3e;
const SURROGATE_HIGH_FIRST = 0xd800;
const SURROGATE_HIGH_LAST = 0xdbff;
const SURROGATE_LOW_FIRST = 0xdc00;
const SURROGATE_LOW_LAST = 0xdfff;
const NONCHAR_FFFE = 0xfffe;
const NONCHAR_FFFF = 0xffff;

function isValidSurrogatePair(text: string, index: number, highUnit: number): boolean {
  if (highUnit > SURROGATE_HIGH_LAST || index + 1 >= text.length) return false;
  const lowUnit = text.charCodeAt(index + 1);
  return lowUnit >= SURROGATE_LOW_FIRST && lowUnit <= SURROGATE_LOW_LAST;
}

function xml10ControlReplacement(
  unit: number,
  escapeWs: boolean,
  mapLineControls: boolean,
  onDisallowed?: (codeUnit: number) => string
): string | null {
  if (unit === CH_TAB || unit === CH_LF || unit === CH_CR) {
    return escapeWs ? `&#${unit};` : null;
  }
  if (mapLineControls && (unit === CH_VT || unit === CH_FF)) {
    return '\n';
  }
  return onDisallowed ? onDisallowed(unit) : '';
}

function xml10EntityReplacement(unit: number, escapeApos: boolean): string | null {
  if (unit === CH_AMP) return '&amp;';
  if (unit === CH_LT) return '&lt;';
  if (unit === CH_GT) return '&gt;';
  if (unit === CH_QUOTE) return '&quot;';
  if (unit === CH_APOS && escapeApos) return '&apos;';
  return null;
}

/**
 * Escapes markup characters and sanitizes code units forbidden by XML 1.0 in a single forward pass.
 * Clean ASCII/BMP strings with no special characters return the original string with zero allocations.
 */
export function escapeXml10(text: string, options?: Xml10EscapeOptions): string {
  if (!text) return '';
  const escapeApos = options?.escapeApostrophe ?? true;
  const escapeWs = options?.escapeWhitespaceChars ?? false;
  const mapLineControls = options?.mapLineControlsToLf ?? false;
  const onDisallowed = options?.onDisallowedCodeUnit;

  let parts: string[] | null = null;
  let copied = 0;

  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    let replacement = xml10EntityReplacement(unit, escapeApos);

    if (replacement === null) {
      if (unit < CH_SPACE) {
        replacement = xml10ControlReplacement(unit, escapeWs, mapLineControls, onDisallowed);
      } else if (unit >= SURROGATE_HIGH_FIRST && unit <= SURROGATE_LOW_LAST) {
        if (isValidSurrogatePair(text, i, unit)) {
          i++;
          continue;
        }
        replacement = onDisallowed ? onDisallowed(unit) : '';
      } else if (unit === NONCHAR_FFFE || unit === NONCHAR_FFFF) {
        replacement = onDisallowed ? onDisallowed(unit) : '';
      }
    }

    if (replacement === null) continue;
    parts ??= [];
    if (i > copied) parts.push(text.slice(copied, i));
    if (replacement.length > 0) parts.push(replacement);
    copied = i + 1;
  }

  if (parts === null) return text;
  if (copied < text.length) parts.push(text.slice(copied));
  return parts.join('');
}
