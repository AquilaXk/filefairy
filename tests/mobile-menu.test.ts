// @vitest-environment jsdom
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from '#intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOL_GROUPS, TOOL_ROUTES } from '../src/components/site-links';
import { testMessages, type TestLocale } from './helpers/intl-messages';

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: () => undefined, replace: () => undefined, refresh: () => undefined, prefetch: () => Promise.resolve() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/',
}));

const { default: Header } = await import('../src/components/Header');

/** The mobile menu of the header, driven as a person does: opened from the menu button, then used with the keyboard. */

let root: Root | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: false }), { status: 401 })));
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function mountHeader(locale: TestLocale = 'en'): Promise<HTMLButtonElement> {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(NextIntlClientProvider, { locale, messages: testMessages(locale), timeZone: 'UTC', children: createElement(Header) }));
  });
  const button = document.querySelector<HTMLButtonElement>('button[aria-label="Open menu"], button[aria-label="메뉴 열기"]');
  if (!button) throw new Error('no menu button');
  return button;
}

async function openMenu(locale: TestLocale = 'en'): Promise<{ button: HTMLButtonElement; sheet: HTMLDialogElement }> {
  const button = await mountHeader(locale);
  button.focus();
  await act(async () => button.click());
  const sheet = document.querySelector('dialog');
  if (!sheet) throw new Error('the menu did not open');
  return { button, sheet };
}

const press = (target: Element, key: string, init: KeyboardEventInit = {}) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  });

const focusable = (sheet: HTMLElement) =>
  [...sheet.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), select, input')].filter((el) => !el.closest('[hidden]'));

describe('the mobile menu', () => {
  it('shows Log in and Sign up with the groups collapsed, not nine tools in a row', async () => {
    const { sheet } = await openMenu();
    const names = [...sheet.querySelectorAll('a')].map((link) => link.textContent);
    expect(names).toEqual(expect.arrayContaining(['Log in', 'Sign up']));
    expect(names).not.toContain('Pricing');
    for (const group of sheet.querySelectorAll('button[aria-expanded]')) expect(group.getAttribute('aria-expanded')).toBe('false');
    expect(sheet.querySelector('#mobile-menu-tools')?.hasAttribute('hidden')).toBe(true);
    expect(sheet.querySelectorAll('a[hreflang]')).toHaveLength(0);
    expect(focusable(sheet).filter((el) => el.getAttribute('href')?.endsWith('-converter'))).toEqual([]);
  });

  it.each([
    {
      locale: 'en' as const,
      toolsLabel: 'Tools',
      groupTitle: 'Website Capture',
      prefix: '',
      linkLabels: ['Save Website as PDF', 'Website PNG Screenshot', 'Website JPG Screenshot'],
    },
    {
      locale: 'ko' as const,
      toolsLabel: '도구',
      groupTitle: '웹사이트 캡처',
      prefix: '/ko',
      linkLabels: ['웹사이트 PDF 저장', '웹사이트 PNG 스크린샷', '웹사이트 JPG 스크린샷'],
    },
  ])('expands the Tools group on press in $locale locale', async ({ locale, toolsLabel, groupTitle, prefix, linkLabels }) => {
    const { sheet } = await openMenu(locale);
    const tools = [...sheet.querySelectorAll('button[aria-expanded]')].find((b) => b.textContent === toolsLabel) as HTMLButtonElement;
    expect(tools).toBeDefined();
    await act(async () => tools.click());
    expect(tools.getAttribute('aria-expanded')).toBe('true');
    const panel = sheet.querySelector('#mobile-menu-tools');
    expect(panel?.hasAttribute('hidden')).toBe(false);
    const mobileLinks = [...sheet.querySelectorAll<HTMLAnchorElement>('#mobile-menu-tools a')];
    expect(mobileLinks).toHaveLength(TOOL_ROUTES.length + 1);
    expect(mobileLinks.map((a) => a.getAttribute('href'))).toEqual(
      expect.arrayContaining([
        `${prefix}/save-website-as-pdf`,
        `${prefix}/website-png-screenshot`,
        `${prefix}/website-jpg-screenshot`,
      ])
    );
    expect(mobileLinks.map((a) => a.textContent)).toEqual(expect.arrayContaining(linkLabels));
    expect(panel?.textContent).toContain(groupTitle);
  });

  it('gives focus to the sheet itself on open, so no focus ring lands on the logo link', async () => {
    const { sheet } = await openMenu();
    expect(document.activeElement).toBe(sheet);
    expect(sheet.querySelector('a[href="/"]')).not.toBe(document.activeElement);
  });

  it('keeps Tab and Shift+Tab inside the sheet', async () => {
    const { sheet } = await openMenu();
    const items = focusable(sheet);
    const last = items[items.length - 1];
    last.focus();
    await press(last, 'Tab');
    expect(document.activeElement).toBe(items[0]);
    await press(items[0], 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it('closes on Escape and returns focus to the menu button', async () => {
    const { button, sheet } = await openMenu();
    await press(sheet, 'Escape');
    expect(document.querySelector('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('closes with the close button and returns focus to the menu button', async () => {
    const { button, sheet } = await openMenu();
    await act(async () => sheet.querySelector<HTMLButtonElement>('button[aria-label="Close menu"]')?.click());
    expect(document.querySelector('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
  });
});

describe('the logo of the mobile menu', () => {
  it('links home, as the logo of the header does', async () => {
    const { sheet } = await openMenu();
    const home = sheet.querySelector<HTMLAnchorElement>('a[aria-label="FileFairy Home"]');
    expect(home).not.toBeNull();
    expect(home!.getAttribute('href')).toBe(document.querySelector('header > div a[aria-label="FileFairy Home"]')!.getAttribute('href'));
  });
});

describe('the Tools menu of the header', () => {
  const toolsButton = () => document.querySelector<HTMLButtonElement>('button[aria-haspopup=true]')!;
  const toolLinks = () => [...document.querySelectorAll<HTMLAnchorElement>('nav[aria-label] .grid a')];

  async function openTools(locale: TestLocale = 'en') {
    await mountHeader(locale);
    await act(async () => toolsButton().click());
    expect(toolLinks().length).toBeGreaterThan(0);
  }

  it.each([
    ['en', 'Website Capture', 'Save Website as PDF', 'Website PNG Screenshot', 'Website JPG Screenshot', ''],
    ['ko', '웹사이트 캡처', '웹사이트 PDF 저장', '웹사이트 PNG 스크린샷', '웹사이트 JPG 스크린샷', '/ko'],
  ] as const)(
    'renders every tool group including website capture in the desktop Tools dropdown (%s)',
    async (locale, groupTitle, pdfLabel, pngLabel, jpgLabel, prefix) => {
      await openTools(locale);
      const links = toolLinks();
      expect(links).toHaveLength(TOOL_ROUTES.length + 1);
      const hrefs = links.map((a) => a.getAttribute('href'));
      expect(new Set(hrefs).size).toBe(hrefs.length);
      expect(hrefs).toEqual(
        expect.arrayContaining([
          `${prefix}/save-website-as-pdf`,
          `${prefix}/website-png-screenshot`,
          `${prefix}/website-jpg-screenshot`,
        ])
      );
      const byHref = new Map(links.map((a) => [a.getAttribute('href'), a.textContent]));
      expect(byHref.get(`${prefix}/save-website-as-pdf`)).toBe(pdfLabel);
      expect(byHref.get(`${prefix}/website-png-screenshot`)).toBe(pngLabel);
      expect(byHref.get(`${prefix}/website-jpg-screenshot`)).toBe(jpgLabel);
      const panelText = document.querySelector('nav[aria-label] .grid')?.textContent ?? '';
      expect(panelText).toContain(groupTitle);
      expect(TOOL_GROUPS.map((g) => g.key)).toContain('websiteCapture');
    }
  );

  it('closes when Tab leaves its last item', async () => {
    await openTools();
    await act(async () => toolLinks().at(-1)!.focus());
    expect(toolsButton().getAttribute('aria-expanded')).toBe('true');
    // The next stop after the menu is the first link beside it.
    await act(async () => document.querySelector<HTMLAnchorElement>('nav[aria-label] > a')!.focus());
    expect(toolsButton().getAttribute('aria-expanded')).toBe('false');
  });

  it('stays open while focus moves between its items', async () => {
    await openTools();
    await act(async () => toolLinks()[0].focus());
    await act(async () => toolLinks()[1].focus());
    expect(toolsButton().getAttribute('aria-expanded')).toBe('true');
  });

  it('gives focus back to its button when Escape closes it from an item', async () => {
    await openTools();
    await act(async () => toolLinks()[2].focus());
    await press(toolLinks()[2], 'Escape');
    expect(toolsButton().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(toolsButton());
  });
});
