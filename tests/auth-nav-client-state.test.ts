// @vitest-environment jsdom
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from '#intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testMessages } from './helpers/intl-messages';

const ROUTER = { push: vi.fn(), refresh: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn() };
vi.mock('../src/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children?: React.ReactNode }) => createElement('a', { href, ...rest }, children),
  useRouter: () => ROUTER,
  usePathname: () => '/dashboard',
  getPathname: ({ href }: { href: string }) => href,
}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ROUTER,
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(),
}));

const { useDashboardController } = await import('../src/components/dashboard/useDashboardController');

let root: Root | undefined;

afterEach(() => {
  root?.unmount();
  root = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('the dashboard session fallback', () => {
  it('keeps the page waiting instead of sending the person to sign in when the session store answers 503', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })));
    let controller: ReturnType<typeof useDashboardController> | undefined;
    function Probe() {
      controller = useDashboardController();
      return null;
    }
    root = createRoot(document.createElement('div'));
    root.render(
      createElement(NextIntlClientProvider, {
        locale: 'en',
        messages: testMessages('en'),
        timeZone: 'UTC',
        children: createElement(Probe),
      })
    );
    await vi.waitFor(() => expect(controller).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(controller?.loading).toBe(true);
    expect(ROUTER.push).not.toHaveBeenCalled();
  });

  it('sends a visitor whose session endpoint says they are signed out to the login page', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ success: false, authenticated: false, user: null }), { status: 200 }))
    );
    let controller: ReturnType<typeof useDashboardController> | undefined;
    function Probe() {
      controller = useDashboardController();
      return null;
    }
    root = createRoot(document.createElement('div'));
    root.render(
      createElement(NextIntlClientProvider, {
        locale: 'en',
        messages: testMessages('en'),
        timeZone: 'UTC',
        children: createElement(Probe),
      })
    );
    await vi.waitFor(() => expect(controller?.loading).toBe(false));
    expect(ROUTER.push).toHaveBeenCalledWith('/auth');
  });
});
