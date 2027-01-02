import type { ReactNode } from 'react';
import { NextIntlClientProvider } from '#intl';
import { getLocale, getMessages, getTranslations } from '#intl/server';
import { localizeSlugCopy } from '@/components/converter/slug-copy';
import type { ParsedSlug } from '@/lib/slug-parser';
import { clientMessages, type ClientMessagesPage } from './client-messages';
import { webApplicationJsonLd } from './metadata';
import type { AppLocale } from './routing';
import ViewerTimeZone from './ViewerTimeZone';

export type PageWebAppJsonLd =
  | { kind: 'home'; locale: AppLocale }
  | { kind: 'converter'; locale: AppLocale; parsed: ParsedSlug };

async function buildWebAppJsonLd(spec: PageWebAppJsonLd): Promise<string> {
  if (spec.kind === 'home') {
    const t = await getTranslations({ locale: spec.locale, namespace: 'meta.home' });
    return webApplicationJsonLd({
      locale: spec.locale,
      pathname: '/',
      name: t('title'),
      description: t('description'),
    });
  }
  const [tSlug, tMeta] = await Promise.all([
    getTranslations({ locale: spec.locale, namespace: 'slugPages' }),
    getTranslations({ locale: spec.locale, namespace: 'meta.converter' }),
  ]);
  const copy = localizeSlugCopy(tSlug, spec.parsed, spec.locale);
  return webApplicationJsonLd({
    locale: spec.locale,
    pathname: spec.parsed.canonicalPath,
    name: tMeta('title', { title: copy.title }),
    description: copy.description,
  });
}

/** Hands a page's client components the messages that page reads (`PAGE_NAMESPACES`), the viewer's time zone, and optional Schema.org JSON-LD. */
export default async function PageMessages({
  page,
  formatIds,
  webAppJsonLd,
  extraJsonLd,
  children,
}: Readonly<{
  page: ClientMessagesPage;
  formatIds?: readonly string[];
  webAppJsonLd?: PageWebAppJsonLd;
  extraJsonLd?: readonly string[];
  children: ReactNode;
}>) {
  const [locale, messages, jsonLd] = await Promise.all([
    getLocale(),
    getMessages(),
    webAppJsonLd ? buildWebAppJsonLd(webAppJsonLd) : Promise.resolve(null),
  ]);
  return (
    <>
      {/* nosemgrep: typescript.react.security.audit.react-dangerouslysetinnerhtml.react-dangerouslysetinnerhtml -- server-generated Schema.org JSON-LD escaped via webApplicationJsonLd */}
      {jsonLd && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />}
      {extraJsonLd?.map((script, idx) => (
        // nosemgrep: typescript.react.security.audit.react-dangerouslysetinnerhtml.react-dangerouslysetinnerhtml -- server-generated Schema.org JSON-LD escaped via serializeJsonLd
        <script key={idx} type="application/ld+json" dangerouslySetInnerHTML={{ __html: script }} />
      ))}
      <NextIntlClientProvider locale={locale} messages={clientMessages(messages, page, formatIds)}>
        <ViewerTimeZone>{children}</ViewerTimeZone>
      </NextIntlClientProvider>
    </>
  );
}
