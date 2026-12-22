// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from '#intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../src/lib/auth/types';
import { testMessages } from './helpers/intl-messages';

const ROUTER = {
  push: vi.fn(),
  refresh: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  prefetch: vi.fn(),
};

vi.mock('../src/i18n/navigation', () => ({
  useRouter: () => ROUTER,
  usePathname: () => '/dashboard',
  getPathname: ({ href }: { href: string }) => href,
  Link: ({ href, className, children }: { href: string; className?: string; children?: React.ReactNode }) =>
    createElement('a', { href, className }, children),
}));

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

let container: HTMLDivElement;
let root: Root | null = null;

function mount(element: React.ReactElement): void {
  act(() => {
    root = createRoot(container);
    root.render(
      createElement(NextIntlClientProvider, {
        locale: 'en',
        messages: testMessages('en'),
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

async function submitForm(form: HTMLFormElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  ROUTER.refresh.mockReset();
});

afterEach(() => {
  act(() => {
    root?.unmount();
    root = null;
  });
  container.remove();
  vi.unstubAllGlobals();
});

describe('account security panel email and two-factor controls', () => {
  it('posts the new address and current password to /api/auth/email-change', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, email: 'new@example.com' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    mount(createElement(AccountSecurityPanel, { user: EMAIL_USER }));

    const emailInput = container.querySelector<HTMLInputElement>('#account-email')!;
    const passwordInput = container.querySelector<HTMLInputElement>('#account-email-password')!;
    const form = emailInput.closest('form')!;
    setInputValue(emailInput, 'new@example.com');
    await submitForm(form);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Enter your current password to change your email address.');

    setInputValue(passwordInput, 'OldPass123!');
    await submitForm(form);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/auth/email-change');
    expect(JSON.parse(String(init.body))).toEqual({
      email: 'new@example.com',
      locale: 'en',
      currentPassword: 'OldPass123!',
    });
    expect(container.textContent).toContain('Your email address was updated');
    expect(ROUTER.refresh).toHaveBeenCalled();
  });

  it('starts two-factor setup, shows the secret and posts the code with the current password to enable it', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/auth/2fa/setup') {
        return new Response(JSON.stringify({ success: true, secret: 'JBSWY3DPEHPK3PXP' }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, enabled: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    mount(createElement(AccountSecurityPanel, { user: EMAIL_USER }));

    expect(container.textContent).toContain('Two-factor authentication is off.');
    const setupButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Set up two-factor authentication')!;
    await act(async () => {
      setupButton.click();
    });
    expect(container.textContent).toContain('JBSWY3DPEHPK3PXP');

    const codeInput = container.querySelector<HTMLInputElement>('#account-2fa-code')!;
    const passwordInput = container.querySelector<HTMLInputElement>('#account-2fa-password')!;
    const form = codeInput.closest('form')!;
    setInputValue(codeInput, '123456');
    setInputValue(passwordInput, 'OldPass123!');
    await submitForm(form);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe('/api/auth/2fa/enable');
    expect(JSON.parse(String(init.body))).toEqual({ code: '123456', currentPassword: 'OldPass123!' });
    expect(container.textContent).toContain('Two-factor authentication is enabled.');
    expect(container.querySelector<HTMLOutputElement>('output')?.textContent).toContain('Two-factor authentication is enabled.');
  });
});
