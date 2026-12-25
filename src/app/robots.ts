import type { MetadataRoute } from 'next';
import { siteMetadataBase } from '@/i18n/metadata';
import { routing } from '@/i18n/routing';
import { PUBLIC_DEFAULT_ORIGIN } from '@/lib/public-origin';

const PRIVATE_PREFIXES = ['/dashboard/', '/account/', '/auth/'] as const;

export default function robots(): MetadataRoute.Robots {
  const origin = siteMetadataBase()?.origin ?? PUBLIC_DEFAULT_ORIGIN;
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
