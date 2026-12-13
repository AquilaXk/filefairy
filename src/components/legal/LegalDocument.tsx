import React from 'react';
import { useFormatter, useTranslations } from '#intl';
import type { AppLocale } from '@/i18n/routing';
import { LEGAL_DOCUMENTS, type LegalDocumentId } from '@/lib/legal/documents';
import { legalPage } from '@/lib/legal/render';

/** Element styles of the rendered Markdown, which carries no classes of its own. */
const PROSE_CLASS = [
  'text-base leading-7 text-ink',
  '[&_p]:mt-4 [&_a]:text-accent-ink [&_a]:underline [&_strong]:font-semibold',
  '[&_ul]:mt-4 [&_ul]:list-disc [&_ul]:pl-6 [&_li]:mt-1.5',
  '[&_table]:mt-4 [&_table]:w-full [&_table]:text-sm [&_table]:border-collapse',
  '[&_th]:border [&_th]:border-rule [&_th]:px-3 [&_th]:py-2 [&_th]:text-left [&_th]:font-medium [&_th]:text-ink-2',
  '[&_td]:border [&_td]:border-rule [&_td]:px-3 [&_td]:py-2 [&_td]:align-top [&_td]:[overflow-wrap:anywhere]',
  '[&_code]:font-mono [&_code]:text-sm [&_code]:break-all',
].join(' ');

const SECTION_CLASS =
  '[&_h2]:scroll-mt-24 [&_h2]:mt-12 [&_h2]:text-xl sm:[&_h2]:text-2xl [&_h2]:font-semibold [&_h2]:text-ink [&_h2:first-child]:mt-0';

/** A legal page: its version date above the title, the introduction, then the list of its sections beside them. */
export function LegalDocument({ id, locale }: Readonly<{ id: LegalDocumentId; locale: AppLocale }>) {
  const t = useTranslations('legal');
  const format = useFormatter();
  const { version } = LEGAL_DOCUMENTS[id];
  const page = legalPage(id, locale);
  const effective = format.dateTime(new Date(`${version}T00:00:00Z`), { dateStyle: 'long', timeZone: 'UTC' });
  const isEnglishFallback = page.textLocale !== locale;
  const contentLang = isEnglishFallback ? page.textLocale : undefined;

  return (
    <article>
      <header>
        <p className="text-sm font-medium text-ink-3">
          <time dateTime={version}>{t('effective', { date: effective })}</time>
        </p>
        {isEnglishFallback && (
          <p className="mt-3 rounded-xs border border-rule bg-sunken/60 px-3.5 py-2.5 text-sm text-ink-2">
            {t('englishFallbackNotice')}
          </p>
        )}
        <h1 lang={contentLang} className="mt-2 text-3xl sm:text-4xl text-ink">{page.title}</h1>
        {/* nosemgrep: typescript.react.security.audit.react-dangerouslysetinnerhtml.react-dangerouslysetinnerhtml -- static repo Markdown rendered with HTML escaping in src/lib/legal/render.ts */}
        <div lang={contentLang} className={`${PROSE_CLASS} text-lg text-ink-2`} dangerouslySetInnerHTML={{ __html: page.introHtml }} />
      </header>

      <div className="mt-8 pt-8 border-t border-rule grid grid-cols-1 lg:grid-cols-[13rem_minmax(0,1fr)] gap-8 lg:gap-12">
        <nav aria-label={t('contents')} className="lg:sticky lg:top-24 lg:self-start">
          <ol lang={contentLang} className="text-sm font-medium">
            {page.sections.map((section) => (
              <li key={section.id}>
                <a href={`#${section.id}`} className="block py-1 text-ink-3 hover:text-ink">
                  {section.title}
                </a>
              </li>
            ))}
          </ol>
        </nav>
        {/* nosemgrep: typescript.react.security.audit.react-dangerouslysetinnerhtml.react-dangerouslysetinnerhtml -- static repo Markdown rendered with HTML escaping in src/lib/legal/render.ts */}
        <div lang={contentLang} className={`${PROSE_CLASS} ${SECTION_CLASS} min-w-0`} dangerouslySetInnerHTML={{ __html: page.bodyHtml }} />
      </div>
    </article>
  );
}
