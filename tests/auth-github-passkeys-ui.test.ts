// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from '#intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicPasskeySummary, User } from '../src/lib/auth/types';
import { testMessages, type TestLocale } from './helpers/intl-messages';

const ROUTER = {
  push: vi.fn(),
  refresh: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  prefetch: vi.fn(),
};

let currentSearchParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  useSearchParams: () => currentSearchParams,
  usePathname: () => '/auth',
  useRouter: () => ROUTER,
}));

vi.mock('../src/i18n/navigation', () => ({
  useRouter: () => ROUTER,
  usePathname: () => '/auth',
  getPathname: ({ href }: { href: string }) => href,
  Link: ({ href, className, children }: { href: string; className?: string; children?: React.ReactNode }) =>
    createElement('a', { href, className }, children),
}));

const { default: AuthPageView } = await import('../src/components/pages/AuthPageView');
const { AccountSecurityPanel } = await import('../src/components/dashboard/AccountSecurityPanel');

const EMAIL_USER: User = {
  id: 'usr-email',
  email: 'member@example.com',
  name: 'Member',
  tier: 'free',
  provider: 'email',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  emailVerified: true,
};

const GITHUB_USER: User = {
  ...EMAIL_USER,
  id: 'usr-github',
  email: 'dev@example.com',
  provider: 'github',
};

const INITIAL_PASSKEYS: PublicPasskeySummary[] = [
  {
    id: 'pk-1',
    label: 'MacBook Touch ID',
    createdAt: 1_700_000_000_000,
    lastUsedAt: 1_700_100_000_000,
    transports: ['internal'],
  },
];

let container: HTMLDivElement;
let root: Root | null = null;

function mount(element: React.ReactElement, locale: TestLocale = 'en'): void {
  act(() => {
    root = createRoot(container);
    root.render(
      createElement(NextIntlClientProvider, {
        locale,
        messages: testMessages(locale),
        timeZone: 'UTC',
        children: element,
      })
    );
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function enableMockWebAuthn(handlers: { create?: ReturnType<typeof vi.fn>; get?: ReturnType<typeof vi.fn> }) {
  Object.defineProperty(window, 'PublicKeyCredential', {
    configurable: true,
    value: function PublicKeyCredential() {},
  });
  Object.defineProperty(navigator, 'credentials', {
    configurable: true,
    value: {
      create: handlers.create ?? vi.fn(),
      get: handlers.get ?? vi.fn(),
    },
  });
}

function bytesOf(values: number[]): ArrayBuffer {
  const buf = new ArrayBuffer(values.length);
  new Uint8Array(buf).set(values);
  return buf;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  currentSearchParams = new URLSearchParams();
  container = document.createElement('div');
  document.body.appendChild(container);
  ROUTER.push.mockReset();
  ROUTER.refresh.mockReset();
  ROUTER.replace.mockReset();
  Reflect.deleteProperty(window, 'PublicKeyCredential');
});

afterEach(() => {
  act(() => {
    root?.unmount();
    root = null;
  });
  container.remove();
  Reflect.deleteProperty(window, 'PublicKeyCredential');
  vi.unstubAllGlobals();
});

describe('AuthPageView GitHub OAuth and Passkey login UI', () => {
  it('gates GitHub and Passkey buttons cleanly on server flags and browser PublicKeyCredential', () => {
    mount(
      createElement(AuthPageView, {
        googleEnabled: true,
        githubEnabled: false,
        passkeysEnabled: true,
        passwordResetEnabled: false,
      })
    );
    const initialButtons = Array.from(container.querySelectorAll('main button[type="button"]'))
      .map((btn) => btn.textContent?.trim())
      .filter((text) => text === 'Continue with Google' || text === 'Continue with GitHub' || text === 'Sign in with a passkey');
    expect(initialButtons).toEqual(['Continue with Google']);

    act(() => {
      root?.unmount();
      root = null;
    });
    enableMockWebAuthn({});
    mount(
      createElement(AuthPageView, {
        googleEnabled: true,
        githubEnabled: true,
        passkeysEnabled: true,
        passwordResetEnabled: false,
      })
    );
    const enabledButtons = Array.from(container.querySelectorAll('main button[type="button"]'))
      .map((btn) => btn.textContent?.trim())
      .filter((text) => text === 'Continue with Google' || text === 'Continue with GitHub' || text === 'Sign in with a passkey');
    expect(enabledButtons).toEqual(['Continue with Google', 'Continue with GitHub', 'Sign in with a passkey']);
  });

  it('starts GitHub OAuth via /api/auth/github/start and enforces terms on the register tab', async () => {
    currentSearchParams = new URLSearchParams('tab=register');
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) =>
      new Response(JSON.stringify({ success: false, code: 'oauth_unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    mount(
      createElement(AuthPageView, {
        googleEnabled: false,
        githubEnabled: true,
        passkeysEnabled: false,
        passwordResetEnabled: false,
      })
    );

    const ghButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Continue with GitHub')
    )!;
    await act(async () => {
      ghButton.click();
    });
    const githubCallsBefore = fetchMock.mock.calls.filter(([u]) => String(u).includes('/api/auth/github/start'));
    expect(githubCallsBefore).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Accept the terms of service');

    const termsBox = container.querySelector<HTMLInputElement>('#auth-accept-terms')!;
    act(() => {
      termsBox.click();
    });

    await act(async () => {
      ghButton.click();
    });
    const githubCallsAfter = fetchMock.mock.calls.filter(([u]) => String(u).includes('/api/auth/github/start'));
    expect(githubCallsAfter).toHaveLength(1);
    const [calledUrl] = githubCallsAfter[0] as unknown as [string];
    expect(calledUrl).toContain('/api/auth/github/start?');
    expect(calledUrl).toContain('locale=en');
    expect(calledUrl).toContain('format=json');
    expect(calledUrl).toContain('acceptedTermsVersion=');
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  });

  it('completes passkey login ceremony and seamlessly transitions into the TOTP 2FA form when requiresTwoFactor is true', async () => {
    const getMock = vi.fn(async () => ({
      id: 'cred-passkey-1',
      rawId: bytesOf([0x66, 0x6f, 0x6f]),
      type: 'public-key',
      response: {
        clientDataJSON: bytesOf([0x7b, 0x7d]),
        authenticatorData: bytesOf([0x01, 0x02]),
        signature: bytesOf([0x03, 0x04]),
        userHandle: null,
      },
    }));
    enableMockWebAuthn({ get: getMock });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/passkeys/login/options') {
        return new Response(
          JSON.stringify({
            success: true,
            challengeId: 'chal-1',
            options: { challenge: 'Zm9v', rpId: 'localhost', userVerification: 'preferred' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/auth/passkeys/login/verify') {
        return new Response(
          JSON.stringify({
            success: true,
            requiresTwoFactor: true,
            challengeToken: '2fa-challenge-tok',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    mount(
      createElement(AuthPageView, {
        googleEnabled: false,
        githubEnabled: false,
        passkeysEnabled: true,
        passwordResetEnabled: false,
      })
    );

    const passkeyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Sign in with a passkey')
    )!;
    await act(async () => {
      passkeyBtn.click();
    });

    expect(getMock).toHaveBeenCalledTimes(1);
    const passkeyCalls = fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/api/auth/passkeys/'));
    expect(passkeyCalls).toHaveLength(2);
    expect(container.querySelector('#auth-two-factor-code')).not.toBeNull();
  });
});

describe('AccountSecurityPanel Passkeys management and GitHub OAuth account state', () => {
  it('registers a labeled passkey and displays localized sole-credential refusal on DELETE 400 in Korean', async () => {
    const createMock = vi.fn(async () => ({
      id: 'pk-new',
      rawId: bytesOf([0x66, 0x6f, 0x6f]),
      type: 'public-key',
      response: {
        clientDataJSON: bytesOf([0x7b, 0x7d]),
        attestationObject: bytesOf([0xa1, 0x01]),
        getTransports: () => ['usb'],
      },
    }));
    enableMockWebAuthn({ create: createMock });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/auth/passkeys/register/options') {
        return new Response(
          JSON.stringify({
            success: true,
            challengeId: 'reg-chal-1',
            options: {
              challenge: 'Zm9v',
              rp: { id: 'localhost', name: 'FileFairy' },
              user: { id: 'dXNyLTE', name: 'member@example.com', displayName: 'Member' },
              pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/auth/passkeys/register/verify') {
        const body = JSON.parse(String(init?.body)) as { label?: string };
        return new Response(
          JSON.stringify({
            success: true,
            passkey: {
              id: 'pk-new',
              label: body.label ?? 'Passkey',
              createdAt: 1_700_200_000_000,
              transports: ['usb'],
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/auth/passkeys/pk-1' && init?.method === 'DELETE') {
        return new Response(
          JSON.stringify({
            success: false,
            error: 'Cannot remove your only sign-in method.',
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/auth/passkeys/pk-new' && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    mount(createElement(AccountSecurityPanel, { user: EMAIL_USER, initialPasskeys: INITIAL_PASSKEYS }), 'ko');
    expect(container.textContent).toContain('MacBook Touch ID');

    const labelInput = container.querySelector<HTMLInputElement>('#account-passkey-label')!;
    setInputValue(labelInput, 'YubiKey 5C');
    await act(async () => {
      labelInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('YubiKey 5C');
    expect(container.querySelector('output')?.textContent).toContain('패스키를 추가했습니다');

    const removeOldBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="MacBook Touch ID"]')!;
    await act(async () => {
      removeOldBtn.click();
    });
    const alertText = container.querySelector('[role="alert"]')?.textContent ?? '';
    expect(alertText).toContain('유일한 로그인 수단은 삭제할 수 없습니다');
    expect(alertText).not.toContain('Cannot remove');

    const removeNewBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="YubiKey 5C"]')!;
    await act(async () => {
      removeNewBtn.click();
    });
    expect(container.textContent).not.toContain('YubiKey 5C');
    expect(container.querySelector('output')?.textContent).toContain('패스키를 삭제했습니다');
  });

  it('loads passkeys from /api/auth/passkeys when initialPasskeys is omitted and PublicKeyCredential is supported', async () => {
    enableMockWebAuthn({});
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/providers') {
        return new Response(JSON.stringify({ success: true, providers: { google: false, github: true, passkeys: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === '/api/auth/passkeys') {
        return new Response(JSON.stringify({ success: true, passkeys: INITIAL_PASSKEYS }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    mount(createElement(AccountSecurityPanel, { user: GITHUB_USER }), 'en');
    await vi.waitFor(() => expect(container.textContent).toContain('MacBook Touch ID'));
    expect(container.querySelector('#account-current-password')).toBeNull();
    expect(container.textContent).toContain('signs in through GitHub');
  });
});
