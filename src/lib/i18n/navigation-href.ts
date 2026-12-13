import type { RoutingConfig } from './routing';

export type HrefObject = {
  readonly pathname: string;
  readonly query?: Readonly<Record<string, string | number | boolean | readonly (string | number | boolean)[] | undefined>>;
  readonly hash?: string;
};

export type Href = string | HrefObject;

const EXTERNAL_HREF = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function serializeQuery(query: HrefObject['query']): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, String(item));
    } else {
      params.set(key, String(value));
    }
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}

function normalizeHash(hash: string | undefined): string {
  if (!hash) return '';
  return hash.startsWith('#') ? hash : `#${hash}`;
}

function splitStringHref(href: string): { pathname: string; search: string; hash: string } {
  let rest = href;
  let hash = '';
  const hashIdx = rest.indexOf('#');
  if (hashIdx !== -1) {
    hash = rest.slice(hashIdx);
    rest = rest.slice(0, hashIdx);
  }
  let search = '';
  const queryIdx = rest.indexOf('?');
  if (queryIdx !== -1) {
    search = rest.slice(queryIdx);
    rest = rest.slice(0, queryIdx);
  }
  return { pathname: rest || '/', search, hash };
}

export function stripLocalePrefix(pathname: string, locales: readonly string[]): string {
  const [, first = '', ...rest] = pathname.split('/');
  if (locales.some((locale) => locale === first)) {
    return rest.length > 0 ? `/${rest.join('/')}` : '/';
  }
  return pathname;
}

export function localizeHref(routing: RoutingConfig, href: Href, locale: string): string {
  let pathname: string;
  let search: string;
  let hash: string;

  if (typeof href === 'string') {
    if (EXTERNAL_HREF.test(href) || href.startsWith('#')) return href;
    ({ pathname, search, hash } = splitStringHref(href));
  } else {
    pathname = href.pathname || '/';
    search = serializeQuery(href.query);
    hash = normalizeHash(href.hash);
  }

  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  const prefixMode = routing.localePrefix ?? 'always';
  const needsPrefix =
    prefixMode === 'always' || (prefixMode === 'as-needed' && locale !== routing.defaultLocale);

  let localizedPath: string;
  if (needsPrefix) {
    localizedPath = normalizedPath === '/' ? `/${locale}` : `/${locale}${normalizedPath}`;
  } else {
    localizedPath = normalizedPath;
  }

  return `${localizedPath}${search}${hash}`;
}
