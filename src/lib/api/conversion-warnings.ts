/**
 * What a conversion left out of the document, as an API surface carries it: one line per omission, such as an
 * HTML image that is not embedded. The engines record the lines in the result metadata; what reaches a client is the
 * bounded, validated form built here, so a value from a worker or a stored job result is never trusted as it stands.
 */

export const CONVERSION_WARNINGS_HEADER = 'X-Conversion-Warnings';

/** Most lines a response lists (an engine lists at most 50 omissions and one line that counts the rest). */
export const MAX_CONVERSION_WARNINGS = 64;
/** Longest line, in characters. */
export const MAX_CONVERSION_WARNING_CHARS = 300;
/** Longest header value; entries beyond it are not sent (the JSON response and the job result carry them all). */
const MAX_HEADER_CHARS = 2048;
const CONTROL_CHARACTERS = /\p{Cc}/gu;

export interface ConversionWarningsSource {
  warnings?: unknown;
  metadata?: Record<string, unknown>;
}

function boundedLine(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = [...value.replaceAll(CONTROL_CHARACTERS, ' ').trim()].slice(0, MAX_CONVERSION_WARNING_CHARS).join('');
  return text === '' ? undefined : text;
}

/** The valid lines of a recorded list, at most MAX_CONVERSION_WARNINGS, once each; anything else in it is ignored. */
export function publicConversionWarnings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const line = boundedLine(raw);
    if (line !== undefined && !seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
    if (lines.length >= MAX_CONVERSION_WARNINGS) break;
  }
  return lines;
}

/** JSON field listing what a conversion left out; absent when it left nothing out. */
export function conversionWarningsFields(result: ConversionWarningsSource): { warnings?: string[] } {
  const lines = publicConversionWarnings(result.warnings ?? result.metadata?.warnings);
  if (result.metadata?.emptyOutput !== true) return lines.length > 0 ? { warnings: lines } : {};
  // A blank document is a successful conversion with an empty output. Keep its single line in front so the cap cannot drop it.
  return { warnings: ['emptyOutput', ...lines.filter((line) => line !== 'emptyOutput')].slice(0, MAX_CONVERSION_WARNINGS) };
}

/**
 * Header form for a raw binary response: each line percent-encoded (printable ASCII, no comma inside an entry),
 * entries separated by commas, cut at the last entry that fits.
 */
export function conversionWarningsHeaders(result: ConversionWarningsSource): Record<string, string> {
  const { warnings } = conversionWarningsFields(result);
  if (!warnings) return {};
  const entries: string[] = [];
  let length = 0;
  for (const line of warnings) {
    const entry = encodeURIComponent(line);
    const added = entries.length === 0 ? entry.length : entry.length + 1;
    if (length + added > MAX_HEADER_CHARS) break;
    entries.push(entry);
    length += added;
  }
  return entries.length > 0 ? { [CONVERSION_WARNINGS_HEADER]: entries.join(',') } : {};
}

/** The lines of a `X-Conversion-Warnings` header, bounded and deduplicated like a stored list; malformed entries are skipped. */
export function parseConversionWarningsHeader(value: string | null | undefined): string[] {
  if (!value) return [];
  const decoded: string[] = [];
  for (const entry of value.split(',')) {
    try {
      decoded.push(decodeURIComponent(entry));
    } catch {
      // A malformed entry is ignored, as any invalid warning would be.
    }
  }
  return publicConversionWarnings(decoded);
}

/** The `queue.row` message a server warning line maps to in the web UI. */
export type ConversionWarningMessageKey =
  | 'emptyOutputWarning'
  | 'imageLeftOutWarning'
  | 'glyphLeftOutWarning'
  | 'tableTextLeftOutWarning'
  | 'textLeftOutWarning'
  | 'contentLeftOutWarning';

const IMAGE_LEFT_OUT = /^Left out (?:the image\b|the pictures of\b|\d+ more external images\b)/;
const GLYPH_LEFT_OUT = /^Left out \d+ glyphs? that no font encoding maps to Unicode\b/;
const TABLE_TEXT_LEFT_OUT = /^Left out the text outside the tables of\b/;
const TEXT_LEFT_OUT = /^Left out the (?:Type 3 font |page )?text of\b/;

/**
 * The friendly message key for a server warning line. The server lines stay technical for the API, webhooks and batch
 * JSON; the web UI never shows the raw line, a URL, a file name or an English engine sentence, and an unrecognised line
 * drops to the general omission message.
 */
export function conversionWarningMessageKey(line: string): ConversionWarningMessageKey {
  if (line === 'emptyOutput') return 'emptyOutputWarning';
  if (IMAGE_LEFT_OUT.test(line)) return 'imageLeftOutWarning';
  if (GLYPH_LEFT_OUT.test(line)) return 'glyphLeftOutWarning';
  if (TABLE_TEXT_LEFT_OUT.test(line)) return 'tableTextLeftOutWarning';
  if (TEXT_LEFT_OUT.test(line)) return 'textLeftOutWarning';
  return 'contentLeftOutWarning';
}
