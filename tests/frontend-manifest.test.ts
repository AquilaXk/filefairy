import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import manifest from '../src/app/manifest';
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
