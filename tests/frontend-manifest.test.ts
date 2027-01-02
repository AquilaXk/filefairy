import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import manifest from '../src/app/manifest';
import { breadcrumbJsonLd, organizationJsonLd, webSiteJsonLd } from '../src/i18n/metadata';
import { THEME_COLOR_META, THEME_COLORS } from '../src/lib/theme';

const ROOT = path.resolve(__dirname, '..');
const globalsCss = fs.readFileSync(path.join(ROOT, 'src/app/globals.css'), 'utf8');

/** The hex value of a `--c-canvas` token in one theme block of the stylesheet. */
function canvasHex(selector: ':root' | '.dark'): string {
  const start = globalsCss.indexOf(`${selector} {`);
  const block = globalsCss.slice(start, globalsCss.indexOf('\n}', start));
  const channels = /--c-canvas:\s*(\d+) (\d+) (\d+);/.exec(block);
  if (!channels) throw new Error(`--c-canvas is missing from ${selector}`);
  return `#${channels
    .slice(1, 4)
    .map((channel) => Number(channel).toString(16).padStart(2, '0'))
    .join('')}`;
}

describe('web app manifest', () => {
  it('describes the app with the root start URL and light canvas colours', () => {
    const value = manifest();
    expect(value.name).toBe('FileFairy');
    expect(value.short_name).toBe('FileFairy');
    expect(value.description).toMatch(/^Convert .* online\./);
    expect(value.start_url).toBe('/');
    expect(value.scope).toBe('/');
    expect(value.display).toBe('standalone');
    expect(value.background_color).toBe(THEME_COLORS.light);
    expect(value.theme_color).toBe(THEME_COLORS.light);
  });

  it('links the app icons to files the metadata routes already publish', () => {
    const icons = manifest().icons ?? [];
    expect(icons).toEqual([
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      { src: '/apple-icon.png', sizes: '180x180', type: 'image/png', purpose: 'any' },
    ]);

    for (const icon of icons) {
      const file = path.join(ROOT, 'src', 'app', icon.src.slice(1));
      expect(fs.existsSync(file), icon.src).toBe(true);
      const bytes = fs.readFileSync(file);
      if (icon.type === 'image/png') {
        expect(bytes.subarray(1, 4).toString('ascii')).toBe('PNG');
        expect(`${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`).toBe(icon.sizes);
      } else {
        expect(bytes.toString('utf8')).toMatch(/^<svg\b/);
      }
    }
    for (const file of ['favicon.ico', 'icon.svg', 'apple-icon.png']) {
      expect(fs.existsSync(path.join(ROOT, 'src', 'app', file)), file).toBe(true);
    }
  });
});

describe('theme-color metadata', () => {
  it('matches the light and dark canvas tokens of the stylesheet', () => {
    expect(THEME_COLORS).toEqual({ light: canvasHex(':root'), dark: canvasHex('.dark') });
    expect(THEME_COLOR_META).toEqual([
      { media: '(prefers-color-scheme: light)', color: THEME_COLORS.light },
      { media: '(prefers-color-scheme: dark)', color: THEME_COLORS.dark },
    ]);
  });

  it('renders both media-qualified tags in the document head', () => {
    const layout = fs.readFileSync(path.join(ROOT, 'src/app/[locale]/layout.tsx'), 'utf8');
    expect(layout).toMatch(/import \{ THEME_COLOR_META \} from '@\/lib\/theme';/);
    expect(layout).toMatch(/\{THEME_COLOR_META\.map\(\(entry\) => \(/);
    expect(layout).toMatch(/name="theme-color" media=\{entry\.media\} content=\{entry\.color\}/);
  });
});

describe('Schema.org JSON-LD helpers and zero-visual page wiring', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('builds Organization and localized WebSite JSON-LD with absolute URLs', () => {
    vi.stubEnv('APP_ORIGIN', 'https://convert.aquilaxk.site');
    const orgRaw = organizationJsonLd();
    expect(JSON.parse(orgRaw)).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'FileFairy',
      url: 'https://convert.aquilaxk.site',
      logo: 'https://convert.aquilaxk.site/apple-icon.png',
    });

    const siteEn = JSON.parse(webSiteJsonLd('en'));
    expect(siteEn).toEqual({
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'FileFairy',
      url: 'https://convert.aquilaxk.site/',
      inLanguage: 'en',
    });

    const siteKo = JSON.parse(webSiteJsonLd('ko'));
    expect(siteKo).toEqual({
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'FileFairy',
      url: 'https://convert.aquilaxk.site/ko',
      inLanguage: 'ko',
    });
  });

  it('builds 1-based BreadcrumbList JSON-LD and escapes < against script-breakout XSS', () => {
    vi.stubEnv('APP_ORIGIN', 'https://convert.aquilaxk.site');
    const raw = breadcrumbJsonLd('ko', [
      { name: 'FileFairy', pathname: '/' },
      { name: 'PDF </script><img onerror=alert(1)> JPG', pathname: '/pdf-to-jpg' },
    ]);
    expect(raw).not.toContain('<');
    expect(raw).not.toContain('</script>');
    expect(raw).toContain('\\u003c/script>');
    expect(JSON.parse(raw)).toEqual({
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'FileFairy',
          item: 'https://convert.aquilaxk.site/ko',
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'PDF </script><img onerror=alert(1)> JPG',
          item: 'https://convert.aquilaxk.site/ko/pdf-to-jpg',
        },
      ],
    });
  });

  it('wires WebSite + Organization JSON-LD on HomePage and BreadcrumbList JSON-LD on Converter/Tool pages', () => {
    const homeSource = fs.readFileSync(path.join(ROOT, 'src/app/[locale]/page.tsx'), 'utf8');
    const homeScripts = [...homeSource.matchAll(/<script type="application\/ld\+json" dangerouslySetInnerHTML=\{\{ __html: (\w+) \}\} \/>/g)].map(
      (m) => m[1]
    );
    expect(homeScripts).toEqual(['orgLd', 'siteLd']);
    expect(homeSource).toMatch(/const orgLd = organizationJsonLd\(\);/);
    expect(homeSource).toMatch(/const siteLd = webSiteJsonLd\(locale\);/);

    const slugSource = fs.readFileSync(path.join(ROOT, 'src/app/[locale]/[slug]/page.tsx'), 'utf8');
    const slugScripts = [...slugSource.matchAll(/<script type="application\/ld\+json" dangerouslySetInnerHTML=\{\{ __html: (\w+) \}\} \/>/g)].map(
      (m) => m[1]
    );
    expect(slugScripts).toEqual(['breadcrumbLd']);
    expect(slugSource).toMatch(/const breadcrumbLd = breadcrumbJsonLd\(locale, \[/);
  });
});
