/*
 * Helpers that stand in for Rust's `str::parse::<T>()` in the port of github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License, Copyright (c) 2026 neka-nat.
 * The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * Rust accepts an optional sign and decimal digits only for integers (no spaces), and the usual float forms plus `inf`, `infinity` and `nan` for floats.
 */

const UNSIGNED = /^\+?\d+$/;
const SIGNED = /^[+-]?\d+$/;
const FLOAT = /^[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|inf(?:inity)?|nan)$/i;

/** `parse::<uN>()` for a width of `bits` (8, 16, 32): the value, or null when Rust would return an error. */
export function parseUnsigned(text: string, bits: 8 | 16 | 32): number | null {
  if (!UNSIGNED.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value <= 2 ** bits - 1 ? value : null;
}

/** `parse::<iN>()` for a width of `bits` (32, 64). A 64-bit value outside the safe integer range is refused. */
export function parseSigned(text: string, bits: 8 | 16 | 32 | 64): number | null {
  if (!SIGNED.test(text)) return null;
  const value = Number(text);
  if (!Number.isSafeInteger(value)) return null;
  if (bits === 64) return value;
  const limit = 2 ** (bits - 1);
  return value >= -limit && value < limit ? value : null;
}

/** `parse::<f64>()`. */
export function parseF64(text: string): number | null {
  if (!FLOAT.test(text)) return null;
  const lower = text.toLowerCase().replace(/^[+-]/, '');
  const negative = text.startsWith('-');
  if (lower === 'inf' || lower === 'infinity') return negative ? -Infinity : Infinity;
  if (lower === 'nan') return Number.NaN;
  return Number(text);
}
