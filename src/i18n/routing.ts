import { defineRouting } from '#intl/routing';

/** The cookie that remembers a chosen language for the root's negotiation; only the language selector writes it. */
export const LOCALE_COOKIE = { name: 'NEXT_LOCALE', sameSite: 'lax' } as const;

export const routing = defineRouting({
  locales: ['en', 'ko', 'es', 'de', 'fr'],
  defaultLocale: 'en',
  localePrefix: 'as-needed',
  localeCookie: LOCALE_COOKIE,
  // The page metadata names the alternates as absolute URLs on the public origin, so middleware Link headers stay off.
  alternateLinks: false,
});

export type AppLocale = (typeof routing.locales)[number];
