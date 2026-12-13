import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import {
  assertIcoBytes,
  assertWebpBytes,
  captureAnchorDownload,
  makeValidPngBuffer,
  trackRuntimeErrors,
  uploadFileAndStartConvert,
} from './helpers';

const ROOT = path.resolve(__dirname, '..');

test.describe('Unmocked live server, worker, and Redis E2E flows', () => {
  test.beforeAll(async ({ request }) => {
    const redisUrl = process.env.REDIS_URL;
    expect(redisUrl, 'REDIS_URL must be set for live browser E2E').toBeTruthy();

    const health = await request.get('/api/health');
    expect(health.status(), 'Live server /api/health must answer 200').toBe(200);
    const body = (await health.json()) as { status?: string };
    expect(body.status).toBe('healthy');
  });

  test('emits nonce CSP headers on / and enforces zero CSP violations', async ({ page }) => {
    const cspErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /Content[- ]Security[- ]Policy|CSP/i.test(msg.text())) {
        cspErrors.push(msg.text());
      }
    });
    const tracker = trackRuntimeErrors(page);

    const response = await page.goto('/');
    expect(response, 'GET / returned no navigation response').not.toBeNull();
    const csp = response!.headers()['content-security-policy'] || '';
    expect(csp).toContain('nonce-');
    await expect(page.locator('#main-content')).toBeVisible();
    expect(cspErrors).toEqual([]);
    tracker.assertClean();
  });

  test('converts real PNG to WebP on browser Canvas (L0) and ICO on live server + worker (L4)', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    const pngInput = {
      name: 'live-probe.png',
      mimeType: 'image/png',
      buffer: makeValidPngBuffer(24, 24),
    };

    await page.goto('/png-to-webp');
    await uploadFileAndStartConvert(page, pngInput);
    const webpResult = await captureAnchorDownload(page, page.locator('a[download]').first());
    assertWebpBytes(webpResult.bytes);

    let serverStatus: number | undefined;
    page.on('response', (res) => {
      if (res.request().method() === 'POST' && res.url().endsWith('/api/convert')) {
        serverStatus = res.status();
      }
    });

    await page.goto('/png-to-ico');
    await uploadFileAndStartConvert(page, pngInput);
    const icoResult = await captureAnchorDownload(page, page.locator('a[download]').first());
    expect(serverStatus, 'Expected real POST /api/convert 200 from live web + worker stack').toBe(200);
    assertIcoBytes(icoResult.bytes);
    tracker.assertClean();
  });

  test('completes real register, email confirm, login, dashboard API key create and delete lifecycle', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
    const email = `e2e-live-${suffix}@example.test`;
    const password = `E2e-Pass-${suffix}!`;
    const keyName = `e2e-key-${suffix}`;

    await page.goto('/auth?tab=register');
    await page.locator('#auth-full-name').fill('E2E Live Tester');
    await page.locator('#auth-email').fill(email);
    await page.locator('#auth-password').fill(password);
    await page.locator('#auth-confirm-password').fill(password);
    await page.locator('#auth-accept-terms').check();
    await page.getByRole('button', { name: 'Create Account', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible({ timeout: 20_000 });

    execFileSync(
      process.execPath,
      [path.join(ROOT, 'dist', 'confirm-account-email.js'), '--user', email, '--apply'],
      { env: process.env, encoding: 'utf-8' }
    );

    await page.getByRole('button', { name: 'Go to sign in', exact: true }).click();
    await page.locator('#auth-email').fill(email);
    await page.locator('#auth-password').fill(password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();

    await page.waitForURL(/\/dashboard$/, { timeout: 20_000 });
    await expect(page.locator('#dashboard-panel-api')).toBeVisible({ timeout: 20_000 });

    await page.getByRole('button', { name: 'New key', exact: true }).click();
    await page.locator('#new-key-name-input').fill(keyName);
    await page.locator('#scope-checkbox-convert-write').check();
    await page.locator('#new-key-accept-terms').check();
    await page.getByRole('button', { name: 'Create API Key', exact: true }).click();

    const secretInput = page.locator('#generated-secret-key-input');
    await expect(secretInput).toBeVisible({ timeout: 20_000 });
    const secretValue = await secretInput.inputValue();
    expect(secretValue.startsWith('ec_')).toBe(true);
    expect(secretValue.length).toBeGreaterThan(16);

    await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
    await expect(page.getByText(keyName)).toBeVisible();

    await page.getByRole('button', { name: `Delete API key ${keyName}`, exact: true }).click();
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toBeVisible();
    await dialog.locator('input').first().fill(keyName);
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();

    await expect(dialog).toBeHidden({ timeout: 20_000 });
    await expect(page.getByText('No API keys created yet')).toBeVisible({ timeout: 20_000 });
    tracker.assertClean();
  });
});
