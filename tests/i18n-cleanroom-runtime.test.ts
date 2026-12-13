import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import {
  extractIcuArgumentNames,
  formatIcuToRich,
  formatIcuToString,
  parseIcuMessage,
} from '../src/lib/i18n/icu';
import createIntlMiddleware, { INTL_LOCALE_HEADER } from '../src/lib/i18n/middleware';
import { localizeHref, stripLocalePrefix } from '../src/lib/i18n/navigation-href';
import { defineRouting } from '../src/lib/i18n/routing';
import { createFormatter, createTranslator, hasLocale } from '../src/lib/i18n/translator';

describe('clean-room ICU parser and formatter', () => {
  it('formats simple arguments, locale numbers, plurals with exact and offset matches, and select branches', () => {
    expect(formatIcuToString(parseIcuMessage('Hello, {name}!'), 'en', { name: 'Ada' })).toBe('Hello, Ada!');
    expect(formatIcuToString(parseIcuMessage('{count, number} items'), 'en', { count: 12345 })).toBe('12,345 items');
    expect(formatIcuToString(parseIcuMessage('{count, number}개'), 'ko', { count: 12345 })).toBe('12,345개');

    const pluralAst = parseIcuMessage(
      '{count, plural, =0 {No files} one {# file} other {# files}}'
    );
    expect(formatIcuToString(pluralAst, 'en', { count: 0 })).toBe('No files');
    expect(formatIcuToString(pluralAst, 'en', { count: 1 })).toBe('1 file');
    expect(formatIcuToString(pluralAst, 'en', { count: 1500 })).toBe('1,500 files');

    const offsetAst = parseIcuMessage(
      '{count, plural, offset:1 =0 {Nobody} =1 {Just you} one {You and # other} other {You and # others}}'
    );
    expect(formatIcuToString(offsetAst, 'en', { count: 1 })).toBe('Just you');
    expect(formatIcuToString(offsetAst, 'en', { count: 2 })).toBe('You and 1 other');
    expect(formatIcuToString(offsetAst, 'en', { count: 5 })).toBe('You and 4 others');

    const selectAst = parseIcuMessage('{plan, select, free {Free} paid {Paid} other {Custom}}');
    expect(formatIcuToString(selectAst, 'en', { plan: 'free' })).toBe('Free');
    expect(formatIcuToString(selectAst, 'en', { plan: 'enterprise' })).toBe('Custom');
  });

  it('handles ICU apostrophe escaping and preserves ordinary apostrophes', () => {
    expect(formatIcuToString(parseIcuMessage("Don't stop"), 'en')).toBe("Don't stop");
    expect(formatIcuToString(parseIcuMessage("It''s fine"), 'en')).toBe("It's fine");
    expect(formatIcuToString(parseIcuMessage("Use '{'braces'}' literally"), 'en')).toBe('Use {braces} literally');
    expect(formatIcuToString(parseIcuMessage("<code>'<'dialog></code>"), 'en')).toBe('<code><dialog></code>');
    expect(
      formatIcuToString(
        parseIcuMessage("{n, plural, one {Item '#'#} other {Items '#'#}}"),
        'en',
        { n: 3 }
      )
    ).toBe('Items #3');
  });

  it('renders nested and sibling rich tags with React elements', () => {
    const ast = parseIcuMessage("Open <code>'<'dialog></code> or <link>read <strong>{topic}</strong></link>.");
    const rendered = formatIcuToRich(ast, 'en', {
      topic: 'docs',
      code: (chunks) => createElement('code', null, chunks),
      link: (chunks) => createElement('a', { href: '/docs' }, chunks),
      strong: (chunks) => createElement('strong', null, chunks),
    });
    expect(renderToStaticMarkup(createElement('p', null, rendered))).toBe(
      '<p>Open <code>&lt;dialog&gt;</code> or <a href="/docs">read <strong>docs</strong></a>.</p>'
    );
  });

  it('extracts sorted argument and tag names and rejects malformed or oversized ICU templates', () => {
    expect(
      extractIcuArgumentNames('Use <code>{origin}</code> with {n, plural, one {# credit} other {# {unit}}}')
    ).toEqual(['code', 'n', 'origin', 'unit']);

    expect(() => parseIcuMessage('Unclosed {name')).toThrow(SyntaxError);
    expect(() => parseIcuMessage('Stray } brace')).toThrow(SyntaxError);
    expect(() => parseIcuMessage('Unclosed <code>tag')).toThrow(SyntaxError);
    expect(() => parseIcuMessage('Mismatched <a>text</b>')).toThrow(SyntaxError);
    expect(() => parseIcuMessage('{n, plural, one {#}}')).toThrow(SyntaxError);
    expect(() => parseIcuMessage('{x, select, a {A}}')).toThrow(SyntaxError);
    expect(() => parseIcuMessage('{x, bogus, a}')).toThrow(SyntaxError);

    let deep = 'leaf';
    for (let i = 0; i < 20; i++) deep = `{x, select, other {${deep}}}`;
    expect(() => parseIcuMessage(deep)).toThrow(RangeError);

    expect(() => parseIcuMessage('a'.repeat(65_537))).toThrow(RangeError);
  });
});

describe('clean-room translator and formatter', () => {
  it('blocks prototype property lookups and falls back to namespaced keys on missing entries', () => {
    const t = createTranslator({
      locale: 'en',
      messages: { greet: { hello: 'Hi {name}' } },
      namespace: 'greet' as never,
    });
    expect(t('hello' as never, { name: 'World' })).toBe('Hi World');
    expect(t.has('hello')).toBe(true);
    expect(t.has('constructor')).toBe(false);
    expect(t.has('__proto__')).toBe(false);
    expect(t.has('toString')).toBe(false);
    expect(t('toString' as never)).toBe('greet.toString');
    expect(hasLocale(['en', 'ko'] as const, 'ko')).toBe(true);
    expect(hasLocale(['en', 'ko'] as const, 'fr')).toBe(false);
    expect(hasLocale(['en', 'ko'] as const, 42)).toBe(false);
  });

  it('formats numbers, dates with default and overridden time zones, relative times, and lists', () => {
    const fmt = createFormatter({ locale: 'en', timeZone: 'UTC', now: new Date('2026-11-01T00:00:00Z') });
    expect(fmt.number(1234.5, { maximumFractionDigits: 1 })).toBe('1,234.5');
    expect(fmt.dateTime(new Date('2026-11-01T00:30:00Z'), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })).toBe('00:30');
    expect(
      fmt.dateTime(new Date('2026-11-01T00:30:00Z'), {
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZone: 'Asia/Seoul',
      })
    ).toBe('09:30');
    expect(fmt.relativeTime(3_600_000, { now: 0, unit: 'hour' })).toBe('in 1 hour');
    expect(fmt.relativeTime(new Date('2026-11-01T02:00:00Z'))).toBe('in 2 hours');
    expect(fmt.list(['PNG', 'JPG', 'WebP'], { style: 'short', type: 'conjunction' })).toBe('PNG, JPG, & WebP');
  });
});

describe('clean-room routing middleware and href localization', () => {
  const routing = defineRouting({
    locales: ['en', 'ko'],
    defaultLocale: 'en',
    localePrefix: 'as-needed',
    localeCookie: { name: 'NEXT_LOCALE', sameSite: 'lax' },
    alternateLinks: false,
  });

  it('negotiates Accept-Language by q-value, ignores q=0, and canonicalizes cased locale prefixes', () => {
    const handle = createIntlMiddleware(routing);

    const preferKo = handle(new NextRequest('http://localhost:3000/', { headers: { 'accept-language': 'fr;q=0.9, en;q=0.5, ko-KR;q=0.8' } }));
    expect(preferKo.status).toBe(307);
    expect(preferKo.headers.get('location')).toBe('http://localhost:3000/ko');

    const zeroKo = handle(new NextRequest('http://localhost:3000/', { headers: { 'accept-language': 'ko;q=0, en;q=0.5' } }));
    expect(zeroKo.headers.get('location')).toBeNull();
    expect(zeroKo.headers.get('x-middleware-rewrite')).toBe('http://localhost:3000/en');
    expect(zeroKo.headers.get(`x-middleware-request-${INTL_LOCALE_HEADER.toLowerCase()}`)).toBe('en');

    const upperKo = handle(new NextRequest('http://localhost:3000/KO/pricing?plan=pro'));
    expect(upperKo.status).toBe(307);
    expect(upperKo.headers.get('location')).toBe('http://localhost:3000/ko/pricing?plan=pro');

    const bareEn = handle(new NextRequest('http://localhost:3000/en'));
    expect(bareEn.status).toBe(307);
    expect(bareEn.headers.get('location')).toBe('http://localhost:3000/');

    const directEnForKoBrowser = handle(
      new NextRequest('http://localhost:3000/en', { headers: { 'accept-language': 'ko-KR,ko;q=0.9' } })
    );
    expect(directEnForKoBrowser.status).toBe(200);
    expect(directEnForKoBrowser.headers.get('location')).toBeNull();
    expect(directEnForKoBrowser.headers.get(`x-middleware-request-${INTL_LOCALE_HEADER.toLowerCase()}`)).toBe('en');

    const directEnForKoCookie = handle(
      new NextRequest('http://localhost:3000/en', { headers: { cookie: 'NEXT_LOCALE=ko' } })
    );
    expect(directEnForKoCookie.status).toBe(200);
    expect(directEnForKoCookie.headers.get('location')).toBeNull();
    expect(directEnForKoCookie.headers.get(`x-middleware-request-${INTL_LOCALE_HEADER.toLowerCase()}`)).toBe('en');

    const upperEnForKo = handle(
      new NextRequest('http://localhost:3000/EN/?tab=audio', { headers: { 'accept-language': 'ko' } })
    );
    expect(upperEnForKo.status).toBe(307);
    expect(upperEnForKo.headers.get('location')).toBe('http://localhost:3000/en?tab=audio');
  });

  it('prevents open redirects on protocol-relative paths behind locale prefixes and strips untrusted locale headers on malformed escapes', () => {
    const handle = createIntlMiddleware(routing);

    for (const rawPath of ['/en//evil.com/phish', '/en///evil.com/phish', '/KO//evil.com/phish', '/en/\\evil.com/phish', '/KO/\\evil.com']) {
      const res = handle(new NextRequest(`https://example.com${rawPath}`));
      expect(res.status).toBe(307);
      const location = res.headers.get('location');
      expect(location).not.toBeNull();
      expect(new URL(location!).origin).toBe('https://example.com');
    }

    const malformed = handle(
      new NextRequest('https://example.com/%E0%A4%A', {
        headers: { [INTL_LOCALE_HEADER]: 'ko' },
      })
    );
    expect(malformed.headers.get(`x-middleware-request-${INTL_LOCALE_HEADER.toLowerCase()}`)).toBeNull();
  });

  it('handles null/empty plural inputs as other and respects percent/integer number styles in ICU messages', () => {
    const plural = formatIcuToString(parseIcuMessage('{n, plural, =0 {none} one {# item} other {many}}'), 'en', {
      n: null as unknown as number,
    });
    expect(plural).toBe('many');
    expect(formatIcuToString(parseIcuMessage('{n, number, percent}'), 'en', { n: 0.5 })).toBe('50%');
    expect(formatIcuToString(parseIcuMessage('{n, number, integer}'), 'en', { n: 12.8 })).toBe('13');
  });

  it('localizes and strips locale prefixes without touching partial segment matches or external URLs', () => {
    expect(localizeHref(routing, '/', 'en')).toBe('/');
    expect(localizeHref(routing, '/', 'ko')).toBe('/ko');
    expect(localizeHref(routing, { pathname: '/auth', query: { tab: 'register' }, hash: 'form' }, 'ko')).toBe(
      '/ko/auth?tab=register#form'
    );
    expect(localizeHref(routing, 'https://example.com/a', 'ko')).toBe('https://example.com/a');
    expect(localizeHref(routing, '#main-content', 'ko')).toBe('#main-content');

    expect(stripLocalePrefix('/ko', routing.locales)).toBe('/');
    expect(stripLocalePrefix('/ko/api-docs', routing.locales)).toBe('/api-docs');
    expect(stripLocalePrefix('/korean/page', routing.locales)).toBe('/korean/page');
  });

  it('collapses repeated slashes and trims trailing slashes on rewritten and redirected paths', () => {
    const handle = createIntlMiddleware(routing);
    const trailing = handle(new NextRequest('https://example.com/_assets/ocr/7.0.0//'));
    expect(trailing.headers.get('x-middleware-rewrite')).toBe('https://example.com/en/_assets/ocr/7.0.0');

    const doubled = handle(new NextRequest('https://example.com/_assets/ocr/7.0.0//worker.min.js'));
    expect(doubled.headers.get('x-middleware-rewrite')).toBe('https://example.com/en/_assets/ocr/7.0.0/worker.min.js');

    const root = handle(new NextRequest('https://example.com/'));
    expect(root.headers.get('x-middleware-rewrite')).toBe('https://example.com/en');

    const manySlashes = handle(new NextRequest(`https://example.com/pricing${'/'.repeat(20_000)}`));
    expect(manySlashes.headers.get('x-middleware-rewrite')).toBe('https://example.com/en/pricing');
  });
});
