import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET as readSession } from '../src/app/api/auth/me/route';
import { fileSizeLimitProblem } from '../src/lib/api/file-size-limit';
import { buildOpenApiDocument } from '../src/lib/api/openapi';
import { WEBHOOK_SECRET } from './helpers/paddle-events';

/** The paid plans are on sale exactly when billing is configured: the 413 text, the API reference and the session answer follow it. */

const GIB = 1024 ** 3;
const BILLING_ENV = {
  PADDLE_API_KEY: 'pdl_sdbx_apikey_fixture',
  PADDLE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  PADDLE_CLIENT_TOKEN: 'test_fixture_client_token',
  PADDLE_ENVIRONMENT: 'sandbox',
  PADDLE_PRICE_ID_PACKAGE_500: 'pri_package_500_fixture',
  PADDLE_PRICE_ID_PACKAGE_1000: 'pri_package_1000_fixture',
  PADDLE_PRICE_ID_PACKAGE_2500: 'pri_package_2500_fixture',
  PADDLE_PRICE_ID_PACKAGE_5000: 'pri_package_5000_fixture',
  PADDLE_PRICE_ID_PACKAGE_10000: 'pri_package_10000_fixture',
  PADDLE_PRICE_ID_SUBSCRIPTION_1000: 'pri_subscription_1000_fixture',
  PADDLE_PRICE_ID_SUBSCRIPTION_2500: 'pri_subscription_2500_fixture',
  PADDLE_PRICE_ID_SUBSCRIPTION_5000: 'pri_subscription_5000_fixture',
  PADDLE_PRICE_ID_SUBSCRIPTION_10000: 'pri_subscription_10000_fixture',
};

function configure(on: boolean): void {
  vi.stubEnv('PRICING_ENABLED', on ? 'true' : '');
  for (const [name, value] of Object.entries(BILLING_ENV)) vi.stubEnv(name, on ? value : '');
}

afterEach(() => vi.unstubAllEnvs());

describe('the 413 of a file over the limit', () => {
  const anonDetail = async () =>
    ((await fileSizeLimitProblem({ id: 'anon:198.51.100.1', tier: 'free' }, 3 * GIB, '/api/v1/jobs')?.json()) as { detail: string }).detail;

  it('names only the limit of the plan while billing is not configured', async () => {
    configure(false);
    expect(await anonDetail()).toBe('File size 3 GiB exceeds the 1 GiB limit for anonymous use.');
  });

  it('names the paid plan and its limit once billing is configured and the caller has a smaller limit', async () => {
    configure(true);
    expect(await anonDetail()).toBe('File size 3 GiB exceeds the 1 GiB limit for anonymous use. A paid plan allows files up to 10 GiB.');
  });

  it('names no plan for a file over the unified signed-in 10 GiB limit: none takes more', async () => {
    configure(true);
    const freeProblem = await fileSizeLimitProblem({ id: 'user-1', tier: 'free' }, 11 * GIB, '/api/v1/jobs');
    expect(((await freeProblem?.json()) as { detail: string }).detail).toBe('File size 11 GiB exceeds the 10 GiB limit for the free plan.');
    const paidProblem = await fileSizeLimitProblem({ id: 'user-1', tier: 'paid' }, 11 * GIB, '/api/v1/jobs');
    expect(((await paidProblem?.json()) as { detail: string }).detail).toBe('File size 11 GiB exceeds the 10 GiB limit for a paid plan.');
  });
});

describe('the API reference', () => {
  const limitTexts = () => (JSON.stringify(buildOpenApiDocument()).match(/\(([^()]*callers[^()]*)\)/g) ?? []).filter((text) => text.includes('GiB'));

  it('documents the unified 1 GiB anonymous and 10 GiB signed-in limits', () => {
    configure(false);
    const texts = limitTexts();
    expect(texts.length).toBeGreaterThan(0);
    expect(new Set(texts)).toEqual(
      new Set([
        '(1 GiB for anonymous callers and 10 GiB for signed-in accounts)',
        '(up to 1 GiB for anonymous callers and 10 GiB for signed-in accounts)',
      ])
    );
  });
});

describe('the session answer', () => {
  const answer = async () => (await readSession(new NextRequest('http://localhost:3000/api/auth/me'))).json();

  it.each([false, true])('says paidPlansOnSale, pricingEnabled, and unlimitedQuota as pricing is configured (%s)', async (configured) => {
    configure(configured);
    expect(await answer()).toMatchObject({
      success: false,
      paidPlansOnSale: configured,
      pricingEnabled: configured,
      unlimitedQuota: !configured,
    });
  });

  it('keeps paidPlansOnSale false and unlimitedQuota true when Paddle vars exist without PRICING_ENABLED=true', async () => {
    for (const [name, value] of Object.entries(BILLING_ENV)) vi.stubEnv(name, value);
    vi.stubEnv('PRICING_ENABLED', '');
    expect(await answer()).toMatchObject({
      success: false,
      paidPlansOnSale: false,
      pricingEnabled: false,
      unlimitedQuota: true,
    });
  });
});
