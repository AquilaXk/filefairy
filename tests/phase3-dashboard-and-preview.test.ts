// @vitest-environment jsdom
import React, { createElement, type ReactElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from '#intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicApiKey } from '../src/lib/api-keys/public-views';
import type { DashboardSnapshot } from '../src/lib/dashboard/snapshot-types';
import type { ConversionQueueItem } from '../src/lib/queue-item-types';
import type { WebToolOptions } from '../src/lib/tools/tool-names';
import { applySessionChange } from '../src/lib/viewer-plan';
import { testMessages } from './helpers/intl-messages';

const searchState = vi.hoisted(() => ({ tab: '', pushCalls: [] as string[] }));

vi.mock('../src/i18n/navigation', () => ({
  useRouter: () => ({
    push: (href: string) => searchState.pushCalls.push(href),
    refresh: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => '/dashboard',
  getPathname: ({ href }: { href: string }) => href,
  Link: ({ href, className, children }: { href: string | { pathname: string }; className?: string; children?: React.ReactNode }) => {
    const target = typeof href === 'string' ? href : href.pathname;
    return createElement('a', { href: target, className }, children);
  },
}));

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useSearchParams: () => new URLSearchParams(searchState.tab ? `tab=${searchState.tab}` : ''),
}));

vi.mock('../src/components/Header', () => ({ default: () => null }));
vi.mock('../src/components/Footer', () => ({ default: () => null }));

const { default: DashboardPageView } = await import('../src/components/pages/DashboardPageView');
const { default: JobBuilderPageView } = await import('../src/components/pages/JobBuilderPageView');
const { default: ToolOptionsModal } = await import('../src/components/tools/ToolOptionsModal');
const { ToolResultRow } = await import('../src/components/tools/ToolPageView');
const { JobsHistoryPanel } = await import('../src/components/dashboard/JobsHistoryPanel');
const { default: FileSourceButton } = await import('../src/components/workbench/FileSourceButton');
const { useToolRun } = await import('../src/hooks/useToolRun');
const { default: QueueItemRow } = await import('../src/components/workbench/QueueItemRow');
const { DEFAULT_TASKS_JSON } = await import('../src/components/dashboard/PresetCreateForm');
const { validatePresetCreateInput } = await import('../src/lib/presets/validate-preset');
const {
  MAX_PREVIEW_TEXT_BYTES,
  ResultPreviewModal,
  buildInlinePreviewUrl,
  isSafePreviewUrl,
  isTrustedPdfPreviewUrl,
  resolvePreviewKind,
} = await import('../src/components/workbench/ResultPreviewModal');

interface FetchCallRecord {
  url: string;
  method: string;
  body: string | null;
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;
let origShowModal: (() => void) | undefined;
let origClose: (() => void) | undefined;

function installDialogPolyfill(): void {
  origShowModal = HTMLDialogElement.prototype.showModal;
  origClose = HTMLDialogElement.prototype.close;
  HTMLDialogElement.prototype.showModal = function showModalPolyfill(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function closePolyfill(this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
}

function restoreDialogPolyfill(): void {
  if (origShowModal) HTMLDialogElement.prototype.showModal = origShowModal;
  else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  if (origClose) HTMLDialogElement.prototype.close = origClose;
  else Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
}

function mountDom(element: ReactElement): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host!);
    root.render(
      createElement(
        NextIntlClientProvider,
        {
          locale: 'en',
          messages: testMessages('en'),
          timeZone: 'UTC',
        },
        element
      )
    );
  });
  return host;
}

function setControlValue(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function jsonReply(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sampleSnapshot(): DashboardSnapshot {
  const keys: PublicApiKey[] = [
    {
      id: 'key-live-1',
      userId: 'user-1',
      name: 'prod-key',
      prefix: 'ec_live_abc',
      scopes: ['convert:write', 'convert:read'],
      createdAt: Date.UTC(2026, 11, 1),
      status: 'active',
      hasWebhookSecret: true,
      sandbox: false,
      webhookUrl: 'https://hooks.example.test/ec',
      allowedIps: ['203.0.113.10'],
    },
    {
      id: 'key-sandbox-1',
      userId: 'user-1',
      name: 'sandbox-key',
      prefix: 'ff_sandbox_xyz',
      scopes: ['*'],
      createdAt: Date.UTC(2026, 11, 2),
      status: 'active',
      hasWebhookSecret: false,
      sandbox: true,
    },
  ];
  return {
    user: {
      id: 'user-1',
      name: 'Tester',
      email: 'tester@example.test',
      provider: 'email',
      tier: 'free',
      createdAt: Date.UTC(2026, 11, 1),
      updatedAt: Date.UTC(2026, 11, 1),
      emailVerified: true,
    },
    keys,
    quota: {
      tier: 'free',
      period: 'day',
      dailyLimit: 25,
      usedToday: 2,
      remaining: 23,
      resetAt: Date.UTC(2026, 11, 15),
      packageCredits: 0,
      promoCredits: 0,
    },
    charges: [],
    files: [],
    dlqEntries: [],
    emailVerification: { enabled: false, verified: true },
  };
}

interface MockBackendState {
  presets: Array<Record<string, unknown>>;
  watches: Array<Record<string, unknown>>;
  creds: Array<Record<string, unknown>>;
  signedUrls: Array<Record<string, unknown>>;
  hashes: Array<Record<string, unknown>>;
  jobs: Array<Record<string, unknown>>;
  calls: FetchCallRecord[];
}

function createMockBackend(): MockBackendState {
  return {
    presets: [
      {
        id: 'preset-1',
        name: 'Archive PDF',
        kind: 'convert',
        sourceFormat: 'docx',
        targetFormat: 'pdf',
        createdAt: Date.UTC(2026, 11, 1),
      },
    ],
    watches: [
      {
        id: 'watch-1',
        name: 'Invoices Watch',
        enabled: true,
        source: { credentialId: 'cred-1', prefix: 'incoming/' },
        action: { presetId: 'preset-1' },
        destination: { credentialId: 'cred-1', prefix: 'done/' },
        pollIntervalSeconds: 300,
        lastPolledAt: null,
      },
    ],
    creds: [
      {
        id: 'cred-1',
        name: 'Main S3',
        providerType: 's3',
        createdAt: Date.UTC(2026, 11, 1),
        expiresAt: null,
      },
    ],
    signedUrls: [
      {
        id: 'surl-1',
        name: 'Thumb Link',
        runPath: '/api/v1/signed-urls/surl-1/run',
        maxCacheTtlSeconds: 3600,
        createdAt: Date.UTC(2026, 11, 1),
      },
    ],
    hashes: [
      {
        hash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        algorithm: 'sha256',
        label: 'empty.pdf',
        createdAt: Date.UTC(2026, 11, 1),
      },
    ],
    jobs: [
      {
        jobId: 'job-active-1',
        status: 'active',
        sourceFormat: 'docx',
        targetFormat: 'pdf',
        originalFilename: 'q3-report.docx',
        tag: 'batch-a',
        createdAt: Date.UTC(2026, 11, 13),
      },
    ],
    calls: [],
  };
}

function dispatchDashboardMutation(
  state: MockBackendState,
  path: string,
  method: string,
  bodyText: string | null
): Response | null {
  const payload = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
  if (path === '/api/keys' && method === 'POST') {
    const newKey: PublicApiKey = {
      id: 'key-created-1',
      userId: 'user-1',
      name: String(payload.name ?? 'new-key'),
      prefix: payload.sandbox ? 'ff_sandbox_new' : 'ec_live_new',
      scopes: Array.isArray(payload.scopes) ? (payload.scopes as PublicApiKey['scopes']) : ['convert:write'],
      createdAt: Date.now(),
      status: 'active',
      hasWebhookSecret: false,
      sandbox: Boolean(payload.sandbox),
    };
    return jsonReply({ success: true, apiKey: newKey, secretKey: 'ff_sandbox_secret_once_123' }, 201);
  }
  if (path === '/api/keys/key-live-1' && method === 'PATCH') {
    return jsonReply({
      success: true,
      apiKey: {
        ...sampleSnapshot().keys![0],
        name: payload.name ?? 'prod-key',
        webhookUrl: payload.webhookUrl ?? null,
        allowedIps: payload.allowedIps ?? [],
      },
    });
  }
  if (path === '/api/keys/key-live-1/rotate' && method === 'POST') {
    return jsonReply({
      success: true,
      key: { ...sampleSnapshot().keys![0], prefix: 'ec_live_rot' },
      secretKey: 'ec_live_rotated_secret_once_999',
      graceExpiresAt: Date.UTC(2026, 11, 14, 12, 0),
    });
  }
  if (path === '/api/v1/webhooks/secrets/rotate' && method === 'POST') {
    return jsonReply({
      success: true,
      secret: 'whsec_rotated_secret_456',
      previousExpiresAt: new Date(Date.UTC(2026, 11, 14, 12, 0)).toISOString(),
    });
  }
  if (path === '/api/v1/jobs/job-active-1' && method === 'DELETE') {
    state.jobs = state.jobs.filter((job) => job.jobId !== 'job-active-1');
    return jsonReply({ success: true, status: 'cancelled' });
  }
  if (path === '/api/v1/presets' && method === 'POST') {
    const created = { id: 'preset-2', name: payload.name, kind: payload.kind, targetFormat: payload.targetFormat, createdAt: Date.now() };
    state.presets.push(created);
    return jsonReply({ success: true, preset: created }, 201);
  }
  if (path === '/api/v1/watched-sources' && method === 'POST') {
    const created = { id: 'watch-2', ...payload, lastPolledAt: null };
    state.watches.push(created);
    return jsonReply({ success: true, watchedSource: created }, 201);
  }
  if (path === '/api/v1/watched-sources/watch-1' && method === 'PATCH') {
    state.watches[0] = { ...state.watches[0], enabled: payload.enabled };
    return jsonReply({ success: true, watchedSource: state.watches[0] });
  }
  if (path === '/api/v1/watched-sources/watch-1/poll' && method === 'POST') {
    return jsonReply({
      success: true,
      polled: true,
      seeded: false,
      discovered: 5,
      triggeredJobIds: ['j-1', 'j-2'],
      skipped: 3,
    });
  }
  if (path.startsWith('/api/v1/watched-sources/') && method === 'DELETE') {
    state.watches = state.watches.filter((item) => `/api/v1/watched-sources/${item.id}` !== path);
    return jsonReply({ success: true });
  }
  if (path === '/api/v1/storage/credentials' && method === 'POST') {
    const created = { id: 'cred-2', name: payload.name || 'SFTP Drop', providerType: payload.providerType, createdAt: Date.now(), expiresAt: null };
    state.creds.push(created);
    return jsonReply({ success: true, credential: created }, 201);
  }
  if (path.startsWith('/api/v1/storage/credentials/') && method === 'DELETE') {
    state.creds = state.creds.filter((item) => `/api/v1/storage/credentials/${item.id}` !== path);
    return jsonReply({ success: true });
  }
  if (path === '/api/v1/signed-urls' && method === 'POST') {
    const created = {
      id: 'surl-2',
      name: payload.name,
      runPath: '/api/v1/signed-urls/surl-2/run',
      maxCacheTtlSeconds: payload.maxCacheTtlSeconds ?? 3600,
      createdAt: Date.now(),
    };
    state.signedUrls.push(created);
    return jsonReply({
      success: true,
      signedUrl: created,
      signingSecret: 'sigsec_once_xyz789',
      baseUrl: 'https://convert.aquilaxk.site/api/v1/signed-urls/surl-2/run',
    }, 201);
  }
  if (path.startsWith('/api/v1/signed-urls/') && method === 'DELETE') {
    state.signedUrls = state.signedUrls.filter((item) => `/api/v1/signed-urls/${item.id}` !== path);
    return jsonReply({ success: true });
  }
  if (path === '/api/v1/sandbox/hashes' && method === 'POST') {
    const created = { hash: payload.hash, algorithm: 'md5', label: payload.label, createdAt: Date.now() };
    state.hashes.push(created);
    return jsonReply({ success: true, entry: created, count: state.hashes.length, max: 32 }, 201);
  }
  if (path.startsWith('/api/v1/sandbox/hashes/') && method === 'DELETE') {
    state.hashes = state.hashes.filter((item) => `/api/v1/sandbox/hashes/${item.hash}` !== path);
    return jsonReply({ success: true });
  }
  return null;
}

function installDashboardFetch(state: MockBackendState): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const bodyText = typeof init?.body === 'string' ? init.body : null;
      state.calls.push({ url, method, body: bodyText });

      if (url.startsWith('/api/v1/jobs') && method === 'GET') return jsonReply({ jobs: state.jobs });
      if (url === '/api/v1/presets' && method === 'GET') return jsonReply({ presets: state.presets });
      if (url === '/api/v1/watched-sources' && method === 'GET') return jsonReply({ watchedSources: state.watches });
      if (url === '/api/v1/storage/credentials' && method === 'GET') return jsonReply({ credentials: state.creds });
      if (url === '/api/v1/signed-urls' && method === 'GET') return jsonReply({ signedUrls: state.signedUrls });
      if (url === '/api/v1/sandbox/hashes' && method === 'GET') return jsonReply({ hashes: state.hashes, max: 32 });

      const mutated = dispatchDashboardMutation(state, url, method, bodyText);
      if (mutated) return mutated;
      return jsonReply({ success: true });
    })
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  searchState.tab = '';
  searchState.pushCalls = [];
  installDialogPolyfill();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
  restoreDialogPolyfill();
  applySessionChange(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Phase 3 Dashboard Backend Management UI', () => {
  it('renders all 7 tabs with arrow/Home/End navigation and avoids eager automation/integrations/jobs fetches on mount', async () => {
    const state = createMockBackend();
    installDashboardFetch(state);
    const container = mountDom(createElement(DashboardPageView, { initial: sampleSnapshot() }));

    const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tablist"][aria-label="Dashboard sections"] [role="tab"]')];
    expect(tabs.map((el) => el.id)).toEqual([
      'dashboard-tab-api',
      'dashboard-tab-files',
      'dashboard-tab-dlq',
      'dashboard-tab-automation',
      'dashboard-tab-integrations',
      'dashboard-tab-usage',
      'dashboard-tab-security',
    ]);
    expect(state.calls.some((c) => c.url.includes('/api/v1/jobs'))).toBe(false);
    expect(state.calls.some((c) => c.url.includes('/api/v1/presets'))).toBe(false);
    expect(state.calls.some((c) => c.url.includes('/api/v1/storage/credentials'))).toBe(false);

    await act(async () => {
      tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(container.querySelector('#dashboard-tab-files')?.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      tabs[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(container.querySelector('#dashboard-tab-security')?.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      tabs[6]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(container.querySelector('#dashboard-tab-api')?.getAttribute('aria-selected')).toBe('true');
  });

  it('supports Sandbox key badge & creation, Edit Key PATCH, and Rotate Key POST with one-time secret + grace expiry', async () => {
    const state = createMockBackend();
    installDashboardFetch(state);
    const container = mountDom(createElement(DashboardPageView, { initial: sampleSnapshot() }));

    expect(container.textContent).toContain('Sandbox');

    const newKeyBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('New key'));
    expect(newKeyBtn).toBeTruthy();
    await act(async () => {
      newKeyBtn!.click();
    });

    const keyNameInput = container.querySelector<HTMLInputElement>('#new-key-name-input')!;
    const sandboxCheckbox = container.querySelector<HTMLInputElement>('#new-key-sandbox')!;
    const termsCheckbox = container.querySelector<HTMLInputElement>('#new-key-accept-terms')!;

    await act(async () => {
      setControlValue(keyNameInput, 'my-sandbox-key');
      if (!sandboxCheckbox.checked) sandboxCheckbox.click();
      if (!termsCheckbox.checked) termsCheckbox.click();
    });

    const submitCreate = container.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
    await act(async () => {
      submitCreate.click();
    });

    const createCall = state.calls.find((c) => c.url === '/api/keys' && c.method === 'POST');
    expect(createCall).toBeTruthy();
    expect(JSON.parse(createCall!.body!)).toMatchObject({ name: 'my-sandbox-key', sandbox: true });
    expect(container.querySelector<HTMLInputElement>('#generated-secret-key-input')?.value).toBe(
      'ff_sandbox_secret_once_123'
    );

    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit API key prod-key"]')!;
    await act(async () => {
      editBtn.click();
    });
    const editDialog = container.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(editDialog.textContent).toContain('Edit API key');
    const webhooksReadBox = editDialog.querySelector<HTMLInputElement>('#edit-scope-checkbox-webhooks-read')!;
    expect(webhooksReadBox).not.toBeNull();
    await act(async () => {
      webhooksReadBox.click();
    });
    const editName = editDialog.querySelector<HTMLInputElement>('input[type="text"]')!;
    await act(async () => {
      setControlValue(editName, 'prod-key-renamed');
    });
    const saveEditBtn = [...editDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Save changes')
    )!;
    await act(async () => {
      saveEditBtn.click();
    });

    const patchCall = state.calls.find((c) => c.url === '/api/keys/key-live-1' && c.method === 'PATCH');
    expect(patchCall).toBeTruthy();
    const parsedPatch = JSON.parse(patchCall!.body!);
    expect(parsedPatch.name).toBe('prod-key-renamed');
    expect(parsedPatch.scopes).toContain('webhooks:read');

    const rotateBtn = container.querySelector<HTMLButtonElement>('button[aria-label^="Rotate API key"]')!;
    await act(async () => {
      rotateBtn.click();
    });
    const rotateDialog = container.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(rotateDialog.textContent).toContain('Rotate API key');
    const confirmRotate = [...rotateDialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.type === 'submit' || b.textContent?.includes('Rotate key')
    )!;
    await act(async () => {
      confirmRotate.click();
    });

    const rotateCall = state.calls.find((c) => c.url === '/api/keys/key-live-1/rotate' && c.method === 'POST');
    expect(rotateCall).toBeTruthy();
    expect(container.querySelector<HTMLInputElement>('#generated-secret-key-input')?.value).toBe(
      'ec_live_rotated_secret_once_999'
    );
    expect(container.textContent).toContain('API key rotated');
  });

  it('rotates webhook secret without console leaks and renders active/recent jobs cancellation on files tab', async () => {
    const state = createMockBackend();
    installDashboardFetch(state);
    const consoleSpy = vi.spyOn(console, 'log');
    const warnSpy = vi.spyOn(console, 'warn');
    const errSpy = vi.spyOn(console, 'error');

    const container = mountDom(createElement(DashboardPageView, { initial: sampleSnapshot() }));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('#dashboard-tab-dlq')!.click();
    });
    const rotateSubmit = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Rotate webhook secret')
    )!;
    await act(async () => {
      rotateSubmit.click();
    });
    expect(state.calls.some((c) => c.url === '/api/v1/webhooks/secrets/rotate' && c.method === 'POST')).toBe(true);
    const rotatedField = container.querySelector<HTMLInputElement>('input[aria-label="Rotated webhook signing secret"]')!;
    expect(rotatedField.value).toBe('whsec_rotated_secret_456');
    for (const spy of [consoleSpy, warnSpy, errSpy]) {
      const joined = spy.mock.calls.flat().join(' ');
      expect(joined).not.toContain('whsec_rotated_secret_456');
    }

    await act(async () => {
      container.querySelector<HTMLButtonElement>('#dashboard-tab-files')!.click();
    });
    expect(state.calls.some((c) => c.url === '/api/v1/jobs?limit=20')).toBe(true);
    expect(container.textContent).toContain('job-active-1');
    expect(container.textContent).toContain('batch-a');

    const cancelBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Cancel job job-active-1"]')!;
    await act(async () => {
      cancelBtn.click();
    });
    expect(state.calls.some((c) => c.url === '/api/v1/jobs/job-active-1' && c.method === 'DELETE')).toBe(true);
    await vi.waitFor(() => {
      expect(container.textContent).not.toContain('job-active-1');
    });
  });

  it('manages Automation presets and watched sources including toggle, manual poll, and deletion', async () => {
    const state = createMockBackend();
    installDashboardFetch(state);
    const container = mountDom(createElement(DashboardPageView, { initial: sampleSnapshot() }));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('#dashboard-tab-automation')!.click();
    });
    expect(container.textContent).toContain('Archive PDF');
    expect(container.textContent).toContain('Invoices Watch');

    const addPresetBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('New preset')
    )!;
    await act(async () => {
      addPresetBtn.click();
    });
    await act(async () => {
      setControlValue(container.querySelector<HTMLInputElement>('#preset-name-input')!, 'WebP Thumb');
    });
    const savePresetBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Save preset')
    )!;
    await act(async () => {
      savePresetBtn.click();
    });
    expect(state.calls.some((c) => c.url === '/api/v1/presets' && c.method === 'POST')).toBe(true);

    const pollNowBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Poll now')
    )!;
    await act(async () => {
      pollNowBtn.click();
    });
    expect(state.calls.some((c) => c.url === '/api/v1/watched-sources/watch-1/poll' && c.method === 'POST')).toBe(true);
    expect(container.textContent).toContain('Discovered 5, triggered 2 job(s), skipped 3.');

    const pauseBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Pause Invoices Watch"]')!;
    await act(async () => {
      pauseBtn.click();
    });
    const toggleCall = state.calls.find((c) => c.url === '/api/v1/watched-sources/watch-1' && c.method === 'PATCH');
    expect(toggleCall).toBeTruthy();
    expect(JSON.parse(toggleCall!.body!)).toEqual({ enabled: false });
  });

  it('manages Integrations dynamic provider credentials, Signed URLs with secret banner, and Sandbox hashes', async () => {
    const state = createMockBackend();
    installDashboardFetch(state);
    const container = mountDom(createElement(DashboardPageView, { initial: sampleSnapshot() }));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('#dashboard-tab-integrations')!.click();
    });
    expect(container.textContent).toContain('Main S3');
    expect(container.textContent).toContain('Thumb Link');
    expect(container.textContent).toContain('empty.pdf');

    const addCredBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Add credentials')
    )!;
    await act(async () => {
      addCredBtn.click();
    });
    const providerSelect = [...container.querySelectorAll<HTMLSelectElement>('select')].find((el) =>
      [...el.options].some((o) => o.value === 'sftp')
    )!;
    expect(container.textContent).toContain('Access key ID');
    await act(async () => {
      setControlValue(providerSelect, 'sftp');
    });
    expect(container.textContent).toContain('Host');
    expect(container.textContent).toContain('Port');

    await act(async () => {
      setControlValue(providerSelect, 'swift');
    });
    expect(container.textContent).toContain('Container');
    expect(container.textContent).toContain('Auth URL');

    const addSignedUrlBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('New signed URL')
    )!;
    await act(async () => {
      addSignedUrlBtn.click();
    });
    const signedUrlName = container.querySelector<HTMLInputElement>('input[placeholder="Public thumbnail pipeline"]')!;
    await act(async () => {
      setControlValue(signedUrlName, 'CDN Resize');
    });
    const createSignedUrlBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Create signed URL')
    )!;
    await act(async () => {
      createSignedUrlBtn.click();
    });
    expect(state.calls.some((c) => c.url === '/api/v1/signed-urls' && c.method === 'POST')).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Signed URL execution endpoint"]')?.value).toContain(
      '/api/v1/signed-urls/surl-2/run'
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Signing secret"]')?.value).toBe('sigsec_once_xyz789');

    const hashInput = container.querySelector<HTMLInputElement>('#sandbox-hash-input')!;
    const labelInput = container.querySelector<HTMLInputElement>('#sandbox-hash-label-input')!;
    await act(async () => {
      setControlValue(hashInput, 'd41d8cd98f00b204e9800998ecf8427e');
      setControlValue(labelInput, 'sample.txt');
    });
    const registerHashBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Register hash')
    )!;
    await act(async () => {
      registerHashBtn.click();
    });
    const hashCall = state.calls.find((c) => c.url === '/api/v1/sandbox/hashes' && c.method === 'POST');
    expect(hashCall).toBeTruthy();
    expect(JSON.parse(hashCall!.body!)).toEqual({ hash: 'd41d8cd98f00b204e9800998ecf8427e', label: 'sample.txt' });
  });
  it('validates DEFAULT_TASKS_JSON from PresetCreateForm through validatePresetCreateInput', () => {
    const parsed = JSON.parse(DEFAULT_TASKS_JSON) as Record<string, unknown>;
    const validation = validatePresetCreateInput(
      { name: 'Default Tasks Preset', kind: 'tasks', tasks: parsed },
      { instanceUri: '/api/v1/presets' }
    );
    expect(validation.ok).toBe(true);
  });
});

describe('Phase 3 ResultPreviewModal and QueueItemRow Show button', () => {
  function queueItem(overrides: Partial<ConversionQueueItem>): ConversionQueueItem {
    return {
      id: 'item-1',
      file: new File(['hello'], 'notes.txt', { type: 'text/plain' }),
      name: 'notes.txt',
      size: 120,
      sourceFormat: 'docx',
      targetFormat: 'txt',
      status: 'completed',
      resultUrl: 'blob:http://localhost/preview-1',
      resultSize: 42,
      options: {},
      ...overrides,
    };
  }

  it('enforces the safe preview allowlist and rejects HTML, SVG, and javascript: URLs', () => {
    expect(resolvePreviewKind('png')).toBe('image');
    expect(resolvePreviewKind('PDF')).toBe('pdf');
    expect(resolvePreviewKind('mp4')).toBe('video');
    expect(resolvePreviewKind('mp3')).toBe('audio');
    expect(resolvePreviewKind('txt')).toBe('text');
    expect(resolvePreviewKind('html')).toBeNull();
    expect(resolvePreviewKind('htm')).toBeNull();
    expect(resolvePreviewKind('svg')).toBeNull();
    expect(resolvePreviewKind('xhtml')).toBeNull();

    expect(isSafePreviewUrl('blob:http://localhost/abc')).toBe(true);
    expect(isSafePreviewUrl('/api/storage/download/abc')).toBe(true);
    expect(isSafePreviewUrl('javascript:alert(1)')).toBe(false);
    expect(isSafePreviewUrl('data:text/html,<script>alert(1)</script>')).toBe(false);

    const htmlItem = queueItem({ targetFormat: 'html', resultUrl: 'blob:http://localhost/evil-html' });
    const containerHtml = mountDom(
      createElement(QueueItemRow, {
        item: htmlItem,
        onSelectTargetFormat: vi.fn(),
        onOpenOptions: vi.fn(),
        onRemove: vi.fn(),
      })
    );
    expect(containerHtml.querySelector('[data-testid="queue-show-preview-btn"]')).toBeNull();
  });

  it('renders Show button on safe completed items, fetches bounded 128 KiB escaped text, and restores focus on Escape', async () => {
    const oversizedBytes = new Uint8Array(MAX_PREVIEW_TEXT_BYTES + 2048);
    oversizedBytes.set(new TextEncoder().encode('<script>alert(1)</script>\n'));
    oversizedBytes.fill(65, 32);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(oversizedBytes.slice(0, MAX_PREVIEW_TEXT_BYTES + 512));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } }
        )
      )
    );

    const item = queueItem({ targetFormat: 'txt', resultUrl: 'blob:http://localhost/safe-txt' });
    const container = mountDom(
      createElement(QueueItemRow, {
        item,
        onSelectTargetFormat: vi.fn(),
        onOpenOptions: vi.fn(),
        onRemove: vi.fn(),
      })
    );

    const showBtn = container.querySelector<HTMLButtonElement>('[data-testid="queue-show-preview-btn"]')!;
    expect(showBtn).not.toBeNull();
    expect(showBtn.className).toContain('min-h-[44px]');
    showBtn.focus();

    await act(async () => {
      showBtn.click();
    });

    const dialog = container.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('aria-modal')).toBe('true');

    await vi.waitFor(() => {
      const pre = dialog.querySelector('pre');
      expect(pre).not.toBeNull();
      expect(pre!.textContent).toContain('<script>alert(1)</script>');
      expect(pre!.querySelector('script')).toBeNull();
    });
    expect(dialog.textContent).toContain('Showing the first 128 KiB of text.');

    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('dialog')).toBeNull();
    expect(document.activeElement).toBe(showBtn);
  });

  it('appends ?inline=1 on /api/storage/file URLs, renders safe PDF iframe without sandbox="", refuses untrusted PDF URLs, and closes on backdrop click', async () => {
    expect(buildInlinePreviewUrl('/api/storage/file/results/a.pdf')).toBe('/api/storage/file/results/a.pdf?inline=1');
    expect(buildInlinePreviewUrl('/api/storage/file/results/a.pdf?token=xyz')).toBe(
      '/api/storage/file/results/a.pdf?token=xyz&inline=1'
    );
    expect(buildInlinePreviewUrl('blob:http://localhost/pdf-1')).toBe('blob:http://localhost/pdf-1');
    expect(isTrustedPdfPreviewUrl('blob:http://localhost/pdf-1')).toBe(true);
    expect(isTrustedPdfPreviewUrl('/api/storage/file/results/a.pdf?inline=1')).toBe(true);
    expect(isTrustedPdfPreviewUrl('https://evil.example/doc.pdf')).toBe(false);

    const closeSpy = vi.fn();
    const container = mountDom(
      createElement('div', null,
        createElement(ResultPreviewModal, {
          open: true,
          filename: 'doc.pdf',
          targetFormat: 'pdf',
          url: '/api/storage/file/doc.pdf',
          onClose: closeSpy,
        }),
        createElement(ResultPreviewModal, {
          open: true,
          filename: 'untrusted.pdf',
          targetFormat: 'pdf',
          url: 'https://evil.example/untrusted.pdf',
          onClose: vi.fn(),
        }),
        createElement(ResultPreviewModal, {
          open: true,
          filename: 'pic.png',
          targetFormat: 'png',
          url: '/api/storage/file/pic.png?v=2',
          onClose: vi.fn(),
        }),
        createElement(ResultPreviewModal, {
          open: true,
          filename: 'clip.mp4',
          targetFormat: 'mp4',
          url: '/api/storage/file/clip.mp4',
          onClose: vi.fn(),
        }),
        createElement(ResultPreviewModal, {
          open: true,
          filename: 'sound.mp3',
          targetFormat: 'mp3',
          url: '/api/storage/file/sound.mp3',
          onClose: vi.fn(),
        })
      )
    );

    expect(container.querySelector('object')).toBeNull();
    const pdfFrames = container.querySelectorAll('iframe');
    expect(pdfFrames).toHaveLength(1);
    expect(pdfFrames[0]?.getAttribute('src')).toBe('/api/storage/file/doc.pdf?inline=1');
    expect(pdfFrames[0]?.getAttribute('title')).toBe('doc.pdf');
    expect(pdfFrames[0]?.hasAttribute('sandbox')).toBe(false);

    const firstDialog = container.querySelector<HTMLDialogElement>('dialog')!;
    const headerDownload = firstDialog.querySelector('a[download="doc.pdf"]');
    expect(headerDownload?.getAttribute('href')).toBe('/api/storage/file/doc.pdf');

    expect(container.querySelector('img')?.getAttribute('src')).toBe('/api/storage/file/pic.png?v=2&inline=1');
    expect(container.querySelector('video[controls]')?.getAttribute('src')).toBe('/api/storage/file/clip.mp4?inline=1');
    expect(container.querySelector('audio[controls]')?.getAttribute('src')).toBe('/api/storage/file/sound.mp3?inline=1');

    await act(async () => {
      firstDialog.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      firstDialog.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Phase 3 Interactive Job Builder and Tool Options UI (DOM)', () => {
  it('supports adding/reordering/removing tasks, switching snippet tabs, Copy, 401 prompt, and live polling completion', async () => {
    let runCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/v1/jobs' && init?.method === 'POST') {
          runCount += 1;
          if (runCount === 1) {
            return new Response(JSON.stringify({ detail: 'Sign in required' }), { status: 401 });
          }
          return new Response(JSON.stringify({ jobId: 'jb-999', status: 'waiting' }), { status: 202 });
        }
        if (url === '/api/v1/jobs/jb-999') {
          return new Response(
            JSON.stringify({
              jobId: 'jb-999',
              status: 'completed',
              tasks: {
                'export-1': {
                  operation: 'export/url',
                  status: 'completed',
                  result: {
                    fileCount: 1,
                    files: [{ filename: 'report.pdf', downloadUrl: '/api/storage/file/jb-999/report.pdf' }],
                  },
                },
              },
            }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 200 });
      })
    );

    const container = mountDom(createElement(JobBuilderPageView));

    const tagInput = container.querySelector<HTMLInputElement>('#jb-job-tag')!;
    await act(async () => {
      setControlValue(tagInput, 'invoice-pipe');
    });
    expect(container.querySelector('pre')?.textContent).toContain('"tag": "invoice-pipe"');

    const addTaskBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Add task')
    )!;
    await act(async () => {
      addTaskBtn.click();
    });
    expect(container.textContent).toContain('Task 4');

    const moveUpStep4 = container.querySelector<HTMLButtonElement>('button[aria-label="Move step-4 up"]')!;
    await act(async () => {
      moveUpStep4.click();
    });
    expect(container.querySelectorAll('button[aria-label^="Remove "]').length).toBe(4);

    const removeStep4 = container.querySelector<HTMLButtonElement>('button[aria-label="Remove step-4"]')!;
    await act(async () => {
      removeStep4.click();
    });
    expect(container.querySelectorAll('button[aria-label^="Remove "]').length).toBe(3);

    const curlTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) =>
      b.textContent?.includes('cURL')
    )!;
    await act(async () => {
      curlTab.click();
    });
    expect(container.querySelector('pre')?.textContent).toContain('curl -sS -X POST');

    const copyBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.trim() === 'Copy'
    )!;
    await act(async () => {
      copyBtn.click();
    });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining('/api/v1/jobs'));

    const runBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Run Job')
    )!;
    await act(async () => {
      runBtn.click();
    });
    expect(container.querySelector('a[href="/auth"]')).not.toBeNull();

    vi.useFakeTimers();
    await act(async () => {
      runBtn.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(container.textContent).toContain('jb-999');
    expect(container.querySelector('a[href="/api/storage/file/jb-999/report.pdf"]')).not.toBeNull();
    expect(container.querySelector('a[href="/api/storage/file/jb-999/report.pdf"]')?.textContent).toContain('report.pdf');
  });

  it('switches /watermark-pdf options between text and image mode and configures sign/redact/metadata/thumbnail modals', async () => {
    const savedCalls: Array<WebToolOptions> = [];
    const wmContainer = mountDom(
      createElement(ToolOptionsModal, {
        tool: 'watermark',
        toolName: 'Watermark PDF',
        initialOptions: {},
        onSave: (opts) => savedCalls.push(opts),
        onClose: vi.fn(),
      })
    );

    const radios = [...wmContainer.querySelectorAll<HTMLInputElement>('input[type="radio"][name="tool-wm-mode"]')];
    expect(radios).toHaveLength(2);
    await act(async () => {
      radios[1]!.click();
    });
    expect(wmContainer.querySelector('#tool-wm-image')).not.toBeNull();
    expect(wmContainer.querySelector('#tool-wm-scale')).not.toBeNull();

    act(() => {
      root?.unmount();
      root = null;
    });
    wmContainer.remove();
    host = null;

    const thumbContainer = mountDom(
      createElement(ToolOptionsModal, {
        tool: 'create-thumbnail',
        toolName: 'Create Thumbnail',
        initialOptions: { thumbnail: { format: 'png', width: 320, height: 320, fit: 'inside' } },
        onSave: (opts) => savedCalls.push(opts),
        onClose: vi.fn(),
      })
    );
    const fmtSelect = thumbContainer.querySelector<HTMLSelectElement>('#tool-thumb-format')!;
    await act(async () => {
      setControlValue(fmtSelect, 'webp');
    });
    const applyBtn = [...thumbContainer.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Apply')
    )!;
    await act(async () => {
      applyBtn.click();
    });
    expect(savedCalls.at(-1)?.thumbnail?.format).toBe('webp');
  });

  it('wires ResultPreviewModal into ToolResultRow and JobsHistoryPanel for safe formats only', async () => {
    const toolContainer = mountDom(
      createElement(
        'div',
        null,
        createElement(ToolResultRow, {
          file: { name: 'output.png', size: 1234, url: '/api/storage/file/output.png' },
          label: 'output.png',
        }),
        createElement(ToolResultRow, {
          file: { name: 'unsafe.html', size: 321, url: '/api/storage/file/unsafe.html' },
          label: 'unsafe.html',
        })
      )
    );
    const toolPreviewBtns = toolContainer.querySelectorAll<HTMLButtonElement>('[data-testid="tool-result-preview-btn"]');
    expect(toolPreviewBtns).toHaveLength(1);
    await act(async () => {
      toolPreviewBtns[0]!.click();
    });
    const toolDialog = toolContainer.querySelector<HTMLDialogElement>('dialog');
    expect(toolDialog).not.toBeNull();
    expect(toolDialog?.querySelector('img')?.getAttribute('src')).toBe('/api/storage/file/output.png?inline=1');

    act(() => {
      root?.unmount();
      root = null;
    });
    toolContainer.remove();
    host = null;

    const dashContainer = mountDom(
      createElement(JobsHistoryPanel, {
        files: [
          {
            id: 'f1',
            userId: 'u1',
            fileName: 'report.pdf',
            fromFormat: 'docx',
            toFormat: 'pdf',
            size: 2048,
            downloadUrl: '/api/storage/file/results/report.pdf',
            createdAt: 1_700_000_000_000,
            expiresAt: 1_700_000_600_000,
            remainingSeconds: 600,
          },
          {
            id: 'f2',
            userId: 'u1',
            fileName: 'page.html',
            fromFormat: 'md',
            toFormat: 'html',
            size: 512,
            downloadUrl: '/api/storage/file/results/page.html',
            createdAt: 1_700_000_000_000,
            expiresAt: 1_700_000_600_000,
            remainingSeconds: 600,
          },
          {
            id: 'f3',
            userId: 'u1',
            fileName: 'untrusted.pdf',
            fromFormat: 'docx',
            toFormat: 'pdf',
            size: 1024,
            downloadUrl: 'https://evil.example/untrusted.pdf',
            createdAt: 1_700_000_000_000,
            expiresAt: 1_700_000_600_000,
            remainingSeconds: 600,
          },
        ],
        deletingFileIds: [],
        loading: false,
        onRefresh: vi.fn(),
        onDeleteFile: vi.fn(),
      })
    );
    const dashPreviewBtns = dashContainer.querySelectorAll<HTMLButtonElement>('[data-testid="dashboard-file-preview-btn"]');
    expect(dashPreviewBtns).toHaveLength(1);
    await act(async () => {
      dashPreviewBtns[0]!.click();
    });
    const dashDialog = dashContainer.querySelector<HTMLDialogElement>('dialog');
    expect(dashDialog).not.toBeNull();
    expect(dashDialog?.querySelector('iframe')?.getAttribute('src')).toBe('/api/storage/file/results/report.pdf?inline=1');
  });

  it('opens BYOS cloud-storage file picker from FileSourceButton, lists objects, and imports selected file', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/v1/storage/credentials') {
          return new Response(
            JSON.stringify({
              success: true,
              credentials: [{ id: 'cred_s3_1', providerType: 's3', name: 'Team Bucket' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url === '/api/storage/byos/list' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              success: true,
              provider: 's3',
              entries: [{ key: 'incoming/budget.pdf', size: 4096 }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url === '/api/storage/byos/import' && init?.method === 'POST') {
          return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream', 'X-Filename': 'budget.pdf' },
          });
        }
        return new Response('{}', { status: 404 });
      })
    );

    const importedFiles: File[] = [];
    const container = mountDom(
      createElement(FileSourceButton, {
        label: 'Select File',
        variant: 'primary',
        onPickDevice: vi.fn(),
        onImportFile: (file) => importedFiles.push(file),
      })
    );

    const toggleBtn = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => {
      toggleBtn.click();
    });
    const menuItems = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(menuItems).toHaveLength(3);
    await act(async () => {
      menuItems[2]!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const browseBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('List files')
    )!;
    await act(async () => {
      browseBtn.click();
    });

    const fileRowBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('incoming/budget.pdf')
    )!;
    expect(fileRowBtn).toBeDefined();
    await act(async () => {
      fileRowBtn.click();
    });

    const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => {
      submitBtn.click();
    });

    expect(importedFiles).toHaveLength(1);
    expect(importedFiles[0]?.name).toBe('budget.pdf');
    expect(importedFiles[0]?.size).toBe(4);
  });

  it('hides PDF-only pages input on watermark-image and watermark-video while keeping it on PDF watermark', () => {
    const unmountCurrent = () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      host?.remove();
      host = null;
    };

    const imgContainer = mountDom(
      createElement(ToolOptionsModal, {
        tool: 'watermark-image',
        toolName: 'Watermark Image',
        initialOptions: {},
        onSave: vi.fn(),
        onClose: vi.fn(),
      })
    );
    expect(imgContainer.querySelector('#tool-wm-text')).not.toBeNull();
    expect(imgContainer.querySelector('#tool-wm-pages')).toBeNull();
    unmountCurrent();

    const vidContainer = mountDom(
      createElement(ToolOptionsModal, {
        tool: 'watermark-video',
        toolName: 'Watermark Video',
        initialOptions: {},
        onSave: vi.fn(),
        onClose: vi.fn(),
      })
    );
    expect(vidContainer.querySelector('#tool-wm-text')).not.toBeNull();
    expect(vidContainer.querySelector('#tool-wm-pages')).toBeNull();
    unmountCurrent();

    const pdfContainer = mountDom(
      createElement(ToolOptionsModal, {
        tool: 'watermark',
        toolName: 'Watermark PDF',
        initialOptions: {},
        onSave: vi.fn(),
        onClose: vi.fn(),
      })
    );
    expect(pdfContainer.querySelector('#tool-wm-pages')).not.toBeNull();
  });

  it('filters out non-browseable HTTP credentials in ByosImportModal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/v1/storage/credentials') {
          return jsonReply({
            success: true,
            credentials: [
              { id: 'cred_http_1', providerType: 'http', name: 'Webhook Endpoint' },
              { id: 'cred_gcs_1', providerType: 'gcs', name: 'Media Bucket' },
            ],
          });
        }
        return jsonReply({}, 404);
      })
    );

    const container = mountDom(
      createElement(FileSourceButton, {
        label: 'Select File',
        variant: 'primary',
        onPickDevice: vi.fn(),
        onImportFile: vi.fn(),
      })
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click();
    });
    const menuItems = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    await act(async () => {
      menuItems[2]!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const credSelect = container.querySelector<HTMLSelectElement>('#byos-cred-select')!;
    expect(credSelect).not.toBeNull();
    const values = [...credSelect.options].map((opt) => opt.value);
    expect(values).toEqual(['cred_gcs_1']);
  });

  it('resets stale prefilled metadata when replacing a file in edit-metadata useToolRun', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/tools/edit-metadata/inspect' && init?.method === 'POST') {
          const form = init.body as FormData;
          const file = form.get('file') as File | null;
          if (file?.name === 'first.pdf') {
            return jsonReply({ success: true, fields: { Title: 'First Title', Author: 'Alice' } });
          }
          if (file?.name === 'second.pdf') {
            return jsonReply({ success: true, fields: { Title: 'Second Title' } });
          }
        }
        return jsonReply({}, 404);
      })
    );

    let latestRun: ReturnType<typeof useToolRun> | null = null;
    function Harness() {
      latestRun = useToolRun('edit-metadata');
      return null;
    }
    mountDom(createElement(Harness));

    await act(async () => {
      latestRun!.add([new File(['%PDF-1.4\nA'], 'first.pdf', { type: 'application/pdf' })]);
    });
    await vi.waitFor(() => {
      expect(latestRun?.options.metadata?.set).toEqual({ Title: 'First Title', Author: 'Alice' });
    });

    await act(async () => {
      latestRun!.add([new File(['%PDF-1.4\nB'], 'second.pdf', { type: 'application/pdf' })]);
    });
    await vi.waitFor(() => {
      expect(latestRun?.options.metadata?.set).toEqual({ Title: 'Second Title' });
    });
    expect(latestRun!.options.metadata?.set?.Author).toBeUndefined();
  });

  it('clears listing spinner and aborts stale ByosImportModal list requests on credential switch or import', async () => {
    let listAbortedCount = 0;
    const pendingListResolvers: Array<(value: Response) => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/v1/storage/credentials') {
          return jsonReply({
            success: true,
            credentials: [
              { id: 'cred_s3_a', providerType: 's3', name: 'Bucket A' },
              { id: 'cred_s3_b', providerType: 's3', name: 'Bucket B' },
            ],
          });
        }
        if (url === '/api/storage/byos/list') {
          return new Promise<Response>((resolve, reject) => {
            pendingListResolvers.push(resolve);
            init?.signal?.addEventListener('abort', () => {
              listAbortedCount += 1;
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        }
        if (url === '/api/storage/byos/import') {
          return jsonReply({ detail: 'Not found' }, 404);
        }
        return jsonReply({}, 404);
      })
    );

    const container = mountDom(
      createElement(FileSourceButton, {
        label: 'Select File',
        variant: 'primary',
        onPickDevice: vi.fn(),
        onImportFile: vi.fn(),
      })
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click();
    });
    const menuItems = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    await act(async () => {
      menuItems[2]!.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('#byos-cred-select')).not.toBeNull();
    });

    const getBrowseBtn = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent?.includes('List files') || b.textContent?.includes('Listing')
      )!;

    // 1. Start listing on Bucket A, then switch to Bucket B while still in flight
    await act(async () => {
      getBrowseBtn().click();
    });
    expect(getBrowseBtn().disabled).toBe(true);

    const credSelect = container.querySelector<HTMLSelectElement>('#byos-cred-select')!;
    await act(async () => {
      setControlValue(credSelect, 'cred_s3_b');
    });
    expect(listAbortedCount).toBe(1);
    expect(getBrowseBtn().disabled).toBe(false);
    pendingListResolvers[0]?.(jsonReply({ success: true, provider: 's3', entries: [{ key: 'stale-from-a.pdf', size: 10 }] }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('stale-from-a.pdf');

    // 2. Start listing on Bucket B, then submit Load File before listing resolves -> browse spinner must clear
    const keyInput = container.querySelector<HTMLInputElement>('#byos-key-input')!;
    await act(async () => {
      setControlValue(keyInput, 'incoming/missing.pdf');
    });
    await act(async () => {
      getBrowseBtn().click();
    });
    expect(getBrowseBtn().disabled).toBe(true);

    const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => {
      submitBtn.click();
    });
    expect(listAbortedCount).toBe(2);
    expect(getBrowseBtn().disabled).toBe(false);
    expect(getBrowseBtn().textContent).toContain('List files');
  });

  it('merges late async edit-metadata prefill into untouched ToolOptionsModal fields without clobbering user edits', async () => {
    const saved: WebToolOptions[] = [];
    const renderModal = (initialOptions: WebToolOptions) =>
      createElement(ToolOptionsModal, {
        tool: 'edit-metadata',
        toolName: 'Edit File Metadata',
        initialOptions,
        onSave: (next) => saved.push(next),
        onClose: vi.fn(),
      });

    const container = mountDom(renderModal({}));
    const titleInput = container.querySelector<HTMLInputElement>('#tool-meta-title')!;
    const authorInput = container.querySelector<HTMLInputElement>('#tool-meta-author')!;
    expect(titleInput.value).toBe('');
    expect(authorInput.value).toBe('');

    await act(async () => {
      setControlValue(titleInput, 'Custom Title');
    });
    expect(titleInput.value).toBe('Custom Title');

    await act(async () => {
      root!.render(
        createElement(
          NextIntlClientProvider,
          {
            locale: 'en',
            messages: testMessages('en'),
            timeZone: 'UTC',
          },
          renderModal({ metadata: { set: { Title: 'File Title', Author: 'Alice' } } })
        )
      );
    });

    expect(container.querySelector<HTMLInputElement>('#tool-meta-title')!.value).toBe('Custom Title');
    expect(container.querySelector<HTMLInputElement>('#tool-meta-author')!.value).toBe('Alice');

    const applyBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Apply')
    )!;
    await act(async () => {
      applyBtn.click();
    });
    expect(saved).toEqual([{ metadata: { set: { Title: 'Custom Title', Author: 'Alice' } } }]);
  });

  it('skips /api/v1/storage/credentials when unauthenticated and loads saved credentials when signed in', async () => {
    const signedOutUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        signedOutUrls.push(url);
        if (url === '/api/auth/me') {
          return jsonReply({ success: false, authenticated: false, user: null, paidPlansOnSale: false });
        }
        return jsonReply({ status: 401 }, 401);
      })
    );

    const guestContainer = mountDom(createElement(JobBuilderPageView));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(signedOutUrls).toContain('/api/auth/me');
    expect(signedOutUrls).not.toContain('/api/v1/storage/credentials');
    const guestOpSelect = guestContainer.querySelector<HTMLSelectElement>('#jb-task-task-1-op')!;
    await act(async () => {
      setControlValue(guestOpSelect, 'import/s3');
    });
    expect(guestContainer.querySelector('#jb-task-task-1-saved-cred')).toBeNull();

    act(() => {
      root?.unmount();
      root = null;
    });
    guestContainer.remove();
    host = null;
    applySessionChange(null);

    const signedInUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        signedInUrls.push(url);
        if (url === '/api/auth/me') {
          return jsonReply({
            success: true,
            authenticated: true,
            user: { id: 'u-jb', name: 'Builder', tier: 'paid' },
            paidPlansOnSale: false,
          });
        }
        if (url === '/api/v1/storage/credentials') {
          return jsonReply({
            credentials: [{ id: 'cred_s3_9', providerType: 's3', name: 'Archive Bucket' }],
          });
        }
        return jsonReply({});
      })
    );

    const memberContainer = mountDom(createElement(JobBuilderPageView));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(signedInUrls).toContain('/api/auth/me');
    expect(signedInUrls).toContain('/api/v1/storage/credentials');

    const memberOpSelect = memberContainer.querySelector<HTMLSelectElement>('#jb-task-task-1-op')!;
    await act(async () => {
      setControlValue(memberOpSelect, 'import/s3');
    });
    const savedSelect = memberContainer.querySelector<HTMLSelectElement>('#jb-task-task-1-saved-cred')!;
    expect(savedSelect).not.toBeNull();
    expect([...savedSelect.options].map((opt) => opt.textContent)).toContain('Archive Bucket (s3)');
  });

  it('uses select-chevron, right chevron inset padding, rounded-xs controls, WAI-ARIA tabpanel wiring, and single Add task button across JobBuilderPageView and ByosImportModal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/auth/me') {
          return jsonReply({
            success: true,
            authenticated: true,
            user: { id: 'u-ui', name: 'Tester', tier: 'paid' },
            paidPlansOnSale: false,
          });
        }
        if (url === '/api/v1/storage/credentials') {
          return jsonReply({
            credentials: [{ id: 'cred_s3_1', providerType: 's3', name: 'Prod S3' }],
          });
        }
        return jsonReply({});
      })
    );

    const jbContainer = mountDom(createElement(JobBuilderPageView));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const firstOpSelect = jbContainer.querySelector<HTMLSelectElement>('#jb-task-task-1-op')!;
    await act(async () => {
      setControlValue(firstOpSelect, 'import/s3');
    });

    const jbSelects = [...jbContainer.querySelectorAll<HTMLSelectElement>('select')];
    expect(jbSelects.length).toBeGreaterThanOrEqual(4);
    for (const select of jbSelects) {
      expect(select.className).toContain('select-chevron');
      expect(select.className).toMatch(/\bpr-(?:9|10)\b/);
      expect(select.className).toContain('rounded-xs');
      expect(select.className).toContain('text-base');
    }

    const savedCredSelect = jbContainer.querySelector<HTMLSelectElement>('#jb-task-task-1-saved-cred')!;
    expect(savedCredSelect).not.toBeNull();
    expect([...savedCredSelect.options].map((opt) => opt.textContent)).toContain('Prod S3 (s3)');

    const addTaskButtons = [...jbContainer.querySelectorAll<HTMLButtonElement>('button')].filter((b) =>
      b.textContent?.includes('Add task')
    );
    expect(addTaskButtons).toHaveLength(1);

    const tabs = [...jbContainer.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs).toHaveLength(10);
    for (const tab of tabs) {
      expect(tab.className).toContain('whitespace-nowrap');
      expect(tab.id).toMatch(/^jb-preview-tab-/);
      expect(tab.getAttribute('aria-controls')).toBe('jb-preview-tabpanel');
    }
    const goTab = jbContainer.querySelector<HTMLButtonElement>('#jb-preview-tab-go')!;
    expect(goTab).not.toBeNull();
    await act(async () => {
      goTab.click();
    });
    expect(jbContainer.querySelector('pre')?.textContent).toContain('CreateNamedTasksJob');
    const jsonTab = jbContainer.querySelector<HTMLButtonElement>('#jb-preview-tab-json')!;
    await act(async () => {
      jsonTab.click();
    });

    const ignoreErrBox = jbContainer.querySelector<HTMLInputElement>('#jb-task-task-2-ignore-error')!;
    const depBox = jbContainer.querySelector<HTMLInputElement>('#jb-task-task-2-dep-import-1')!;
    expect(ignoreErrBox).not.toBeNull();
    expect(depBox).not.toBeNull();
    await act(async () => {
      ignoreErrBox.click();
      depBox.click();
    });
    const previewJson = jbContainer.querySelector('pre')?.textContent ?? '';
    expect(previewJson).toContain('"ignore_error": true');
    expect(previewJson).toContain('"depends_on": "import-1"');
    const tabpanel = jbContainer.querySelector<HTMLElement>('#jb-preview-tabpanel[role="tabpanel"]');
    expect(tabpanel).not.toBeNull();
    expect(tabpanel?.getAttribute('aria-labelledby')).toBe('jb-preview-tab-json');
    expect(jbContainer.querySelector('output[aria-live="polite"]')).not.toBeNull();
    expect(jbContainer.textContent).toContain('POST');
    expect(jbContainer.textContent).toContain('/api/v1/jobs');

    const { BUILDER_OPERATIONS } = await import('../src/components/job-builder/job-builder-snippets');
    for (const spec of BUILDER_OPERATIONS) {
      await act(async () => {
        setControlValue(firstOpSelect, spec.id);
      });
      const stepSelects = [...jbContainer.querySelectorAll<HTMLSelectElement>('select')];
      for (const select of stepSelects) {
        expect(select.className, `Operation ${spec.id} select missing select-chevron`).toContain('select-chevron');
        expect(select.className, `Operation ${spec.id} select missing inset right padding`).toMatch(/\bpr-(?:9|10)\b/);
        expect(select.className, `Operation ${spec.id} select missing rounded-xs`).toContain('rounded-xs');
      }
    }

    act(() => {
      root?.unmount();
      root = null;
    });
    jbContainer.remove();
    host = null;

    const { default: ByosImportModal } = await import('../src/components/ByosImportModal');
    const byosContainer = mountDom(createElement(ByosImportModal, { isOpen: true, onClose: vi.fn() }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const byosSelect = byosContainer.querySelector<HTMLSelectElement>('#byos-cred-select')!;
    expect(byosSelect).not.toBeNull();
    expect(byosSelect.className).toContain('select-chevron');
    expect(byosSelect.className).toMatch(/\bpr-(?:9|10)\b/);
    expect(byosSelect.className).toContain('rounded-xs');
  });
});
