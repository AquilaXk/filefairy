import type { Metadata } from 'next';
import { readConfigVar, readExplicitConfigVar } from '@/lib/config';
import { PUBLIC_DEFAULT_ORIGIN } from '@/lib/public-origin';
import { getPathname } from './navigation';
import { routing, type AppLocale } from './routing';

const OG_ROUTE_PATH = '/api/og';
const OG_IMAGE_WIDTH = 1200;
const OG_IMAGE_HEIGHT = 630;
const OG_LOCALE: Readonly<Record<AppLocale, string>> = {
  en: 'en_US',
  ko: 'ko_KR',
  es: 'es_ES',
  de: 'de_DE',
  fr: 'fr_FR',
};

/** Root-relative URL of the localized 1200x630 OpenGraph / Twitter / KakaoTalk preview card for `pathname`. */
export function socialCardImageUrl(locale: AppLocale, pathname: string): string {
  const params = new URLSearchParams({ locale, path: pathname });
  return `${OG_ROUTE_PATH}?${params.toString()}`;
}

/**
 * The origin page metadata resolves its URLs against: the public origin the image is built with (`APP_ORIGIN`, which the
 * web image's build requires). Without one, as in tests and `next dev`, the alternate and canonical links stay root-relative.
 */
export function siteMetadataBase(): URL | undefined {
  const origin =
    readExplicitConfigVar('APP_ORIGIN') ??
    readExplicitConfigVar('NEXT_PUBLIC_APP_URL') ??
    readExplicitConfigVar('APP_URL');
  if (!origin && readConfigVar('NODE_ENV') === 'production' && readConfigVar('NEXT_PHASE') !== 'phase-production-build') {
    throw new Error('APP_ORIGIN must be configured in production runtime.');
  }
  return origin ? new URL(origin) : undefined;
}

/** Canonical URL of `pathname` in `locale`, and its hreflang alternates in every locale (English as x-default). */
export function localeAlternates(locale: AppLocale, pathname: string): Metadata['alternates'] {
  const href = (target: AppLocale) => getPathname({ locale: target, href: pathname });
  const languages: Record<string, string> = Object.fromEntries(routing.locales.map((target) => [target, href(target)]));
  languages['x-default'] = href(routing.defaultLocale);
  return { canonical: href(locale), languages };
}

/** OpenGraph and Twitter card metadata for any public localized page. */
export function socialMetadata(
  locale: AppLocale,
  pathname: string,
  title: string,
  description: string
): Pick<Metadata, 'openGraph' | 'twitter'> {
  const url = getPathname({ locale, href: pathname });
  const imageUrl = socialCardImageUrl(locale, pathname);
  return {
    openGraph: {
      type: 'website',
      siteName: 'FileFairy',
      locale: OG_LOCALE[locale],
      url,
      title,
      description,
      images: [
        {
          url: imageUrl,
          width: OG_IMAGE_WIDTH,
          height: OG_IMAGE_HEIGHT,
          type: 'image/png',
          alt: title,
        },
      ],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: [
        {
          url: imageUrl,
          width: OG_IMAGE_WIDTH,
          height: OG_IMAGE_HEIGHT,
          alt: title,
        },
      ],
    },
  };
}

/** Escapes `<` so serialized JSON-LD is safe inside a `<script type="application/ld+json">` tag. */
export function serializeJsonLd(data: Record<string, unknown>): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

function publicOrigin(): string {
  return siteMetadataBase()?.origin ?? PUBLIC_DEFAULT_ORIGIN;
}

/** Schema.org `Organization` structured data for the FileFairy publisher identity. */
export function organizationJsonLd(): string {
  const origin = publicOrigin();
  return serializeJsonLd({
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: 'FileFairy',
    url: origin,
    logo: `${origin}/apple-icon.png`,
  });
}

/** Schema.org `WebSite` structured data for a localized FileFairy home page. */
export function webSiteJsonLd(locale: AppLocale): string {
  const origin = publicOrigin();
  return serializeJsonLd({
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: 'FileFairy',
    url: `${origin}${getPathname({ locale, href: '/' })}`,
    inLanguage: locale,
  });
}

export interface BreadcrumbItem {
  readonly name: string;
  readonly pathname: string;
}

/** Schema.org `BreadcrumbList` structured data with 1-based positions and absolute localized URLs. */
export function breadcrumbJsonLd(locale: AppLocale, items: readonly BreadcrumbItem[]): string {
  const origin = publicOrigin();
  return serializeJsonLd({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: `${origin}${getPathname({ locale, href: item.pathname })}`,
    })),
  });
}

/** Schema.org `WebApplication` structured data for the home page and converter landing pages. */
export function webApplicationJsonLd(params: {
  locale: AppLocale;
  pathname: string;
  name: string;
  description: string;
}): string {
  const origin = publicOrigin();
  const url = `${origin}${getPathname({ locale: params.locale, href: params.pathname })}`;
  return serializeJsonLd({
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: params.name,
    description: params.description,
    url,
    inLanguage: params.locale,
    applicationCategory: 'UtilitiesApplication',
    operatingSystem: 'All',
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
    },
  });
}
