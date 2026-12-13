'use client';

import { createContext, createElement, useContext, useMemo, useState, type Context } from 'react';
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

interface IntlContextValue {
  readonly locale: string;
  readonly messages: Partial<Messages> | Record<string, unknown> | undefined;
  readonly timeZone: string | undefined;
  readonly now: Date | undefined;
}

const INTL_CONTEXT_SYMBOL = Symbol.for('easyconvert.i18n.context');

function getIntlContext(): Context<IntlContextValue | null> {
  const host = globalThis as Record<symbol, Context<IntlContextValue | null> | undefined>;
  let ctx = host[INTL_CONTEXT_SYMBOL];
  if (!ctx) {
    ctx = createContext<IntlContextValue | null>(null);
    host[INTL_CONTEXT_SYMBOL] = ctx;
  }
  return ctx;
}

const IntlContext = getIntlContext();

export function NextIntlClientProvider({
  locale,
  messages,
  timeZone,
  now,
  children,
}: Readonly<IntlProviderProps>) {
  const parent = useContext(IntlContext);
  const resolvedLocale = locale ?? parent?.locale ?? 'en';
  const resolvedMessages = messages !== undefined ? messages : parent?.messages;
  const resolvedTimeZone = timeZone !== undefined ? timeZone : parent?.timeZone;
  const resolvedNow = now ?? parent?.now;

  const value = useMemo<IntlContextValue>(
    () => ({
      locale: resolvedLocale,
      messages: resolvedMessages,
      timeZone: resolvedTimeZone,
      now: resolvedNow,
    }),
    [resolvedLocale, resolvedMessages, resolvedTimeZone, resolvedNow]
  );

  return createElement(IntlContext.Provider, { value }, children);
}

function useIntlContext(): IntlContextValue {
  const ctx = useContext(IntlContext);
  if (!ctx) {
    throw new Error('No i18n context found. Wrap the component tree in NextIntlClientProvider.');
  }
  return ctx;
}

export function useLocale(): AppLocale {
  return useIntlContext().locale as AppLocale;
}

export function useMessages(): Messages {
  return (useIntlContext().messages ?? {}) as Messages;
}

export function useTimeZone(): string | undefined {
  return useIntlContext().timeZone;
}

export function useNow(): Date {
  const ctxNow = useIntlContext().now;
  const [fallbackNow] = useState<Date>(() => new Date());
  return ctxNow ?? fallbackNow;
}

export function useTranslations<NestedKey extends AllNamespaceKeys | undefined = undefined>(
  namespace?: NestedKey
): Translator<NestedKey> {
  const { locale, messages } = useIntlContext();
  return useMemo(
    () => createTranslator({ locale, messages, namespace }),
    [locale, messages, namespace]
  );
}

export function useFormatter(): Formatter {
  const { locale, timeZone, now } = useIntlContext();
  return useMemo(
    () => createFormatter({ locale, timeZone, now }),
    [locale, timeZone, now]
  );
}
