/**
 * Shared stateless `TextEncoder` and `TextDecoder` singletons and a bounded label-keyed cache.
 * Do not pass `{ stream: true }` to cached decoders; streaming callers must allocate their own instance.
 */

export const UTF8_ENCODER = new TextEncoder();
export const UTF8_DECODER = new TextDecoder('utf-8');
export const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
export const LATIN1_DECODER = new TextDecoder('latin1');
export const UTF16LE_DECODER = new TextDecoder('utf-16le');
export const UTF16BE_DECODER = new TextDecoder('utf-16be');

const MAX_CACHED_DECODERS = 64;
const decoderCache = new Map<string, TextDecoder>();

/** Returns a cached stateless `TextDecoder` for `label` and `options`, throwing `RangeError` for unknown labels. */
export function getTextDecoder(
  label: string,
  options?: { fatal?: boolean; ignoreBOM?: boolean }
): TextDecoder {
  const fatal = options?.fatal === true;
  const ignoreBOM = options?.ignoreBOM === true;
  const normalized = label.trim().toLowerCase();
  if (!ignoreBOM) {
    if (normalized === 'utf-8' || normalized === 'utf8') {
      return fatal ? UTF8_FATAL_DECODER : UTF8_DECODER;
    }
    if (!fatal) {
      if (normalized === 'latin1') return LATIN1_DECODER;
      if (normalized === 'utf-16le') return UTF16LE_DECODER;
      if (normalized === 'utf-16be') return UTF16BE_DECODER;
    }
  }
  const key = `${normalized}|${fatal ? 1 : 0}|${ignoreBOM ? 1 : 0}`;
  const cached = decoderCache.get(key);
  if (cached !== undefined) return cached;
  const created = new TextDecoder(label, { fatal, ignoreBOM });
  if (decoderCache.size < MAX_CACHED_DECODERS) {
    decoderCache.set(key, created);
  }
  return created;
}

/** Resolves a WHATWG encoding label to its canonical name via the cached decoder map. */
export function resolveTextEncoding(label: string): string {
  return getTextDecoder(label).encoding;
}
