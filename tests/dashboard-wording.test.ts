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
import type { ApiKey, QuotaUsage } from '../src/lib/api-keys/types';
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

describe('the free-mode account summary on the dashboard', () => {
  const freeUser = { id: 'u-free', email: 'free@example.com', name: 'Free', tier: 'free', emailVerified: true } as User;
  const unverifiedUser = { ...freeUser, id: 'u-unverified', emailVerified: false } as User;
  const activeKey = { id: 'k-1', userId: 'u-free', name: 'ci', prefix: 'ec_live_1', keyHash: 'h', createdAt: 0, status: 'active' } as ApiKey;
  const revokedKey = { ...activeKey, id: 'k-2', status: 'revoked' } as ApiKey;
  const cardValues = (dom: ReturnType<typeof renderDom>) =>
    select(dom, 'div')
      .filter((el) => (attrOf(el, 'class') ?? '').includes('text-2xl'))
      .map(visibleText);

  it('shows unlimited free conversions, active key count, and verified email status without credit or subscription UI', () => {
    const dom = renderDom(createElement(AccountQuotaPanel, { user: freeUser, apiKeys: [activeKey, revokedKey] }));
    expect(cardValues(dom)).toEqual(['Unlimited', '1', 'Verified']);
    expect(select(dom, 'a').map((a) => attrOf(a, 'href'))).toEqual(['/api-docs']);
    const panel = visibleText(dom);
    expect(panel).not.toContain('Credits today');
    expect(panel).not.toContain('Package credits');
    expect(panel).not.toContain('Event credits');
    expect(panel).not.toContain('Recent charges');
    expect(panel).not.toContain('Subscription');
    expect(panel).not.toContain('00:00 UTC');
    expect(panel).not.toContain('Plan: Free');
  });

  it('shows pending email verification status in English and Korean when emailVerified is false', () => {
    const enDom = renderDom(createElement(AccountQuotaPanel, { user: unverifiedUser, apiKeys: [] }), 'en');
    expect(cardValues(enDom)).toEqual(['Unlimited', '0', 'Pending']);
    const koDom = renderDom(createElement(AccountQuotaPanel, { user: unverifiedUser, apiKeys: [] }), 'ko');
    expect(cardValues(koDom)).toEqual(['무제한', '0', '확인 대기']);
    expect(visibleText(koDom)).not.toContain('크레딧');
  });

  it('hides the daily credit quota strip on the API keys tab', () => {
    const day: QuotaUsage = { tier: 'free', period: 'day', dailyLimit: FREE_DAILY_CREDITS, usedToday: 3, remaining: FREE_DAILY_CREDITS - 3, resetAt: Date.UTC(2026, 11, 2), packageCredits: 0, promoCredits: 0 };
    const dom = renderDom(createElement(ApiKeysPanel, { state: { ...keysPanelState, quota: day }, actions: keysPanelActions }));
    expect(select(dom, 'h2').map(visibleText)).toEqual(['API keys', 'Integration guide']);
    const strip = visibleText(dom);
    expect(strip).not.toContain('Credits used today');
    expect(strip).not.toContain('Credits left');
    expect(strip).not.toContain('midnight UTC');
  });
});
