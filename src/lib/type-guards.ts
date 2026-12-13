/**
 * Shared runtime type guards and format normalization helpers.
 * Browser-safe (no Node built-in imports).
 */

/** Returns true when `value` is a non-null plain object (`Object.prototype` or `null` prototype). */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Normalizes a format identifier or extension by trimming whitespace, dropping a leading dot, and lowercasing. */
export function normalizeFormat(format: string): string {
  return (format || '').trim().replace(/^\./, '').trim().toLowerCase();
}

/** Exhaustiveness guard for closed discriminated unions; fails at compile time if a variant is unhandled. */
export function assertNever(value: never): never {
  throw new Error(`Unhandled discriminated-union variant: ${JSON.stringify(value)}`);
}
