'use client';

import { usePathname } from 'next/navigation';
import { routing, type AppLocale } from '@/i18n/routing';
import { useReportBoundaryError } from '@/lib/client-errors/use-report-boundary-error';
import { GLOBAL_ERROR_COPY } from '@/lib/global-error-copy';
import './globals.css';

function homeHrefOf(locale: AppLocale): string {
  return locale === routing.defaultLocale ? '/' : `/${locale}`;
}

function resolveErrorLocale(pathname: string | null): AppLocale {
  const firstSegment = pathname?.split('/')[1];
  return routing.locales.find((candidate) => candidate === firstSegment) ?? routing.defaultLocale;
}

const ACTION_CLASS = 'inline-flex items-center justify-center h-8 [@media(pointer:coarse)]:h-11 px-4 rounded-xs text-sm font-medium transition-colors';

/** The error boundary of the root layout itself, which replaces it: no provider is there, so the page carries its own markup and copy, in the language of the path, with the site's stylesheet and tokens. The error is reported to this site (entry 384). */
export default function GlobalError({ error, reset }: Readonly<{ error: Error & { digest?: string }; reset: () => void }>) {
  useReportBoundaryError(error);
  const locale = resolveErrorLocale(usePathname());
  const copy = GLOBAL_ERROR_COPY[locale];

  return (
    <html lang={locale}>
      <body>
        <main className="min-h-screen flex flex-col items-center justify-center px-4 sm:px-6 py-16 text-center">
          <h1 className="max-w-2xl text-2xl sm:text-3xl text-ink break-keep break-words">{copy.title}</h1>
          <p className="mt-4 max-w-xl text-sm leading-6 text-ink-2 break-keep">{copy.description}</p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <button type="button" onClick={reset} className={`${ACTION_CLASS} bg-accent text-on-accent hover:bg-accent-hover cursor-pointer`}>
              {copy.retry}
            </button>
            <a href={homeHrefOf(locale)} className={`${ACTION_CLASS} text-ink-2 hover:text-ink hover:bg-sunken/50`}>
              {copy.home}
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
