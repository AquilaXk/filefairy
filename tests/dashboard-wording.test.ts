// @vitest-environment jsdom
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from '#intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JobsHistoryPanel } from '../src/components/dashboard/JobsHistoryPanel';
import { useFilesAndDlqController } from '../src/components/dashboard/useDashboardResources';
import { useApiKeysController } from '../src/components/dashboard/useDashboardController';
import type { FileWithRemaining } from '../src/components/dashboard/dashboard-types';
import { AccountQuotaPanel } from '../src/components/dashboard/AccountQuotaPanel';
import { ApiKeysPanel } from '../src/components/dashboard/ApiKeysPanel';
import type { ChargeEntry, QuotaUsage } from '../src/lib/api-keys/types';
import type { User } from '../src/lib/auth/types';
import { FREE_DAILY_CREDITS } from '../src/lib/plan-limits';
import { attrOf, renderDom, select, visibleText } from './helpers/rendered-dom';
import { testMessages, type TestLocale } from './helpers/intl-messages';

/**
 * What the dashboard tells a person about a file and about a refused action: the time a file has left in the largest
 * sensible unit, and a sentence of the page's language for a refusal, never the server's own text.
 */

const noop = () => undefined;

const keysPanelState = {
  apiKeys: [], quota: null, charges: [], newKeyName: '', generatedSecret: null, isGeneratingKey: false, showGenerateForm: false,
  copiedKey: false, deletingKeyId: null, deleteKeyError: null, deleteKeyPending: false, selectedScopes: ['convert:write' as const], keyExpiry: '30d' as const, acceptedTerms: false,
};
const keysPanelActions = {
  onOpenGenerateForm: noop, onCloseGenerateForm: noop, onDismissGeneratedSecret: noop, onNameChange: noop, onToggleScope: noop,
  onExpiryChange: noop, onAcceptedTermsChange: noop, onGenerateKey: noop, onRequestDelete: noop, onConfirmDelete: noop, onCopy: noop,
};

function fileWithSecondsLeft(remainingSeconds: number): FileWithRemaining {
  return {
    id: 'f-1', fileName: 'report.pdf', fromFormat: 'pdf', toFormat: 'docx', size: 2_418_112,
    downloadUrl: '/download', createdAt: 0, expiresAt: 0, remainingSeconds,
  } as FileWithRemaining;
}

function retentionCell(remainingSeconds: number, locale: TestLocale): string {
  const dom = renderDom(createElement(JobsHistoryPanel, { files: [fileWithSecondsLeft(remainingSeconds)], deletingFileIds: [], loading: false, onRefresh: noop, onDeleteFile: noop }), locale);
  const cells = select(dom, 'td');
  return visibleText(cells[3]);
}

describe('the time a file has left', () => {
  it.each([
    [0, '곧 삭제', 'Deleted soon'],
    [59, '곧 삭제', 'Deleted soon'],
    [60, '1분 후 삭제', 'Deleted in 1 minute'],
    [120, '2분 후 삭제', 'Deleted in 2 minutes'],
    [3_599, '59분 후 삭제', 'Deleted in 59 minutes'],
    [3_600, '1시간 후 삭제', 'Deleted in 1 hour'],
    [5_400, '1시간 후 삭제', 'Deleted in 1 hour'],
    [82_800, '23시간 후 삭제', 'Deleted in 23 hours'],
    [86_399, '23시간 후 삭제', 'Deleted in 23 hours'],
    [86_400, '1일 후 삭제', 'Deleted in 1 day'],
    [172_800, '2일 후 삭제', 'Deleted in 2 days'],
    [604_799, '6일 후 삭제', 'Deleted in 6 days'],
  ])('reads %i seconds in the largest unit it fills, never rounded up to the next', (seconds, korean, english) => {
    expect(retentionCell(seconds, 'ko')).toBe(korean);
    expect(retentionCell(seconds, 'en')).toBe(english);
  });
});

const routeBody = (error: string) => ({ success: false, error });

describe('a refused dashboard request', () => {
  let root: Root | undefined;
  afterEach(() => {
    root?.unmount();
    root = undefined;
    vi.unstubAllGlobals();
  });

  interface Mounted<Controller> {
    controller: Controller;
    reported: () => string | null;
  }

  async function mountController<Controller>(
    locale: TestLocale,
    answer: (url: string, method: string) => Response | Promise<Response>,
    useController: (onReportError: (error: string | null) => void) => Controller,
    ready: (controller: Controller) => boolean,
  ): Promise<Mounted<Controller>> {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => answer(url, init?.method ?? 'GET')));
    let reported: string | null = null;
    let controller: Controller | undefined;
    function Probe() {
      controller = useController((error) => { reported = error; });
      return null;
    }
    root = createRoot(document.createElement('div'));
    root.render(createElement(NextIntlClientProvider, { locale, messages: testMessages(locale), timeZone: 'UTC', children: createElement(Probe) }));
    await vi.waitFor(() => expect(controller !== undefined && ready(controller)).toBe(true));
    return { get controller() { return controller!; }, reported: () => reported };
  }

  type Dashboard = Mounted<ReturnType<typeof useFilesAndDlqController>>;
  const mountDashboard = (locale: TestLocale, answer: (url: string, method: string) => Response | Promise<Response>): Promise<Dashboard> =>
    mountController(locale, answer, (report) => useFilesAndDlqController(true, report), (c) => c.userFiles.length === 1 && c.dlqEntries.length === 1);

  /** The server of the dashboard: its lists hold one file and one failed webhook until a DELETE reaches it, and every DELETE answers `status`. */
  const answerWith = (status: number, error: string, other: (url: string, method: string) => Response | Promise<Response> = () => new Response('{}')) => {
    let deleted = false;
    return (url: string, method: string) => {
      if (method === 'GET' && url === '/api/account/files') return new Response(JSON.stringify({ files: deleted ? [] : [fileWithSecondsLeft(3_000)] }), { status: 200 });
      if (method === 'GET') return new Response(JSON.stringify({ entries: deleted ? [] : [{ id: 'd-1' }] }), { status: 200 });
      deleted = true;
      return status === 0 ? other(url, method) : new Response(JSON.stringify(routeBody(error)), { status, headers: { 'Content-Type': 'application/json' } });
    };
  };

  it.each([
    [401, 'Unauthorized: Authentication required.', '계속하려면 로그인하세요.', 'Sign in to continue.'],
    [403, 'Forbidden: API key lacks admin wildcard (*) scope to clear DLQ.', '이 계정으로는 할 수 없는 작업입니다.', 'This action is not allowed for your account.'],
    [429, 'Too many requests', '짧은 시간에 요청이 너무 많았습니다. 잠시 후 다시 시도하세요.', 'Too many requests in a short time. Wait a moment and try again.'],
    [503, 'Storage unavailable.', '서비스를 잠시 사용할 수 없습니다. 잠시 후 다시 시도하세요.', 'The service is temporarily unavailable. Try again shortly.'],
  ])('words a %i answer of a route (a body without a problem type) by its status, not as "try again"', async (status, error, korean, english) => {
    const ko = await mountDashboard('ko', answerWith(status, error));
    await ko.controller.handleClearDlq();
    expect(ko.reported()).toBe(korean);
    root?.unmount();
    const en = await mountDashboard('en', answerWith(status, error));
    await en.controller.handleClearDlq();
    expect(en.reported()).toBe(english);
  });

  it('words an untyped refusal of a read with the sentence of the read, since the page sent nothing to check', async () => {
    const refusingReads = (url: string, method: string) => {
      if (method === 'POST') return new Response(JSON.stringify(routeBody('Bad request')), { status: 400 });
      if (url === '/api/account/files') return new Response(JSON.stringify(routeBody('Bad request')), { status: 400 });
      return new Response(JSON.stringify({ entries: [{ id: 'd-1' }] }), { status: 200 });
    };
    const reported: string[] = [];
    const dashboard = await mountController('ko', refusingReads, (report) => useFilesAndDlqController(true, (error) => { if (error) reported.push(error); }), (c) => c.dlqEntries.length === 1);
    await vi.waitFor(() => expect(reported).toContain('변환한 파일을 불러오지 못했습니다. 잠시 후 다시 시도하세요.'));
    await dashboard.controller.handleReplayWebhook('d-1');
    await vi.waitFor(() => expect(dashboard.controller.dlqFeedback).toBe('웹훅을 다시 전송하지 못했습니다.'));
    root?.unmount();

    const keysRefused = (url: string) =>
      url === '/api/keys' ? new Response(JSON.stringify(routeBody('Bad request')), { status: 400 }) : new Response(JSON.stringify({ success: true, usage: {} }));
    const keys = await mountController('en', keysRefused, (report) => useApiKeysController(true, report), () => true);
    await vi.waitFor(() => expect(keys.reported()).toBe('Could not load your API keys. Try again in a moment.'));
  });

  it('says a file that is already gone is gone, and drops its row', async () => {
    const ko = await mountDashboard('ko', answerWith(404, 'File record not found or not owned by user.'));
    await ko.controller.handleDeleteFile('f-1');
    expect(ko.reported()).toBe('이미 삭제된 파일입니다.');
    await vi.waitFor(() => expect(ko.controller.userFiles).toHaveLength(0));
    root?.unmount();
    const en = await mountDashboard('en', answerWith(404, 'File record not found or not owned by user.'));
    await en.controller.handleDeleteFile('f-1');
    expect(en.reported()).toBe('The file was already deleted.');
    await vi.waitFor(() => expect(en.controller.userFiles).toHaveLength(0));
  });

  it('says a failed webhook that is already gone is gone, and drops its row', async () => {
    const ko = await mountDashboard('ko', answerWith(404, 'Entry not found.'));
    await ko.controller.handleDeleteDlq('d-1');
    expect(ko.reported()).toBe('이미 삭제된 웹훅입니다.');
    await vi.waitFor(() => expect(ko.controller.dlqEntries).toHaveLength(0));
    root?.unmount();
    const en = await mountDashboard('en', answerWith(404, 'Entry not found.'));
    await en.controller.handleDeleteDlq('d-1');
    expect(en.reported()).toBe('The webhook was already deleted.');
    await vi.waitFor(() => expect(en.controller.dlqEntries).toHaveLength(0));
  });

  describe('an API key', () => {
    const KEY = { id: 'k-1', userId: 'u-1', name: 'build server', prefix: 'ec_live_ab', status: 'active', createdAt: 0 };
    const OTHER_KEY = { ...KEY, id: 'k-2', name: 'staging' };
    /** The key routes: the list holds two keys until a deletion reaches the server, which drops `k-1` from it. */
    const keysAnswer = (remove: Response | Promise<Response>) => {
      let removed = false;
      return (url: string, method: string) => {
        if (method === 'DELETE') {
          removed = true;
          return remove;
        }
        if (url === '/api/keys/usage') return new Response(JSON.stringify({ success: true, usage: {} }), { status: 200 });
        return new Response(JSON.stringify({ success: true, keys: removed ? [OTHER_KEY] : [KEY, OTHER_KEY] }), { status: 200 });
      };
    };
    const mountKeys = (locale: TestLocale, remove: Response | Promise<Response>) =>
      mountController(locale, keysAnswer(remove), (report) => useApiKeysController(true, report), (c) => c.state.apiKeys.length === 2);
    const notFound = () => new Response(JSON.stringify(routeBody('API key not found.')), { status: 404 });

    it('that the server no longer knows is said not to exist, not to be deleted, and its row leaves the list', async () => {
      const ko = await mountKeys('ko', notFound());
      ko.controller.actions.onRequestDelete('k-1');
      await vi.waitFor(() => expect(ko.controller.state.deletingKeyId).toBe('k-1'));
      ko.controller.actions.onConfirmDelete('k-1');
      await vi.waitFor(() => expect(ko.controller.state.apiKeys.map((key) => key.id)).toEqual(['k-2']));
      expect(ko.reported()).toBe('이미 삭제되었거나 없는 API 키입니다.');
      expect(ko.controller.state.deletingKeyId).toBeNull();
      root?.unmount();
      const en = await mountKeys('en', notFound());
      en.controller.actions.onConfirmDelete('k-1');
      await vi.waitFor(() => expect(en.controller.state.apiKeys.map((key) => key.id)).toEqual(['k-2']));
      expect(en.reported()).toBe('That API key no longer exists.');
    });

    it('closes only its own confirmation when its deletion ends, not one opened for another key meanwhile', async () => {
      let finish: (res: Response) => void = () => undefined;
      const remove = new Promise<Response>((resolve) => { finish = resolve; });
      const keys = await mountKeys('en', remove);
      keys.controller.actions.onConfirmDelete('k-1');
      keys.controller.actions.onRequestDelete('k-2');
      await vi.waitFor(() => expect(keys.controller.state.deletingKeyId).toBe('k-2'));
      finish(new Response(JSON.stringify({ success: true }), { status: 200 }));
      await vi.waitFor(() => expect(keys.controller.state.apiKeys.map((key) => key.id)).toEqual(['k-2']));
      expect(keys.controller.state.deletingKeyId).toBe('k-2');
    });

    it('is deleted by one request however often its confirmation is pressed while the first is running', async () => {
      let finish: (res: Response) => void = () => undefined;
      const remove = new Promise<Response>((resolve) => { finish = resolve; });
      const keys = await mountKeys('en', remove);
      const fetchMock = vi.mocked(fetch);
      keys.controller.actions.onConfirmDelete('k-1');
      keys.controller.actions.onConfirmDelete('k-1');
      finish(new Response(JSON.stringify({ success: true }), { status: 200 }));
      await vi.waitFor(() => expect(keys.controller.state.apiKeys).toHaveLength(1));
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
    });

    it('whose deletion fails with a 500 stays listed with its dialog open and the error in the dialog, not on the page, and a retry deletes it', async () => {
      let attempts = 0;
      const answer = keysAnswer(new Response());
      const ko = await mountController(
        'ko',
        (url, method) => {
          if (method !== 'DELETE') return answer(url, method);
          attempts += 1;
          return attempts === 1 ? new Response(JSON.stringify(routeBody('Failed to delete.')), { status: 500 }) : new Response(JSON.stringify({ success: true }), { status: 200 });
        },
        (report) => useApiKeysController(true, report),
        (c) => c.state.apiKeys.length === 2
      );
      ko.controller.actions.onRequestDelete('k-1');
      ko.controller.actions.onConfirmDelete('k-1');
      await vi.waitFor(() => expect(ko.controller.state.deleteKeyError).toBe('API 키를 삭제하지 못했습니다. 잠시 후 다시 시도하세요.'));
      expect(ko.reported()).toBeNull();
      expect(ko.controller.state.apiKeys).toHaveLength(2);
      expect(ko.controller.state.deletingKeyId).toBe('k-1');
      expect(ko.controller.state.deleteKeyPending).toBe(false);

      ko.controller.actions.onConfirmDelete('k-1');
      await vi.waitFor(() => expect(ko.controller.state.deletingKeyId).toBeNull());
      expect(ko.controller.state.deleteKeyError).toBeNull();
      expect(attempts).toBe(2);
    });

    it('clears the error of an earlier attempt when its dialog is opened again', async () => {
      const ko = await mountKeys('ko', new Response(JSON.stringify(routeBody('Failed to delete.')), { status: 500 }));
      ko.controller.actions.onRequestDelete('k-1');
      ko.controller.actions.onConfirmDelete('k-1');
      await vi.waitFor(() => expect(ko.controller.state.deleteKeyError).not.toBeNull());
      ko.controller.actions.onRequestDelete(null);
      await vi.waitFor(() => expect(ko.controller.state.deletingKeyId).toBeNull());
      ko.controller.actions.onRequestDelete('k-1');
      await vi.waitFor(() => expect(ko.controller.state.deleteKeyError).toBeNull());
    });

    const answerKeyRoutes = (keysList: Response, create: Response) => (url: string, method: string) => {
      if (method === 'POST') return create;
      if (url === '/api/keys/usage') return new Response(JSON.stringify({ success: true, usage: {} }), { status: 200 });
      return keysList;
    };
    const untyped = (status: number, error: string) => new Response(JSON.stringify(routeBody(error)), { status });
    const coded = (status: number, code: string, error: string) => new Response(JSON.stringify({ ...routeBody(error), code }), { status });
    const listed = () => new Response(JSON.stringify({ success: true, keys: [KEY] }), { status: 200 });

    it.each([
      ['an untyped 401 (the proxy, an older server)', () => untyped(401, 'Unauthorized: Sign in or valid API key required.')],
      ['a 401 with a code outside the closed list', () => coded(401, 'sign_in_required', 'Unauthorized: Sign in or valid API key required.')],
    ])('says to sign in when the key list is answered with %s', async (_label, answer) => {
      let reported: string | null = null;
      const report = (error: string | null) => { reported = error; };
      await mountController('ko', answerKeyRoutes(answer(), listed()), () => useApiKeysController(true, report), () => true);
      await vi.waitFor(() => expect(reported).toBe('계속하려면 로그인하세요.'));
    });

    const submit = async (create: Response, locale: TestLocale = 'ko') => {
      const keys = await mountController(locale, answerKeyRoutes(listed(), create), (report) => useApiKeysController(true, report), (c) => c.state.apiKeys.length === 1);
      keys.controller.actions.onGenerateKey({ preventDefault: noop } as React.FormEvent);
      await vi.waitFor(() => expect(keys.controller.state.isGeneratingKey).toBe(false));
      await vi.waitFor(() => expect(keys.reported()).not.toBeNull());
      return keys.reported();
    };

    it.each([
      [429, '짧은 시간에 요청이 너무 많았습니다. 잠시 후 다시 시도하세요.'],
      [503, '서비스를 잠시 사용할 수 없습니다. 잠시 후 다시 시도하세요.'],
    ])('words a key creation answered with an untyped %i by the one cause it names', async (status, sentence) => {
      expect(await submit(untyped(status, 'Too many requests'))).toBe(sentence);
    });

    it('words a key creation the route refused for its settings by the code, and an untyped 400 as "check what you entered"', async () => {
      expect(await submit(coded(400, 'invalid_key_settings', "Invalid scope 'admin'."))).toBe('API 키 설정을 확인하세요. 이름, 권한 범위, 주소 목록, 만료일 중 맞지 않는 값이 있습니다.');
      root?.unmount();
      expect(await submit(untyped(400, "Invalid scope 'admin'."))).toBe('요청을 처리하지 못했습니다. 입력한 내용과 고른 설정을 확인하세요.');
      root?.unmount();
      expect(await submit(untyped(500, 'connect ECONNREFUSED'))).toBe('API 키를 만들지 못했습니다. 잠시 후 다시 시도하세요.');
    });
  });

  it('marks a file as being deleted until its request ends, so a second click on its button sends no second DELETE', async () => {
    let finish: (res: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const answer = answerWith(0, '', () => pending);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => answer(url, init?.method ?? 'GET'));
    vi.stubGlobal('fetch', fetchMock);
    function FilesTab() {
      const files = useFilesAndDlqController(true, noop);
      return createElement(JobsHistoryPanel, {
        files: files.userFiles, deletingFileIds: files.deletingFileIds, loading: files.filesLoading,
        onRefresh: noop, onDeleteFile: (id: string) => { void files.handleDeleteFile(id); },
      });
    }
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    root.render(createElement(NextIntlClientProvider, { locale: 'en', messages: testMessages('en'), timeZone: 'UTC', children: createElement(FilesTab) }));
    const button = () => host.querySelector<HTMLButtonElement>('button[aria-label^="Delete"]');
    await vi.waitFor(() => expect(button()).not.toBeNull());
    button()!.click();
    const confirmButton = () => [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find((candidate) => candidate.textContent === 'Delete file');
    await vi.waitFor(() => expect(confirmButton()).toBeDefined());
    confirmButton()!.click();
    await vi.waitFor(() => expect(button()!.disabled).toBe(true));
    button()!.click();
    const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deletes()).toHaveLength(1);
    finish(new Response('{}', { status: 200 }));
    await vi.waitFor(() => expect(button()).toBeNull());
    expect(deletes()).toHaveLength(1);
    host.remove();
  });

  it('keeps the row and words the deletion that failed with a 500, not as a fault of the service in general', async () => {
    const ko = await mountDashboard('ko', answerWith(500, 'Failed to delete file.'));
    await ko.controller.handleDeleteFile('f-1');
    expect(ko.reported()).toBe('파일을 삭제하지 못했습니다. 잠시 후 다시 시도하세요.');
    expect(ko.controller.userFiles).toHaveLength(1);
    root?.unmount();
    const en = await mountDashboard('en', answerWith(500, 'Failed to delete file.'));
    await en.controller.handleDeleteFile('f-1');
    expect(en.reported()).toBe('Could not delete the file. Try again in a moment.');
  });

  it('words a refusal whose problem type this build does not know as "check what you entered", never with its detail', async () => {
    const typed = { type: 'https://convert.aquilaxk.site/api-docs/errors#retired-problem', status: 400, detail: 'Index entry 7 is dangling.' };
    const files = answerWith(0, '');
    const dashboard = await mountDashboard('ko', (url, method) => (method === 'GET' ? files(url, method) : new Response(JSON.stringify(typed), { status: 400 })));
    await dashboard.controller.handleDeleteFile('f-1');
    expect(dashboard.reported()).toBe('요청을 처리하지 못했습니다. 입력한 내용과 고른 설정을 확인하세요.');
  });
});

describe('the credits on the dashboard', () => {
  const freeUser = { id: 'u-free', email: 'free@example.com', name: 'Free', tier: 'free' } as User;
  const paidUser = { ...freeUser, id: 'u-paid', tier: 'paid' } as User;
  const overLimit = { tier: 'free' as const, period: 'day' as const, dailyLimit: FREE_DAILY_CREDITS, usedToday: FREE_DAILY_CREDITS + 5, remaining: 0, resetAt: 0, packageCredits: 0, promoCredits: 0};
  const panelOf = (user: User, quota: QuotaUsage | null, charges: ChargeEntry[] = []) => visibleText(renderDom(createElement(AccountQuotaPanel, { user, quota, apiKeys: [], charges })));

  const usageCount = (user: User, quota: QuotaUsage | null) =>
    visibleText(select(renderDom(createElement(AccountQuotaPanel, { user, quota, apiKeys: [], charges: [] })), 'div').find((div) => /^[\d,]+ \/ [\d,]+$/.test(visibleText(div)))!);

  it('states the free credits of the day while the usage has not loaded', () => {
    expect(usageCount(freeUser, null)).toBe(`0 / ${FREE_DAILY_CREDITS}`);
    expect(usageCount(paidUser, null)).toBe(`0 / ${FREE_DAILY_CREDITS}`);
  });

  it('counts the subscription period: its own label, the date of the next reset, the package balance and the monthly note on the usage strip', () => {
    const period = { tier: 'paid' as const, period: 'month' as const, dailyLimit: 1000, usedToday: 120, remaining: 880 + 250, resetAt: Date.UTC(2026, 11, 2, 8), packageCredits: 250, promoCredits: 0};
    expect(usageCount(paidUser, period)).toBe('120 / 1,000');
    const panel = panelOf(paidUser, period);
    expect(panel).toContain('Subscription credits this period');
    expect(panel).toContain('880 subscription credits left this period');
    expect(panel).toContain('Package credits');
    expect(panel).toContain('250 credits that do not expire');
    expect(panel).toContain('Dec 2, 2026');
    expect(panel).not.toContain('00:00 UTC');
    const strip = visibleText(renderDom(createElement(ApiKeysPanel, { state: { ...keysPanelState, quota: period }, actions: keysPanelActions })));
    expect(strip).toContain('Credits used this period');
    expect(strip).toContain('Subscription credits reset when your subscription renews.');
    expect(strip).not.toContain('midnight UTC');
  });

  it('states a free account with no package as having none', () => {
    const day = { tier: 'free' as const, period: 'day' as const, dailyLimit: FREE_DAILY_CREDITS, usedToday: 3, remaining: FREE_DAILY_CREDITS - 3, resetAt: Date.UTC(2026, 11, 2), packageCredits: 0, promoCredits: 0};
    const panel = panelOf(freeUser, day);
    expect(panel).toContain('Credits today');
    expect(panel).toContain(`${FREE_DAILY_CREDITS - 3} credits left today`);
    expect(panel).toContain('No package credits');
    expect(panel).toContain('No conversions have been charged yet.');
  });

  it('shows event credits as a separate line with the earliest expiry, and nothing when the account has none', () => {
    const base = { tier: 'free' as const, period: 'day' as const, dailyLimit: FREE_DAILY_CREDITS, usedToday: 0, remaining: FREE_DAILY_CREDITS + 30, resetAt: Date.UTC(2026, 11, 2), packageCredits: 0, promoCredits: 0 };
    const none = panelOf(freeUser, base);
    expect(none.split('Event credits')).toHaveLength(1);

    const ending = panelOf(freeUser, { ...base, promoCredits: 30, promoExpiresAt: Date.UTC(2026, 11, 31, 12) });
    expect(ending.split('Event credits')).toHaveLength(2);
    expect(ending.split('Event credits')[1]?.trimStart().startsWith('30')).toBe(true);
    expect(ending).toContain('Spent before package credits. Earliest expiry: Dec 31, 2026.');
    expect(ending).toContain('No package credits');
    expect(panelOf(freeUser, { ...base, promoCredits: 30 })).toContain('Spent before package credits. No expiry.');

    const korean = visibleText(renderDom(createElement(AccountQuotaPanel, { user: freeUser, quota: { ...base, promoCredits: 30, promoExpiresAt: Date.UTC(2026, 11, 31, 12) }, apiKeys: [], charges: [] }), 'ko'));
    expect(korean).toContain('이벤트 크레딧');
    expect(korean).toContain('충전 크레딧보다 먼저 사용합니다. 가장 빠른 만료일은');
  });

  it('lists the recent charges: the pair of formats, the credits, the minutes beyond the first and what came from the package', () => {
    const charges: ChargeEntry[] = [
      { at: Date.UTC(2026, 10, 13, 9, 5), from: 'docx', to: 'pdf', base: 2, surcharge: 2, credits: 4, fromPackage: 3 },
      { at: Date.UTC(2026, 10, 13, 9, 1), from: 'png', to: 'jpg', base: 1, credits: 1, fromPackage: 0 },
      { at: Date.UTC(2026, 10, 13, 8, 59), kind: 'batch', base: 6, credits: 6, fromPackage: 0 },
    ];
    const panel = panelOf(paidUser, { ...overLimit, tier: 'paid' }, charges);
    expect(panel).toContain('Recent charges');
    expect(panel).toContain('DOCX to PDF');
    expect(panel).toContain('2 credits and 2 for processing time');
    expect(panel).toContain('3 from your package');
    expect(panel).toContain('PNG to JPG');
    expect(panel).toContain('A batch of files');
    expect(panel).not.toContain('No conversions have been charged yet.');
    // The newest charge is first, and each row ends with the credits it cost.
    expect(panel.indexOf('DOCX to PDF')).toBeLessThan(panel.indexOf('PNG to JPG'));
    expect(charges.map((entry) => entry.credits)).toEqual([4, 1, 6]);
  });

  it('does not show the credits of an account whose address is not confirmed, and says when they are shown', () => {
    const day = { tier: 'free' as const, period: 'day' as const, dailyLimit: FREE_DAILY_CREDITS, usedToday: 0, remaining: FREE_DAILY_CREDITS, resetAt: Date.UTC(2026, 11, 2), packageCredits: 0, promoCredits: 0};
    const panel = visibleText(renderDom(createElement(AccountQuotaPanel, { user: freeUser, quota: day, apiKeys: [], charges: [], quotaUnavailable: true })));
    expect(panel).toContain('Shown once your email address is confirmed.');
    expect(panel).not.toContain('credits left today');
    expect(panel).not.toContain(`0 / ${FREE_DAILY_CREDITS}`);
    const strip = visibleText(renderDom(createElement(ApiKeysPanel, { state: { ...keysPanelState, quota: day }, actions: keysPanelActions, quotaUnavailable: true })));
    expect(strip).toContain('Shown once your email address is confirmed.');
    expect(strip).not.toContain('Credits left');
    const korean = visibleText(renderDom(createElement(ApiKeysPanel, { state: { ...keysPanelState, quota: day }, actions: keysPanelActions, quotaUnavailable: true }), 'ko'));
    expect(korean).toContain('이메일 주소를 확인하면 표시됩니다.');
  });

  it('never shows more credits used than the day allows, for a count made under a larger allowance before a deploy', () => {
    expect(usageCount(freeUser, overLimit)).toBe(`${FREE_DAILY_CREDITS} / ${FREE_DAILY_CREDITS}`);
    const strip = renderDom(createElement(ApiKeysPanel, { state: { ...keysPanelState, quota: overLimit }, actions: keysPanelActions }));
    const used = select(strip, 'span').find((span) => /text-accent-ink/.test(attrOf(span, 'class') ?? ''));
    expect(visibleText(used!)).toBe(String(FREE_DAILY_CREDITS));
  });
});
