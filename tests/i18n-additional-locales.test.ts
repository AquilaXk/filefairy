// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from '#intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routing, type AppLocale } from '../src/i18n/routing';
import { getPathname } from '../src/i18n/navigation';
import { localeAlternates, socialMetadata } from '../src/i18n/metadata';
import { extractIcuArgumentNames, formatIcuToString, parseIcuMessage } from '../src/lib/i18n/icu';
import { renderAuthMail } from '../src/lib/auth/auth-mail-templates';
import { GLOBAL_ERROR_COPY } from '../src/lib/global-error-copy';
import { isValidOgLocale, resolveOgCardSpec } from '../src/lib/og/resolve-card';
import { slugPageCopy, testMessages } from './helpers/intl';

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  usePathname: () => '/pdf-to-jpg',
  useSearchParams: () => new URLSearchParams('q=test'),
}));

const { default: LanguageSwitcher } = await import('../src/components/LanguageSwitcher');

const EXTRA_LOCALES = ['es', 'de', 'fr'] as const satisfies readonly AppLocale[];

function flattenMessages(tree: unknown, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof tree === 'string') {
    out.set(prefix, tree);
    return out;
  }
  for (const [key, value] of Object.entries(tree as Record<string, unknown>)) {
    for (const [childKey, text] of flattenMessages(value, prefix ? `${prefix}.${key}` : key)) {
      out.set(childKey, text);
    }
  }
  return out;
}

let root: Root | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function mountSwitcher(locale: AppLocale): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      createElement(NextIntlClientProvider, {
        locale,
        messages: testMessages(locale),
        timeZone: 'UTC',
        children: createElement(LanguageSwitcher),
      })
    );
  });
  return host;
}

describe('additional UI locales (es, de, fr)', () => {
  it('registers all five locales with English as the unprefixed default', () => {
    expect(routing.locales).toEqual(['en', 'ko', 'es', 'de', 'fr']);
    expect(routing.defaultLocale).toBe('en');
    expect(getPathname({ href: '/pdf-to-jpg', locale: 'en' })).toBe('/pdf-to-jpg');
    for (const locale of EXTRA_LOCALES) {
      expect(getPathname({ href: '/pdf-to-jpg', locale })).toBe(`/${locale}/pdf-to-jpg`);
      expect(getPathname({ href: '/', locale })).toBe(`/${locale}`);
    }
  });

  it('has zero ICU apostrophe-before-placeholder hazards and formats every placeholder and plural branch in es, de, and fr', () => {
    for (const locale of EXTRA_LOCALES) {
      const flat = flattenMessages(testMessages(locale));
      const failures: string[] = [];

      for (const [key, raw] of flat) {
        if (/(?<!')'[{}>#]/.test(raw)) {
          failures.push(`${locale}:${key} has raw apostrophe before ICU syntax: ${raw}`);
        }
        const ast = parseIcuMessage(raw);
        const args = extractIcuArgumentNames(raw);
        for (const sampleNum of [0, 1, 2, 5]) {
          const values: Record<string, number> = {};
          for (const arg of args) values[arg] = sampleNum;
          const rendered = formatIcuToString(ast, locale, values);
          if (/\{[a-zA-Z_][a-zA-Z0-9_]*\}/.test(rendered)) {
            failures.push(`${locale}:${key} left unexpanded placeholder for n=${sampleNum}: ${rendered}`);
          }
        }
      }

      expect(failures, `ICU failures in ${locale}`).toEqual([]);
    }
  });

  it('opens and dismisses the footer LanguageSwitcher popover with localized aria-label, cookie write, Escape focus return, and outside click', async () => {
    document.cookie = 'NEXT_LOCALE=; path=/; max-age=0';
    const host = await mountSwitcher('fr');
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-expanded]');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-label')).toBe('Langue : Français');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');

    const panelId = trigger?.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const panel = document.getElementById(panelId!);
    expect(panel?.hidden).toBe(true);
    expect(panel?.className).toContain('bottom-full');

    await act(async () => {
      trigger!.click();
    });
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(trigger?.className).toContain('bg-transparent');
    expect(trigger?.className).not.toContain('bg-surface');
    expect(panel?.hidden).toBe(false);
    expect(panel?.querySelector(':scope > svg[width="16"][height="9"]')).not.toBeNull();

    const links = [...panel!.querySelectorAll<HTMLAnchorElement>('a')];
    expect(links.map((link) => link.getAttribute('hreflang'))).toEqual(['en', 'ko', 'es', 'de', 'fr']);
    const activeLink = links.find((link) => link.getAttribute('hreflang') === 'fr');
    expect(activeLink?.getAttribute('aria-current')).toBe('true');
    expect(activeLink?.className).toContain('bg-rule/75');
    expect(activeLink?.className).not.toContain('dark:');
    expect(activeLink?.querySelector('svg')).toBeNull();

    const firstLink = links[0]!;
    await act(async () => {
      firstLink.focus();
      firstLink.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(panel?.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);

    await act(async () => {
      trigger!.click();
    });
    expect(panel?.hidden).toBe(false);

    await act(async () => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      document.body.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    expect(panel?.hidden).toBe(true);

    const outsideButton = document.createElement('button');
    outsideButton.type = 'button';
    outsideButton.textContent = 'Outside';
    host.append(outsideButton);

    await act(async () => {
      trigger!.click();
    });
    expect(panel?.hidden).toBe(false);

    await act(async () => {
      outsideButton.focus();
      outsideButton.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(panel?.hidden).toBe(true);

    await act(async () => {
      trigger!.click();
    });
    expect(panel?.hidden).toBe(false);
    await act(async () => {
      trigger!.focus();
      trigger!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(panel?.hidden).toBe(true);

    // Selecting the active locale link closes the popover, returns focus to trigger, and does not mutate cookie.
    await act(async () => {
      trigger!.click();
    });
    expect(panel?.hidden).toBe(false);
    const currentLink = links.find((link) => link.getAttribute('hreflang') === 'fr')!;
    await act(async () => {
      currentLink.focus();
      currentLink.addEventListener('click', (event) => event.preventDefault(), { once: true });
      currentLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(panel?.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(document.cookie).not.toContain('NEXT_LOCALE=fr');

    // Clicking the backdrop stays mounted on pointerdown and intercepts click with preventDefault before closing.
    await act(async () => {
      trigger!.click();
    });
    const backdrop = host.querySelector<HTMLDivElement>('div[aria-hidden="true"].fixed.inset-0');
    expect(backdrop).not.toBeNull();
    await act(async () => {
      backdrop!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(panel?.hidden).toBe(false);
    const backdropClick = new MouseEvent('click', { bubbles: true, cancelable: true });
    await act(async () => {
      backdrop!.dispatchEvent(backdropClick);
    });
    expect(panel?.hidden).toBe(true);
    expect(backdropClick.defaultPrevented).toBe(true);

    // Selecting a different locale writes NEXT_LOCALE and closes the popover.
    await act(async () => {
      trigger!.click();
    });
    const germanLink = links.find((link) => link.getAttribute('hreflang') === 'de')!;
    await act(async () => {
      const click = new MouseEvent('click', { bubbles: true, cancelable: true });
      germanLink.addEventListener('click', (event) => event.preventDefault(), { once: true });
      germanLink.dispatchEvent(click);
    });
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(panel?.hidden).toBe(true);
    expect(document.cookie).toContain('NEXT_LOCALE=de');
    document.cookie = 'NEXT_LOCALE=; path=/; max-age=0';
  });

  it('produces localized OpenGraph metadata, alternates, and OG preview cards for es, de, and fr', async () => {
    const expectedOgLocale: Record<(typeof EXTRA_LOCALES)[number], string> = {
      es: 'es_ES',
      de: 'de_DE',
      fr: 'fr_FR',
    };

    for (const locale of EXTRA_LOCALES) {
      expect(isValidOgLocale(locale)).toBe(true);
      const meta = socialMetadata(locale, '/', 'EasyConvert', 'Converter');
      const og = meta.openGraph as { locale?: string; url?: string; images?: Array<{ url?: string }> };
      expect(og.locale).toBe(expectedOgLocale[locale]);
      expect(og.url).toBe(`/${locale}`);
      expect(og.images?.[0]?.url).toContain(`locale=${locale}`);

      const alternates = localeAlternates(locale, '/pricing');
      expect(alternates?.canonical).toBe(`/${locale}/pricing`);
      expect(alternates?.languages).toEqual({
        en: '/pricing',
        ko: '/ko/pricing',
        es: '/es/pricing',
        de: '/de/pricing',
        fr: '/fr/pricing',
        'x-default': '/pricing',
      });

      const homeCard = await resolveOgCardSpec(locale, '/');
      expect(homeCard?.locale).toBe(locale);
      expect(homeCard?.pills).toHaveLength(4);
      expect(homeCard?.eyebrow).not.toContain('ONLINE ·');

      const pricingCard = await resolveOgCardSpec(locale, '/pricing');
      expect(pricingCard?.locale).toBe(locale);
      expect(pricingCard?.eyebrow).not.toBe('PRICING');
    }
    expect(isValidOgLocale('xx')).toBe(false);
    expect(isValidOgLocale('pt')).toBe(false);
  });

  it('renders localized auth emails, global error copy, and Intl.ListFormat conjunctions for es, de, and fr', () => {
    const link = 'https://convert.example.test/auth/verify#token=abc123';
    const enReset = renderAuthMail('reset', 'en', link);
    const enVerify = renderAuthMail('verify', 'en', link);

    for (const locale of EXTRA_LOCALES) {
      const reset = renderAuthMail('reset', locale, link);
      const verify = renderAuthMail('verify', locale, link);
      expect(reset.subject).not.toBe(enReset.subject);
      expect(reset.text).toContain(link);
      expect(verify.subject).not.toBe(enVerify.subject);
      expect(verify.text).toContain(link);

      expect(GLOBAL_ERROR_COPY[locale].title).not.toBe(GLOBAL_ERROR_COPY.en.title);
      expect(GLOBAL_ERROR_COPY[locale].retry).not.toBe(GLOBAL_ERROR_COPY.en.retry);
      expect(GLOBAL_ERROR_COPY[locale].home).not.toBe(GLOBAL_ERROR_COPY.en.home);
    }

    expect(slugPageCopy('pdf-to-jpg', 'es').description).toContain(' y ');
    expect(slugPageCopy('pdf-to-jpg', 'de').description).toContain(' und ');
    expect(slugPageCopy('pdf-to-jpg', 'fr').description).toContain(' et ');
  });
});
