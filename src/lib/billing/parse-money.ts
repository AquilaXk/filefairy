/**
 * ISO 4217 minor-unit conversion and locale-aware currency formatting for billing amounts
 * (docs/policy-decisions.md, entry 285).
 */

/** ISO 4217 currencies with minor unit 0 (no decimal subdivisions); UYI is the standard's fund code with minor unit 0. */
const ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);
const DEFAULT_MINOR_UNIT_DIVISOR = 100;
const FALLBACK_LOCALE = 'en-US';

/** Converts a minor-unit decimal string (for example `"999"` for USD) into major currency units (`9.99`). */
export function convertAmountFromLowestUnit(amount: string, currency: string): number {
  const numeric = Number.parseFloat(amount);
  return ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase()) ? numeric : numeric / DEFAULT_MINOR_UNIT_DIVISOR;
}

/** Formats a major-unit numeric amount using `Intl.NumberFormat` in the runtime's locale. */
export function formatMoney(amount: number = 0, currency: string = 'USD'): string {
  const locale = typeof navigator !== 'undefined' && navigator.language ? navigator.language : FALLBACK_LOCALE;
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
  }).format(amount);
}

/** Converts a minor-unit currency string into major units and formats it for display. */
export function parseMoney(amount: string = '0', currency: string = 'USD'): string {
  return formatMoney(convertAmountFromLowestUnit(amount, currency), currency);
}
