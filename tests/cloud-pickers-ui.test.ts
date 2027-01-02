// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from '#intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertDownloadedSizeWithinLimit,
  CloudPickerError,
  getEnabledCloudPickers,
  isAllowedCloudPickerHost,
  pickFileFromCloudProvider,
  readCloudPickerConfig,
  resetExternalScriptCache,
  sanitizeCloudPickerFilename,
  validateCloudPickerFileMeta,
  validateCloudPickerUrl,
  validateGoogleDriveFileId,
  type CloudPickerConfig,
} from '../src/lib/cloud-pickers';
import { buildPageCsp } from '../src/lib/security/page-csp';
import { URL_IMPORT_MAX_BYTES } from '../src/lib/plan-limits';
import FileSourceButton from '../src/components/workbench/FileSourceButton';
import { testMessages } from './helpers/intl-messages';

let root: Root | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetExternalScriptCache();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  Reflect.deleteProperty(globalThis, 'Dropbox');
  Reflect.deleteProperty(globalThis, 'OneDrive');
  Reflect.deleteProperty(globalThis, 'google');
  Reflect.deleteProperty(globalThis, 'gapi');
});

afterEach(() => {
  act(() => {
    root?.unmount();
    root = undefined;
  });
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  resetExternalScriptCache();
  Reflect.deleteProperty(globalThis, 'Dropbox');
  Reflect.deleteProperty(globalThis, 'OneDrive');
  Reflect.deleteProperty(globalThis, 'google');
  Reflect.deleteProperty(globalThis, 'gapi');
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('cloud-picker configuration gating', () => {
  it('hides every provider when env vars are unset or incomplete and rejects malformed keys fail-closed', () => {
    expect(getEnabledCloudPickers(readCloudPickerConfig({}))).toEqual([]);
    expect(
      getEnabledCloudPickers(
        readCloudPickerConfig({
          NEXT_PUBLIC_GOOGLE_PICKER_CLIENT_ID: 'client-only',
        })
      )
    ).toEqual([]);
    expect(
      getEnabledCloudPickers(
        readCloudPickerConfig({
          NEXT_PUBLIC_GOOGLE_PICKER_API_KEY: 'key-only',
        })
      )
    ).toEqual([]);
    expect(
      getEnabledCloudPickers(
        readCloudPickerConfig({
          NEXT_PUBLIC_DROPBOX_APP_KEY: 'bad key with spaces',
          NEXT_PUBLIC_ONEDRIVE_CLIENT_ID: 'a'.repeat(257),
        })
      )
    ).toEqual([]);
  });

  it('enables only completely configured providers in deterministic order', () => {
    const config = readCloudPickerConfig({
      NEXT_PUBLIC_GOOGLE_PICKER_CLIENT_ID: 'g-client-123',
      NEXT_PUBLIC_GOOGLE_PICKER_API_KEY: 'g-api-456',
      NEXT_PUBLIC_DROPBOX_APP_KEY: 'dbx-789',
      NEXT_PUBLIC_ONEDRIVE_CLIENT_ID: 'od-012',
    });
    expect(getEnabledCloudPickers(config)).toEqual(['googleDrive', 'dropbox', 'onedrive']);
  });
});

describe('cloud-picker fail-closed URL, host, filename, MIME, and size validation', () => {
  it('enforces provider hostname allowlists and HTTPS without embedded credentials', () => {
    expect(isAllowedCloudPickerHost('dropbox', 'dl.dropboxusercontent.com')).toBe(true);
    expect(isAllowedCloudPickerHost('dropbox', 'uc123.dl.dropboxusercontent.com')).toBe(true);
    expect(isAllowedCloudPickerHost('dropbox', 'dl.dropboxusercontent.com.evil.com')).toBe(false);
    expect(isAllowedCloudPickerHost('onedrive', 'tenant.sharepoint.com')).toBe(true);
    expect(isAllowedCloudPickerHost('onedrive', 'evil-1drv.com')).toBe(false);
    expect(isAllowedCloudPickerHost('googleDrive', 'www.googleapis.com')).toBe(true);
    expect(isAllowedCloudPickerHost('googleDrive', '127.0.0.1')).toBe(false);

    expect(validateCloudPickerUrl('dropbox', 'https://dl.dropboxusercontent.com/s/abc/report.pdf')).toBe(
      'https://dl.dropboxusercontent.com/s/abc/report.pdf'
    );
    expect(() => validateCloudPickerUrl('dropbox', 'http://dl.dropboxusercontent.com/s/abc/report.pdf')).toThrow(
      CloudPickerError
    );
    expect(() => validateCloudPickerUrl('dropbox', 'https://user:pass@dl.dropboxusercontent.com/s/abc')).toThrow(
      CloudPickerError
    );
    expect(() => validateCloudPickerUrl('onedrive', 'https://evil.example.com/file.pdf')).toThrow(CloudPickerError);
  });

  it('rejects malformed Google Drive file IDs, virtual Google Workspace docs, and oversized files', () => {
    expect(validateGoogleDriveFileId('1AbC_23-xyz')).toBe('1AbC_23-xyz');
    expect(() => validateGoogleDriveFileId('../etc/passwd')).toThrow(CloudPickerError);
    expect(() => validateGoogleDriveFileId('')).toThrow(CloudPickerError);

    expect(sanitizeCloudPickerFilename('../../folder/report.pdf')).toBe('report.pdf');
    expect(sanitizeCloudPickerFilename('..')).toBe('cloud_file.bin');

    expect(() =>
      validateCloudPickerFileMeta({
        name: 'Untitled',
        mimeType: 'application/vnd.google-apps.document',
        sizeBytes: 100,
      })
    ).toThrow(CloudPickerError);

    expect(() =>
      validateCloudPickerFileMeta({
        name: 'huge.zip',
        mimeType: 'application/zip',
        sizeBytes: URL_IMPORT_MAX_BYTES + 1,
      })
    ).toThrow(CloudPickerError);

    expect(() => assertDownloadedSizeWithinLimit(URL_IMPORT_MAX_BYTES + 1)).toThrow(CloudPickerError);
    expect(() => assertDownloadedSizeWithinLimit(URL_IMPORT_MAX_BYTES)).not.toThrow();
  });

  it('adds cloud-picker CSP hosts only when configured', () => {
    const parseDirectives = (csp: string) =>
      new Map(csp.split('; ').map((entry) => [entry.slice(0, entry.indexOf(' ')), entry.slice(entry.indexOf(' ') + 1)]));

    const defaultDirectives = parseDirectives(buildPageCsp('nonce1', false));
    expect(defaultDirectives.get('connect-src')).toBe("'self' blob: https://*.paddle.com");
    expect(defaultDirectives.get('frame-src')).toBe("'self' blob: https://*.paddle.com");

    vi.stubEnv('NEXT_PUBLIC_GOOGLE_PICKER_CLIENT_ID', 'g-client');
    vi.stubEnv('NEXT_PUBLIC_GOOGLE_PICKER_API_KEY', 'g-key');
    vi.stubEnv('NEXT_PUBLIC_DROPBOX_APP_KEY', 'dbx-key');
    vi.stubEnv('NEXT_PUBLIC_ONEDRIVE_CLIENT_ID', 'od-client');
    const configuredDirectives = parseDirectives(buildPageCsp('nonce1', false));
    expect(configuredDirectives.get('connect-src')).toBe(
      "'self' blob: https://*.paddle.com https://www.googleapis.com https://oauth2.googleapis.com"
    );
    expect(configuredDirectives.get('frame-src')).toBe(
      "'self' blob: https://*.paddle.com https://docs.google.com https://accounts.google.com https://www.dropbox.com https://onedrive.live.com https://login.microsoftonline.com"
    );
  });
});

describe('FileSourceButton cloud-picker menu gating and lazy script loading', () => {
  function mountButton(cloudPickerConfig: CloudPickerConfig | undefined, onImportFile: (file: File) => void = vi.fn()) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    act(() => {
      root = createRoot(host);
      root.render(
        createElement(NextIntlClientProvider, {
          locale: 'en',
          messages: testMessages('en'),
          timeZone: 'UTC',
          children: createElement(FileSourceButton, {
            label: 'Select File',
            variant: 'primary',
            onPickDevice: vi.fn(),
            onImportFile,
            cloudPickerConfig,
          }),
        })
      );
    });
    return { host, onImportFile };
  }

  it('hides cloud-drive items when unconfigured and never injects external picker scripts on mount', async () => {
    const { host } = mountButton({ googleDrive: null, dropbox: null, onedrive: null });
    expect(document.head.querySelectorAll('script')).toHaveLength(0);

    const toggle = host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    act(() => {
      toggle.click();
    });
    const menuItems = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(menuItems).toHaveLength(3);
    expect(document.head.querySelectorAll('script')).toHaveLength(0);
  });

  it('shows configured providers, lazily loads Dropbox Chooser only on click, and imports the selected file', async () => {
    const importedFiles: File[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('/api/fetch-url');
      expect(JSON.parse(String(init?.body))).toEqual({
        url: 'https://dl.dropboxusercontent.com/s/demo/deck.pdf',
      });
      return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        status: 200,
        headers: { 'content-type': 'application/pdf', 'X-Filename': 'deck.pdf' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { host } = mountButton(
      {
        googleDrive: { clientId: 'g-client', apiKey: 'g-key' },
        dropbox: { appKey: 'dbx-app-key' },
        onedrive: { clientId: 'od-client' },
      },
      (file) => importedFiles.push(file)
    );

    // Zero scripts loaded before user clicks a provider
    expect(document.head.querySelectorAll('script')).toHaveLength(0);

    const toggle = host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    act(() => {
      toggle.click();
    });
    const menuItems = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(menuItems).toHaveLength(6);
    expect(menuItems.map((el) => el.textContent)).toEqual([
      'From Device',
      'From URL',
      'From Cloud Storage',
      'From Google Drive',
      'From Dropbox',
      'From OneDrive',
    ]);

    const dropboxBtn = menuItems[4]!;
    act(() => {
      dropboxBtn.click();
    });

    const injected = document.head.querySelector<HTMLScriptElement>('script#dropboxjs');
    expect(injected).not.toBeNull();
    expect(injected?.src).toBe('https://www.dropbox.com/static/api/2/dropins.js');
    expect(injected?.getAttribute('data-app-key')).toBe('dbx-app-key');

    Object.defineProperty(globalThis, 'Dropbox', {
      configurable: true,
      value: {
        choose: ({ success }: { success: (files: Array<{ link: string; name: string; bytes: number }>) => void }) => {
          success([{ link: 'https://dl.dropboxusercontent.com/s/demo/deck.pdf', name: 'deck.pdf', bytes: 4 }]);
        },
      },
    });

    await act(async () => {
      injected?.onload?.(new Event('load'));
      await Promise.resolve();
    });

    await vi.waitFor(() => expect(importedFiles).toHaveLength(1));
    expect(importedFiles[0]?.name).toBe('deck.pdf');
    expect(importedFiles[0]?.size).toBe(4);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('surfaces a localized inline alert when a cloud picker returns an oversize file', async () => {
    const { host } = mountButton({
      googleDrive: null,
      dropbox: { appKey: 'dbx-app-key' },
      onedrive: null,
    });

    act(() => {
      host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click();
    });
    const dropboxBtn = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')][3]!;
    act(() => {
      dropboxBtn.click();
    });

    const injected = document.head.querySelector<HTMLScriptElement>('script#dropboxjs')!;
    Object.defineProperty(globalThis, 'Dropbox', {
      configurable: true,
      value: {
        choose: ({ success }: { success: (files: Array<{ link: string; name: string; bytes: number }>) => void }) => {
          success([
            {
              link: 'https://dl.dropboxusercontent.com/s/demo/huge.mp4',
              name: 'huge.mp4',
              bytes: URL_IMPORT_MAX_BYTES + 1024,
            },
          ]);
        },
      },
    });

    await act(async () => {
      injected.onload?.(new Event('load'));
      await Promise.resolve();
    });

    await vi.waitFor(() =>
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(
        'Selected file is larger than the 100 MB import limit.'
      )
    );
  });
});

describe('pickFileFromCloudProvider provider flows and fail-closed errors', () => {
  const fullConfig: CloudPickerConfig = {
    googleDrive: { clientId: 'g-client', apiKey: 'g-key' },
    dropbox: { appKey: 'dbx-key' },
    onedrive: { clientId: 'od-client' },
  };

  function flushInjectedScripts(): void {
    for (const script of [...document.head.querySelectorAll<HTMLScriptElement>('script')]) {
      script.onload?.(new Event('load'));
    }
  }

  async function runWithLoadedScripts<T>(promise: Promise<T>): Promise<T> {
    await Promise.resolve();
    flushInjectedScripts();
    return promise;
  }

  it('rejects unconfigured providers with not_configured error code', async () => {
    const empty: CloudPickerConfig = { googleDrive: null, dropbox: null, onedrive: null };
    for (const provider of ['googleDrive', 'dropbox', 'onedrive'] as const) {
      const err = await pickFileFromCloudProvider(provider, { config: empty }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CloudPickerError);
      expect((err as CloudPickerError).code).toBe('not_configured');
    }
  });

  it('handles Google Drive success, auth errors, picker cancel, and HTTP/size failures', async () => {
    const makePickerBuilder = (callbackData: { action: string; docs?: Array<Record<string, unknown>> }) =>
      class FakePickerBuilder {
        private cb: ((data: typeof callbackData) => void) | undefined;
        addView() { return this; }
        setOAuthToken() { return this; }
        setDeveloperKey() { return this; }
        setCallback(cb: (data: typeof callbackData) => void) { this.cb = cb; return this; }
        build() {
          return { setVisible: () => this.cb?.(callbackData) };
        }
      };

    // Happy path: gapi loads picker, GIS returns token, fetch downloads with Bearer auth
    const fetchOk = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://www.googleapis.com/drive/v3/files/file_123?alt=media');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok-abc');
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { 'content-type': 'application/pdf', 'content-length': '4' },
      });
    });
    const googleObj: Record<string, unknown> = {
      accounts: {
        oauth2: {
          initTokenClient: ({ callback }: { callback: (r: { access_token?: string }) => void }) => ({
            requestAccessToken: () => callback({ access_token: 'tok-abc' }),
          }),
        },
      },
    };
    Object.defineProperty(globalThis, 'google', { configurable: true, value: googleObj });
    Object.defineProperty(globalThis, 'gapi', {
      configurable: true,
      value: {
        load: (_name: string, cb: () => void) => {
          googleObj.picker = {
            Action: { PICKED: 'picked', CANCEL: 'cancel' },
            ViewId: { DOCS: 'docs' },
            PickerBuilder: makePickerBuilder({
              action: 'picked',
              docs: [{ id: 'file_123', name: 'notes.pdf', mimeType: 'application/pdf', sizeBytes: 4 }],
            }),
          };
          cb();
        },
      },
    });

    const okFile = await runWithLoadedScripts(
      pickFileFromCloudProvider('googleDrive', { config: fullConfig, maxBytes: 1024, fetchImpl: fetchOk })
    );
    expect(okFile.name).toBe('notes.pdf');
    expect(okFile.type).toBe('application/pdf');
    expect(okFile.size).toBe(4);

    // HTTP 500 failure on Google Drive download
    const fetchFail = vi.fn(async () => new Response('boom', { status: 500 }));
    const err500 = await pickFileFromCloudProvider('googleDrive', {
      config: fullConfig,
      maxBytes: 1024,
      fetchImpl: fetchFail,
    }).catch((e: unknown) => e);
    expect((err500 as CloudPickerError).code).toBe('download_failed');

    // Picker cancel
    googleObj.picker = {
      Action: { PICKED: 'picked', CANCEL: 'cancel' },
      ViewId: { DOCS: 'docs' },
      PickerBuilder: makePickerBuilder({ action: 'cancel' }),
    };
    const errCancel = await pickFileFromCloudProvider('googleDrive', { config: fullConfig }).catch((e: unknown) => e);
    expect((errCancel as CloudPickerError).code).toBe('cancelled');

    // Picker empty docs
    googleObj.picker = {
      Action: { PICKED: 'picked', CANCEL: 'cancel' },
      ViewId: { DOCS: 'docs' },
      PickerBuilder: makePickerBuilder({ action: 'picked', docs: [] }),
    };
    const errEmpty = await pickFileFromCloudProvider('googleDrive', { config: fullConfig }).catch((e: unknown) => e);
    expect((errEmpty as CloudPickerError).code).toBe('cancelled');

    // GIS access_denied and popup_closed
    googleObj.accounts = {
      oauth2: {
        initTokenClient: ({ callback }: { callback: (r: { error?: string }) => void }) => ({
          requestAccessToken: () => callback({ error: 'access_denied' }),
        }),
      },
    };
    const errDenied = await pickFileFromCloudProvider('googleDrive', { config: fullConfig }).catch((e: unknown) => e);
    expect((errDenied as CloudPickerError).code).toBe('cancelled');

    googleObj.accounts = {
      oauth2: {
        initTokenClient: ({ error_callback }: { error_callback?: (e: { type?: string }) => void }) => ({
          requestAccessToken: () => error_callback?.({ type: 'popup_closed' }),
        }),
      },
    };
    const errPopup = await pickFileFromCloudProvider('googleDrive', { config: fullConfig }).catch((e: unknown) => e);
    expect((errPopup as CloudPickerError).code).toBe('cancelled');

    // Missing gapi / GIS globals
    Reflect.deleteProperty(globalThis, 'google');
    Reflect.deleteProperty(globalThis, 'gapi');
    const errNoSdk = await pickFileFromCloudProvider('googleDrive', { config: fullConfig }).catch((e: unknown) => e);
    expect((errNoSdk as CloudPickerError).code).toBe('sdk_load_failed');
  });

  it('handles Dropbox and OneDrive proxy errors, header filename decoding, cancel, and missing globals', async () => {
    // Missing Dropbox global
    const errNoDbx = await runWithLoadedScripts(
      pickFileFromCloudProvider('dropbox', { config: fullConfig })
    ).catch((e: unknown) => e);
    expect((errNoDbx as CloudPickerError).code).toBe('sdk_load_failed');

    // Dropbox cancel and empty selection
    Object.defineProperty(globalThis, 'Dropbox', {
      configurable: true,
      value: { choose: ({ cancel }: { cancel?: () => void }) => cancel?.() },
    });
    const errDbxCancel = await pickFileFromCloudProvider('dropbox', { config: fullConfig }).catch((e: unknown) => e);
    expect((errDbxCancel as CloudPickerError).code).toBe('cancelled');

    Object.defineProperty(globalThis, 'Dropbox', {
      configurable: true,
      value: { choose: ({ success }: { success: (files: unknown[]) => void }) => success([]) },
    });
    const errDbxEmpty = await pickFileFromCloudProvider('dropbox', { config: fullConfig }).catch((e: unknown) => e);
    expect((errDbxEmpty as CloudPickerError).code).toBe('cancelled');

    // Dropbox proxy 413, 502, oversize Content-Length, and malformed percent-encoded X-Filename
    Object.defineProperty(globalThis, 'Dropbox', {
      configurable: true,
      value: {
        choose: ({ success }: { success: (files: Array<{ link: string; name: string; bytes: number }>) => void }) =>
          success([{ link: 'https://dl.dropboxusercontent.com/s/1/doc.txt', name: 'doc.txt', bytes: 5 }]),
      },
    });
    const err413 = await pickFileFromCloudProvider('dropbox', {
      config: fullConfig,
      maxBytes: 100,
      fetchImpl: vi.fn(async () => new Response('', { status: 413 })),
    }).catch((e: unknown) => e);
    expect((err413 as CloudPickerError).code).toBe('file_too_large');

    const err502 = await pickFileFromCloudProvider('dropbox', {
      config: fullConfig,
      maxBytes: 100,
      fetchImpl: vi.fn(async () => new Response('', { status: 502 })),
    }).catch((e: unknown) => e);
    expect((err502 as CloudPickerError).code).toBe('download_failed');

    const errDeclaredBig = await pickFileFromCloudProvider('dropbox', {
      config: fullConfig,
      maxBytes: 10,
      fetchImpl: vi.fn(async () => new Response('abc', { status: 200, headers: { 'content-length': '500' } })),
    }).catch((e: unknown) => e);
    expect((errDeclaredBig as CloudPickerError).code).toBe('file_too_large');

    const badPctFile = await pickFileFromCloudProvider('dropbox', {
      config: fullConfig,
      maxBytes: 100,
      fetchImpl: vi.fn(
        async () =>
          new Response('hello', {
            status: 200,
            headers: { 'content-type': 'text/plain', 'X-Filename': '%E0%A4%A.txt' },
          })
      ),
    });
    expect(badPctFile.name).toBe('%E0%A4%A.txt');
    expect(badPctFile.size).toBe(5);

    // OneDrive missing global, cancel, error, empty, and happy path
    const errNoOd = await runWithLoadedScripts(
      pickFileFromCloudProvider('onedrive', { config: fullConfig })
    ).catch((e: unknown) => e);
    expect((errNoOd as CloudPickerError).code).toBe('sdk_load_failed');

    Object.defineProperty(globalThis, 'OneDrive', {
      configurable: true,
      value: { open: ({ cancel }: { cancel?: () => void }) => cancel?.() },
    });
    const errOdCancel = await pickFileFromCloudProvider('onedrive', { config: fullConfig }).catch((e: unknown) => e);
    expect((errOdCancel as CloudPickerError).code).toBe('cancelled');

    Object.defineProperty(globalThis, 'OneDrive', {
      configurable: true,
      value: { open: ({ error }: { error?: (e: unknown) => void }) => error?.(new Error('od boom')) },
    });
    const errOdFail = await pickFileFromCloudProvider('onedrive', { config: fullConfig }).catch((e: unknown) => e);
    expect((errOdFail as CloudPickerError).code).toBe('download_failed');

    Object.defineProperty(globalThis, 'OneDrive', {
      configurable: true,
      value: { open: ({ success }: { success: (r: { value: unknown[] }) => void }) => success({ value: [] }) },
    });
    const errOdEmpty = await pickFileFromCloudProvider('onedrive', { config: fullConfig }).catch((e: unknown) => e);
    expect((errOdEmpty as CloudPickerError).code).toBe('cancelled');

    Object.defineProperty(globalThis, 'OneDrive', {
      configurable: true,
      value: {
        open: ({ success }: { success: (r: { value: Array<Record<string, unknown>> }) => void }) =>
          success({
            value: [
              {
                name: 'sheet.csv',
                size: 6,
                '@microsoft.graph.downloadUrl': 'https://tenant.sharepoint.com/download/sheet.csv',
                file: { mimeType: 'text/csv' },
              },
            ],
          }),
      },
    });
    const odFile = await pickFileFromCloudProvider('onedrive', {
      config: fullConfig,
      maxBytes: 100,
      fetchImpl: vi.fn(
        async () =>
          new Response('a,b\n1,', {
            status: 200,
            headers: { 'content-type': 'text/csv', 'X-Filename': 'sheet%20final.csv' },
          })
      ),
    });
    expect(odFile.name).toBe('sheet final.csv');
    expect(odFile.type).toBe('text/csv');
    expect(odFile.size).toBe(6);
  });
});
