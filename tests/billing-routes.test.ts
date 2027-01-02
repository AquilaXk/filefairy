import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const portalCreate = vi.hoisted(() => vi.fn());
const subscriptionUpdate = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/billing/paddle-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/billing/paddle-client')>();
  class FakePaddle extends actual.Paddle {
    constructor(...args: ConstructorParameters<typeof actual.Paddle>) {
      super(...args);
      this.customerPortalSessions = { create: portalCreate } as never;
      this.subscriptions = { update: subscriptionUpdate } as never;
    }
  }
  return { ...actual, Paddle: FakePaddle };
});

import { GET as billingStatus } from '../src/app/api/billing/status/route';
import { POST as startCheckout } from '../src/app/api/billing/checkout/route';
import { POST as openPortal } from '../src/app/api/billing/portal/route';
import { POST as receiveWebhook } from '../src/app/api/billing/webhook/route';
import { keyStore } from '../src/lib/api-keys/key-store';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { createSessionToken, getSessionFromToken } from '../src/lib/auth/session';
import { getBillingProvider, isBillingConfigured } from '../src/lib/billing';
import { subscriptionStore } from '../src/lib/billing/subscription-store';
import { FREE_DAILY_CREDITS, PLAN_MAX_FILE_BYTES, maxFileBytes, planOfCaller } from '../src/lib/plan-limits';
import { reading, resetMetrics } from './helpers/metrics-readings';
import { WEBHOOK_SECRET, adjustmentEventBody, sign, subscriptionEventBody, transactionEventBody } from './helpers/paddle-events';
import { spyOnServerLog } from './helpers/log-capture';

const ORIGIN = 'http://localhost:3000';
const NOW = Date.UTC(2026, 10, 12, 12, 0, 0);
const seconds = (ms: number) => Math.floor(ms / 1000);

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

function configure(on: boolean) {
  vi.stubEnv('PRICING_ENABLED', on ? 'true' : '');
  for (const [name, value] of Object.entries(BILLING_ENV)) vi.stubEnv(name, on ? value : '');
}

/**
 * Every test has its own run id, so the accounts, event ids and subscription ids of one test never meet those of another test or
 * of an earlier run, whether the stores are in memory or in a Redis that keeps its keys.
 */
let run = '';
const created: string[] = [];
const eventId = (name: string) => `evt_${run}_${name}`;
const SUBSCRIPTION = () => `sub_${run}`;

async function account(label = 'subscriber') {
  const record = await redisUserStore.createUser({ email: `${label}_${run}@billing-routes.test`, name: 'Subscriber' });
  created.push(record.id);
  return redisUserStore.sanitizeUser(record);
}

/** The body of a subscription event of this test's subscription, with an event id of this test. */
function eventBody(options: Parameters<typeof subscriptionEventBody>[0] = {}) {
  return subscriptionEventBody({ subscriptionId: SUBSCRIPTION(), ...options, eventId: eventId(options.eventId ?? 'event') });
}

async function cookieOf(user: Awaited<ReturnType<typeof account>>) {
  return `easyconvert_session=${createSessionToken(user)}`;
}

function request(path: string, init: { method?: string; cookie?: string; body?: string; headers?: Record<string, string> } = {}) {
  return new NextRequest(`${ORIGIN}${path}`, {
    method: init.method ?? 'GET',
    headers: { Origin: ORIGIN, ...(init.cookie ? { Cookie: init.cookie } : {}), ...init.headers },
    ...(init.body === undefined ? {} : { body: init.body }),
  });
}

const post = (path: string, cookie?: string, body?: unknown) => request(path, { method: 'POST', cookie, body: body === undefined ? undefined : JSON.stringify(body) });

async function webhook(body: string, header?: string | null) {
  const signature = header === undefined ? sign(body, WEBHOOK_SECRET, seconds(Date.now())) : header;
  return receiveWebhook(request('/api/billing/webhook', { method: 'POST', body, headers: signature === null ? {} : { 'Paddle-Signature': signature } }));
}

const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

beforeEach(() => {
  run = crypto.randomUUID();
  redisUserStore.resetStore();
  subscriptionStore.resetStore();
  keyStore.resetStore();
  resetMetrics();
  portalCreate.mockReset();
  subscriptionUpdate.mockReset();
  redisKeyStore.resetStore();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const userId of created.splice(0)) {
    await subscriptionStore.forgetUser(userId);
    await redisKeyStore.forgetUsage(userId);
    await redisUserStore.deleteUser(userId);
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('while billing is not configured', () => {
  beforeEach(() => configure(false));

  it('answers the status route with enabled false and nothing else', async () => {
    const res = await billingStatus(request('/api/billing/status'));
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 200, body: { success: true, enabled: false } });
    expect(getBillingProvider()).toBeNull();
  });

  it.each([
    ['checkout', () => startCheckout(post('/api/billing/checkout', undefined, { kind: 'package', credits: 1000 }))],
    ['portal', () => openPortal(post('/api/billing/portal'))],
    ['webhook', () => webhook(eventBody())],
  ])('refuses %s with 503 billing_unavailable, even for a signed-in account', async (_name, call) => {
    const res = await call();
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ success: false, code: 'billing_unavailable' });
  });

  it('refuses a checkout with 503 for a signed-in account too and changes no tier', async () => {
    const user = await account();
    const res = await startCheckout(post('/api/billing/checkout', await cookieOf(user), { kind: 'subscription', credits: 10000 }));
    expect(res.status).toBe(503);
    expect((await redisUserStore.findById(user.id))?.tier).toBe('free');
  });

  it('stays disabled with 503 billing_unavailable even when all Paddle variables are set without PRICING_ENABLED=true', async () => {
    for (const [name, value] of Object.entries(BILLING_ENV)) vi.stubEnv(name, value);
    vi.stubEnv('PRICING_ENABLED', '');
    expect(isBillingConfigured()).toBe(false);
    expect(await json(await billingStatus(request('/api/billing/status')))).toEqual({ success: true, enabled: false });
    for (const call of [
      () => startCheckout(post('/api/billing/checkout', undefined, { kind: 'package', credits: 1000 })),
      () => openPortal(post('/api/billing/portal')),
      () => webhook(eventBody()),
    ]) {
      const res = await call();
      expect(res.status).toBe(503);
      expect(await json(res)).toMatchObject({ success: false, code: 'billing_unavailable' });
    }
  });

  it('refuses a webhook with a valid signature, because there is no secret to hold it against', async () => {
    const res = await webhook(eventBody());
    expect(res.status).toBe(503);
    expect(await subscriptionStore.userOfSubscription(SUBSCRIPTION())).toBeNull();
  });
});

describe('when a price id is missing or duplicated', () => {
  const broken: [string, Record<string, string>][] = [
    ['missing package price', { PADDLE_PRICE_ID_PACKAGE_500: '' }],
    ['missing subscription price', { PADDLE_PRICE_ID_SUBSCRIPTION_10000: '' }],
    ['duplicated package price', { PADDLE_PRICE_ID_PACKAGE_1000: BILLING_ENV.PADDLE_PRICE_ID_PACKAGE_500 }],
    ['duplicated subscription price', { PADDLE_PRICE_ID_SUBSCRIPTION_1000: BILLING_ENV.PADDLE_PRICE_ID_PACKAGE_500 }],
  ];

  it.each(broken)('%s turns billing off and refuses every billing route with 503', async (_label, overrides) => {
    configure(true);
    for (const [name, value] of Object.entries(overrides)) vi.stubEnv(name, value);
    expect(isBillingConfigured()).toBe(false);
    expect(await json(await billingStatus(request('/api/billing/status')))).toEqual({ success: true, enabled: false });
    const calls = [
      () => startCheckout(post('/api/billing/checkout', undefined, { kind: 'package', credits: 1000 })),
      () => openPortal(post('/api/billing/portal')),
      () => webhook(eventBody()),
    ];
    for (const call of calls) {
      const res = await call();
      expect(res.status).toBe(503);
      expect(await json(res)).toMatchObject({ success: false, code: 'billing_unavailable' });
    }
  });
});

describe('the status route with billing configured', () => {
  beforeEach(() => configure(true));

  it('names what the checkout needs and no secret', async () => {
    const res = await billingStatus(request('/api/billing/status'));
    const body = await json(res);
    expect(body).toEqual({
      success: true,
      enabled: true,
      environment: 'sandbox',
      clientToken: 'test_fixture_client_token',
      packages: [
        { credits: 500, priceId: 'pri_package_500_fixture' },
        { credits: 1000, priceId: 'pri_package_1000_fixture' },
        { credits: 2500, priceId: 'pri_package_2500_fixture' },
        { credits: 5000, priceId: 'pri_package_5000_fixture' },
        { credits: 10000, priceId: 'pri_package_10000_fixture' },
      ],
      subscriptions: [
        { credits: 1000, priceId: 'pri_subscription_1000_fixture' },
        { credits: 2500, priceId: 'pri_subscription_2500_fixture' },
        { credits: 5000, priceId: 'pri_subscription_5000_fixture' },
        { credits: 10000, priceId: 'pri_subscription_10000_fixture' },
      ],
      subscription: null,
    });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(JSON.stringify(body)).not.toContain(BILLING_ENV.PADDLE_API_KEY);
    expect(JSON.stringify(body)).not.toContain(WEBHOOK_SECRET);
  });
});

describe('the checkout route', () => {
  beforeEach(() => configure(true));

  const seedSubscription = async (userId: string, credits: 1000 | 2500 = 1000) =>
    subscriptionStore.apply({
      eventId: eventId('seed'),
      eventAt: NOW,
      userId,
      subscription: { provider: 'paddle', providerSubscriptionId: SUBSCRIPTION(), providerCustomerId: 'ctm_seed', status: 'active', credits, currentPeriodEnd: NOW + 20 * 86_400_000 },
    });

  it('refuses a visitor with 401', async () => {
    expect((await startCheckout(post('/api/billing/checkout', undefined, { kind: 'package', credits: 1000 }))).status).toBe(401);
  });

  it('refuses a package or subscription that is not sold, and a body that is not JSON', async () => {
    const cookie = await cookieOf(await account());
    const bodies = [{ plan: 'pro' }, { kind: 'package', credits: 1500 }, { kind: 'subscription', credits: 500 }, { kind: 'package', credits: '1000' }, { kind: 'gold', credits: 1000 }, {}, { kind: ['package'], credits: 1000 }];
    for (const body of bodies) {
      const res = await startCheckout(post('/api/billing/checkout', cookie, body));
      expect({ status: res.status, code: (await json(res)).code }, JSON.stringify(body)).toEqual({ status: 400, code: 'invalid_product' });
    }
    const res = await startCheckout(request('/api/billing/checkout', { method: 'POST', cookie, body: 'nope' }));
    expect(res.status).toBe(400);
  });

  it('gives the signed-in account the checkout of a package, with its id signed', async () => {
    const user = await account();
    const res = await startCheckout(post('/api/billing/checkout', await cookieOf(user), { kind: 'package', credits: 2500 }));
    expect(res.status).toBe(200);
    const { checkout } = (await json(res)) as { checkout: Record<string, unknown> & { customData: Record<string, string> } };
    expect(checkout).toMatchObject({ environment: 'sandbox', items: [{ priceId: 'pri_package_2500_fixture', quantity: 1 }], customer: { email: user.email } });
    expect(checkout.customData.easyconvertUserId).toBe(user.id);
  });

  it('gives the checkout of a subscription at its own price', async () => {
    const res = await startCheckout(post('/api/billing/checkout', await cookieOf(await account()), { kind: 'subscription', credits: 5000 }));
    const { checkout } = (await json(res)) as { checkout: { items: unknown } };
    expect(checkout.items).toEqual([{ priceId: 'pri_subscription_5000_fixture', quantity: 1 }]);
  });

  it('sells a package to an account that has a subscription', async () => {
    const user = await account();
    await seedSubscription(user.id);
    const res = await startCheckout(post('/api/billing/checkout', await cookieOf(user), { kind: 'package', credits: 500 }));
    expect(res.status).toBe(200);
    expect(((await json(res)) as { checkout: { items: unknown } }).checkout.items).toEqual([{ priceId: 'pri_package_500_fixture', quantity: 1 }]);
    expect(subscriptionUpdate).not.toHaveBeenCalled();
  });

  it('moves an account that has a subscription to the size it asks for at once, instead of selling it a second subscription', async () => {
    const user = await account();
    await seedSubscription(user.id);
    subscriptionUpdate.mockResolvedValueOnce({});
    const res = await startCheckout(post('/api/billing/checkout', await cookieOf(user), { kind: 'subscription', credits: 2500 }));
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 200, body: { success: true, changed: true } });
    expect(subscriptionUpdate).toHaveBeenCalledWith(SUBSCRIPTION(), { items: [{ priceId: 'pri_subscription_2500_fixture', quantity: 1 }], prorationBillingMode: 'full_immediately' });
  });

  it('refuses the size the account has, and says 502 when the provider refuses the change', async () => {
    const user = await account();
    await seedSubscription(user.id);
    const same = await startCheckout(post('/api/billing/checkout', await cookieOf(user), { kind: 'subscription', credits: 1000 }));
    expect({ status: same.status, code: (await json(same)).code }).toEqual({ status: 409, code: 'already_subscribed' });
    expect(subscriptionUpdate).not.toHaveBeenCalled();

    spyOnServerLog('error');
    subscriptionUpdate.mockRejectedValueOnce(new Error('network down'));
    const failed = await startCheckout(post('/api/billing/checkout', await cookieOf(user), { kind: 'subscription', credits: 2500 }));
    expect({ status: failed.status, code: (await json(failed)).code }).toEqual({ status: 502, code: 'billing_provider_failed' });
  });

  it('refuses a subscription plan change with 403 billing_hold before asking the provider', async () => {
    const user = await account();
    const cookie = await cookieOf(user);
    await seedSubscription(user.id);
    await redisKeyStore.setBillingHold(user.id, 'chargeback:adj_hold');
    const res = await startCheckout(post('/api/billing/checkout', cookie, { kind: 'subscription', credits: 2500 }));
    expect({ status: res.status, code: (await json(res)).code }).toEqual({ status: 403, code: 'billing_hold' });
    expect(subscriptionUpdate).not.toHaveBeenCalled();
  });
});

describe('the portal route', () => {
  beforeEach(() => configure(true));

  it('refuses a visitor with 401 and an account without a subscription with 404', async () => {
    expect((await openPortal(post('/api/billing/portal'))).status).toBe(401);
    const res = await openPortal(post('/api/billing/portal', await cookieOf(await account())));
    expect({ status: res.status, code: (await json(res)).code }).toEqual({ status: 404, code: 'no_subscription' });
  });

  it('gives the subscriber the links of the provider, and says 502 when the provider fails', async () => {
    const user = await account();
    const cookie = await cookieOf(user);
    await subscriptionStore.apply({
      eventId: eventId('seed'),
      eventAt: NOW,
      userId: user.id,
      subscription: { provider: 'paddle', providerSubscriptionId: SUBSCRIPTION(), providerCustomerId: 'ctm_seed', status: 'active', credits: 1000 },
    });
    portalCreate.mockResolvedValueOnce({
      urls: { general: { overview: 'https://portal.example/o' }, subscriptions: [{ id: SUBSCRIPTION(), cancelSubscription: 'https://portal.example/c' }] },
    });
    const ok = await openPortal(post('/api/billing/portal', cookie));
    expect({ status: ok.status, body: await json(ok) }).toEqual({ status: 200, body: { success: true, url: 'https://portal.example/o', cancelUrl: 'https://portal.example/c' } });
    expect(portalCreate).toHaveBeenCalledWith('ctm_seed', [SUBSCRIPTION()]);

    spyOnServerLog('error');
    portalCreate.mockRejectedValueOnce(new Error('network down'));
    const failed = await openPortal(post('/api/billing/portal', cookie));
    expect({ status: failed.status, code: (await json(failed)).code }).toEqual({ status: 502, code: 'billing_provider_failed' });
  });
});

describe('the webhook route', () => {
  beforeEach(() => configure(true));

  async function checkoutData(user: Awaited<ReturnType<typeof account>>, product: { kind: 'package' | 'subscription'; credits: number } = { kind: 'subscription', credits: 1000 }) {
    const res = await startCheckout(post('/api/billing/checkout', await cookieOf(user), product));
    return ((await json(res)) as { checkout: { customData: Record<string, string> } }).checkout.customData;
  }

  it('applies a verified subscription and gives the account its credits and the limits of the paid plan', async () => {
    const user = await account();
    const body = eventBody({ customData: await checkoutData(user) });
    const res = await webhook(body);
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 200, body: { success: true, result: 'applied' } });

    const session = await getSessionFromToken(createSessionToken(user));
    expect(session?.tier).toBe('paid');
    expect(planOfCaller(session)).toBe('paid');
    expect(maxFileBytes(planOfCaller(session))).toBe(PLAN_MAX_FILE_BYTES.paid);
    // The period of the subscription holds its credits, counted by the month of the subscription.
    const quota = await redisKeyStore.getQuotaUsage(user.id);
    expect({ tier: quota.tier, period: quota.period, dailyLimit: quota.dailyLimit, packageCredits: quota.packageCredits }).toEqual({ tier: 'paid', period: 'month', dailyLimit: 1000, packageCredits: 0 });
    expect(quota.dailyLimit).toBeGreaterThan(FREE_DAILY_CREDITS);
  });

  it('answers 400 to a bad signature and changes nothing', async () => {
    const user = await account();
    const body = eventBody({ customData: await checkoutData(user) });
    const cases: [string, string | null][] = [
      ['wrong secret', sign(body, 'another_secret', seconds(NOW))],
      ['stale timestamp', sign(body, WEBHOOK_SECRET, seconds(NOW) - 60)],
      ['missing header', null],
      ['garbage', 'ts=1;h1=zz'],
    ];
    for (const [label, header] of cases) {
      const res = await webhook(body, header);
      expect({ label, status: res.status, code: (await json(res)).code }).toEqual({ label, status: 400, code: 'invalid_signature' });
    }
    expect((await redisUserStore.findById(user.id))?.tier).toBe('free');
    expect(await subscriptionStore.findByUser(user.id)).toBeNull();
  });

  it('applies a replayed event id once', async () => {
    const user = await account();
    const body = eventBody({ customData: await checkoutData(user) });
    const header = sign(body, WEBHOOK_SECRET, seconds(NOW));
    expect((await json(await webhook(body, header))).result).toBe('applied');
    expect((await json(await webhook(body, header))).result).toBe('duplicate');
    expect((await redisUserStore.findById(user.id))?.tier).toBe('paid');
  });

  it('follows the subscription through an update, a scheduled cancellation and the cancellation, by its id alone', async () => {
    const user = await account();
    await webhook(eventBody({ eventId: '1', customData: await checkoutData(user) }));

    vi.setSystemTime(NOW + 60_000);
    const cancelAt = '2026-12-12T12:00:00Z';
    const scheduled = await webhook(eventBody({ eventId: '2', type: 'subscription.updated', occurredAt: '2026-11-12T12:01:00Z', scheduledChange: { action: 'cancel', effective_at: cancelAt } }));
    expect((await json(scheduled)).result).toBe('applied');
    expect((await redisUserStore.findById(user.id))?.tier).toBe('paid');

    vi.setSystemTime(Date.parse(cancelAt));
    expect((await redisUserStore.findById(user.id))?.tier).toBe('free');

    const canceled = await webhook(eventBody({ eventId: '3', type: 'subscription.canceled', status: 'canceled', periodEnd: null, occurredAt: '2026-12-12T12:00:00Z' }));
    expect((await json(canceled)).result).toBe('applied');
    expect(await subscriptionStore.findByUser(user.id)).toMatchObject({ status: 'canceled' });
  });

  it('returns the account to free when a payment failed and the paid period has ended', async () => {
    const user = await account();
    await webhook(eventBody({ eventId: '1', customData: await checkoutData(user) }));
    vi.setSystemTime(NOW + 60_000);
    await webhook(eventBody({ eventId: '2', type: 'subscription.past_due', status: 'past_due', occurredAt: '2026-11-12T12:01:00Z', periodEnd: '2026-11-13T12:00:00Z' }));
    expect((await redisUserStore.findById(user.id))?.tier).toBe('paid');
    vi.setSystemTime(Date.parse('2026-11-13T12:00:01Z'));
    expect((await redisUserStore.findById(user.id))?.tier).toBe('free');
  });

  describe('after a price has been retired or rotated', () => {
    const RETIRED = ['pri_subscription_1000_fixture'];

    async function subscribed() {
      const user = await account();
      await webhook(eventBody({ eventId: '1', customData: await checkoutData(user) }));
      expect((await redisUserStore.findById(user.id))?.tier).toBe('paid');
      vi.stubEnv('PADDLE_PRICE_ID_SUBSCRIPTION_1000', 'pri_subscription_rotated');
      vi.setSystemTime(NOW + 60_000);
      return user;
    }

    it('still returns the account to free when the subscription at the retired price is canceled', async () => {
      const user = await subscribed();
      const res = await webhook(eventBody({ eventId: '2', type: 'subscription.canceled', status: 'canceled', periodEnd: null, priceIds: RETIRED, occurredAt: '2026-11-12T12:01:00Z' }));
      expect((await json(res)).result).toBe('applied');
      expect((await redisUserStore.findById(user.id))?.tier).toBe('free');
      expect(await subscriptionStore.findByUser(user.id)).toMatchObject({ status: 'canceled', credits: 1000 });
    });

    it('keeps the paid tier of a past-due subscription at the retired price to the end of the paid period, then free', async () => {
      const user = await subscribed();
      const res = await webhook(eventBody({ eventId: '2', type: 'subscription.past_due', status: 'past_due', periodEnd: '2026-11-13T12:00:00Z', priceIds: RETIRED, occurredAt: '2026-11-12T12:01:00Z' }));
      expect((await json(res)).result).toBe('applied');
      expect((await redisUserStore.findById(user.id))?.tier).toBe('paid');
      vi.setSystemTime(Date.parse('2026-11-13T12:00:01Z'));
      expect((await redisUserStore.findById(user.id))?.tier).toBe('free');
    });

    it('gives a paused subscription at the retired price free at once', async () => {
      const user = await subscribed();
      await webhook(eventBody({ eventId: '2', type: 'subscription.paused', status: 'paused', priceIds: RETIRED, occurredAt: '2026-11-12T12:01:00Z' }));
      expect((await redisUserStore.findById(user.id))?.tier).toBe('free');
    });

    it('applies nothing for a retired price when the account holds no such subscription, and nothing that would grant a plan', async () => {
      const user = await account();
      vi.stubEnv('PADDLE_PRICE_ID_SUBSCRIPTION_1000', 'pri_subscription_rotated');
      spyOnServerLog('error');
      const customData = await checkoutData(user);
      const canceled = await webhook(eventBody({ eventId: '1', type: 'subscription.canceled', status: 'canceled', periodEnd: null, priceIds: RETIRED, customData }));
      expect((await json(canceled)).result).toBe('ignored');
      const active = await webhook(eventBody({ eventId: '2', priceIds: RETIRED, customData }));
      expect((await json(active)).result).toBe('ignored');
      expect(await subscriptionStore.findByUser(user.id)).toBeNull();
      expect((await redisUserStore.findById(user.id))?.tier).toBe('free');
    });
  });

  it('does not give a plan for custom data that this server did not sign', async () => {
    const victim = await account('victim');
    const body = eventBody({ customData: { easyconvertUserId: victim.id, easyconvertBinding: 'forged' } });
    spyOnServerLog('error');
    const res = await webhook(body);
    expect((await json(res)).result).toBe('unattributed');
    expect((await redisUserStore.findById(victim.id))?.tier).toBe('free');
  });

  it('acknowledges events that change no subscription, and one for an account that is gone', async () => {
    const user = await account();
    const body = eventBody({ customData: await checkoutData(user) });
    await redisUserStore.deleteUser(user.id);
    spyOnServerLog('error');
    expect((await json(await webhook(body))).result).toBe('unknown_user');
    expect((await json(await webhook(JSON.stringify({ event_id: eventId('other'), event_type: 'something.new', occurred_at: '2026-11-12T12:00:00Z', notification_id: 'ntf', data: {} })))).result).toBe('ignored');
  });

  it('counts what became of each verified subscription event, so that one no account holds can alert', async () => {
    const user = await account();
    const events = (result: string) => reading('easyconvert_billing_events_total', { source: 'webhook', result });
    const customData = await checkoutData(user);
    spyOnServerLog('error');

    await webhook(eventBody({ eventId: 'new', customData }));
    await webhook(eventBody({ eventId: 'new', customData }));
    await webhook(eventBody({ eventId: 'forged', subscriptionId: 'sub_other', customData: { easyconvertUserId: user.id, easyconvertBinding: 'forged' } }));
    await redisUserStore.deleteUser(user.id);
    await webhook(eventBody({ eventId: 'gone', customData }));
    await webhook('{"event_id":"evt_x","event_type":"transaction.completed","occurred_at":"2026-11-12T12:00:00Z","notification_id":"ntf","data":{}}');

    expect({ applied: await events('applied'), duplicate: await events('duplicate'), unattributed: await events('unattributed'), unknown_user: await events('unknown_user') }).toEqual({
      applied: 1,
      duplicate: 1,
      unattributed: 1,
      unknown_user: 1,
    });
    expect(await reading('easyconvert_billing_events_total')).toBe(4);
  });
});

describe('the webhook route and package payments', () => {
  beforeEach(() => configure(true));

  const TXN = () => `txn_${run}`;
  async function checkoutOf(user: Awaited<ReturnType<typeof account>>, credits = 1000) {
    const res = await startCheckout(post('/api/billing/checkout', await cookieOf(user), { kind: 'package', credits }));
    return ((await json(res)) as { checkout: { customData: Record<string, string> } }).checkout.customData;
  }
  const purchase = (options: Parameters<typeof transactionEventBody>[0] = {}) => transactionEventBody({ transactionId: TXN(), ...options, eventId: eventId(options.eventId ?? 'txn') });
  const refund = (options: Parameters<typeof adjustmentEventBody>[0] = {}) =>
    adjustmentEventBody({ transactionId: TXN(), adjustmentId: `adj_${run}_${options.adjustmentId ?? 'a'}`, ...options, eventId: eventId(options.eventId ?? 'adj') });
  const balance = (userId: string) => redisKeyStore.packageBalance(userId);

  it('adds the credits of a completed package payment to the account its checkout names, and gives it the paid limits', async () => {
    const user = await account();
    const res = await webhook(purchase({ customData: await checkoutOf(user, 2500), items: [{ priceId: 'pri_package_2500_fixture' }] }));
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 200, body: { success: true, result: 'applied' } });
    expect(await balance(user.id)).toBe(2500);

    // The record of the account keeps its tier; the session and the key check read the balance.
    expect((await redisUserStore.findById(user.id))?.tier).toBe('free');
    const session = await getSessionFromToken(createSessionToken(user));
    expect(session?.tier).toBe('paid');
    expect(maxFileBytes(planOfCaller(session))).toBe(PLAN_MAX_FILE_BYTES.paid);
    const quota = await redisKeyStore.getQuotaUsage(user.id);
    expect(quota).toMatchObject({ tier: 'paid', period: 'day', dailyLimit: FREE_DAILY_CREDITS, packageCredits: 2500, remaining: FREE_DAILY_CREDITS + 2500 });
  });

  it('adds a payment once: a replay of the event and a second event for the same transaction change nothing', async () => {
    const user = await account();
    const customData = await checkoutOf(user);
    const body = purchase({ customData });
    const header = sign(body, WEBHOOK_SECRET, seconds(NOW));
    expect((await json(await webhook(body, header))).result).toBe('applied');
    expect((await json(await webhook(body, header))).result).toBe('duplicate');
    expect((await json(await webhook(purchase({ eventId: 'second', customData })))).result).toBe('duplicate');
    expect(await balance(user.id)).toBe(1000);

    const another = await webhook(purchase({ eventId: 'third', transactionId: `${TXN()}_b`, customData }));
    expect((await json(another)).result).toBe('applied');
    expect(await balance(user.id)).toBe(2000);
  });

  it('adds nothing for custom data this server did not sign, for an account that is gone, or for a payment that buys no package', async () => {
    const victim = await account('victim');
    spyOnServerLog('error');
    expect((await json(await webhook(purchase({ customData: { easyconvertUserId: victim.id, easyconvertBinding: 'forged' } })))).result).toBe('unattributed');
    expect(await balance(victim.id)).toBe(0);

    const gone = await account('gone');
    const customData = await checkoutOf(gone);
    await redisUserStore.deleteUser(gone.id);
    expect((await json(await webhook(purchase({ eventId: 'gone', transactionId: `${TXN()}_gone`, customData })))).result).toBe('unknown_user');
    expect(await balance(gone.id)).toBe(0);

    const subscriber = await account('subscriber');
    const subscriptionPayment = await webhook(purchase({ eventId: 'sub', transactionId: `${TXN()}_sub`, customData: await checkoutOf(subscriber), subscriptionId: SUBSCRIPTION(), items: [{ priceId: 'pri_subscription_1000_fixture' }] }));
    expect((await json(subscriptionPayment)).result).toBe('ignored');
    expect(await balance(subscriber.id)).toBe(0);
  });

  it('adds nothing for a payment that is not completed yet', async () => {
    const user = await account();
    expect((await json(await webhook(purchase({ status: 'billed', customData: await checkoutOf(user) })))).result).toBe('ignored');
    expect(await balance(user.id)).toBe(0);
  });

  it('takes back what is left of the credits of a fully refunded payment, never below zero, and says what was already spent', async () => {
    const user = await account();
    await webhook(purchase({ customData: await checkoutOf(user, 1000) }));
    const spent = await redisKeyStore.reserveQuota(user.id, FREE_DAILY_CREDITS + 300);
    expect(spent.allowed).toBe(true);
    await redisKeyStore.commitQuota(spent.reservationId!);
    expect(await balance(user.id)).toBe(700);

    const warn = spyOnServerLog('warn');
    const res = await webhook(refund());
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 200, body: { success: true, result: 'applied' } });
    expect(await balance(user.id)).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('took back 700 credits'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('300 more were owed and are already spent'));
  });

  it('takes back the share of a partial refund, once for each adjustment', async () => {
    const user = await account();
    await webhook(purchase({ customData: await checkoutOf(user, 1000), total: '1000' }));
    spyOnServerLog('warn');
    expect((await json(await webhook(refund({ itemType: 'partial', total: '250' })))).result).toBe('applied');
    expect(await balance(user.id)).toBe(750);
    expect((await json(await webhook(refund({ itemType: 'partial', total: '250', eventId: 'again' })))).result).toBe('duplicate');
    expect(await balance(user.id)).toBe(750);
    expect((await json(await webhook(refund({ adjustmentId: 'b', itemType: 'partial', total: '100' })))).result).toBe('applied');
    expect(await balance(user.id)).toBe(650);
    // A full refund then takes back only what is left of the payment's credits.
    expect((await json(await webhook(refund({ adjustmentId: 'c' })))).result).toBe('applied');
    expect(await balance(user.id)).toBe(0);
  });

  it('takes back a chargeback, blocks further checkouts with 403 billing_hold, and leaves a refund that waits for approval or was rejected', async () => {
    const user = await account();
    const cookie = await cookieOf(user);
    await webhook(purchase({ customData: await checkoutOf(user, 500), items: [{ priceId: 'pri_package_500_fixture' }] }));
    spyOnServerLog('warn');
    expect((await json(await webhook(refund({ status: 'pending_approval' })))).result).toBe('ignored');
    expect((await json(await webhook(refund({ adjustmentId: 'r', status: 'rejected' })))).result).toBe('ignored');
    expect(await balance(user.id)).toBe(500);
    expect((await json(await webhook(refund({ adjustmentId: 'cb', action: 'chargeback' })))).result).toBe('applied');
    expect(await balance(user.id)).toBe(0);

    const blockedPkg = await startCheckout(post('/api/billing/checkout', cookie, { kind: 'package', credits: 1000 }));
    expect({ status: blockedPkg.status, code: (await json(blockedPkg)).code }).toEqual({ status: 403, code: 'billing_hold' });
    const blockedSub = await startCheckout(post('/api/billing/checkout', cookie, { kind: 'subscription', credits: 1000 }));
    expect({ status: blockedSub.status, code: (await json(blockedSub)).code }).toEqual({ status: 403, code: 'billing_hold' });
  });

  it('ignores adjustment events that are reversed, credit or a chargeback warning/reverse and leaves the balance alone', async () => {
    const user = await account();
    await webhook(purchase({ customData: await checkoutOf(user, 500), items: [{ priceId: 'pri_package_500_fixture' }] }));
    spyOnServerLog('warn');
    const ignored: [string, Parameters<typeof adjustmentEventBody>[0]][] = [
      ['pending', { status: 'pending_approval' }],
      ['rejected', { status: 'rejected' }],
      ['reversed', { status: 'reversed' }],
      ['credit', { action: 'credit' }],
      ['chargeback-reverse', { action: 'chargeback_reverse' }],
      ['chargeback-warning', { action: 'chargeback_warning' }],
    ];
    for (const [label, options] of ignored) {
      const res = await webhook(refund({ adjustmentId: label, eventId: label, ...options }));
      expect({ label, result: (await json(res)).result }).toEqual({ label, result: 'ignored' });
    }
    expect(await balance(user.id)).toBe(500);
    expect(await redisKeyStore.hasBillingHold(user.id)).toBe(false);
  });

  it('applies a chargeback adjustment once across duplicate deliveries and keeps the checkout hold', async () => {
    const user = await account();
    await webhook(purchase({ customData: await checkoutOf(user, 500), items: [{ priceId: 'pri_package_500_fixture' }] }));
    spyOnServerLog('warn');
    const body = refund({ adjustmentId: 'cb_replay', action: 'chargeback' });
    const header = sign(body, WEBHOOK_SECRET, seconds(NOW));
    expect((await json(await webhook(body, header))).result).toBe('applied');
    expect((await json(await webhook(body, header))).result).toBe('duplicate');
    expect((await json(await webhook(refund({ adjustmentId: 'cb_replay', eventId: 'cb_replay_second', action: 'chargeback' })))).result).toBe('duplicate');
    expect(await balance(user.id)).toBe(0);
    expect(await redisKeyStore.hasBillingHold(user.id)).toBe(true);
    const blocked = await startCheckout(post('/api/billing/checkout', await cookieOf(user), { kind: 'package', credits: 500 }));
    expect({ status: blocked.status, code: (await json(blocked)).code }).toEqual({ status: 403, code: 'billing_hold' });
  });

  it('deducts spent refunded package credits from the next package purchase automatically', async () => {
    const user = await account();
    const customData = await checkoutOf(user, 1000);
    await webhook(purchase({ customData }));
    const spent = await redisKeyStore.reserveQuota(user.id, FREE_DAILY_CREDITS + 300);
    await redisKeyStore.commitQuota(spent.reservationId!);
    spyOnServerLog('warn');
    await webhook(refund());
    expect(await balance(user.id)).toBe(0);

    await webhook(purchase({ eventId: 'topup', transactionId: `${TXN()}_topup`, customData, items: [{ priceId: 'pri_package_500_fixture' }] }));
    expect(await balance(user.id)).toBe(200);
  });

  it('ignores the refund of a payment this server never credited', async () => {
    spyOnServerLog('warn');
    expect((await json(await webhook(refund({ transactionId: `${TXN()}_unknown` })))).result).toBe('ignored');
  });

  it('counts what became of each package event', async () => {
    const user = await account();
    const events = (result: string) => reading('easyconvert_billing_events_total', { source: 'webhook', result });
    const customData = await checkoutOf(user);
    spyOnServerLog('warn');
    await webhook(purchase({ customData }));
    await webhook(purchase({ customData }));
    await webhook(refund());
    expect({ applied: await events('applied'), duplicate: await events('duplicate') }).toEqual({ applied: 2, duplicate: 1 });
  });

  it('redacts secrets and strips attached error objects when checkout subscription change or portal creation fails', async () => {
    const user = await account();
    const cookie = await cookieOf(user);
    const subCheckout = await json(await startCheckout(post('/api/billing/checkout', cookie, { kind: 'subscription', credits: 1000 })));
    const customData = (subCheckout.checkout as { customData: Record<string, string> }).customData;
    await webhook(eventBody({ status: 'active', customData }));

    const leakedToken = 'pdl_live_secret_do_not_log_123456';
    const leakedApiKey = 'ec_live_secret_do_not_log_abcdef';
    const attachedHeaderSecret = 'Bearer attached_header_secret_987654';
    const errorSpy = spyOnServerLog('error');

    subscriptionUpdate.mockRejectedValueOnce(
      Object.assign(new Error(`upstream 401 Authorization: Bearer ${leakedToken} apiKey=${leakedApiKey}`), {
        requestConfig: { headers: { Authorization: attachedHeaderSecret } },
      })
    );
    const checkoutRes = await startCheckout(post('/api/billing/checkout', cookie, { kind: 'subscription', credits: 2500 }));
    expect(checkoutRes.status).toBe(502);

    portalCreate.mockRejectedValueOnce(
      Object.assign(new Error(`portal failed token=${leakedToken}`), {
        requestConfig: { headers: { Authorization: attachedHeaderSecret } },
      })
    );
    const portalRes = await openPortal(post('/api/billing/portal', cookie, {}));
    expect(portalRes.status).toBe(502);

    expect(errorSpy.mock.calls.length).toBe(2);
    const serializedLogs = errorSpy.mock.calls.flat().map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join('\n');
    expect(serializedLogs).not.toContain(leakedToken);
    expect(serializedLogs).not.toContain(leakedApiKey);
    expect(serializedLogs).not.toContain(attachedHeaderSecret);
    expect(serializedLogs).toContain('***');
  });
});
