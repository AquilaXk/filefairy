import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BillingConfig } from '../src/lib/billing/config';
import { PaddleBillingProvider } from '../src/lib/billing/paddle-provider';
import type { SubscriptionRecord } from '../src/lib/billing/types';
import { WEBHOOK_SECRET, adjustmentEventBody, sign, subscriptionEventBody, transactionEventBody } from './helpers/paddle-events';

const NOW = Date.UTC(2026, 10, 12, 12, 0, 0);
const SECONDS = (ms: number) => Math.floor(ms / 1000);

const config: BillingConfig = {
  apiKey: 'pdl_sdbx_apikey_fixture',
  webhookSecret: WEBHOOK_SECRET,
  clientToken: 'test_fixture_client_token',
  environment: 'sandbox',
  packagePriceIds: { 500: 'pri_package_500_fixture', 1000: 'pri_package_1000_fixture', 2500: 'pri_package_2500_fixture', 5000: 'pri_package_5000_fixture', 10000: 'pri_package_10000_fixture' },
  subscriptionPriceIds: { 1000: 'pri_subscription_1000_fixture', 2500: 'pri_subscription_2500_fixture', 5000: 'pri_subscription_5000_fixture', 10000: 'pri_subscription_10000_fixture' },
};

const provider = new PaddleBillingProvider(config);
const INVALID = { name: 'InvalidWebhookError', message: expect.any(String) };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('verifyWebhook', () => {
  const body = subscriptionEventBody();

  it('accepts a body signed with the secret now and names its event', async () => {
    const event = await provider.verifyWebhook(body, sign(body, WEBHOOK_SECRET, SECONDS(NOW)));
    expect(event).toMatchObject({ id: 'evt_01fixture', type: 'subscription.created' });
  });

  it('refuses a signature made with another secret', async () => {
    await expect(provider.verifyWebhook(body, sign(body, 'another_secret', SECONDS(NOW)))).rejects.toMatchObject(INVALID);
  });

  it('accepts a header with several h1 values when any one is the signature made with the secret', async () => {
    const [timestamp, valid] = sign(body, WEBHOOK_SECRET, SECONDS(NOW)).split(';');
    const [, other] = sign(body, 'another_secret', SECONDS(NOW)).split(';');
    for (const header of [`${timestamp};${valid};${other}`, `${timestamp};${other};${valid}`, `${timestamp};${other};${valid};h2=unknown`]) {
      await expect(provider.verifyWebhook(body, header)).resolves.toMatchObject({ id: 'evt_01fixture' });
    }
    await expect(provider.verifyWebhook(body, `${timestamp};${other};${other}`)).rejects.toMatchObject(INVALID);
  });

  it('refuses a body that changed after it was signed', async () => {
    const signature = sign(body, WEBHOOK_SECRET, SECONDS(NOW));
    await expect(provider.verifyWebhook(body.replace('active', 'canceled'), signature)).rejects.toMatchObject(INVALID);
  });

  it('refuses a stale timestamp, even with a correct signature, and one from the future', async () => {
    await expect(provider.verifyWebhook(body, sign(body, WEBHOOK_SECRET, SECONDS(NOW) - 10))).rejects.toMatchObject(INVALID);
    await expect(provider.verifyWebhook(body, sign(body, WEBHOOK_SECRET, SECONDS(NOW) + 10))).rejects.toMatchObject(INVALID);
    await expect(provider.verifyWebhook(body, sign(body, WEBHOOK_SECRET, SECONDS(NOW) - 3))).resolves.toMatchObject({ id: 'evt_01fixture' });
  });

  it('says in the log that a genuine signature is outside the window, and nothing for a forged or malformed one', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(provider.verifyWebhook(body, sign(body, WEBHOOK_SECRET, SECONDS(NOW) - 12))).rejects.toMatchObject(INVALID);
    await expect(provider.verifyWebhook(body, sign(body, WEBHOOK_SECRET, SECONDS(NOW) + 30))).rejects.toMatchObject(INVALID);
    expect(logged.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringContaining('timestamp is 12 s behind this server\'s clock (window 5 s)'),
      expect.stringContaining('timestamp is 30 s ahead of this server\'s clock (window 5 s)'),
    ]);

    logged.mockClear();
    await expect(provider.verifyWebhook(body, sign(body, 'another_secret', SECONDS(NOW) - 12))).rejects.toMatchObject(INVALID);
    await expect(provider.verifyWebhook(body.replace('active', 'canceled'), sign(body, WEBHOOK_SECRET, SECONDS(NOW) - 12))).rejects.toMatchObject(INVALID);
    await expect(provider.verifyWebhook(body, 'garbage')).rejects.toMatchObject(INVALID);
    await expect(provider.verifyWebhook(body, sign(body, WEBHOOK_SECRET, SECONDS(NOW) - 3))).resolves.toMatchObject({ id: 'evt_01fixture' });
    expect(logged).not.toHaveBeenCalled();
  });

  it('refuses a missing or malformed header', async () => {
    await expect(provider.verifyWebhook(body, null)).rejects.toMatchObject(INVALID);
    await expect(provider.verifyWebhook(body, '')).rejects.toMatchObject(INVALID);
    await expect(provider.verifyWebhook(body, 'garbage')).rejects.toMatchObject(INVALID);
    await expect(provider.verifyWebhook(body, `ts=${SECONDS(NOW)}`)).rejects.toMatchObject(INVALID);
  });

  it('refuses a signed body that is not JSON', async () => {
    const text = 'not json';
    await expect(provider.verifyWebhook(text, sign(text, WEBHOOK_SECRET, SECONDS(NOW)))).rejects.toMatchObject(INVALID);
  });

  it('accepts the same signed payload sent twice inside the window: no payload replay cache exists at the verifier', async () => {
    const header = sign(body, WEBHOOK_SECRET, SECONDS(NOW));
    await expect(provider.verifyWebhook(body, header)).resolves.toMatchObject({ id: 'evt_01fixture' });
    await expect(provider.verifyWebhook(body, header)).resolves.toMatchObject({ id: 'evt_01fixture' });
    vi.setSystemTime(NOW + 6000);
    await expect(provider.verifyWebhook(body, header)).rejects.toMatchObject(INVALID);
  });
});

describe('mapEventToSubscription', () => {
  async function mapped(options: Parameters<typeof subscriptionEventBody>[0] = {}) {
    const body = subscriptionEventBody(options);
    return provider.mapEventToSubscription(await provider.verifyWebhook(body, sign(body, WEBHOOK_SECRET, SECONDS(NOW))));
  }
  const checkout = provider.createCheckout({ userId: 'user-42', email: 'a@b.test', product: { kind: 'subscription', credits: 1000 } });

  it('reads a new subscription: its credits, status, period end, time and the account the checkout names', async () => {
    expect(await mapped({ customData: checkout.customData, priceIds: ['pri_subscription_1000_fixture'] })).toEqual({
      eventId: 'evt_01fixture',
      eventAt: Date.parse('2026-11-12T12:00:00.123Z'),
      userId: 'user-42',
      subscription: {
        provider: 'paddle',
        providerSubscriptionId: 'sub_01fixture',
        providerCustomerId: 'ctm_01fixture',
        status: 'active',
        credits: 1000,
        currentPeriodEnd: Date.parse('2026-12-12T12:00:00Z'),
      },
    });
  });

  it('takes no account from custom data it did not sign', async () => {
    expect((await mapped({ customData: { easyconvertUserId: 'user-42', easyconvertBinding: 'forged' } }))?.userId).toBeUndefined();
    expect((await mapped({ customData: { easyconvertUserId: 'user-43', easyconvertBinding: checkout.customData.easyconvertBinding } }))?.userId).toBeUndefined();
    expect((await mapped({ customData: { easyconvertUserId: 'user-42' } }))?.userId).toBeUndefined();
    expect((await mapped({ customData: null }))?.userId).toBeUndefined();
  });

  it('reads a scheduled cancellation as the end of the plan', async () => {
    const result = await mapped({ type: 'subscription.updated', scheduledChange: { action: 'cancel', effective_at: '2026-12-12T12:00:00Z' } });
    expect(result?.subscription).toMatchObject({ status: 'active', cancelAt: Date.parse('2026-12-12T12:00:00Z') });
    expect((await mapped({ scheduledChange: { action: 'pause', effective_at: '2026-12-12T12:00:00Z' } }))?.subscription.cancelAt).toBeUndefined();
  });

  it('reads the statuses of cancellation and a failed payment', async () => {
    expect((await mapped({ type: 'subscription.canceled', status: 'canceled', periodEnd: null }))?.subscription).toMatchObject({ status: 'canceled' });
    expect((await mapped({ type: 'subscription.past_due', status: 'past_due' }))?.subscription).toMatchObject({ status: 'past_due', currentPeriodEnd: Date.parse('2026-12-12T12:00:00Z') });
  });

  it('still reads a canceled, paused or past-due subscription whose price is no longer sold, with no credits of its own', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const status of ['canceled', 'paused', 'past_due']) {
      const result = await mapped({ type: `subscription.${status}`, status, priceIds: ['pri_retired'], periodEnd: status === 'canceled' ? null : '2026-12-12T12:00:00Z' });
      expect(result?.subscription, status).toMatchObject({ status, providerSubscriptionId: 'sub_01fixture' });
      expect(result?.subscription.credits, status).toBeUndefined();
    }
    expect(error).not.toHaveBeenCalled();
  });

  it('gives the most credits among the subscription items, ignores a package item and reads a change of size', async () => {
    expect((await mapped({ priceIds: ['pri_subscription_2500_fixture', 'pri_subscription_10000_fixture'] }))?.subscription.credits).toBe(10000);
    expect((await mapped({ priceIds: ['pri_subscription_1000_fixture', 'pri_subscription_2500_fixture'] }))?.subscription.credits).toBe(2500);
    expect((await mapped({ priceIds: ['pri_subscription_1000_fixture'] }))?.subscription.credits).toBe(1000);
    expect((await mapped({ type: 'subscription.updated', priceIds: ['pri_subscription_5000_fixture'] }))?.subscription.credits).toBe(5000);
    expect(await mapped({ priceIds: ['pri_package_1000_fixture'] })).toBeNull();
  });

  it('applies nothing for a new subscription at a price it does not sell, a status it does not know, or an event that is no subscription event', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await mapped({ priceIds: ['pri_someone_else'] })).toBeNull();
    expect(await mapped({ type: 'subscription.trialing', status: 'trialing', priceIds: ['pri_someone_else'] })).toBeNull();
    expect(await mapped({ status: 'unheard_of' })).toBeNull();
    expect(error).toHaveBeenCalledTimes(3);
    for (const type of ['transaction.completed', 'adjustment.updated', 'customer.updated', 'something.new']) {
      expect(provider.mapEventToSubscription({ id: 'evt_x', type, payload: {} }), type).toBeNull();
    }
  });
});

describe('createCheckout', () => {
  it('names the price of the package or subscription, the customer and the signed account', () => {
    const subscription = provider.createCheckout({ userId: 'user-42', email: 'a@b.test', product: { kind: 'subscription', credits: 10000 } });
    expect(subscription).toMatchObject({
      environment: 'sandbox',
      clientToken: 'test_fixture_client_token',
      items: [{ priceId: 'pri_subscription_10000_fixture', quantity: 1 }],
      customer: { email: 'a@b.test' },
    });
    expect(subscription.customData.easyconvertUserId).toBe('user-42');
    expect(subscription.customData.easyconvertBinding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(subscription)).not.toContain(WEBHOOK_SECRET);
    expect(JSON.stringify(subscription)).not.toContain(config.apiKey);
    const pack = provider.createCheckout({ userId: 'user-42', email: 'a@b.test', product: { kind: 'package', credits: 500 } });
    expect(pack.items).toEqual([{ priceId: 'pri_package_500_fixture', quantity: 1 }]);
    expect(pack.customData).toEqual(subscription.customData);
  });

  it('makes a different tag for each account and for each secret', () => {
    const tag = (secret: string, userId: string) =>
      new PaddleBillingProvider({ ...config, webhookSecret: secret }).createCheckout({ userId, email: 'a@b.test', product: { kind: 'package', credits: 1000 } }).customData.easyconvertBinding;
    expect(tag('s1', 'u1')).not.toBe(tag('s1', 'u2'));
    expect(tag('s1', 'u1')).not.toBe(tag('s2', 'u1'));
    expect(tag('s1', 'u1')).toBe(tag('s1', 'u1'));
  });
});

describe('mapEventToPackagePurchase', () => {
  const customData = provider.createCheckout({ userId: 'user-42', email: 'a@b.test', product: { kind: 'package', credits: 1000 } }).customData;
  async function purchase(options: Parameters<typeof transactionEventBody>[0] = {}) {
    const body = transactionEventBody(options);
    return provider.mapEventToPackagePurchase(await provider.verifyWebhook(body, sign(body, WEBHOOK_SECRET, SECONDS(NOW))));
  }

  it('reads a completed payment for a package: its credits, what was paid, the time and the account the checkout names', async () => {
    expect(await purchase({ customData })).toEqual({
      transactionId: 'txn_01fixture',
      credits: 1000,
      paid: '499',
      currency: 'USD',
      occurredAt: Date.parse('2026-11-12T12:00:00.123Z'),
      userId: 'user-42',
    });
  });

  it('adds the credits of every package item, with its quantity, and ignores an item that is no package', async () => {
    const result = await purchase({
      customData,
      items: [{ priceId: 'pri_package_500_fixture' }, { priceId: 'pri_package_2500_fixture', quantity: 2 }, { priceId: 'pri_subscription_1000_fixture' }, { priceId: 'pri_someone_else' }],
    });
    expect(result?.credits).toBe(500 + 2 * 2500);
  });

  it('keeps the whole payment total as paid when package and non-package items are mixed', async () => {
    const result = await purchase({
      customData,
      total: '1199',
      items: [{ priceId: 'pri_package_500_fixture' }, { priceId: 'pri_subscription_1000_fixture' }, { priceId: 'pri_package_2500_fixture', quantity: 2 }],
    });
    expect(result).toMatchObject({ credits: 5500, paid: '1199', currency: 'USD' });
  });

  it('takes no account from custom data it did not sign', async () => {
    expect((await purchase({ customData: { easyconvertUserId: 'user-42', easyconvertBinding: 'forged' } }))?.userId).toBeUndefined();
    expect((await purchase({ customData: { easyconvertUserId: 'user-43', easyconvertBinding: customData.easyconvertBinding } }))?.userId).toBeUndefined();
    expect((await purchase({ customData: null }))?.userId).toBeUndefined();
  });

  it('reads nothing from a payment that is not completed, buys no package of this configuration, or is another event', async () => {
    expect(await purchase({ status: 'billed' })).toBeNull();
    expect(await purchase({ status: 'paid' })).toBeNull();
    expect(await purchase({ items: [{ priceId: 'pri_subscription_1000_fixture' }], subscriptionId: 'sub_01fixture' })).toBeNull();
    expect(await purchase({ items: [{ priceId: 'pri_someone_else' }] })).toBeNull();
    expect(provider.mapEventToPackagePurchase({ id: 'evt_x', type: 'transaction.billed', payload: {} })).toBeNull();
  });
});

describe('mapEventToPackageRefund', () => {
  async function refund(options: Parameters<typeof adjustmentEventBody>[0] = {}) {
    const body = adjustmentEventBody(options);
    return provider.mapEventToPackageRefund(await provider.verifyWebhook(body, sign(body, WEBHOOK_SECRET, SECONDS(NOW))));
  }

  it('reads an approved full refund and an approved chargeback of a payment', async () => {
    expect(await refund()).toEqual({ adjustmentId: 'adj_01fixture', transactionId: 'txn_01fixture', amount: '499', currency: 'USD', full: true, action: 'refund', occurredAt: Date.parse('2026-11-13T12:00:00.123Z') });
    expect(await refund({ action: 'chargeback' })).toMatchObject({ action: 'chargeback', full: true });
    expect(await refund({ type: 'adjustment.created' })).toMatchObject({ action: 'refund' });
  });

  it('reads a partial refund with its amount', async () => {
    expect(await refund({ itemType: 'partial', total: '125' })).toMatchObject({ full: false, amount: '125' });
  });

  it('reads nothing from a refund that waits for approval, was rejected or reversed, or an action that is no refund', async () => {
    for (const status of ['pending_approval', 'rejected', 'reversed']) expect(await refund({ status }), status).toBeNull();
    for (const action of ['credit', 'chargeback_warning', 'chargeback_reverse']) expect(await refund({ action }), action).toBeNull();
    expect(provider.mapEventToPackageRefund({ id: 'evt_x', type: 'transaction.completed', payload: {} })).toBeNull();
  });
});

describe('listPackagePurchases', () => {
  const customData = provider.createCheckout({ userId: 'user-42', email: 'a@b.test', product: { kind: 'package', credits: 2500 } }).customData;
  /** A transaction as the SDK returns it from a list (camel case). */
  const listed = (id: string, priceId: string, data: Record<string, unknown> | null) => ({
    id,
    status: 'completed',
    customData: data,
    currencyCode: 'USD',
    items: [{ price: { id: priceId }, quantity: 1 }],
    details: { totals: { total: '1999' } },
    billedAt: '2026-11-12T10:00:00Z',
    createdAt: '2026-11-12T09:59:00Z',
  });

  it('asks for completed payments, newest first, of the last 30 days, and reads each as an event is', async () => {
    const collection = { hasMore: true, next: vi.fn(async () => { collection.hasMore = false; return [listed('txn_new', 'pri_package_2500_fixture', customData), listed('txn_sub', 'pri_subscription_1000_fixture', null)]; }) };
    const list = vi.fn().mockReturnValue(collection);
    const fake = new PaddleBillingProvider(config, { transactions: { list } } as never);
    const seen: unknown[] = [];
    for await (const page of fake.listPackagePurchases({ perPage: 200, signal: new AbortController().signal })) seen.push(...page);
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ perPage: 200, status: ['completed'], orderBy: 'created_at[DESC]' }));
    const since = (list.mock.calls[0][0] as Record<string, string>)['createdAt[GTE]'];
    expect(Date.parse(since)).toBe(NOW - 30 * 24 * 60 * 60 * 1000);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ transactionId: 'txn_new', purchase: { credits: 2500, paid: '1999', userId: 'user-42', occurredAt: Date.parse('2026-11-12T10:00:00Z') } });
    expect(seen[1]).toEqual({ transactionId: 'txn_sub', purchase: null });
  });
});

describe('listPackageRefunds', () => {
  const DAY = 24 * 60 * 60 * 1000;
  /** An adjustment as the SDK returns it from a list (camel case). */
  const listed = (id: string, overrides: Record<string, unknown> = {}, createdAt = NOW - DAY) => ({
    id,
    action: 'refund',
    status: 'approved',
    transactionId: 'txn_01fixture',
    currencyCode: 'USD',
    items: [{ type: 'full' }],
    totals: { total: '499' },
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: new Date(createdAt + 60_000).toISOString(),
    ...overrides,
  });
  const read = async (pages: unknown[][]) => {
    const collection = { hasMore: true, next: vi.fn(async () => { const page = pages.shift() ?? []; collection.hasMore = pages.length > 0; return page; }) };
    const list = vi.fn().mockReturnValue(collection);
    const fake = new PaddleBillingProvider(config, { adjustments: { list } } as never);
    const seen: unknown[] = [];
    for await (const page of fake.listPackageRefunds({ perPage: 50, signal: new AbortController().signal })) seen.push(...page);
    return { list, collection, seen };
  };

  it('asks for approved refunds and chargebacks, newest first, and reads each as an event is', async () => {
    const { list, seen } = await read([[listed('adj_new'), listed('adj_part', { items: [{ type: 'partial' }], totals: { total: '125' }, action: 'chargeback' })]]);
    expect(list).toHaveBeenCalledWith({ perPage: 50, action: ['refund', 'chargeback'], status: ['approved'], orderBy: 'id[DESC]' });
    expect(seen).toEqual([
      { adjustmentId: 'adj_new', transactionId: 'txn_01fixture', amount: '499', currency: 'USD', full: true, action: 'refund', occurredAt: NOW - DAY + 60_000 },
      { adjustmentId: 'adj_part', transactionId: 'txn_01fixture', amount: '125', currency: 'USD', full: false, action: 'chargeback', occurredAt: NOW - DAY + 60_000 },
    ]);
  });

  it('reads nothing from an adjustment that is not an approved refund or chargeback, whatever the filter said', async () => {
    const { seen } = await read([[listed('adj_a', { status: 'reversed' }), listed('adj_b', { action: 'chargeback_reverse' }), listed('adj_c', { status: 'pending_approval' })]]);
    expect(seen).toEqual([]);
  });

  it('stops at the first page that is older than 30 days in full, and keeps the ones inside the window of the page before it', async () => {
    const old = NOW - 31 * DAY;
    const { collection, seen } = await read([
      [listed('adj_1'), listed('adj_2', {}, old)],
      [listed('adj_3', {}, old), listed('adj_4', {}, old - DAY)],
      [listed('adj_5', {}, old - 2 * DAY)],
    ]);
    expect(seen.map((refund) => (refund as { adjustmentId: string }).adjustmentId)).toEqual(['adj_1']);
    expect(collection.next).toHaveBeenCalledTimes(2);
  });
});

describe('changeSubscription', () => {
  it('moves the subscription to the price of the new size at once, the new price billed in full', async () => {
    const update = vi.fn().mockResolvedValue({});
    const fake = new PaddleBillingProvider(config, { subscriptions: { update } } as never);
    await fake.changeSubscription({ userId: 'u', provider: 'paddle', providerSubscriptionId: 'sub_01fixture', providerCustomerId: 'ctm_1', status: 'active', credits: 1000, eventAt: NOW }, 5000);
    expect(update).toHaveBeenCalledWith('sub_01fixture', { items: [{ priceId: 'pri_subscription_5000_fixture', quantity: 1 }], prorationBillingMode: 'full_immediately' });
  });
});

describe('createPortalLink', () => {
  const subscription: SubscriptionRecord = {
    userId: 'user-42',
    provider: 'paddle',
    providerSubscriptionId: 'sub_01fixture',
    providerCustomerId: 'ctm_01fixture',
    status: 'active',
    credits: 1000,
    eventAt: NOW,
  };

  it('asks for a portal session of the customer and the subscription, and returns its links', async () => {
    const create = vi.fn().mockResolvedValue({
      urls: {
        general: { overview: 'https://portal.example/overview' },
        subscriptions: [{ id: 'sub_01fixture', cancelSubscription: 'https://portal.example/cancel' }],
      },
    });
    const fake = new PaddleBillingProvider(config, { customerPortalSessions: { create } } as never);
    expect(await fake.createPortalLink(subscription)).toEqual({ url: 'https://portal.example/overview', cancelUrl: 'https://portal.example/cancel' });
    expect(create).toHaveBeenCalledWith('ctm_01fixture', ['sub_01fixture']);
  });

  it('returns only the overview when the session lists no link for the subscription', async () => {
    const create = vi.fn().mockResolvedValue({ urls: { general: { overview: 'https://portal.example/overview' }, subscriptions: [] } });
    const fake = new PaddleBillingProvider(config, { customerPortalSessions: { create } } as never);
    expect(await fake.createPortalLink(subscription)).toEqual({ url: 'https://portal.example/overview' });
  });
});

describe('Paddle clean-room REST client hardening', () => {
  it('rejects HTTP 200 non-JSON responses and cross-origin pagination URLs instead of truncating or leaking Bearer tokens', async () => {
    const { Paddle } = await import('../src/lib/billing/paddle-client');
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = vi.fn(async () => new Response('<html>gateway page</html>', { status: 200 })) as typeof fetch;
      const client = new Paddle('pdl_test_secret', { environment: 'https://sandbox-api.paddle.com' });
      await expect(client.transactions.list({}).next()).rejects.toThrow(/invalid JSON/i);

      globalThis.fetch = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              data: [],
              meta: { pagination: { has_more: true, next: 'https://attacker.example/steal-key' } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
      ) as typeof fetch;
      await expect(client.transactions.list({}).next()).rejects.toThrow(/different origin/i);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('strips prototype-polluting keys during webhook camelCase normalization while preserving safe custom_data keys', async () => {
    const { Webhooks } = await import('../src/lib/billing/paddle-client');
    const payload = JSON.parse(
      '{"event_id":"evt_1","event_type":"transaction.completed","occurred_at":"2026-01-01T00:00:00Z","data":{"id":"txn_1","__proto__":{"polluted":true},"constructor":{"bad":1},"custom_data":{"easyconvert_user_id":"u_1","__proto__":{"polluted":true}}}}'
    );
    const parsed = Webhooks.fromJson(payload);
    expect(parsed.data.id).toBe('txn_1');
    expect(parsed.data.customData).toEqual({ easyconvert_user_id: 'u_1' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(parsed.data, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parsed.data, 'constructor')).toBe(false);
  });

  it('rejects HTTP 200 responses that omit the required data object instead of returning undefined', async () => {
    const { Paddle } = await import('../src/lib/billing/paddle-client');
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = vi.fn(
        async () => new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
      ) as typeof fetch;
      const client = new Paddle('pdl_test_secret', { environment: 'https://sandbox-api.paddle.com' });
      await expect(client.customerPortalSessions.create('ctm_1', ['sub_1'])).rejects.toThrow(/missing .* payload/i);
      await expect(client.subscriptions.update('sub_1', { scheduledChange: null })).rejects.toThrow(/missing .* payload/i);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('parses Retry-After integer seconds and HTTP-date headers and falls back cleanly on non-JSON or array error bodies', async () => {
    const { ApiError, Paddle } = await import('../src/lib/billing/paddle-client');
    const origFetch = globalThis.fetch;
    const client = new Paddle('pdl_test_secret', { environment: 'https://sandbox-api.paddle.com' });

    const runError = async (response: Response) => {
      globalThis.fetch = vi.fn(async () => response) as typeof fetch;
      try {
        await client.subscriptions.cancel('sub_1', { effectiveFrom: 'immediately' });
        throw new Error('Expected ApiError to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(ApiError);
        return err as InstanceType<typeof ApiError>;
      }
    };

    try {
      // Structured Paddle 429 error with integer Retry-After seconds (whitespace-padded).
      const rateLimited = await runError(
        new Response(
          JSON.stringify({
            error: {
              type: 'request_error',
              code: 'too_many_requests',
              detail: 'Rate limit exceeded',
              documentation_url: 'https://developer.paddle.com/errors/shared/too_many_requests',
            },
          }),
          { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '  45  ' } }
        )
      );
      expect(rateLimited).toMatchObject({
        type: 'request_error',
        code: 'too_many_requests',
        detail: 'Rate limit exceeded',
        documentationUrl: 'https://developer.paddle.com/errors/shared/too_many_requests',
        retryAfter: 45,
      });

      // HTTP-date Retry-After 90 seconds after fake NOW (2026-11-12T12:00:00Z -> 12:01:30Z).
      const futureDate = new Date(NOW + 90_000).toUTCString();
      const httpDateErr = await runError(
        new Response(JSON.stringify({ error: { code: 'rate_limit', detail: 'Retry later' } }), {
          status: 429,
          headers: { 'retry-after': futureDate },
        })
      );
      expect(httpDateErr.retryAfter).toBe(90);

      // Past HTTP-date clamps to 0; malformed or negative Retry-After yields null.
      const pastDateErr = await runError(
        new Response('', { status: 503, headers: { 'retry-after': new Date(NOW - 30_000).toUTCString() } })
      );
      expect(pastDateErr.retryAfter).toBe(0);

      const badHeaderErr = await runError(
        new Response('<html>bad gateway</html>', { status: 502, headers: { 'retry-after': 'not-a-date' } })
      );
      expect(badHeaderErr).toMatchObject({
        type: 'api_error',
        code: 'http_502',
        detail: 'Paddle API responded with HTTP 502',
        retryAfter: null,
      });

      // Zero delay-seconds returns 0; oversized unsafe integer returns null.
      const zeroHeaderErr = await runError(
        new Response('', { status: 429, headers: { 'retry-after': '0' } })
      );
      expect(zeroHeaderErr.retryAfter).toBe(0);

      const hugeHeaderErr = await runError(
        new Response('', { status: 429, headers: { 'retry-after': '9999999999999999999999' } })
      );
      expect(hugeHeaderErr.retryAfter).toBeNull();

      // RFC 9110 asctime HTTP-date is interpreted as GMT (90 s after NOW = 2026-11-12T12:00:00Z).
      const asctimeErr = await runError(
        new Response('', { status: 429, headers: { 'retry-after': 'Thu Nov 12 12:01:30 2026' } })
      );
      expect(asctimeErr.retryAfter).toBe(90);

      // Alphanumeric non-HTTP-date headers that V8 Date.parse accepts as 2001 dates must yield null.
      for (const bogus of ['foo-1', 'retry 5', 'abc 1']) {
        const bogusErr = await runError(new Response('', { status: 503, headers: { 'retry-after': bogus } }));
        expect(bogusErr.retryAfter, bogus).toBeNull();
      }

      const negativeHeaderErr = await runError(
        new Response(JSON.stringify(['unexpected', 'array']), { status: 400, headers: { 'retry-after': '-5' } })
      );
      expect(negativeHeaderErr).toMatchObject({
        type: 'api_error',
        code: 'http_400',
        detail: 'Paddle API responded with HTTP 400',
        retryAfter: null,
      });

      // HTTP 200 JSON array (non-object) is refused instead of silently returning empty object.
      globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(['row']), { status: 200 })) as typeof fetch;
      await expect(client.transactions.list({}).next()).rejects.toThrow(/invalid JSON/i);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('paginates across same-origin next URLs and refuses cross-origin scheme/port or malformed pagination URLs', async () => {
    const { Paddle } = await import('../src/lib/billing/paddle-client');
    const origFetch = globalThis.fetch;
    try {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: [{ id: 'txn_1', currency_code: 'USD', custom_data: { keep_snake_key: 'v1' } }],
              meta: { pagination: { has_more: true, next: 'https://sandbox-api.paddle.com/transactions?after=txn_1' } },
            }),
            { status: 200 }
          )
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: [{ id: 'txn_2', currency_code: 'JPY', custom_data: { keep_snake_key: 'v2' } }],
              meta: { pagination: { has_more: true, next: '/transactions?after=txn_2' } },
            }),
            { status: 200 }
          )
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: [{ id: 'txn_3', currency_code: 'KRW' }],
              meta: { pagination: { has_more: false, next: null } },
            }),
            { status: 200 }
          )
        );
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const client = new Paddle('pdl_test_secret', { environment: 'https://sandbox-api.paddle.com' });
      const collection = client.transactions.list({
        perPage: 1,
        status: ['completed', 'paid'],
        'createdAt[GTE]': '2026-10-01T00:00:00Z',
        ignoredNull: null,
        ignoredUndefined: undefined,
      });

      expect(collection.hasMore).toBe(true);
      const page1 = await collection.next();
      expect(page1).toEqual([{ id: 'txn_1', currencyCode: 'USD', customData: { keep_snake_key: 'v1' } }]);
      expect(collection.hasMore).toBe(true);

      const page2 = await collection.next();
      expect(page2).toEqual([{ id: 'txn_2', currencyCode: 'JPY', customData: { keep_snake_key: 'v2' } }]);
      expect(collection.hasMore).toBe(true);

      const page3 = await collection.next();
      expect(page3).toEqual([{ id: 'txn_3', currencyCode: 'KRW' }]);
      expect(collection.hasMore).toBe(false);

      // Calling next() after exhaustion returns [] without issuing another fetch.
      expect(await collection.next()).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
        'https://sandbox-api.paddle.com/transactions?per_page=1&status=completed%2Cpaid&created_at%5BGTE%5D=2026-10-01T00%3A00%3A00Z'
      );
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe('https://sandbox-api.paddle.com/transactions?after=txn_1');
      expect(String(fetchMock.mock.calls[2]?.[0])).toBe('https://sandbox-api.paddle.com/transactions?after=txn_2');

      // Malformed next URL throws before advancing.
      globalThis.fetch = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              data: [],
              meta: { pagination: { has_more: true, next: 'http://[invalid-host' } },
            }),
            { status: 200 }
          )
      ) as typeof fetch;
      await expect(client.transactions.list({}).next()).rejects.toThrow(/malformed pagination URL/i);

      // Cross-origin via scheme downgrade or alternate port is refused.
      for (const badNext of ['http://sandbox-api.paddle.com/transactions?after=1', 'https://sandbox-api.paddle.com:8443/transactions?after=1']) {
        globalThis.fetch = vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                data: [],
                meta: { pagination: { has_more: true, next: badNext } },
              }),
              { status: 200 }
            )
        ) as typeof fetch;
        await expect(client.transactions.list({}).next(), badNext).rejects.toThrow(/different origin/i);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('parseMoney and ISO 4217 minor-unit currency conversion', () => {
  it('keeps 0-decimal currencies (JPY, KRW, VND, CLP) unscaled and divides 2-decimal currencies by 100', async () => {
    const { convertAmountFromLowestUnit } = await import('../src/lib/billing/parse-money');

    expect(convertAmountFromLowestUnit('1500', 'JPY')).toBe(1500);
    expect(convertAmountFromLowestUnit('1500', 'jpy')).toBe(1500);
    expect(convertAmountFromLowestUnit('12000', 'KRW')).toBe(12000);
    expect(convertAmountFromLowestUnit('50000', 'VND')).toBe(50000);
    expect(convertAmountFromLowestUnit('3500', 'CLP')).toBe(3500);

    expect(convertAmountFromLowestUnit('999', 'USD')).toBe(9.99);
    expect(convertAmountFromLowestUnit('0', 'USD')).toBe(0);
    expect(convertAmountFromLowestUnit('1250', 'EUR')).toBe(12.5);
    expect(convertAmountFromLowestUnit('50', 'gbp')).toBe(0.5);
  });

  it('pins every ISO 4217 minor-unit-0 currency and keeps 2-decimal currencies divided by 100', async () => {
    const { convertAmountFromLowestUnit } = await import('../src/lib/billing/parse-money');
    const zeroDecimal = ['BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'];
    for (const currency of zeroDecimal) {
      expect(convertAmountFromLowestUnit('1234', currency), currency).toBe(1234);
      expect(convertAmountFromLowestUnit('1234', currency.toLowerCase()), currency.toLowerCase()).toBe(1234);
    }
    for (const currency of ['USD', 'EUR', 'GBP']) {
      expect(convertAmountFromLowestUnit('1234', currency), currency).toBe(12.34);
    }
  });

  it('formats 0-decimal and 2-decimal currencies via Intl.NumberFormat with navigator fallback', async () => {
    const { formatMoney, parseMoney } = await import('../src/lib/billing/parse-money');

    vi.stubGlobal('navigator', { language: 'en-US' });
    try {
      expect(parseMoney('999', 'USD')).toBe('$9.99');
      expect(parseMoney('1500', 'JPY')).toBe('¥1,500');
      expect(parseMoney('12000', 'KRW')).toBe('₩12,000');
      expect(parseMoney('50000', 'VND')).toBe('₫50,000');
      expect(parseMoney('3500', 'CLP')).toBe('CLP\u00a03,500');
      expect(parseMoney()).toBe('$0.00');
      expect(formatMoney()).toBe('$0.00');
    } finally {
      vi.unstubAllGlobals();
    }

    // Without navigator.language, falls back to en-US rather than throwing.
    vi.stubGlobal('navigator', undefined);
    try {
      expect(parseMoney('1999', 'USD')).toBe('$19.99');
      expect(parseMoney('2500', 'KRW')).toBe('₩2,500');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
