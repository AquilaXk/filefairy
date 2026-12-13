import type { MetadataRoute } from 'next';
import { siteMetadataBase } from '@/i18n/metadata';
import { routing } from '@/i18n/routing';

const DEFAULT_PUBLIC_ORIGIN = 'https://convert.aquilaxk.site';
const PRIVATE_PREFIXES = ['/dashboard/', '/account/', '/auth/'] as const;

export default function robots(): MetadataRoute.Robots {
  const origin = siteMetadataBase()?.origin ?? DEFAULT_PUBLIC_ORIGIN;
  const nonDefaultLocales = routing.locales.filter((locale) => locale !== routing.defaultLocale);
  const localizedDisallows = nonDefaultLocales.flatMap((locale) =>
    PRIVATE_PREFIXES.map((prefix) => `/${locale}${prefix}`)
  );
  return {
    rules: {
      userAgent: '*',
      allow: ['/', '/api/og'],
      disallow: [
        '/api/',
        ...PRIVATE_PREFIXES,
        ...localizedDisallows,
      ],
    },
    sitemap: `${origin}/sitemap.xml`,
  };
}
