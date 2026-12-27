/**
 * Production-safe live browser E2E suite.
 *
 * Designed to target any live deployment via `E2E_BASE_URL` (e.g.
 * `E2E_BASE_URL=https://convert.aquilaxk.site npx playwright test e2e/production-live.spec.ts`):
 * - Zero `REDIS_URL` requirement
 * - Zero account registration or persistent state mutation
 * - Uses relative URLs only so `playwright.config.ts` controls the target origin
 * - Keeps real anonymous browser conversions to 3 small files (2 server calls + 1 client L0)
 */
import { expect, test, type Page, type Response } from '@playwright/test';
import sharp from 'sharp';
import {
  assertIcoBytes,
  assertWebpBytes,
  captureAnchorDownload,
  makeValidPngBuffer,
  trackRuntimeErrors,
  uploadFileAndStartConvert,
} from './helpers';

const LOCALE_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['/', 'en'],
  ['/ko', 'ko'],
  ['/es', 'es'],
  ['/de', 'de'],
  ['/fr', 'fr'],
];

const PAIR_PAGES = ['/png-to-jpg', '/docx-to-pdf', '/ko/png-to-webp'] as const;
const TOOL_PAGES = ['/merge-pdf', '/split-pdf', '/resize-image'] as const;
const API_DOC_PAGES = [
  '/api-docs',
  '/api-docs/quickstart',
  '/api-docs/convert',
  '/api-docs/jobs',
  '/api-docs/webhooks',
  '/api-docs/signed-urls',
] as const;
const STATIC_AND_LEGAL_PAGES = ['/pricing', '/privacy', '/terms', '/acceptable-use', '/dpa'] as const;

interface HttpErrorTracker {
  failures: string[];
  assertClean: () => void;
}

function trackHttpErrors(page: Page, ignoreUrlPatterns: readonly RegExp[] = []): HttpErrorTracker {
  const failures: string[] = [];
  const onResponse = (response: Response): void => {
    const status = response.status();
    if (status < 400) return;
    const url = response.url();
    if (ignoreUrlPatterns.some((pattern) => pattern.test(url))) return;
    failures.push(`${status} ${response.request().method()} ${url}`);
  };
  page.on('response', onResponse);
  return {
    failures,
    assertClean: () => {
      expect(failures, `Unexpected HTTP >= 400 responses: ${failures.join(' | ')}`).toEqual([]);
    },
  };
}

async function installCspViolationTracker(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const target = window as unknown as { __qaCspViolations?: string[] };
    target.__qaCspViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      target.__qaCspViolations?.push(
        `${event.effectiveDirective}: ${event.blockedURI || '(inline)'}`
      );
    });
  });
}

async function assertNoCspViolations(page: Page): Promise<void> {
  const violations = await page.evaluate(() => {
    const target = window as unknown as { __qaCspViolations?: string[] };
    return target.__qaCspViolations ?? [];
  });
  expect(violations, `Unexpected CSP violations: ${violations.join(' | ')}`).toEqual([]);
}

async function assertNoBrokenVisibleImages(page: Page): Promise<void> {
  const brokenImages = await page.evaluate(async () => {
    const imgs = Array.from(document.querySelectorAll('img'));
    const broken: string[] = [];
    for (const img of imgs) {
      const style = window.getComputedStyle(img);
      const rect = img.getBoundingClientRect();
      const visible =
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Number.parseFloat(style.opacity || '1') > 0 &&
        rect.width > 0 &&
        rect.height > 0;
      if (!visible) continue;
      if (!img.complete) {
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, 5_000);
          const done = (): void => {
            window.clearTimeout(timer);
            resolve();
          };
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
        });
      }
      if (!img.complete || img.naturalWidth <= 0) {
        broken.push(img.currentSrc || img.getAttribute('src') || '(img without src)');
      }
    }
    return broken;
  });
  expect(brokenImages, `Broken visible images: ${brokenImages.join(' | ')}`).toEqual([]);
}

function assertPngDimensionsFromIhdr(bytes: Buffer, expectedWidth: number, expectedHeight: number): void {
  expect(bytes.length).toBeGreaterThanOrEqual(24);
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  expect(bytes.subarray(12, 16).toString('ascii')).toBe('IHDR');
  expect(bytes.readUInt32BE(16)).toBe(expectedWidth);
  expect(bytes.readUInt32BE(20)).toBe(expectedHeight);
}

test.describe('Production-safe live browser E2E', () => {
  test('renders all 5 locales with valid lang, visible content, loaded images, and zero errors', async ({ page }) => {
    await installCspViolationTracker(page);
    const runtimeTracker = trackRuntimeErrors(page);
    const httpTracker = trackHttpErrors(page);

    for (const [route, expectedLang] of LOCALE_ROUTES) {
      const response = await page.goto(route, { waitUntil: 'load' });
      expect(response?.status(), `HTTP status for ${route}`).toBe(200);
      await expect(page.locator('html')).toHaveAttribute('lang', expectedLang);
      const main = page.locator('#main-content');
      await expect(main).toBeVisible();
      expect((await main.innerText()).trim().length, `Non-empty #main-content on ${route}`).toBeGreaterThan(20);
      await expect(page.locator('h1').first()).toBeVisible();
      await assertNoBrokenVisibleImages(page);
    }

    await assertNoCspViolations(page);
    runtimeTracker.assertClean();
    httpTracker.assertClean();
  });

  test('serves core public pages, pair aliases, tools, job builder, API docs, status, and legal pages', async ({ page }) => {
    await installCspViolationTracker(page);
    const runtimeTracker = trackRuntimeErrors(page);
    const httpTracker = trackHttpErrors(page);

    // Alias redirect (/pdf-to-word -> 308 or 301 to /pdf-to-docx per COMMON_NAME_ALIASES)
    const aliasRes = await page.request.get('/pdf-to-word', { maxRedirects: 0 });
    expect([301, 308], `Expected permanent redirect for /pdf-to-word, got ${aliasRes.status()}`).toContain(aliasRes.status());
    const aliasLocation = aliasRes.headers()['location'] ?? '';
    expect(aliasLocation).toMatch(/\/pdf-to-docx$/);

    // Check website capture availability from /api/formats
    const formatsRes = await page.request.get('/api/formats');
    expect(formatsRes.status()).toBe(200);
    const formatsJson = (await formatsRes.json()) as { capture?: { website?: { enabled?: boolean } } };
    const captureEnabled = formatsJson.capture?.website?.enabled !== false;

    for (const route of PAIR_PAGES) {
      const res = await page.goto(route, { waitUntil: 'load' });
      expect(res?.status(), `HTTP status for ${route}`).toBe(200);
      await expect(page.locator('#main-content')).toBeVisible();
      await expect(page.locator('h1').first()).toBeVisible();
      await expect(page.locator('#main-file-input')).toBeAttached();
    }

    for (const route of TOOL_PAGES) {
      const res = await page.goto(route, { waitUntil: 'load' });
      expect(res?.status(), `HTTP status for ${route}`).toBe(200);
      await expect(page.locator('#main-content')).toBeVisible();
      await expect(page.locator('h1').first()).toBeVisible();
      await expect(page.locator('#main-file-input')).toBeAttached();
    }

    if (captureEnabled) {
      const res = await page.goto('/save-website-as-pdf', { waitUntil: 'load' });
      expect(res?.status(), 'HTTP status for /save-website-as-pdf').toBe(200);
      await expect(page.locator('#main-content')).toBeVisible();
      await expect(page.locator('h1').first()).toBeVisible();
      await expect(page.locator('#capture-url-input')).toBeVisible();
    }

    // Visual DAG Job Builder
    const jbRes = await page.goto('/job-builder', { waitUntil: 'load' });
    expect(jbRes?.status()).toBe(200);
    await expect(page.locator('h1').first()).toBeVisible();
    await expect(page.locator('#jb-job-tag')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add task', exact: true })).toBeVisible();
    for (const tabName of ['cURL', 'TypeScript SDK', 'Python SDK', 'CLI'] as const) {
      await expect(page.getByRole('tab', { name: tabName, exact: true })).toBeVisible();
    }

    // API Docs & subpages
    for (const route of API_DOC_PAGES) {
      const res = await page.goto(route, { waitUntil: 'load' });
      expect(res?.status(), `HTTP status for ${route}`).toBe(200);
      await expect(page.locator('h1').first()).toBeVisible();
      expect((await page.locator('#main-content').innerText()).trim().length).toBeGreaterThan(20);
    }

    // Live Service Status page
    const statusRes = await page.goto('/status', { waitUntil: 'load' });
    expect(statusRes?.status()).toBe(200);
    await expect(page.locator('h1').first()).toBeVisible();
    const statusBanner = page.locator('#main-content [role="status"]').first();
    await expect(statusBanner).toBeVisible();
    expect((await statusBanner.innerText()).trim().length).toBeGreaterThan(0);
    expect(await page.locator('#main-content ul li').count()).toBeGreaterThanOrEqual(1);

    // Pricing & Legal pages
    for (const route of STATIC_AND_LEGAL_PAGES) {
      const res = await page.goto(route, { waitUntil: 'load' });
      expect(res?.status(), `HTTP status for ${route}`).toBe(200);
      await expect(page.locator('h1').first()).toBeVisible();
      expect((await page.locator('#main-content').innerText()).trim().length).toBeGreaterThan(20);
    }

    await assertNoCspViolations(page);
    runtimeTracker.assertClean();
    httpTracker.assertClean();
  });

  test('returns HTTP 404 with noindex robots directive on unknown routes', async ({ page }) => {
    const runtimeTracker = trackRuntimeErrors(page, [/status of 404/]);
    const res = await page.goto('/nonexistent-qa-check', { waitUntil: 'load' });
    expect(res?.status()).toBe(404);
    await expect(page.locator('#main-content')).toBeVisible();
    await expect(page.locator('h1').first()).toBeVisible();

    const robotsHeader = (res?.headers()['x-robots-tag'] ?? '').toLowerCase();
    const robotsMetas = await page
      .locator('meta[name="robots"]')
      .evaluateAll((els) => els.map((el) => (el.getAttribute('content') ?? '').toLowerCase()));
    const hasNoindex = robotsHeader.includes('noindex') || robotsMetas.some((content) => content.includes('noindex'));
    expect(hasNoindex, `Expected noindex in X-Robots-Tag (${robotsHeader}) or meta[name="robots"] (${robotsMetas.join(', ')})`).toBe(true);
    runtimeTracker.assertClean();
  });

  test('switches locales (/ <-> /ko) and toggles light/dark theme cleanly on live site', async ({ page }) => {
    await installCspViolationTracker(page);
    const runtimeTracker = trackRuntimeErrors(page);
    const httpTracker = trackHttpErrors(page);

    await page.goto('/', { waitUntil: 'load' });
    await expect(page.locator('#main-content')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');

    const footerLangButton = page.locator('footer button[aria-expanded]').first();
    await footerLangButton.click();
    await page.locator('footer a[href="/ko"][lang="ko"]').first().click();
    await expect(page).toHaveURL(/\/ko$/);
    await expect(page.locator('html')).toHaveAttribute('lang', 'ko');

    await footerLangButton.click();
    await page.locator('footer a[href="/"][lang="en"]').first().click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');

    const darkToggle = page.getByRole('banner').getByRole('button', { name: 'Switch to dark mode' });
    await darkToggle.click();
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);

    const lightToggle = page.getByRole('banner').getByRole('button', { name: 'Switch to light mode' });
    await lightToggle.click();
    await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);

    await assertNoCspViolations(page);
    runtimeTracker.assertClean();
    httpTracker.assertClean();
  });

  test('converts real PNG -> ICO via server path and downloads valid ICO bytes', async ({ page }) => {
    await installCspViolationTracker(page);
    const runtimeTracker = trackRuntimeErrors(page);
    const httpTracker = trackHttpErrors(page);

    let serverConvertStatus: number | undefined;
    page.on('response', (res) => {
      if (res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/convert') {
        serverConvertStatus = res.status();
      }
    });

    await page.goto('/png-to-ico', { waitUntil: 'load' });
    await uploadFileAndStartConvert(page, {
      name: 'live-icon.png',
      mimeType: 'image/png',
      buffer: makeValidPngBuffer(32, 32),
    });

    const downloadLink = page.locator('a[download]').first();
    await expect(downloadLink).toBeVisible({ timeout: 45_000 });
    expect(serverConvertStatus, 'Expected server POST /api/convert to succeed with 200').toBe(200);

    // Note: ResultPreviewModal SAFE_PREVIEW_ALLOWLIST intentionally excludes ICO; verify if present, else confirm cleanly omitted.
    const showBtn = page.getByTestId('queue-show-preview-btn');
    if ((await showBtn.count()) > 0) {
      await showBtn.first().click();
      const dialog = page.locator('dialog[open]');
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    }

    const { suggestedFilename, bytes } = await captureAnchorDownload(page, downloadLink);
    expect(suggestedFilename).toMatch(/\.ico$/i);
    assertIcoBytes(bytes);

    await assertNoCspViolations(page);
    runtimeTracker.assertClean();
    httpTracker.assertClean();
  });

  test('converts real PNG -> WebP via client L0 path, previews in Show modal, and downloads valid WebP bytes', async ({ page }) => {
    await installCspViolationTracker(page);
    const runtimeTracker = trackRuntimeErrors(page);
    const httpTracker = trackHttpErrors(page);

    await page.goto('/png-to-webp', { waitUntil: 'load' });
    await uploadFileAndStartConvert(page, {
      name: 'live-edge.png',
      mimeType: 'image/png',
      buffer: makeValidPngBuffer(32, 32),
    });

    const showBtn = page.getByTestId('queue-show-preview-btn').first();
    await expect(showBtn).toBeVisible({ timeout: 45_000 });
    await showBtn.click();

    const dialog = page.locator('dialog[open]');
    await expect(dialog).toBeVisible();
    await expect
      .poll(() => dialog.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBe(32);
    await expect
      .poll(() => dialog.locator('img').evaluate((img: HTMLImageElement) => img.naturalHeight))
      .toBe(32);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    const downloadLink = page.locator('a[download]').first();
    const { suggestedFilename, bytes } = await captureAnchorDownload(page, downloadLink);
    expect(suggestedFilename).toMatch(/\.webp$/i);
    assertWebpBytes(bytes);

    await assertNoCspViolations(page);
    runtimeTracker.assertClean();
    httpTracker.assertClean();
  });

  test('resizes real PNG on /resize-image, previews in Show modal, and verifies exact output dimensions', async ({ page }) => {
    await installCspViolationTracker(page);
    const runtimeTracker = trackRuntimeErrors(page);
    const httpTracker = trackHttpErrors(page);

    await page.goto('/resize-image', { waitUntil: 'load' });
    await page.locator('#main-file-input').setInputFiles({
      name: 'live-resize.png',
      mimeType: 'image/png',
      buffer: makeValidPngBuffer(64, 48),
    });

    await page.getByRole('button', { name: 'Options', exact: true }).click();
    const optDialog = page.locator('dialog[open]');
    await expect(optDialog).toBeVisible();
    await optDialog.locator('#tool-resize-width').fill('24');
    await optDialog.locator('#tool-resize-height').fill('24');
    await optDialog.locator('#tool-resize-fit').selectOption('fill');
    await optDialog.getByRole('button', { name: 'Apply Options', exact: true }).click();
    await expect(optDialog).toBeHidden();

    await page.getByRole('button', { name: 'Resize image', exact: true }).click();

    const previewBtn = page.getByTestId('tool-result-preview-btn').first();
    await expect(previewBtn).toBeVisible({ timeout: 45_000 });
    await previewBtn.click();

    const previewDialog = page.locator('dialog[open]');
    await expect(previewDialog).toBeVisible();
    await expect
      .poll(() => previewDialog.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBe(24);
    await expect
      .poll(() => previewDialog.locator('img').evaluate((img: HTMLImageElement) => img.naturalHeight))
      .toBe(24);
    await page.keyboard.press('Escape');
    await expect(previewDialog).toBeHidden();

    const downloadLink = page.locator('a[download]').first();
    const { suggestedFilename, bytes } = await captureAnchorDownload(page, downloadLink);
    expect(suggestedFilename).toMatch(/\.png$/i);
    assertPngDimensionsFromIhdr(bytes, 24, 24);
    const metadata = await sharp(bytes).metadata();
    expect(metadata.format).toBe('png');
    expect(metadata.width).toBe(24);
    expect(metadata.height).toBe(24);

    await assertNoCspViolations(page);
    runtimeTracker.assertClean();
    httpTracker.assertClean();
  });
});
