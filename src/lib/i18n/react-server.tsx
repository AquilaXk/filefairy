import { createElement } from 'react';
import { routing } from '@/i18n/routing';
import { NextIntlClientProvider as ClientIntlProvider } from './client';
import { getMessagesSync, getRequestLocaleSync, getRequestNowSync } from './server';
import { createFormatter, createTranslator, hasLocale } from './translator';
import type {
  AllNamespaceKeys,
  AppLocale,
  Formatter,
  IntlProviderProps,
  Messages,
  Translator,
} from './types';

export { createFormatter, createTranslator, hasLocale };
export type {
  AllNamespaceKeys,
  AppLocale,
  Formatter,
  IntlProviderProps,
  MessageKeys,
  Messages,
  NamespaceKeys,
  NestedKeyOf,
  NestedValueOf,
  RelativeTimeFormatOptions,
  RichTagRenderer,
  RichTranslationValues,
  TranslationValue,
  TranslationValues,
  Translator,
} from './types';

export function NextIntlClientProvider({
  locale,
  messages,
  timeZone,
  now,
  children,
}: Readonly<IntlProviderProps>) {
  const resolvedLocale = hasLocale(routing.locales, locale) ? locale : getRequestLocaleSync();
  const resolvedMessages = messages !== undefined ? messages : getMessagesSync(resolvedLocale);
  const resolvedTimeZone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  return createElement(
    ClientIntlProvider,
    {
      locale: resolvedLocale,
      messages: resolvedMessages,
      timeZone: resolvedTimeZone,
      now: now ?? getRequestNowSync(),
    },
    children
  );
}

export function useLocale(): AppLocale {
  return getRequestLocaleSync();
}

export function useMessages(): Messages {
  return getMessagesSync(getRequestLocaleSync());
}

export function useTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function useNow(): Date {
  return getRequestNowSync();
}

export function useTranslations<NestedKey extends AllNamespaceKeys | undefined = undefined>(
  namespace?: NestedKey
): Translator<NestedKey> {
  const locale = getRequestLocaleSync();
  return createTranslator({ locale, messages: getMessagesSync(locale), namespace });
}

export function useFormatter(): Formatter {
  const locale = getRequestLocaleSync();
  return createFormatter({
    locale,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    now: getRequestNowSync(),
  });
}
