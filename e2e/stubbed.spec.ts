import { expect, test } from '@playwright/test';
import { LEGAL_DOCUMENTS } from '../src/lib/legal/documents';
import {
  assertIcoBytes,
  captureAnchorDownload,
  makeValidIcoBuffer,
  makeValidPngBuffer,
  trackRuntimeErrors,
  uploadFileAndStartConvert,
} from './helpers';

const SMOKE_ROUTES = ['/', '/png-to-webp', '/pricing', '/api-docs', '/auth', '/ko', '/es', '/de', '/fr'] as const;

test.describe('Stubbed browser UI and conversion flows', () => {
  test('switches locales (/ <-> /ko) and toggles light/dark theme cleanly', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    await page.goto('/');
    await expect(page.locator('#main-content')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');

    const footerLangButton = page.locator('footer button[aria-expanded]').first();
    await footerLangButton.click();
    const toKorean = page.locator('footer a[href="/ko"][lang="ko"]').first();
    await toKorean.click();
    await expect(page).toHaveURL(/\/ko$/);
    await expect(page.locator('html')).toHaveAttribute('lang', 'ko');

    await footerLangButton.click();
    const toEnglish = page.locator('footer a[href="/"][lang="en"]').first();
    await toEnglish.click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');

    const darkToggle = page.getByRole('banner').getByRole('button', { name: 'Switch to dark mode' });
    await darkToggle.click();
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);

    const lightToggle = page.getByRole('banner').getByRole('button', { name: 'Switch to light mode' });
    await lightToggle.click();
    await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
    tracker.assertClean();
  });

  test('completes stubbed /api/convert conversion and renders downloadable bytes', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    const stubIco = makeValidIcoBuffer();
    let apiConvertCalls = 0;

    await page.route('**/api/convert', async (route) => {
      apiConvertCalls += 1;
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'image/x-icon',
          'content-disposition': 'attachment; filename="probe.ico"',
        },
        body: stubIco,
      });
    });

    await page.goto('/png-to-ico');
    await uploadFileAndStartConvert(page, {
      name: 'probe.png',
      mimeType: 'image/png',
      buffer: makeValidPngBuffer(),
    });

    const downloadLink = page.locator('a[download]').first();
    // iOS WebKit shows a link to a typed blob it can display instead of saving it; the link must hold an octet-stream blob.
    await expect(downloadLink).toBeVisible();
    await expect
      .poll(() => downloadLink.evaluate(async (a) => (await (await fetch((a as HTMLAnchorElement).href)).blob()).type))
      .toBe('application/octet-stream');
    const { suggestedFilename, bytes } = await captureAnchorDownload(page, downloadLink);
    expect(apiConvertCalls).toBe(1);
    expect(suggestedFilename).toBe('probe.ico');
    assertIcoBytes(bytes);
    expect(bytes).toEqual(stubIco);
    tracker.assertClean();
  });

  test('renders clean RFC 7807 error alert when /api/convert returns 400', async ({ page }) => {
    const tracker = trackRuntimeErrors(page, [/status of 400/]);
    await page.route('**/api/convert', async (route) => {
      await route.fulfill({
        status: 400,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          success: false,
          status: 400,
          code: 'invalid_options',
          detail: 'Invalid conversion options.',
        }),
      });
    });

    await page.goto('/png-to-ico');
    await uploadFileAndStartConvert(page, {
      name: 'bad-opts.png',
      mimeType: 'image/png',
      buffer: makeValidPngBuffer(),
    });

    const alert = page.locator('#main-content [role="alert"]').first();
    await expect(alert).toBeVisible();
    const alertText = (await alert.innerText()).trim();
    expect(alertText.length).toBeGreaterThan(0);
    expect(alertText).not.toMatch(/\bTypeError\b|\bat Object\b|node_modules/);
    await expect(page.locator('a[download]')).toHaveCount(0);
    tracker.assertClean();
  });

  test('renders key pages without pageerror or console errors', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    for (const route of SMOKE_ROUTES) {
      await page.goto(route);
      await expect(page.locator('#main-content')).toBeVisible();
      await expect(page.locator('h1').first()).toBeVisible();
    }
    tracker.assertClean();
  });

  test('applies web tool options modal and submits serialized options on /rotate-pdf', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    const stubPdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n', 'ascii');
    let observedOptions = '';
    let rotateCalls = 0;

    await page.route('**/api/tools/rotate', async (route) => {
      rotateCalls += 1;
      const body = route.request().postDataBuffer()?.toString('utf8') ?? '';
      const match = /name="options"(?:[^\r\n]*\r?\n)+\r?\n([^\r\n]+)/.exec(body);
      observedOptions = match?.[1] ?? '';
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': 'attachment; filename="sample-rotated.pdf"',
        },
        body: stubPdf,
      });
    });

    await page.goto('/rotate-pdf');
    await page.locator('#main-file-input').setInputFiles({
      name: 'sample.pdf',
      mimeType: 'application/pdf',
      buffer: stubPdf,
    });

    await page.getByRole('button', { name: 'Options', exact: true }).click();
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('180 degrees').check();
    await dialog.locator('#tool-rotate-pages').fill('1-2');
    await dialog.getByRole('button', { name: 'Apply Options', exact: true }).click();
    await expect(dialog).toBeHidden();

    await page.getByRole('button', { name: 'Rotate', exact: true }).click();
    const downloadLink = page.locator('a[download="sample-rotated.pdf"]').first();
    const { suggestedFilename, bytes } = await captureAnchorDownload(page, downloadLink);
    expect(rotateCalls).toBe(1);
    expect(JSON.parse(observedOptions)).toEqual({ rotate: { rotation: 180, pages: '1-2' } });
    expect(suggestedFilename).toBe('sample-rotated.pdf');
    expect(bytes.subarray(0, 8).toString('ascii')).toBe('%PDF-1.4');
    tracker.assertClean();
  });

  test('applies capture options modal and polls async job states to completion on /save-website-as-pdf', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    const stubPdf = Buffer.from('%PDF-1.4\n%capture-stub\n%%EOF\n', 'ascii');
    let submittedPayload: Record<string, unknown> | null = null;
    let pollCalls = 0;

    await page.route('**/api/capture/jobs', async (route) => {
      submittedPayload = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ jobId: 'cap-job-42' }),
      });
    });

    await page.route('**/api/queue/jobs/cap-job-42', async (route) => {
      pollCalls += 1;
      if (pollCalls === 1) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ state: 'waiting', progress: 0 }),
        });
        return;
      }
      if (pollCalls === 2) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ state: 'active', progress: 60 }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          state: 'completed',
          progress: 100,
          returnvalue: {
            downloadUrl: '/api/storage/file/cap-job-42.pdf',
            filename: 'example-report.pdf',
            size: stubPdf.length,
            warnings: [],
          },
        }),
      });
    });

    await page.route('**/api/storage/file/cap-job-42.pdf', async (route) => {
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': 'attachment; filename="example-report.pdf"',
        },
        body: stubPdf,
      });
    });

    await page.goto('/save-website-as-pdf');
    await page.getByRole('button', { name: 'Options', exact: true }).click();
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toBeVisible();
    await dialog.locator('#capture-pdf-paper').selectOption('Letter');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden();

    await page.locator('#capture-url-input').fill('https://example.com/report');
    await page.getByRole('button', { name: 'Save as PDF', exact: true }).click();

    const downloadLink = page.locator('a[download="example-report.pdf"]').first();
    await expect(downloadLink).toBeVisible({ timeout: 15_000 });
    const href = await downloadLink.getAttribute('href');
    expect(href).toBe('/api/storage/file/cap-job-42.pdf');
    // Chromium's <a download> navigation bypasses page.route() for HTTP URLs; verify the stubbed download via in-page fetch.
    const downloaded = await page.evaluate(async (url) => {
      const res = await fetch(url);
      return { status: res.status, contentType: res.headers.get('content-type') ?? '', text: await res.text() };
    }, href ?? '');
    expect(submittedPayload).toMatchObject({
      url: 'https://example.com/report',
      targetFormat: 'pdf',
      options: { pdf: { paper: 'Letter' } },
    });
    expect(pollCalls).toBeGreaterThanOrEqual(3);
    expect(downloaded.status).toBe(200);
    expect(downloaded.contentType).toContain('application/pdf');
    expect(downloaded.text).toBe(stubPdf.toString('ascii'));
    tracker.assertClean();
  });

  test('handles URL import modal error and success into queue conversion', async ({ page }) => {
    const tracker = trackRuntimeErrors(page, [/status of 400/]);
    const stubPng = makeValidPngBuffer();
    const stubIco = makeValidIcoBuffer();

    await page.route('**/api/fetch-url', async (route) => {
      const payload = route.request().postDataJSON() as { url?: string };
      if (payload.url?.includes('blocked.png')) {
        await route.fulfill({
          status: 400,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'invalid_url', detail: 'Target host is not allowed.' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'image/png',
          'x-filename': 'remote-icon.png',
        },
        body: stubPng,
      });
    });

    await page.route('**/api/convert', async (route) => {
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'image/x-icon',
          'content-disposition': 'attachment; filename="remote-icon.ico"',
        },
        body: stubIco,
      });
    });

    await page.goto('/png-to-ico');
    await page.getByRole('button', { name: 'More file sources', exact: true }).click();
    await page.getByRole('menuitem', { name: 'From URL', exact: true }).click();

    const dialog = page.locator('dialog[open]');
    await expect(dialog).toBeVisible();
    await dialog.locator('#url-input').fill('https://example.com/blocked.png');
    await dialog.getByRole('button', { name: 'Load File', exact: true }).click();
    await expect(dialog.locator('[role="alert"]')).toBeVisible();

    await dialog.locator('#url-input').fill('https://example.com/remote-icon.png');
    await dialog.getByRole('button', { name: 'Load File', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('remote-icon.png')).toBeVisible();

    await page.getByRole('button', { name: 'Convert', exact: true }).click();
    const downloadLink = page.locator('a[download]').first();
    const { suggestedFilename, bytes } = await captureAnchorDownload(page, downloadLink);
    expect(suggestedFilename).toBe('remote-icon.ico');
    assertIcoBytes(bytes);
    tracker.assertClean();
  });

  test('completes forgot-password and fragment-token reset-password UI flows', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    let requestedPayload: Record<string, unknown> | null = null;
    let confirmPayload: Record<string, unknown> | null = null;

    await page.route('**/api/auth/password-reset/request', async (route) => {
      requestedPayload = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    await page.route('**/api/auth/password-reset/confirm', async (route) => {
      confirmPayload = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    await page.goto('/auth/forgot-password');
    await page.locator('#forgot-email').fill('qa@example.com');
    await page.getByRole('button', { name: 'Send reset link', exact: true }).click();
    await expect(page.getByText(/If an account with this email address can be reset/i)).toBeVisible();
    expect(requestedPayload).toEqual({ email: 'qa@example.com', locale: 'en' });

    await page.goto('/auth/reset-password');
    await expect(page.locator('#main-content [role="alert"]').first()).toBeVisible();
    const requestNewLink = page.getByRole('link', { name: 'Ask for a new link', exact: true });
    await expect(requestNewLink).toBeVisible();

    // Leave `/auth/reset-password` first so navigating with `#token=...` triggers a full document load
    // instead of a same-document fragment update (which would not re-run `useFragmentToken`'s mount effect).
    await requestNewLink.click();
    await expect(page).toHaveURL(/\/auth\/forgot-password$/);

    await page.goto('/auth/reset-password#token=stub-reset-token-99');
    await expect(page.locator('#reset-password')).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('');
    await page.locator('#reset-password').fill('StrongPass123!');
    await page.locator('#reset-confirm-password').fill('StrongPass123!');
    await page.getByRole('button', { name: 'Save new password', exact: true }).click();

    await expect(page.getByText(/Your password was changed/i)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to sign in', exact: true })).toBeVisible();
    expect(confirmPayload).toEqual({ token: 'stub-reset-token-99', password: 'StrongPass123!' });
    tracker.assertClean();
  });

  test('runs batch conversion for multiple files and downloads a combined ZIP bundle', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    const stubIco = makeValidIcoBuffer();
    let convertCalls = 0;

    await page.route('**/api/convert', async (route) => {
      convertCalls += 1;
      const outName = convertCalls === 1 ? 'alpha.ico' : 'beta.ico';
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'image/x-icon',
          'content-disposition': `attachment; filename="${outName}"`,
        },
        body: stubIco,
      });
    });

    await page.goto('/png-to-ico');
    const pngBytes = makeValidPngBuffer();
    await page.locator('#main-file-input').setInputFiles([
      { name: 'alpha.png', mimeType: 'image/png', buffer: pngBytes },
      { name: 'beta.png', mimeType: 'image/png', buffer: pngBytes },
    ]);

    await expect(page.getByText('Convert all to')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Clear all', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Convert', exact: true }).click();

    await expect(page.locator('a[download]')).toHaveCount(2);
    expect(convertCalls).toBe(2);

    const downloadAllBtn = page.getByRole('button', { name: 'Download All (.zip)', exact: true });
    await expect(downloadAllBtn).toBeVisible();
    const { suggestedFilename, bytes } = await captureAnchorDownload(page, downloadAllBtn);
    expect(suggestedFilename).toMatch(/\.zip$/i);
    expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    expect(bytes.includes(Buffer.from('alpha.ico'))).toBe(true);
    expect(bytes.includes(Buffer.from('beta.ico'))).toBe(true);
    tracker.assertClean();
  });

  test('composes tasks on /job-builder, switches code tabs, runs a named-task job, and renders export download links', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    const postBodies: Array<Record<string, unknown>> = [];
    let pollCalls = 0;

    await page.route('**/api/v1/jobs', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      postBodies.push(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ jobId: 'jb-e2e-42', status: 'waiting' }),
      });
    });

    await page.route('**/api/v1/jobs/jb-e2e-42', async (route) => {
      pollCalls += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          jobId: 'jb-e2e-42',
          status: 'completed',
          tasks: {
            'export-1': {
              operation: 'export/url',
              status: 'completed',
              result: {
                fileCount: 1,
                files: [{ filename: 'report.pdf', downloadUrl: '/api/storage/file/jb-e2e-42/report.pdf' }],
              },
            },
          },
        }),
      });
    });

    await page.goto('/job-builder');
    await expect(page.locator('h1').first()).toBeVisible();
    await page.locator('#jb-job-tag').fill('e2e-batch');
    await page.getByRole('button', { name: 'Add task', exact: true }).click();
    await expect(page.getByText('Task 4')).toBeVisible();

    const tabExpectations: ReadonlyArray<readonly [string, string]> = [
      ['cURL', '/api/v1/jobs'],
      ['TypeScript SDK', 'FileFairyClient'],
      ['Python SDK', 'FileFairyClient'],
      ['CLI', 'jobs create'],
    ];
    for (const [tabName, expectedText] of tabExpectations) {
      await page.getByRole('tab', { name: tabName, exact: true }).click();
      await expect(page.locator('pre').first()).toContainText(expectedText);
    }

    await page.getByRole('button', { name: 'Run Job', exact: true }).click();
    const downloadLink = page.locator('a[href="/api/storage/file/jb-e2e-42/report.pdf"]');
    await expect(downloadLink).toBeVisible({ timeout: 15_000 });
    await expect(downloadLink).toContainText('report.pdf');
    expect(pollCalls).toBeGreaterThanOrEqual(1);
    expect(postBodies.at(-1)?.tag).toBe('e2e-batch');
    tracker.assertClean();
  });

  test('renders Dashboard automation and integrations tabs with stubbed API responses', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    const email = `e2e_dash_${Date.now()}@example.com`;
    const password = 'StrongDashboardPass123!';

    const regRes = await page.request.post('/api/auth/register', {
      data: { email, password, name: 'E2E Dash', acceptedTermsVersion: LEGAL_DOCUMENTS.terms.version },
    });
    expect(regRes.status()).toBe(202);
    const loginRes = await page.request.post('/api/auth/login', {
      data: { email, password },
    });
    expect(loginRes.status()).toBe(200);

    const presets: Array<Record<string, unknown>> = [
      { id: 'p-1', name: 'Invoice PDF', kind: 'convert', sourceFormat: 'docx', targetFormat: 'pdf', createdAt: Date.now() },
    ];
    let createdPresetBody: Record<string, unknown> | null = null;
    await page.route('**/api/v1/presets', async (route) => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        createdPresetBody = body;
        const created = {
          id: 'preset-new',
          name: body.name,
          kind: body.kind,
          tasks: body.tasks,
          createdAt: Date.now(),
        };
        presets.push(created);
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            preset: created,
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ presets }),
      });
    });
    await page.route('**/api/v1/watched-sources', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          watchedSources: [
            {
              id: 'w-1',
              name: 'Drop Bucket',
              enabled: true,
              source: { credentialId: 'c-1', prefix: 'in/' },
              action: { presetId: 'p-1' },
              destination: { credentialId: 'c-1', prefix: 'out/' },
              pollIntervalSeconds: 300,
              lastPolledAt: null,
            },
          ],
        }),
      });
    });
    await page.route('**/api/v1/storage/credentials', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          credentials: [{ id: 'c-1', name: 'Primary S3', providerType: 's3', createdAt: Date.now(), expiresAt: null }],
        }),
      });
    });
    await page.route('**/api/v1/signed-urls', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          signedUrls: [{ id: 'su-1', name: 'Public Thumb', runPath: '/api/v1/signed-urls/su-1/run', maxCacheTtlSeconds: 3600, createdAt: Date.now() }],
        }),
      });
    });
    await page.route('**/api/v1/sandbox/hashes', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          hashes: [{ hash: 'd41d8cd98f00b204e9800998ecf8427e', algorithm: 'md5', label: 'empty.pdf', createdAt: Date.now() }],
          max: 32,
        }),
      });
    });

    await page.goto('/dashboard');
    await expect(page.locator('#dashboard-tab-automation')).toBeVisible();
    await page.locator('#dashboard-tab-automation').click();
    await expect(page.getByText('Invoice PDF')).toBeVisible();
    await expect(page.getByText('Drop Bucket')).toBeVisible();

    await page.getByRole('button', { name: 'New preset', exact: true }).click();
    await page.locator('#preset-name-input').fill('Default Pipeline');
    await page.locator('#preset-kind-select').selectOption('tasks');
    await expect(page.locator('#preset-tasks-textarea')).toHaveValue(/"input": "import"/);
    await page.getByRole('button', { name: 'Save preset', exact: true }).click();
    await expect(page.getByText('Default Pipeline')).toBeVisible();
    expect(createdPresetBody).toMatchObject({
      name: 'Default Pipeline',
      kind: 'tasks',
      tasks: { 'convert-step': { operation: 'convert', input: 'import', output_format: 'pdf' } },
    });

    await page.locator('#dashboard-tab-integrations').click();
    await expect(page.getByText('Primary S3')).toBeVisible();
    await expect(page.getByText('Public Thumb')).toBeVisible();
    await expect(page.getByText('empty.pdf')).toBeVisible();
    tracker.assertClean();
  });

  test('renders dedicated tools (/sign-pdf, /redact-pdf, /edit-metadata, /create-thumbnail) and /api-docs/signed-urls cleanly', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    const pngBuf = makeValidPngBuffer();

    await page.goto('/api-docs/signed-urls');
    await expect(page.locator('h1').first()).toBeVisible();
    await expect(page.locator('#main-content')).toContainText('/api/v1/signed-urls');

    for (const route of ['/sign-pdf', '/redact-pdf', '/edit-metadata', '/create-thumbnail'] as const) {
      await page.goto(route);
      await expect(page.locator('h1').first()).toBeVisible();
      await expect(page.locator('#main-file-input')).toBeAttached();
    }

    await page.route('**/api/tools/create-thumbnail', async (route) => {
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'image/png',
          'content-disposition': 'attachment; filename="frame-thumbnail.png"',
        },
        body: pngBuf,
      });
    });

    await page.locator('#main-file-input').setInputFiles({
      name: 'frame.png',
      mimeType: 'image/png',
      buffer: pngBuf,
    });
    await page.getByRole('button', { name: 'Options', exact: true }).click();
    const optDialog = page.locator('dialog[open]');
    await expect(optDialog).toBeVisible();
    await expect(optDialog.locator('#tool-thumb-format')).toBeVisible();
    await optDialog.getByRole('button', { name: 'Apply Options', exact: true }).click();
    await expect(optDialog).toBeHidden();

    await page.getByRole('button', { name: 'Create thumbnail', exact: true }).click();
    await expect(page.locator('a[download="frame-thumbnail.png"]').first()).toBeVisible();
    tracker.assertClean();
  });

  test('opens ResultPreviewModal on PNG, TXT, and PDF without blanking or triggering unexpected downloads', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    const pngBuf = makeValidPngBuffer(24, 24);
    const txtBuf = Buffer.from('Preview line 1\n<script>alert("xss")</script>\n', 'utf8');
    const pdfBuf = Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000056 00000 n \n0000000111 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n178\n%%EOF\n',
      'ascii'
    );

    let unexpectedDownloads = 0;
    page.on('download', () => {
      unexpectedDownloads += 1;
    });

    // 1. PNG preview
    await page.route('**/api/convert', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'image/png', 'content-disposition': 'attachment; filename="sample.png"' },
        body: pngBuf,
      });
    });
    await page.goto('/webp-to-png');
    await uploadFileAndStartConvert(page, { name: 'sample.webp', mimeType: 'image/webp', buffer: pngBuf });
    await page.getByTestId('queue-show-preview-btn').click();
    const pngDialog = page.locator('dialog[open]');
    await expect(pngDialog).toBeVisible();
    await expect.poll(() => pngDialog.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(24);
    await page.keyboard.press('Escape');
    await expect(pngDialog).toBeHidden();
    await page.unroute('**/api/convert');

    // 2. TXT preview
    await page.route('**/api/convert', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': 'attachment; filename="notes.txt"' },
        body: txtBuf,
      });
    });
    await page.goto('/md-to-txt');
    await uploadFileAndStartConvert(page, { name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Hello\n') });
    await page.getByTestId('queue-show-preview-btn').click();
    const txtDialog = page.locator('dialog[open]');
    await expect(txtDialog).toBeVisible();
    await expect(txtDialog.locator('pre')).toContainText('Preview line 1');
    await expect(txtDialog.locator('pre')).toContainText('<script>alert("xss")</script>');
    await expect(txtDialog.locator('pre script')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(txtDialog).toBeHidden();
    await page.unroute('**/api/convert');

    // 3. PDF preview (renders verified blob: URL in <iframe> without sandbox="" or CSP object-src violations)
    await page.route('**/api/convert', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="doc.pdf"' },
        body: pdfBuf,
      });
    });
    await page.goto('/txt-to-pdf');
    await uploadFileAndStartConvert(page, { name: 'doc.txt', mimeType: 'text/plain', buffer: Buffer.from('Hello PDF') });
    await page.getByTestId('queue-show-preview-btn').click();
    const pdfDialog = page.locator('dialog[open]');
    await expect(pdfDialog).toBeVisible();
    await expect(pdfDialog.locator('object')).toHaveCount(0);
    const pdfFrame = pdfDialog.locator('iframe');
    await expect(pdfFrame).toBeVisible();
    expect(await pdfFrame.getAttribute('sandbox')).toBeNull();
    expect(await pdfFrame.getAttribute('title')).toBe('doc.pdf');
    const pdfSrcAttr = await pdfFrame.getAttribute('src');
    expect(pdfSrcAttr?.startsWith('blob:')).toBe(true);
    const box = await pdfFrame.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(200);
    expect(box?.height ?? 0).toBeGreaterThan(200);
    await page.keyboard.press('Escape');
    await expect(pdfDialog).toBeHidden();

    expect(unexpectedDownloads).toBe(0);
    tracker.assertClean();
  });
});
