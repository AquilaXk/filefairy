import type { MetadataRoute } from 'next';
import { getMessagesSync } from '#intl/server';
import { routing } from '@/i18n/routing';
import { THEME_COLORS } from '@/lib/theme';

export default function manifest(): MetadataRoute.Manifest {
  const messages = getMessagesSync(routing.defaultLocale);
  return {
    name: 'FileFairy',
    short_name: 'FileFairy',
    description: messages.meta.site.description,
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: THEME_COLORS.light,
    theme_color: THEME_COLORS.light,
    icons: [
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      { src: '/apple-icon.png', sizes: '180x180', type: 'image/png', purpose: 'any' },
    ],
  };
}
