// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from '#intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testMessages } from './helpers/intl-messages';

vi.mock('../src/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement('a', { href, ...rest }, children),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/auth/forgot-password',
  getPathname: ({ href }: { href: string }) => href,
}));

const { AuthCredentialsForm } = await import('../src/components/auth/AuthForms');
const { useFragmentToken } = await import('../src/components/auth/useFragmentToken');
const { default: ForgotPasswordPageView } = await import('../src/components/pages/ForgotPasswordPageView');
const { default: ResetPasswordPageView } = await import('../src/components/pages/ResetPasswordPageView');

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

let root: Root | undefined;
let host: HTMLElement;

afterEach(() => {
  if ((globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT) {
    act(() => {
      root?.unmount();
    });
  } else {
    root?.unmount();
  }
  root = undefined;
  host?.remove();
  vi.unstubAllGlobals();
  globalThis.history.replaceState(null, '', '/');
});

function render(locale: 'en' | 'ko', node: ReactNode) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  root.render(createElement(NextIntlClientProvider, { locale, messages: testMessages(locale), timeZone: 'UTC', children: node }));
}

const formProps = {
  name: '',
  email: '',
  password: '',
  confirmPassword: '',
  acceptedTerms: false,
  showPassword: false,
  isBusy: false,
  isSubmitting: false,
  onNameChange: () => undefined,
  onEmailChange: () => undefined,
  onPasswordChange: () => undefined,
  onConfirmPasswordChange: () => undefined,
  onAcceptedTermsChange: () => undefined,
  onTogglePassword: () => undefined,
  onSubmit: () => undefined,
} as const;

describe('the forgot-password link on the sign-in form', () => {
  // Whether the server can mail a reset link is read when the page is rendered and passed in, so the link is drawn with the form
  // and asks nothing of the server from the browser.
  const drawn = () => vi.waitFor(() => expect(host.querySelector('form')).not.toBeNull());

  it('shows the link to the request page when the server has mail, in the language of the page, without asking from the browser', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render('en', createElement(AuthCredentialsForm, { ...formProps, activeTab: 'login', passwordResetEnabled: true }));
    await drawn();
    expect(host.querySelector('a[href="/auth/forgot-password"]')?.textContent).toBe('Forgot password?');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('writes the link in Korean for a Korean page', async () => {
    render('ko', createElement(AuthCredentialsForm, { ...formProps, activeTab: 'login', passwordResetEnabled: true }));
    await drawn();
    expect(host.querySelector('a[href="/auth/forgot-password"]')?.textContent).toBe('비밀번호 재설정');
  });

  it('shows no link when the server has no mail', async () => {
    render('en', createElement(AuthCredentialsForm, { ...formProps, activeTab: 'login', passwordResetEnabled: false }));
    await drawn();
    expect(host.querySelector('a[href="/auth/forgot-password"]')).toBeNull();
  });

  it('shows no link on the sign-up form', async () => {
    render('en', createElement(AuthCredentialsForm, { ...formProps, activeTab: 'register', passwordResetEnabled: true }));
    await drawn();
    expect(host.querySelector('a[href="/auth/forgot-password"]')).toBeNull();
  });
});

describe('the token of a mailed link', () => {
  function Probe() {
    const { ready, token } = useFragmentToken();
    return createElement('p', { id: 'probe' }, ready ? `ready:${token}` : 'waiting');
  }

  it('is read from the fragment and taken out of the address bar', async () => {
    const token = 'A'.repeat(43);
    globalThis.history.replaceState(null, '', `/auth/reset-password?x=1#token=${token}`);
    render('en', createElement(Probe));
    await vi.waitFor(() => expect(host.querySelector('#probe')?.textContent).toBe(`ready:${token}`));
    expect(globalThis.location.hash).toBe('');
    expect(globalThis.location.pathname + globalThis.location.search).toBe('/auth/reset-password?x=1');
  });

  it('is null when the address has none', async () => {
    globalThis.history.replaceState(null, '', '/auth/reset-password');
    render('en', createElement(Probe));
    await vi.waitFor(() => expect(host.querySelector('#probe')?.textContent).toBe('ready:null'));
  });
});

describe('ForgotPasswordPageView', () => {
  it('submits email with active locale to /api/auth/password-reset/request and shows confirmation on 202', async () => {
    const enMessages = testMessages('en');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') return new Response('{}', { status: 401 });
      if (url === '/api/auth/password-reset/request') return new Response(null, { status: 202 });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    host = document.createElement('div');
    document.body.append(host);
    act(() => {
      root = createRoot(host);
      root.render(
        createElement(NextIntlClientProvider, {
          locale: 'en',
          messages: enMessages,
          timeZone: 'UTC',
          children: createElement(ForgotPasswordPageView),
        })
      );
    });

    const input = host.querySelector<HTMLInputElement>('#forgot-email')!;
    expect(input).not.toBeNull();
    expect(host.querySelector('main a[href="/auth"]')?.textContent).toBe(enMessages.auth.forgot.backToSignIn);

    setInputValue(input, 'member@example.com');
    const form = input.closest('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/password-reset/request',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'member@example.com', locale: 'en' }),
      })
    );
    expect(host.querySelector('form')).toBeNull();
    expect(host.querySelector('output')?.textContent).toBe(enMessages.auth.forgot.sent);
  });

  it('displays server refusal wording on non-202 responses and connection error notice when fetch rejects', async () => {
    const koMessages = testMessages('ko');
    let requestAttempt = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') return new Response('{}', { status: 401 });
      if (url === '/api/auth/password-reset/request') {
        requestAttempt += 1;
        if (requestAttempt === 1) {
          return new Response(JSON.stringify({ code: 'mail_rate_limited', retryAfterSeconds: 60 }), {
            status: 429,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new TypeError('network down');
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    host = document.createElement('div');
    document.body.append(host);
    act(() => {
      root = createRoot(host);
      root.render(
        createElement(NextIntlClientProvider, {
          locale: 'ko',
          messages: koMessages,
          timeZone: 'UTC',
          children: createElement(ForgotPasswordPageView),
        })
      );
    });

    const input = host.querySelector<HTMLInputElement>('#forgot-email')!;
    setInputValue(input, 'member@example.com');
    const form = input.closest('form')!;

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('요청이 너무 많습니다. 60초 뒤에 다시 시도하세요.');
    expect(host.querySelector('form')).not.toBeNull();

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(koMessages.auth.forgot.connection);
  });
});

describe('ResetPasswordPageView', () => {
  it('shows a missing-token error and link to request a new link when the URL fragment has no token', async () => {
    const enMessages = testMessages('en');
    globalThis.history.replaceState(null, '', '/auth/reset-password');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/api/auth/me') return new Response('{}', { status: 401 });
        throw new Error(`Unexpected fetch: ${String(input)}`);
      })
    );
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    host = document.createElement('div');
    document.body.append(host);
    act(() => {
      root = createRoot(host);
      root.render(
        createElement(NextIntlClientProvider, {
          locale: 'en',
          messages: enMessages,
          timeZone: 'UTC',
          children: createElement(ResetPasswordPageView),
        })
      );
    });

    expect(host.querySelector('form')).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(enMessages.auth.reset.noToken);
    expect(host.querySelector('main a[href="/auth/forgot-password"]')?.textContent).toBe(enMessages.auth.reset.requestNew);
  });

  it('validates password rules locally, toggles visibility, surfaces server/network errors, and confirms reset with fragment token', async () => {
    const enMessages = testMessages('en');
    const token = 'R'.repeat(43);
    globalThis.history.replaceState(null, '', `/auth/reset-password#token=${token}`);

    const confirmCalls: Array<{ body: string }> = [];
    let confirmAttempt = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/auth/me') return new Response('{}', { status: 401 });
      if (url === '/api/auth/password-reset/confirm') {
        confirmCalls.push({ body: String(init?.body ?? '') });
        confirmAttempt += 1;
        if (confirmAttempt === 1) {
          return new Response(JSON.stringify({ code: 'invalid_token' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (confirmAttempt === 2) {
          throw new TypeError('offline');
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    host = document.createElement('div');
    document.body.append(host);
    act(() => {
      root = createRoot(host);
      root.render(
        createElement(NextIntlClientProvider, {
          locale: 'en',
          messages: enMessages,
          timeZone: 'UTC',
          children: createElement(ResetPasswordPageView),
        })
      );
    });

    // Fragment token was stripped from the URL bar.
    expect(globalThis.location.hash).toBe('');

    const pwInput = host.querySelector<HTMLInputElement>('#reset-password')!;
    const confirmInput = host.querySelector<HTMLInputElement>('#reset-confirm-password')!;
    const form = pwInput.closest('form')!;
    const toggleBtn = form.querySelector<HTMLButtonElement>('button[type="button"]')!;

    // Toggle password visibility on and off.
    expect(pwInput.type).toBe('password');
    expect(confirmInput.type).toBe('password');
    act(() => {
      toggleBtn.click();
    });
    expect(pwInput.type).toBe('text');
    expect(confirmInput.type).toBe('text');
    act(() => {
      toggleBtn.click();
    });
    expect(pwInput.type).toBe('password');

    // Local validation blocks short passwords without hitting /api/auth/password-reset/confirm.
    setInputValue(pwInput, 'short');
    setInputValue(confirmInput, 'short');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(enMessages.auth.messages.passwordTooShort);
    expect(confirmCalls).toHaveLength(0);

    // Local validation blocks mismatched confirmation without hitting /api/auth/password-reset/confirm.
    setInputValue(pwInput, 'ValidReset#2026');
    setInputValue(confirmInput, 'DifferentReset#2026');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(enMessages.auth.messages.passwordMismatch);
    expect(confirmCalls).toHaveLength(0);

    // Valid inputs: first call gets 400 server error, second gets network failure, third succeeds -> done view.
    setInputValue(confirmInput, 'ValidReset#2026');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0]?.body).toBe(JSON.stringify({ token, password: 'ValidReset#2026' }));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(enMessages.errors.auth.invalid_token);

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(confirmCalls).toHaveLength(2);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(enMessages.auth.messages.connection);

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(confirmCalls).toHaveLength(3);
    expect(host.querySelector('form')).toBeNull();
    expect(host.querySelector('output')?.textContent).toBe(enMessages.auth.reset.done);
    expect(host.querySelector('main a[href="/auth"]')?.textContent).toBe(enMessages.auth.reset.toSignIn);
  });
});
