// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from '#intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFileTooLargeMessage } from '../src/components/i18n/format';
import { PLAN_MAX_FILE_BYTES } from '../src/lib/plan-limits';
import { applySessionChange, getPaidPlansOnSale, refreshViewerPlan } from '../src/lib/viewer-plan';
import { testMessages, type TestLocale } from './helpers/intl-messages';

/** File-too-large messages never append paid-plan upsell hints while pricing is suspended. */

const GIB = 1024 ** 3;
const FREE_LIMIT_GB = PLAN_MAX_FILE_BYTES.free / GIB;

let root: Root | undefined;

function stubSession(paidPlansOnSale: boolean | undefined): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ success: false, authenticated: false, user: null, ...(paidPlansOnSale === undefined ? {} : { paidPlansOnSale }) }), { status: 200 }))
  );
}

function TooLarge({ sizeBytes = PLAN_MAX_FILE_BYTES.free + 2 * GIB }: Readonly<{ sizeBytes?: number }>) {
  const message = useFileTooLargeMessage();
  return createElement('p', null, message('free', sizeBytes));
}

async function mount(content: ReactElement, locale: TestLocale = 'en'): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    // eslint-disable-next-line react/no-children-prop -- the provider's typing requires `children` as a prop
    root?.render(createElement(NextIntlClientProvider, { locale, messages: testMessages(locale), timeZone: 'UTC', children: createElement('div', null, content) }));
  });
  return host;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  applySessionChange(null);
});

afterEach(async () => {
  stubSession(false);
  await act(async () => refreshViewerPlan());
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('a file over the limit, worded in the browser', () => {
  it('omits paid-plan upsell copy even if the session payload includes paidPlansOnSale', async () => {
    stubSession(undefined);
    const host = await mount(createElement(TooLarge));
    expect(host.textContent).toBe(`File size ${FREE_LIMIT_GB + 2} GB exceeds the ${FREE_LIMIT_GB} GB limit for signed-in accounts.`);

    stubSession(true);
    await act(async () => refreshViewerPlan());
    expect(getPaidPlansOnSale()).toBe(true);
    expect(host.textContent).toBe(`File size ${FREE_LIMIT_GB + 2} GB exceeds the ${FREE_LIMIT_GB} GB limit for signed-in accounts.`);
    expect(host.textContent).not.toContain('paid plan');
  });

  it('keeps what it knew when the session cannot be read', async () => {
    stubSession(true);
    await act(async () => refreshViewerPlan());
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    await act(async () => refreshViewerPlan());
    expect(getPaidPlansOnSale()).toBe(true);
  });
});
