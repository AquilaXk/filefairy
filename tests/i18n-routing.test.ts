import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { tryToParsePath } from 'next/dist/lib/try-to-parse-path';
import { getAccessFallbackHTTPStatus, isHTTPAccessFallbackError } from 'next/dist/client/components/http-access-fallback/http-access-fallback';
import ConverterPage, { generateMetadata } from '../src/app/[locale]/[slug]/page';
import { config, middleware } from '../src/middleware';
import { localeAlternates } from '../src/i18n/metadata';
import { routing } from '../src/i18n/routing';
import { canonicalFormat, isSameFormat } from '../src/lib/format-aliases';
import { FORMAT_REGISTRY } from '../src/lib/registry';
import { parseConverterSlug } from '../src/lib/slug-parser';
import { parsedSlug } from './helpers/intl';

/**
 * Locale routing as a visitor meets it: English at the unprefixed paths, Korean under /ko, the visitor's language
 * negotiated on the root only, and API routes untouched. The middleware runs on real requests; the matcher is compiled
 * with the function Next.js compiles it with.
 */

const ORIGIN = 'http://localhost:3000';

vi.mock('#intl/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#intl/server')>()),
  setRequestLocale: () => undefined,
  // The metadata reads its titles from the messages of the locale, as the page's translator would.
  getTranslations: async ({ locale, namespace }: { locale: import('../src/i18n/routing').AppLocale; namespace: 'slugPages' | 'meta.converter' }) =>
    (await import('./helpers/intl')).testTranslator(locale, namespace),
}));

function request(pathname: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`${ORIGIN}${pathname}`, { headers });
}

async function answer(pathname: string, headers: Record<string, string> = {}) {
  const res = await middleware(request(pathname, headers));
  return {
    status: res.status,
    location: res.headers.get('location'),
    rewrite: res.headers.get('x-middleware-rewrite'),
    requestLocale: res.headers.get('x-middleware-request-x-next-intl-locale'),
    setCookie: res.headers.get('set-cookie'),
    link: res.headers.get('link'),
    vary: res.headers.get('vary'),
    cacheControl: res.headers.get('cache-control'),
  };
}

const KOREAN_BROWSER = { 'accept-language': 'ko-KR,ko;q=0.9,en;q=0.5' };

const matchers = config.matcher.map((source) => new RegExp(tryToParsePath(source).regexStr!));
const matched = (pathname: string) => matchers.some((matcher) => matcher.test(pathname));

/** Every file under public/, as the path a browser asks for. */
function publicPaths(): string[] {
  const root = path.resolve(__dirname, '..', 'public');
  return fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `/${path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')}`);
}

/** Converter slugs whose format id holds a dot (`tar.gz`), in both directions. */
const DOTTED_SLUGS = Object.values(FORMAT_REGISTRY)
  .filter((format) => format.id.includes('.'))
  .flatMap((format) => [`/zip-to-${format.id}`, `/${format.id}-to-zip`]);

describe('locale routing of pages', () => {
  it('serves English at the unprefixed paths, the home page included', async () => {
    expect((await answer('/')).rewrite).toBe(`${ORIGIN}/en`);
    expect((await answer('/png-to-jpg')).rewrite).toBe(`${ORIGIN}/en/png-to-jpg`);
    expect((await answer('/api-docs')).rewrite).toBe(`${ORIGIN}/en/api-docs`);
  });

  it('serves Korean, Spanish, German, and French under their prefixes', async () => {
    for (const locale of ['ko', 'es', 'de', 'fr'] as const) {
      const home = await answer(`/${locale}`);
      expect(home.rewrite ?? null, locale).toBeNull();
      expect(home.status, locale).toBe(200);
      expect((await answer(`/${locale}/png-to-jpg`)).status, locale).toBe(200);
    }
  });

  it('sends a superfluous /en prefix to the unprefixed URL', async () => {
    expect(await answer('/en/api-docs')).toMatchObject({ status: 307, location: `${ORIGIN}/api-docs` });
    expect(await answer('/en')).toMatchObject({ status: 307, location: `${ORIGIN}/`, vary: 'Accept-Language, Cookie', cacheControl: 'private, no-store', setCookie: null });
    expect(await answer('/en', { cookie: 'NEXT_LOCALE=en' })).toMatchObject({ status: 307, location: `${ORIGIN}/`, setCookie: null });
  });

  it('serves /en directly without bouncing back to /ko when Accept-Language or NEXT_LOCALE prefers Korean', async () => {
    for (const headers of [KOREAN_BROWSER, { cookie: 'NEXT_LOCALE=ko' }, { ...KOREAN_BROWSER, cookie: 'NEXT_LOCALE=ko' }] as Array<Record<string, string>>) {
      const direct = await answer('/en', headers);
      expect(direct, JSON.stringify(headers)).toMatchObject({
        status: 200,
        location: null,
        rewrite: null,
        requestLocale: 'en',
        setCookie: null,
        vary: 'Accept-Language, Cookie',
        cacheControl: 'private, no-store',
      });

      const upper = await answer('/EN?ref=direct', headers);
      expect(upper, JSON.stringify(headers)).toMatchObject({
        status: 307,
        location: `${ORIGIN}/en?ref=direct`,
        setCookie: null,
        vary: 'Accept-Language, Cookie',
        cacheControl: 'private, no-store',
      });

      const trailing = await answer('/en/', headers);
      expect(trailing, JSON.stringify(headers)).toMatchObject({
        status: 307,
        location: `${ORIGIN}/en`,
        setCookie: null,
      });

      // Subpaths under /en still strip to the unprefixed English URL because only `/` negotiates locale.
      const subpath = await answer('/en/api-docs', headers);
      expect(subpath, JSON.stringify(headers)).toMatchObject({ status: 307, location: `${ORIGIN}/api-docs` });
    }

    // Adversarial protocol-relative paths under /en with Korean Accept-Language still redirect safely to same origin.
    for (const evil of ['/en//evil.com/phish', '/en/\\evil.com/phish']) {
      const res = await answer(evil, KOREAN_BROWSER);
      expect(res.status, evil).toBe(307);
      expect(new URL(res.location!).origin, evil).toBe(ORIGIN);
    }
  });

  it('routes converter slugs whose format holds a dot in every language, however they are cased', async () => {
    expect(DOTTED_SLUGS).toContain('/zip-to-tar.gz');
    for (const slug of DOTTED_SLUGS.flatMap((slug) => [slug, slug.toUpperCase()])) {
      expect(matched(slug), slug).toBe(true);
      expect(matched(`/ko${slug}`), `/ko${slug}`).toBe(true);
    }
    for (const slug of ['/zip-to-TAR.GZ', '/TAR.GZ-to-zip', '/ko/Zip-To-Tar.GZ', '/ko/Tar.Xz-to-zip']) expect(matched(slug), slug).toBe(true);
    expect((await answer('/zip-to-tar.gz')).rewrite).toBe(`${ORIGIN}/en/zip-to-tar.gz`);
    expect((await answer('/tar.gz-to-zip')).rewrite).toBe(`${ORIGIN}/en/tar.gz-to-zip`);
    expect((await answer('/ko/zip-to-tar.gz')).status).toBe(200);
    expect(await answer('/en/zip-to-tar.gz')).toMatchObject({ status: 307, location: `${ORIGIN}/zip-to-tar.gz` });
  });

  it('hands the page the path as it came when it holds a space, a tab or a line break, which URL parsing would drop from the decoded path', async () => {
    expect((await answer('/pdf-to-jpg%20')).rewrite).toBe(`${ORIGIN}/en/pdf-to-jpg%20`);
    expect((await answer('/%09pdf-to-jpg')).rewrite).toBe(`${ORIGIN}/en/%09pdf-to-jpg`);
    expect((await answer('/pdf-to-jpg%0A')).rewrite).toBe(`${ORIGIN}/en/pdf-to-jpg%0A`);
    expect((await answer('/pdf%0D-to-jpg')).rewrite).toBe(`${ORIGIN}/en/pdf%0D-to-jpg`);
    expect((await answer('/ko/pdf-to-jpg%20')).rewrite).toBe(`${ORIGIN}/ko/pdf-to-jpg%20`);
    expect((await answer('/pdf-to-jpg%20?from=a')).rewrite).toBe(`${ORIGIN}/en/pdf-to-jpg%20?from=a`);
    expect((await answer('/foo%20bar')).rewrite).toBe(`${ORIGIN}/en/foo%20bar`);
    expect((await answer('/%ED%95%9C%EA%B8%80')).rewrite).toBe(`${ORIGIN}/en/%ED%95%9C%EA%B8%80`);
  });

  it('keeps a path with whitespace under a language prefix as it came, and sends it to no other page', async () => {
    for (const [asked, locale, page] of [
      ['/en/pdf-to-jpg%20', 'en', 'pdf-to-jpg%20'],
      ['/EN/pdf-to-jpg%20', 'en', 'pdf-to-jpg%20'],
      ['/en/%09pdf-to-jpg', 'en', '%09pdf-to-jpg'],
      ['/ko/pdf-to-jpg%20', 'ko', 'pdf-to-jpg%20'],
      ['/KO/pdf-to-jpg%20', 'ko', 'pdf-to-jpg%20'],
      ['/ko/pdf-to-jpg%0A?from=a', 'ko', 'pdf-to-jpg%0A?from=a'],
    ] as const) {
      expect(await answer(asked), asked).toMatchObject({
        status: 200,
        location: null,
        rewrite: `${ORIGIN}/${locale}/${page}`,
        requestLocale: locale,
      });
    }
  });

  it('passes a path with a malformed percent escape through without throwing, so the server answers 400 instead of 500', async () => {
    for (const malformed of ['/%E0%A4%A', '/ko/%E0%A4%A', '/en/%E0%A4%A', '/pdf-to-jpg%E0%A4%A', '/%c0%ae%c0%ae/etc', '/ko/%c0%ae']) {
      expect(matched(malformed), malformed).toBe(true);
      const res = await answer(malformed);
      expect(res, malformed).toMatchObject({ status: 200, location: null, rewrite: null });
    }
  });

  it('negotiates the language from Accept-Language on the root only', async () => {
    expect((await answer('/', { 'accept-language': 'en-US,en;q=0.9' })).rewrite).toBe(`${ORIGIN}/en`);
    expect(await answer('/', KOREAN_BROWSER)).toMatchObject({ status: 307, location: `${ORIGIN}/ko` });
    expect(await answer('/', { 'accept-language': 'es-MX,es;q=0.9,en;q=0.5' })).toMatchObject({ status: 307, location: `${ORIGIN}/es` });
    expect(await answer('/', { 'accept-language': 'de-DE,de;q=0.9,en;q=0.5' })).toMatchObject({ status: 307, location: `${ORIGIN}/de` });
    expect(await answer('/', { 'accept-language': 'fr-CA,fr;q=0.9,en;q=0.5' })).toMatchObject({ status: 307, location: `${ORIGIN}/fr` });
    const shared = await answer('/png-to-jpg', KOREAN_BROWSER);
    expect(shared.location).toBeNull();
    expect(shared.rewrite).toBe(`${ORIGIN}/en/png-to-jpg`);
  });

  it('follows a chosen language on the root, and writes no cookie on any other page', async () => {
    for (const locale of ['ko', 'es', 'de', 'fr'] as const) {
      expect(await answer('/', { cookie: `NEXT_LOCALE=${locale}` }), locale).toMatchObject({ status: 307, location: `${ORIGIN}/${locale}` });
    }
    expect((await answer('/', { ...KOREAN_BROWSER, cookie: 'NEXT_LOCALE=en' })).location).toBeNull();
    expect((await answer('/', { ...KOREAN_BROWSER, cookie: 'NEXT_LOCALE=en' })).rewrite).toBe(`${ORIGIN}/en`);
    expect((await answer('/ko/api-docs', { cookie: 'NEXT_LOCALE=en' })).setCookie).toBeNull();
    expect((await answer('/api-docs', { cookie: 'NEXT_LOCALE=ko' })).setCookie).toBeNull();
  });

  it('answers the root privately and by language and cookie, so no shared cache hands one visitor another language', async () => {
    for (const headers of [{}, KOREAN_BROWSER, { cookie: 'NEXT_LOCALE=ko' }, { cookie: 'NEXT_LOCALE=en' }] as Array<Record<string, string>>) {
      const root = await answer('/', headers);
      expect(root.vary, JSON.stringify(headers)).toBe('Accept-Language, Cookie');
      expect(root.cacheControl, JSON.stringify(headers)).toBe('private, no-store');
    }
    expect((await answer('/api-docs')).cacheControl).toBeNull();
  });

  it('writes the locale cookie only from the language selector, never while negotiating the root', async () => {
    for (const headers of [{}, KOREAN_BROWSER, { 'accept-language': 'fr-FR' }, { cookie: 'NEXT_LOCALE=ko' }] as Array<Record<string, string>>) {
      const res = await middleware(request('/', headers));
      expect(res.headers.get('set-cookie'), JSON.stringify(headers)).toBeNull();
      expect(res.headers.get('x-middleware-set-cookie'), JSON.stringify(headers)).toBeNull();
    }
  });

  it('sends no Link header, so the alternates are only the absolute ones of the page metadata', async () => {
    for (const pathname of ['/ko/png-to-jpg', '/png-to-jpg', '/ko/PNG-to-JPG', '/', '/ko']) {
      expect((await answer(pathname)).link, pathname).toBeNull();
    }
  });
});

describe('API routes are not locale routed', () => {
  it('answers an API request without a locale rewrite or redirect', async () => {
    const health = await answer('/api/health');
    expect(health.rewrite ?? null).toBeNull();
    expect(health.location).toBeNull();
    expect(health.link).toBeNull();
  });

  it('keeps the API body limits in front of the routes', async () => {
    const res = await middleware(
      new NextRequest(`${ORIGIN}/api/convert`, { method: 'POST', headers: { 'content-length': 'not-a-number' } })
    );
    expect(res.status).toBe(400);
  });

  it('answers 404 for an API path under a locale prefix instead of routing it as a page', async () => {
    for (const pathname of ['/ko/api/health', '/es/api/health', '/de/api/v1/jobs', '/fr/api/health', '/en/api/v1/jobs', '/ko/api']) {
      expect(matched(pathname), pathname).toBe(true);
      const res = await answer(pathname);
      expect(res, pathname).toMatchObject({ status: 404, location: null, link: null });
      expect(res.rewrite ?? null, pathname).toBeNull();
    }
    expect((await answer('/ko/api-docs')).status).toBe(200);
    expect((await answer('/es/api-docs')).status).toBe(200);
  });

  it('matches API paths and page paths, never framework files or static assets', () => {
    for (const pathname of ['/', '/ko', '/png-to-jpg', '/ko/png-to-jpg', '/api-docs', '/ko/api-docs', '/api/health', '/api/v1/jobs']) {
      expect(matched(pathname), pathname).toBe(true);
    }
    const assets = ['/_next/static/chunks/main.js', '/_vercel/insights', '/favicon.ico', '/icon.svg', '/apple-icon.png', '/manifest.webmanifest', '/robots.txt', '/sitemap.xml', '/sitemap/0.xml'];
    for (const pathname of [...assets, ...publicPaths()]) {
      expect(matched(pathname), pathname).toBe(false);
    }
  });

  it('routes non-asset dotted paths and bare /api through the locale middleware so they answer 404 without a NoFallbackError', async () => {
    const probes = [
      '/foo.html', '/wp-login.php', '/.env', '/.git/config', '/xmlrpc.php', '/backup.zip', '/backup.tar.gz',
      '/index.html', '/a.JS', '/robots.TXT', '/zip-to-tar.gzip', '/zip-to-tar.gz.php', '/zip-to-x.tar.gz', '/ZIP-to-TAR.GZIP', '/api',
    ];
    for (const pathname of probes) {
      expect(matched(pathname), pathname).toBe(true);
      expect((await answer(pathname)).rewrite, pathname).toBe(`${ORIGIN}/en${pathname}`);
    }
    for (const pathname of ['/ko/robots.txt', '/ko/wp-login.php', '/ko/backup.zip', '/ko/.env', '/ko/zip-to-TAR.GZ.PHP']) {
      expect(matched(pathname), pathname).toBe(true);
      expect((await answer(pathname)).status, pathname).toBe(200);
    }
  });
});

describe('page metadata names every language', () => {
  it('gives each locale its canonical URL and every locale as an alternate, English as x-default', () => {
    expect(routing.locales).toEqual(['en', 'ko', 'es', 'de', 'fr']);
    expect(localeAlternates('ko', '/png-to-jpg')).toEqual({
      canonical: '/ko/png-to-jpg',
      languages: {
        en: '/png-to-jpg',
        ko: '/ko/png-to-jpg',
        es: '/es/png-to-jpg',
        de: '/de/png-to-jpg',
        fr: '/fr/png-to-jpg',
        'x-default': '/png-to-jpg',
      },
    });
    expect(localeAlternates('es', '/')).toEqual({
      canonical: '/es',
      languages: { en: '/', ko: '/ko', es: '/es', de: '/de', fr: '/fr', 'x-default': '/' },
    });
    expect(localeAlternates('en', '/')).toEqual({
      canonical: '/',
      languages: { en: '/', ko: '/ko', es: '/es', de: '/de', fr: '/fr', 'x-default': '/' },
    });
  });
});

describe('converter slug pages name one canonical URL', () => {
  it('names the lowercased slug as the canonical path', () => {
    for (const [slug, canonical] of [['PNG-to-JPG', '/png-to-jpg'], ['Zip-To-Tar.GZ', '/zip-to-tar.gz'], ['png-to-jpg', '/png-to-jpg']]) {
      expect(parsedSlug(slug).canonicalPath).toBe(canonical);
    }
  });

  it.each([
    ['en', 'jpeg-to-jpg', '/jpeg-converter', '/ko/jpeg-converter'],
    ['ko', 'jpeg-to-jpg', '/ko/jpeg-converter', '/jpeg-converter'],
    ['en', 'pdf-to-pdf', '/pdf-converter', '/ko/pdf-converter'],
    ['ko', 'pdf-to-pdf', '/ko/pdf-converter', '/pdf-converter'],
    ['en', 'Jfif-To-JPG', '/jfif-converter', '/ko/jfif-converter'],
    ['ko', 'png-to-jpg', '/ko/png-to-jpg', '/png-to-jpg'],
    ['en', 'Video-Converter', '/video-converter', '/ko/video-converter'],
    ['en', 'pdf-ocr', '/pdf-ocr', '/ko/pdf-ocr'],
    ['en', 'compress-png', '/compress-png', '/ko/compress-png'],
    ['ko', 'compress-jpg', '/ko/compress-jpg', '/compress-jpg'],
    ['en', 'split-pdf', '/split-pdf', '/ko/split-pdf'],
    ['ko', 'create-zip-archive', '/ko/create-zip-archive', '/create-zip-archive'],
  ])('names the page of the parsed format as the canonical of %s %s, and every locale as an alternate', async (locale, slug, canonical, other) => {
    const { alternates } = await generateMetadata({ params: Promise.resolve({ locale, slug }) });
    const [english, korean] = locale === 'en' ? [canonical, other] : [other, canonical];
    const basePath = english;
    expect(alternates).toEqual({
      canonical,
      languages: {
        en: english,
        ko: korean,
        es: `/es${basePath}`,
        de: `/de${basePath}`,
        fr: `/fr${basePath}`,
        'x-default': english,
      },
    });
  });

  // The slugs the parser reads as the page of their source: every conversion the registry lists between two names of one
  // format (`jpeg-to-jpg`, `tar.bz-to-tar.bz2`) and every format converted to itself. Each starts with the word whose page it is.
  const ids = Object.keys(FORMAT_REGISTRY);
  const sameFormatSlugs = ids.flatMap((source) =>
    FORMAT_REGISTRY[source].targetFormats.filter((target) => isSameFormat(source, target)).map((target) => `${source}-to-${target}`)
  );
  const namesOfOneFormat = Object.groupBy(ids, canonicalFormat);
  const listedAmongNames = Object.values(namesOfOneFormat).flatMap((names = []) =>
    names.flatMap((source) => names.filter((target) => FORMAT_REGISTRY[source].targetFormats.includes(target)).map((target) => `${source}-to-${target}`))
  );

  it('sweeps every slug read as the page of its source and finds it a copy of a page that is its own canonical', async () => {
    expect(sameFormatSlugs).toEqual(expect.arrayContaining(['tar.bz-to-tar.bz2', 'tbz-to-tar.bz2', 'jpeg-to-jpg', 'jfif-to-jpg', 'pdf-to-pdf']));
    expect(sameFormatSlugs.toSorted()).toEqual(listedAmongNames.toSorted());
    const metadataOf = (locale: string, slug: string) => generateMetadata({ params: Promise.resolve({ locale, slug }) });
    const broken: string[] = [];
    for (const slug of sameFormatSlugs) {
      const canonical = `/${slug.split('-to-')[0]}-converter`;
      const [page, canonicalPage] = [parseConverterSlug(slug), parseConverterSlug(canonical.slice(1))];
      if (page?.canonicalPath !== canonical || canonicalPage?.canonicalPath !== canonical) {
        broken.push(`${slug}: canonical ${page?.canonicalPath}`);
        continue;
      }
      for (const locale of routing.locales) {
        const [copy, page] = await Promise.all([metadataOf(locale, slug), metadataOf(locale, canonical.slice(1))]);
        if (copy.title !== page.title || JSON.stringify(copy.alternates) !== JSON.stringify(page.alternates) || copy.robots !== undefined) {
          broken.push(`${locale} ${slug}: differs from ${canonical}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it('answers 404 from the page for a dotted path that reached it under a locale, and renders a dotted format id', async () => {
    const statusOf = async (locale: string, slug: string) => {
      try {
        await ConverterPage({ params: Promise.resolve({ locale, slug }) });
        return 200;
      } catch (error) {
        if (isHTTPAccessFallbackError(error)) return getAccessFallbackHTTPStatus(error);
        throw error;
      }
    };
    for (const [locale, slug] of [['ko', 'foo-to-bar.php'], ['ko', 'x.php-converter'], ['en', 'foo-to-bar.php'], ['ko', 'backup.zip'], ['en', 'robots.txt'], ['en', 'foo.html']]) {
      expect(await statusOf(locale, slug), `/${locale}/${slug}`).toBe(404);
    }
    for (const slug of ['zip-to-tar.gz', 'Zip-To-Tar.GZ']) expect(await statusOf('ko', slug), `/ko/${slug}`).toBe(200);
  });
});
