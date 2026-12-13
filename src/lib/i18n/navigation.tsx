import { createElement } from 'react';
import { redirect as nextRedirect, type RedirectType } from 'next/navigation';
import { ClientLocalizedLink, useLocalizedPathname, useLocalizedRouter, type LocalizedLinkProps } from './navigation-client';
import { localizeHref, type Href } from './navigation-href';
import type { RoutingConfig } from './routing';

export type { Href, HrefObject } from './navigation-href';
export type { LocalizedLinkProps } from './navigation-client';

export function createNavigation<const Locales extends readonly string[]>(routing: RoutingConfig<Locales>) {
  type Locale = Locales[number];

  function Link(props: LocalizedLinkProps) {
    return createElement(ClientLocalizedLink, { ...props, routing });
  }

  function getPathname(args: { href: Href; locale: Locale }): string {
    return localizeHref(routing, args.href, args.locale);
  }

  function redirect(args: { href: Href; locale: Locale }, type?: RedirectType): never {
    return nextRedirect(localizeHref(routing, args.href, args.locale), type);
  }

  function usePathname(): string {
    return useLocalizedPathname(routing);
  }

  function useRouter() {
    return useLocalizedRouter(routing);
  }

  return {
    Link,
    getPathname,
    redirect,
    usePathname,
    useRouter,
  };
}
