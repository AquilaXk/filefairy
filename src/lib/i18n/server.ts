import fs from 'node:fs';
import path from 'node:path';
import { cache } from 'react';
import { headers } from 'next/headers';
import { completeMessages, loadMessages } from '@/i18n/messages';
import { routing } from '@/i18n/routing';
import { INTL_LOCALE_HEADER } from './middleware';
import { createFormatter, createTranslator, hasLocale } from './translator';
import type { AllNamespaceKeys, AppLocale, Formatter, Messages, Translator } from './types';

const completedMessagesCache = new Map<AppLocale, Messages>();

function resolveMessagesFilePath(locale: AppLocale): string {
  const fromCwd = path.join(process.cwd(), 'messages', `${locale}.json`);
  if (fs.existsSync(fromCwd)) return fromCwd;
  return path.resolve(__dirname, '../../../messages', `${locale}.json`);
}

function loadMessagesSyncFromDisk(locale: AppLocale): Messages {
  const parsed = JSON.parse(fs.readFileSync(resolveMessagesFilePath(locale), 'utf8')) as object;
  const completed = completeMessages(locale, parsed) as Messages;
  completedMessagesCache.set(locale, completed);
  return completed;
}

interface RequestIntlState {
  locale: AppLocale | undefined;
  now: Date | undefined;
}

const getRequestState = cache(
  (): RequestIntlState => ({
    locale: undefined,
    now: undefined,
  })
);

export function setRequestLocale(locale: string): void {
  if (hasLocale(routing.locales, locale)) {
    getRequestState().locale = locale;
  }
}

export function getRequestLocaleSync(): AppLocale {
  return getRequestState().locale ?? routing.defaultLocale;
}

export function getRequestNowSync(): Date {
  const state = getRequestState();
  if (!state.now) {
    state.now = new Date();
  }
  return state.now;
}

export function getMessagesSync(locale: AppLocale): Messages {
  const cached = completedMessagesCache.get(locale);
  if (cached !== undefined) return cached;
  return loadMessagesSyncFromDisk(locale);
}

export async function getLocale(): Promise<AppLocale> {
  const state = getRequestState();
  if (state.locale) return state.locale;
  try {
    const reqHeaders = await headers();
    const fromHeader = reqHeaders.get(INTL_LOCALE_HEADER);
    if (hasLocale(routing.locales, fromHeader)) {
      state.locale = fromHeader;
      return fromHeader;
    }
  } catch {
    // Outside a Next.js request context (e.g., static generation without setRequestLocale).
  }
  return routing.defaultLocale;
}

export async function getMessages(options?: { locale?: string }): Promise<Messages> {
  const requested = options?.locale;
  const locale = hasLocale(routing.locales, requested) ? requested : await getLocale();
  const cached = completedMessagesCache.get(locale);
  if (cached !== undefined) return cached;
  const loaded = (await loadMessages(locale)) as Messages;
  completedMessagesCache.set(locale, loaded);
  return loaded;
}

export async function getTranslations<NestedKey extends AllNamespaceKeys | undefined = undefined>(
  namespaceOrOptions?: NestedKey | { locale?: string; namespace?: NestedKey }
): Promise<Translator<NestedKey>> {
  let requestedLocale: string | undefined;
  let namespace: NestedKey | undefined;
  if (typeof namespaceOrOptions === 'string') {
    namespace = namespaceOrOptions;
  } else if (namespaceOrOptions && typeof namespaceOrOptions === 'object') {
    requestedLocale = namespaceOrOptions.locale;
    namespace = namespaceOrOptions.namespace;
  }
  const locale = hasLocale(routing.locales, requestedLocale) ? requestedLocale : await getLocale();
  const messages = await getMessages({ locale });
  return createTranslator({ locale, messages, namespace });
}

export async function getFormatter(options?: { locale?: string; timeZone?: string }): Promise<Formatter> {
  const requested = options?.locale;
  const locale = hasLocale(routing.locales, requested) ? requested : await getLocale();
  const timeZone = options?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  return createFormatter({ locale, timeZone, now: getRequestNowSync() });
}
