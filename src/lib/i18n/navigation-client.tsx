'use client';

import { createElement, useMemo, type ComponentProps } from 'react';
import NextLink from 'next/link';
import { usePathname as useNextPathname, useRouter as useNextRouter } from 'next/navigation';
import { useLocale } from './client';
import { localizeHref, stripLocalePrefix, type Href } from './navigation-href';
import type { RoutingConfig } from './routing';

export type LocalizedLinkProps = Omit<ComponentProps<typeof NextLink>, 'href'> & {
  href: Href;
  locale?: string;
};

interface InternalLinkProps extends LocalizedLinkProps {
  routing: RoutingConfig;
}

export function ClientLocalizedLink({ routing, href, locale, ...rest }: InternalLinkProps) {
  const activeLocale = useLocale();
  const targetLocale = locale ?? activeLocale;
  const resolvedHref = localizeHref(routing, href, targetLocale);
  return createElement(NextLink, { ...rest, href: resolvedHref });
}

export function useLocalizedPathname(routing: RoutingConfig): string {
  const pathname = useNextPathname();
  if (!pathname) return '/';
  return stripLocalePrefix(pathname, routing.locales);
}

interface NavigateOptions {
  locale?: string;
  scroll?: boolean;
}

export function useLocalizedRouter(routing: RoutingConfig) {
  const router = useNextRouter();
  const activeLocale = useLocale();

  return useMemo(
    () => ({
      back: () => router.back(),
      forward: () => router.forward(),
      refresh: () => router.refresh(),
      push: (href: Href, options?: NavigateOptions) => {
        const { locale, ...nextOptions } = options ?? {};
        const localized = localizeHref(routing, href, locale ?? activeLocale);
        router.push(localized, nextOptions);
      },
      replace: (href: Href, options?: NavigateOptions) => {
        const { locale, ...nextOptions } = options ?? {};
        const localized = localizeHref(routing, href, locale ?? activeLocale);
        router.replace(localized, nextOptions);
      },
      prefetch: (href: Href, options?: { locale?: string }) => {
        const localized = localizeHref(routing, href, options?.locale ?? activeLocale);
        router.prefetch(localized);
      },
    }),
    [router, routing, activeLocale]
  );
}
