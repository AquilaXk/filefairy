import type { Messages } from '#intl';
import en from '../../messages/en.json';
import ko from '../../messages/ko.json';
import es from '../../messages/es.json';
import de from '../../messages/de.json';
import fr from '../../messages/fr.json';
import { completeMessages } from '../../src/i18n/messages';
import type { AppLocale } from '../../src/i18n/routing';

export type TestLocale = AppLocale;

const RAW_MESSAGES: Readonly<Record<TestLocale, object>> = { en, ko, es, de, fr };

/** The messages a page in `locale` reads, assembled with `completeMessages`. */
export function testMessages(locale: TestLocale): Messages {
  return completeMessages(locale, RAW_MESSAGES[locale]) as Messages;
}

/**
 * `#intl` with its hooks read from the English messages instead of a provider, for tests that call a component as a
 * plain function (outside a render, where there is no context to read). It imports nothing from `#intl` itself, so a
 * `vi.mock('#intl', ...)` factory can load it.
 */
export async function contextFreeNextIntl(importOriginal: () => Promise<typeof import('#intl')>) {
  const actual = await importOriginal();
  const messages = testMessages('en');
  return {
    ...actual,
    useLocale: () => 'en',
    useTranslations: (namespace?: string) =>
      actual.createTranslator({ locale: 'en', messages, namespace: namespace as keyof Messages }),
    useFormatter: () => actual.createFormatter({ locale: 'en', timeZone: 'UTC' }),
  };
}
