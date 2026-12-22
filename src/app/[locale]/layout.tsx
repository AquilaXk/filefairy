import type { Metadata } from 'next';
import localFont from 'next/font/local';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { hasLocale, NextIntlClientProvider } from '#intl';
import { getMessages, getTranslations, setRequestLocale } from '#intl/server';
import { clientMessages } from '@/i18n/client-messages';
import { routing } from '@/i18n/routing';
import { siteMetadataBase } from '@/i18n/metadata';
import { THEME_COLOR_META } from '@/lib/theme';
import { INPUT_MODALITY_SCRIPT } from '@/lib/input-modality';
import { websiteCaptureEnabled } from '@/lib/capture/capture-enabled';
import { PAGE_NONCE_HEADER } from '@/lib/security/page-csp';
import { readViewerSessionFromCookieHeader } from '@/lib/auth/viewer-session';
import { CaptureAvailabilityProvider } from '@/components/CaptureAvailabilityProvider';
import { ViewerSessionProvider } from '@/components/ViewerSessionProvider';
import '../globals.css';

// One OFL sans for Latin and Hangul, cut from Pretendard Variable into two files by scripts/subset-web-font.py and vendored
// so a build needs no network (licence beside the files). Both carry the family name EasyConvert Sans. Latin is preloaded
// and holds the language name every page shows; Hangul is fetched only by a page that draws another syllable of the
// unicode-range below, so an English page loads Latin alone.
// Text the messages do not hold falls back to the system sans.
const latinFont = localFont({
  src: '../fonts/EasyConvertSans-latin.woff2',
  weight: '400 700',
  display: 'swap',
  variable: '--font-ui',
  adjustFontFallback: 'Arial',
});

const hangulFont = localFont({
  src: '../fonts/EasyConvertSans-hangul.woff2',
  weight: '400 700',
  display: 'swap',
  variable: '--font-ui-hangul',
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: 'unicode-range', value: 'U+1100-11FF, U+3130-318F, U+AC00-D7A3' }],
});

interface LocaleLayoutProps {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}

export const dynamicParams = false;

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export async function generateMetadata({ params }: Omit<LocaleLayoutProps, 'children'>): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) return {};
  const t = await getTranslations({ locale, namespace: 'meta.site' });
  return {
    metadataBase: siteMetadataBase(),
    title: t('title'),
    description: t('description'),
  };
}

export default async function LocaleLayout({ children, params }: Readonly<LocaleLayoutProps>) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);
  const requestHeaders = await headers();
  const [t, messages, viewerSession] = await Promise.all([
    getTranslations('layout'),
    getMessages(),
    readViewerSessionFromCookieHeader(requestHeaders.get('cookie')),
  ]);
  // The nonce of the request (src/middleware.ts). Reading a request header also renders every page per request, which a nonce needs.
  // A browser hides the value of a nonce attribute once the script has run, so the scripts below say so to React's hydration check.
  const nonce = requestHeaders.get(PAGE_NONCE_HEADER) ?? undefined;

  return (
    <html lang={locale} className={`${latinFont.variable} ${hangulFont.variable}`} suppressHydrationWarning>
      <head>
        <meta name="color-scheme" content="light dark" />
        {THEME_COLOR_META.map((entry) => (
          <meta key={entry.media} name="theme-color" media={entry.media} content={entry.color} />
        ))}
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: `
              try {
                if (localStorage.theme === 'dark' || (!('theme' in localStorage) && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
                  document.documentElement.classList.add('dark');
                } else {
                  document.documentElement.classList.remove('dark');
                }
              } catch (_) {}
            `,
          }}
        />
        {/* Input modality for the focus ring, see src/lib/input-modality.ts. */}
        <script nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: INPUT_MODALITY_SCRIPT }} />
      </head>
      <body className="min-h-screen flex flex-col antialiased font-sans">
        <NextIntlClientProvider messages={clientMessages(messages, 'layout')}>
          <ViewerSessionProvider seed={viewerSession}>
            <CaptureAvailabilityProvider enabled={websiteCaptureEnabled()}>
              <a
                href="#main-content"
                className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:px-4 focus:py-2.5 focus:rounded-sm focus:bg-accent focus:text-on-accent focus:text-sm focus:font-semibold"
              >
                {t('skipToContent')}
              </a>
              {children}
            </CaptureAvailabilityProvider>
          </ViewerSessionProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
