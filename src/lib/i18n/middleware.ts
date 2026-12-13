import { NextResponse, type NextRequest } from 'next/server';
import type { RoutingConfig } from './routing';

/** Request header passed from middleware to Server Components naming the active locale. */
export const INTL_LOCALE_HEADER = 'X-NEXT-INTL-LOCALE';

const HTTP_TEMPORARY_REDIRECT = 307;

function parseAcceptLanguage(headerValue: string, supported: readonly string[]): string | undefined {
  const candidates: Array<{ tag: string; q: number; index: number }> = [];
  const parts = headerValue.split(',');
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i].trim();
    if (!raw) continue;
    const [rawTag, ...params] = raw.split(';');
    const tag = rawTag.trim().toLowerCase();
    if (!tag || tag === '*') continue;
    let q = 1;
    for (const param of params) {
      const trimmed = param.trim().toLowerCase();
      if (trimmed.startsWith('q=')) {
        const parsed = Number.parseFloat(trimmed.slice(2));
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
          q = parsed;
        } else {
          q = 0;
        }
      }
    }
    if (q > 0) {
      candidates.push({ tag, q, index: i });
    }
  }

  candidates.sort((a, b) => (b.q !== a.q ? b.q - a.q : a.index - b.index));

  const supportedLower = supported.map((locale) => ({ locale, lower: locale.toLowerCase() }));
  for (const { tag } of candidates) {
    const exact = supportedLower.find((entry) => entry.lower === tag);
    if (exact) return exact.locale;
    const primary = tag.split('-')[0];
    const base = supportedLower.find((entry) => entry.lower === primary || entry.lower.split('-')[0] === primary);
    if (base) return base.locale;
  }
  return undefined;
}

function detectLocale(request: NextRequest, config: RoutingConfig): string {
  if (config.localeDetection === false) return config.defaultLocale;

  if (config.localeCookie !== false) {
    const cookieName = config.localeCookie?.name ?? 'NEXT_LOCALE';
    const cookieLocale = request.cookies.get(cookieName)?.value;
    if (cookieLocale && config.locales.includes(cookieLocale)) {
      return cookieLocale;
    }
  }

  const acceptLanguage = request.headers.get('accept-language');
  if (acceptLanguage) {
    const matched = parseAcceptLanguage(acceptLanguage, config.locales);
    if (matched) return matched;
  }

  return config.defaultLocale;
}

function withLocaleHeaders(request: NextRequest, locale: string): Headers {
  const headers = new Headers(request.headers);
  headers.set(INTL_LOCALE_HEADER, locale);
  return headers;
}

function withoutLocaleHeader(request: NextRequest): Headers {
  const headers = new Headers(request.headers);
  headers.delete(INTL_LOCALE_HEADER);
  return headers;
}

function normalizePathname(pathname: string): string {
  // Collapse consecutive slashes and treat backslashes as slashes so `/en//evil.com` or
  // `/en/\evil.com` can never parse as a protocol-relative cross-origin URL under WHATWG URL rules,
  // then trim trailing slashes on non-root paths (`trailingSlash: false`).
  const collapsed = pathname.replace(/[\\/]+/g, '/');
  const trimmed = collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function buildSameOriginUrl(request: NextRequest, pathname: string): URL {
  const base = new URL(request.url);
  const target = new URL(base.origin);
  target.pathname = normalizePathname(pathname);
  target.search = request.nextUrl.search;
  return target;
}

function isMalformedPercentEncoding(pathname: string): boolean {
  try {
    decodeURI(pathname);
    return false;
  } catch {
    return true;
  }
}

export default function createIntlMiddleware<const Locales extends readonly string[]>(
  config: RoutingConfig<Locales>
): (request: NextRequest) => NextResponse {
  const prefixMode = config.localePrefix ?? 'always';

  return function handleIntlRequest(request: NextRequest): NextResponse {
    const pathname = request.nextUrl.pathname;

    if (isMalformedPercentEncoding(pathname)) {
      return NextResponse.next({ request: { headers: withoutLocaleHeader(request) } });
    }

    const [, firstSegment = '', ...restSegments] = pathname.split('/');
    const matchedLocale = config.locales.find((locale) => locale.toLowerCase() === firstSegment.toLowerCase());

    if (matchedLocale) {
      const strippedPath = restSegments.length > 0 ? `/${restSegments.join('/')}` : '/';
      const normalizedStripped = normalizePathname(strippedPath);

      if (prefixMode === 'as-needed' && matchedLocale === config.defaultLocale) {
        // When root negotiation would redirect `/` to another locale (Accept-Language or cookie), serve the
        // explicit default-locale home directly so visitors can reach it without bouncing back through `/`.
        const wouldRedirectAway =
          normalizedStripped === '/' && detectLocale(request, config) !== config.defaultLocale;
        if (!wouldRedirectAway) {
          return NextResponse.redirect(buildSameOriginUrl(request, strippedPath), HTTP_TEMPORARY_REDIRECT);
        }
        if (pathname !== `/${matchedLocale}`) {
          return NextResponse.redirect(buildSameOriginUrl(request, `/${matchedLocale}`), HTTP_TEMPORARY_REDIRECT);
        }
        return NextResponse.next({ request: { headers: withLocaleHeaders(request, matchedLocale) } });
      }

      if (firstSegment !== matchedLocale) {
        const canonicalPath = restSegments.length > 0 ? `/${matchedLocale}/${restSegments.join('/')}` : `/${matchedLocale}`;
        return NextResponse.redirect(buildSameOriginUrl(request, canonicalPath), HTTP_TEMPORARY_REDIRECT);
      }

      return NextResponse.next({ request: { headers: withLocaleHeaders(request, matchedLocale) } });
    }

    const locale = detectLocale(request, config);
    const prefixedPath = pathname === '/' ? `/${locale}` : `/${locale}${pathname}`;

    if (prefixMode === 'always' || locale !== config.defaultLocale) {
      return NextResponse.redirect(buildSameOriginUrl(request, prefixedPath), HTTP_TEMPORARY_REDIRECT);
    }

    return NextResponse.rewrite(buildSameOriginUrl(request, prefixedPath), {
      request: { headers: withLocaleHeaders(request, locale) },
    });
  };
}
