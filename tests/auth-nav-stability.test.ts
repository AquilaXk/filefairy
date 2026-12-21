import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAuthTab, resolveVisibleAuthTab } from '../src/components/auth/useAuthController';
import { ViewerSessionProvider } from '../src/components/ViewerSessionProvider';
import UserNav from '../src/components/UserNav';
import { usePaidPlansOnSale, useViewerPlan } from '../src/hooks/useViewerPlan';
import { createSessionToken } from '../src/lib/auth/session';
import { readViewerSessionFromCookieHeader } from '../src/lib/auth/viewer-session';
import { userStore } from '../src/lib/auth/user-store';
import { renderDom, visibleText } from './helpers/rendered-dom';

async function signedInUser() {
  const email = `viewer_${Date.now()}_${Math.random().toString(16).slice(2)}@viewer.test`;
  const user = userStore.sanitizeUser(await userStore.createUser({ email, name: 'Viewer', tier: 'paid' }));
  return { user, token: createSessionToken(user) };
}

function PlanProbe() {
  return createElement('p', { id: 'plan-probe' }, `${useViewerPlan()}:${String(usePaidPlansOnSale())}`);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the auth tab shown for a URL', () => {
  it('resolves only ?tab=register to register and defaults to login', () => {
    expect(resolveAuthTab('register')).toBe('register');
    expect(resolveAuthTab('login')).toBe('login');
    expect(resolveAuthTab(null)).toBe('login');
    expect(resolveAuthTab('other')).toBe('login');
  });

  it('switches at once when the URL tab changes, before any effect could sync old state', () => {
    const chosenOnLogin = { tab: 'login' as const, forUrlTab: 'login' as const };
    expect(resolveVisibleAuthTab('register', chosenOnLogin)).toBe('register');
    expect(resolveVisibleAuthTab('login', chosenOnLogin)).toBe('login');
    // A tab chosen in the page still applies until the URL names another tab.
    const chosenOnRegister = { tab: 'login' as const, forUrlTab: 'register' as const };
    expect(resolveVisibleAuthTab('register', chosenOnRegister)).toBe('login');
  });
});

describe('the server session seed', () => {
  it('reads a visitor without a cookie as known and signed out', async () => {
    const seed = await readViewerSessionFromCookieHeader(null);
    expect(seed).toEqual({ user: null, paidPlansOnSale: false, known: true });
  });

  it('reads the person a session cookie stands for', async () => {
    const { user, token } = await signedInUser();
    const seed = await readViewerSessionFromCookieHeader(`easyconvert_session=${token}`);
    expect(seed).toMatchObject({ user: { id: user.id, name: 'Viewer', tier: 'paid' }, known: true });
  });

  it('treats a cookie that stands for no session as signed out, and a store failure as unknown to the browser', async () => {
    expect((await readViewerSessionFromCookieHeader('easyconvert_session=not-a-token')).user).toBeNull();
    const { token } = await signedInUser();
    vi.spyOn(userStore, 'findById').mockRejectedValueOnce(new Error('store down'));
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    const failed = await readViewerSessionFromCookieHeader(`easyconvert_session=${token}`);
    expect(failed).toMatchObject({ user: null, known: false });
  });

  it('draws the signed-in account and plan in the first markup without asking the session endpoint', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const seed = { user: { id: 'u1', name: 'Ada', tier: 'paid' }, paidPlansOnSale: true, known: true };
    const content = createElement('div', null, createElement(UserNav), createElement(PlanProbe));
    // eslint-disable-next-line react/no-children-prop -- the provider's typing requires `children` as a prop
    const dom = renderDom(createElement(ViewerSessionProvider, { seed, children: content }));
    const text = visibleText(dom);
    expect(text).toContain('Ada');
    expect(text).toContain('Paid');
    expect(text).not.toContain('Log in');
    expect(visibleText(dom)).toContain('paid:true');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
