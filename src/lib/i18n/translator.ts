import { formatIcuToRich, formatIcuToString, parseIcuMessage } from './icu';
import type {
  AllNamespaceKeys,
  Formatter,
  Messages,
  RelativeTimeFormatOptions,
  RichTranslationValues,
  TranslationValues,
  Translator,
} from './types';

export function hasLocale<const Locales extends readonly string[]>(
  locales: Locales,
  candidate: unknown
): candidate is Locales[number] {
  return typeof candidate === 'string' && locales.includes(candidate);
}

function resolvePath(root: unknown, dottedPath: string): unknown {
  if (!root || typeof root !== 'object') return undefined;
  let current: unknown = root;
  const segments = dottedPath.split('.');
  for (const segment of segments) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, segment)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

export interface CreateTranslatorOptions<NestedKey extends AllNamespaceKeys | undefined = undefined> {
  locale: string;
  messages: Partial<Messages> | Record<string, unknown> | undefined;
  namespace?: NestedKey;
}

export function createTranslator<NestedKey extends AllNamespaceKeys | undefined = undefined>({
  locale,
  messages,
  namespace,
}: CreateTranslatorOptions<NestedKey>): Translator<NestedKey> {
  const scope = namespace ? resolvePath(messages, namespace) : messages;
  const fallbackName = (key: string) => (namespace ? `${namespace}.${key}` : key);

  const translate = ((key: string, values?: TranslationValues): string => {
    const template = resolvePath(scope, key);
    if (typeof template !== 'string') return fallbackName(key);
    if (!values && !template.includes('{') && !template.includes("'")) {
      return template;
    }
    return formatIcuToString(parseIcuMessage(template), locale, values);
    // Boundary cast: callable function object is populated with `.rich`/`.has`/`.raw` immediately below.
  }) as unknown as Translator<NestedKey>;

  translate.rich = (key: string, values?: RichTranslationValues) => {
    const template = resolvePath(scope, key);
    if (typeof template !== 'string') return fallbackName(key);
    return formatIcuToRich(parseIcuMessage(template), locale, values);
  };

  translate.has = (key: string): boolean => typeof resolvePath(scope, key) === 'string';

  translate.raw = (key: string): unknown => resolvePath(scope, key);

  return translate;
}

const RELATIVE_UNIT_SECONDS: Readonly<Record<Intl.RelativeTimeFormatUnit, number>> = {
  year: 31_536_000,
  years: 31_536_000,
  quarter: 7_776_000,
  quarters: 7_776_000,
  month: 2_592_000,
  months: 2_592_000,
  week: 604_800,
  weeks: 604_800,
  day: 86_400,
  days: 86_400,
  hour: 3_600,
  hours: 3_600,
  minute: 60,
  minutes: 60,
  second: 1,
  seconds: 1,
};

const AUTO_RELATIVE_THRESHOLDS: ReadonlyArray<{
  readonly unit: Intl.RelativeTimeFormatUnit;
  readonly seconds: number;
  readonly limit: number;
}> = [
  { unit: 'second', seconds: 1, limit: 60 },
  { unit: 'minute', seconds: 60, limit: 3_600 },
  { unit: 'hour', seconds: 3_600, limit: 86_400 },
  { unit: 'day', seconds: 86_400, limit: 604_800 },
  { unit: 'week', seconds: 604_800, limit: 2_592_000 },
  { unit: 'month', seconds: 2_592_000, limit: 31_536_000 },
  { unit: 'year', seconds: 31_536_000, limit: Number.POSITIVE_INFINITY },
];

function toEpochMs(value: Date | number): number {
  return value instanceof Date ? value.getTime() : value;
}

const MAX_INTL_FORMATTER_CACHE_SIZE = 256;

const numberFormatCache = new Map<string, Intl.NumberFormat>();
const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();
const relativeTimeFormatCache = new Map<string, Intl.RelativeTimeFormat>();
const listFormatCache = new Map<string, Intl.ListFormat>();

function canonicalFormatterKey(locale: string, options?: object): string {
  if (!options) return locale;
  const entries = Object.entries(options)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return locale;
  let key = locale;
  for (const [prop, value] of entries) {
    const serialized = typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
    key += `\0${prop}=${serialized}`;
  }
  return key;
}

function getCachedIntlFormatter<T>(cache: Map<string, T>, key: string, create: () => T): T {
  const existing = cache.get(key);
  if (existing !== undefined) {
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  const created = create();
  if (cache.size >= MAX_INTL_FORMATTER_CACHE_SIZE) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, created);
  return created;
}

function getNumberFormat(locale: string, options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = canonicalFormatterKey(locale, options);
  return getCachedIntlFormatter(numberFormatCache, key, () => new Intl.NumberFormat(locale, options));
}

function getDateTimeFormat(locale: string, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = canonicalFormatterKey(locale, options);
  return getCachedIntlFormatter(dateTimeFormatCache, key, () => new Intl.DateTimeFormat(locale, options));
}

function getRelativeTimeFormat(locale: string, options?: Intl.RelativeTimeFormatOptions): Intl.RelativeTimeFormat {
  const key = canonicalFormatterKey(locale, options);
  return getCachedIntlFormatter(relativeTimeFormatCache, key, () => new Intl.RelativeTimeFormat(locale, options));
}

function getListFormat(locale: string, options?: Intl.ListFormatOptions): Intl.ListFormat {
  const key = canonicalFormatterKey(locale, options);
  return getCachedIntlFormatter(listFormatCache, key, () => new Intl.ListFormat(locale, options));
}

export interface CreateFormatterOptions {
  locale: string;
  timeZone?: string;
  now?: Date;
}

export function createFormatter({ locale, timeZone, now: defaultNow }: CreateFormatterOptions): Formatter {
  return {
    number(value, options) {
      return getNumberFormat(locale, options).format(value);
    },
    dateTime(value, options) {
      const mergedOptions: Intl.DateTimeFormatOptions | undefined =
        timeZone !== undefined && options?.timeZone === undefined
          ? { timeZone, ...options }
          : options;
      return getDateTimeFormat(locale, mergedOptions).format(value);
    },
    relativeTime(date, options?: RelativeTimeFormatOptions) {
      const { now: optionNow, unit: requestedUnit, ...intlOptions } = options ?? {};
      const referenceMs = optionNow !== undefined ? toEpochMs(optionNow) : toEpochMs(defaultNow ?? new Date());
      const diffSeconds = (toEpochMs(date) - referenceMs) / 1000;

      let unit: Intl.RelativeTimeFormatUnit;
      let unitSeconds: number;
      if (requestedUnit) {
        unit = requestedUnit;
        unitSeconds = RELATIVE_UNIT_SECONDS[requestedUnit];
      } else {
        const absSeconds = Math.abs(diffSeconds);
        const picked =
          AUTO_RELATIVE_THRESHOLDS.find((entry) => absSeconds < entry.limit) ??
          AUTO_RELATIVE_THRESHOLDS[AUTO_RELATIVE_THRESHOLDS.length - 1];
        unit = picked.unit;
        unitSeconds = picked.seconds;
      }

      const rounded = Math.round(diffSeconds / unitSeconds);
      return getRelativeTimeFormat(locale, intlOptions).format(rounded, unit);
    },
    list(value, options) {
      return getListFormat(locale, options).format(value);
    },
  };
}
