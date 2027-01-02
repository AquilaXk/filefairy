import crypto from 'node:crypto';
import { ApiError, Paddle } from '../src/lib/billing/paddle-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getBillingProvider = vi.hoisted(() => vi.fn<() => { provider: unknown } | null>(() => null));
vi.mock('../src/lib/billing/index', () => ({ getBillingProvider }));

import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import type { BillingConfig } from '../src/lib/billing/config';
import { PaddleBillingProvider } from '../src/lib/billing/paddle-provider';
import {
  RECONCILE_FIRST_RUN_DELAY_MS,
  RECONCILE_HOLD_MS,
  RECONCILE_INTERVAL_MS,
  RECONCILE_MAX_PAGES,
  reconcileSubscriptions,
  startBillingReconcile,
  stopBillingReconcile,
  type ReconcileOptions,
} from '../src/lib/billing/reconcile';
import { subscriptionStore } from '../src/lib/billing/subscription-store';
import type { SubscriptionChange } from '../src/lib/billing/types';
import { reading, resetMetrics } from './helpers/metrics-readings';
import { WEBHOOK_SECRET } from './helpers/paddle-events';
import { spyOnServerLog } from './helpers/log-capture';

let errorLogSpy: ReturnType<typeof spyOnServerLog>;

/**
 * The reconciliation of the store with the provider's list. The SDK is replaced by a list that gives the pages a test sets, so no
 * request leaves the process; the provider's own mapping, the store and its atomic script are the real ones.
 */

const NOW = Date.UTC(2026, 10, 13, 12, 0, 0);
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

const config: BillingConfig = {
  apiKey: 'pdl_sdbx_apikey_fixture',
  webhookSecret: WEBHOOK_SECRET,
  clientToken: 'test_fixture_client_token',
  environment: 'sandbox',
  packagePriceIds: { 500: 'pri_package_500_fixture', 1000: 'pri_package_1000_fixture', 2500: 'pri_package_2500_fixture', 5000: 'pri_package_5000_fixture', 10000: 'pri_package_10000_fixture' },
  subscriptionPriceIds: { 1000: 'pri_subscription_1000_fixture', 2500: 'pri_subscription_2500_fixture', 5000: 'pri_subscription_5000_fixture', 10000: 'pri_subscription_10000_fixture' },
};

interface ListedFixture {
  id: string;
  status?: string;
  updatedAt?: number;
  priceId?: string;
  periodEnd?: number | null;
  cancelAt?: number;
  customData?: Record<string, string> | null;
}

/** A subscription as the SDK's list gives it (the fields the mapping reads). */
function listed({ id, status = 'active', updatedAt = NOW, priceId = 'pri_subscription_1000_fixture', periodEnd = NOW + 20 * DAY, cancelAt, customData = null }: ListedFixture) {
  return {
    id,
    status,
    customerId: 'ctm_fixture',
    customData,
    updatedAt: iso(updatedAt),
    items: [{ price: { id: priceId } }],
    currentBillingPeriod: periodEnd === null ? null : { startsAt: iso(NOW - 10 * DAY), endsAt: iso(periodEnd) },
    scheduledChange: cancelAt === undefined ? null : { action: 'cancel', effectiveAt: iso(cancelAt) },
  };
}

type Listed = ReturnType<typeof listed>;

/** What `paddle.subscriptions.list` returns: pages of subscriptions, read with `next()` until `hasMore` is false. */
class FakeList {
  hasMore = true;
  calls = 0;
  constructor(private readonly pages: (Listed[] | Error | 'hang')[]) {}
  async next(): Promise<Listed[]> {
    this.calls += 1;
    const page = this.pages.shift();
    this.hasMore = this.pages.length > 0;
    if (page === 'hang') return new Promise(() => undefined);
    if (page instanceof Error) {
      this.hasMore = true;
      throw page;
    }
    return page ?? [];
  }
}

/** A completed payment as the SDK's list gives it (the fields the mapping reads). */
function payment(id: string, priceId: string, customData: Record<string, string> | null = null, total = '1999') {
  return { id, status: 'completed', customData, currencyCode: 'USD', items: [{ price: { id: priceId }, quantity: 1 }], details: { totals: { total } }, billedAt: iso(NOW - DAY), createdAt: iso(NOW - DAY) };
}
type Payment = ReturnType<typeof payment>;

/** What `paddle.transactions.list` returns, read as the list of subscriptions is. */
class FakePayments {
  hasMore = true;
  calls = 0;
  constructor(private readonly pages: (Payment[] | Error)[]) {}
  async next(): Promise<Payment[]> {
    this.calls += 1;
    const page = this.pages.shift();
    this.hasMore = this.pages.length > 0;
    if (page instanceof Error) throw page;
    return page ?? [];
  }
}

/** An adjustment as the SDK's list gives it (the fields the mapping reads). */
function adjustment(id: string, transactionId: string, overrides: { action?: string; type?: string; total?: string; createdAt?: number } = {}) {
  const createdAt = iso(overrides.createdAt ?? NOW - DAY);
  return {
    id,
    action: overrides.action ?? 'refund',
    status: 'approved',
    transactionId,
    currencyCode: 'USD',
    items: [{ type: overrides.type ?? 'full' }],
    totals: { total: overrides.total ?? '1999' },
    createdAt,
    updatedAt: createdAt,
  };
}
type Adjustment = ReturnType<typeof adjustment>;

/** What `paddle.adjustments.list` returns, read as the list of payments is. */
class FakeAdjustments {
  hasMore = true;
  calls = 0;
  constructor(private readonly pages: (Adjustment[] | Error)[]) {}
  async next(): Promise<Adjustment[]> {
    this.calls += 1;
    const page = this.pages.shift();
    this.hasMore = this.pages.length > 0;
    if (page instanceof Error) throw page;
    return page ?? [];
  }
}

const provider = (list: FakeList, payments: FakePayments = new FakePayments([]), adjustments: FakeAdjustments = new FakeAdjustments([])) =>
  new PaddleBillingProvider(config, { subscriptions: { list: () => list }, transactions: { list: () => payments }, adjustments: { list: () => adjustments } } as unknown as Paddle);
const bound = (userId: string) => new PaddleBillingProvider(config).createCheckout({ userId, email: 'a@b.test', product: { kind: 'subscription', credits: 1000 } }).customData;

let run = '';
const created: string[] = [];
const sub = (name: string) => `sub_${run}_${name}`;

async function account(label = 'subscriber') {
  const record = await redisUserStore.createUser({ email: `${label}_${run}@billing-reconcile.test`, name: 'Subscriber' });
  created.push(record.id);
  return record.id;
}

/** Gives an account the subscription that a webhook would have stored. */
async function seed(userId: string, name: string, overrides: { status?: 'active' | 'past_due' | 'canceled'; eventAt?: number; currentPeriodEnd?: number } = {}) {
  const change: SubscriptionChange = {
    eventId: `evt_${run}_${name}`,
    eventAt: overrides.eventAt ?? NOW - 5 * DAY,
    userId,
    subscription: {
      provider: 'paddle',
      providerSubscriptionId: sub(name),
      providerCustomerId: 'ctm_fixture',
      status: overrides.status ?? 'active',
      credits: 1000,
      currentPeriodEnd: overrides.currentPeriodEnd ?? NOW + 20 * DAY,
    },
  };
  expect(await subscriptionStore.apply(change, NOW)).toBe('applied');
}

const tierOf = async (userId: string) => (await redisUserStore.findById(userId))?.tier;
const events = (result: string) => reading('easyconvert_billing_events_total', { source: 'reconcile', result });

function reconcile(pages: (Listed[] | Error | 'hang')[], options: ReconcileOptions = {}, payments: (Payment[] | Error)[] = [], adjustments: (Adjustment[] | Error)[] = []) {
  const list = new FakeList(pages);
  const paid = new FakePayments(payments);
  const adjusted = new FakeAdjustments(adjustments);
  return { list, paid, adjusted, result: reconcileSubscriptions({ provider: provider(list, paid, adjusted), now: () => NOW, pagePauseMs: 0, ...options }) };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  run = crypto.randomUUID().slice(0, 8);
  redisUserStore.resetStore();
  redisKeyStore.resetStore();
  subscriptionStore.resetStore();
  resetMetrics();
  errorLogSpy = spyOnServerLog('error');
  spyOnServerLog('info');
});
afterEach(async () => {
  for (const userId of created.splice(0)) {
    await subscriptionStore.forgetUser(userId);
    await redisUserStore.deleteUser(userId);
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  getBillingProvider.mockReset();
});

describe('what the provider says wins over the store', () => {
  it('ends a plan whose cancellation never arrived: the record and the account change together', async () => {
    const user = await account();
    await seed(user, 'a');
    expect(await tierOf(user)).toBe('paid');

    const { result } = reconcile([[listed({ id: sub('a'), status: 'canceled', updatedAt: NOW - DAY })]]);
    expect(await result).toMatchObject({ outcome: 'completed', listed: 1, corrected: 1 });
    expect(await subscriptionStore.findByUser(user)).toMatchObject({ status: 'canceled', credits: 1000, eventAt: NOW - DAY });
    expect(await tierOf(user)).toBe('free');
    expect(await events('applied')).toBe(1);
  });

  it('returns an account to free when a failed renewal never arrived and the paid period has ended', async () => {
    const user = await account();
    await seed(user, 'a');
    const { result } = reconcile([[listed({ id: sub('a'), status: 'past_due', updatedAt: NOW - DAY, periodEnd: NOW - 2 * DAY })]]);
    expect((await result).corrected).toBe(1);
    expect(await tierOf(user)).toBe('free');
  });

  it('follows a scheduled cancellation and a change of size the events missed', async () => {
    const user = await account();
    await seed(user, 'a');
    const { result } = reconcile([[listed({ id: sub('a'), priceId: 'pri_subscription_5000_fixture', cancelAt: NOW + 3 * DAY, updatedAt: NOW - DAY })]]);
    expect((await result).corrected).toBe(1);
    expect(await subscriptionStore.findByUser(user)).toMatchObject({ credits: 5000, cancelAt: NOW + 3 * DAY });
    expect(await redisUserStore.findById(user)).toMatchObject({ tier: 'paid', tierUntil: NOW + 3 * DAY });
  });

  it('gives a plan to a purchase whose first event was lost, when the checkout is bound to the account', async () => {
    const user = await account();
    const { result } = reconcile([[listed({ id: sub('a'), customData: bound(user) })]]);
    expect((await result).corrected).toBe(1);
    expect(await tierOf(user)).toBe('paid');
    expect(await subscriptionStore.userOfSubscription(sub('a'))).toBe(user);
  });

  it('reads a retired price of a canceled subscription with the credits of the stored record, and leaves a live one at an unknown price alone', async () => {
    const user = await account();
    const other = await account('other');
    await seed(user, 'a');
    await seed(other, 'b');
    const { result } = reconcile([
      [
        listed({ id: sub('a'), status: 'canceled', priceId: 'pri_retired', updatedAt: NOW - DAY }),
        listed({ id: sub('b'), status: 'active', priceId: 'pri_retired', updatedAt: NOW - DAY }),
      ],
    ]);
    expect(await result).toMatchObject({ corrected: 1 });
    expect(await tierOf(user)).toBe('free');
    expect(await tierOf(other)).toBe('paid');
    expect(await events('ignored')).toBe(1);
  });

  it('writes nothing for a subscription that already agrees, and a second run changes nothing', async () => {
    const user = await account();
    await seed(user, 'a');
    const first = reconcile([[listed({ id: sub('a'), status: 'canceled', updatedAt: NOW - DAY })]]);
    expect((await first.result).corrected).toBe(1);
    const apply = vi.spyOn(subscriptionStore, 'apply');
    const second = reconcile([[listed({ id: sub('a'), status: 'canceled', updatedAt: NOW - DAY })]], { now: () => NOW + RECONCILE_HOLD_MS + 1000 });
    expect(await second.result).toMatchObject({ outcome: 'completed', listed: 1, corrected: 0 });
    expect(apply).not.toHaveBeenCalled();
    expect(await events('applied')).toBe(1);
  });
});

describe('a correction never goes over a newer word', () => {
  it('leaves a record that a newer event set, whatever the list still says', async () => {
    const user = await account();
    await seed(user, 'a', { status: 'canceled', eventAt: NOW - 60_000 });
    const { result } = reconcile([[listed({ id: sub('a'), status: 'active', updatedAt: NOW - DAY })]]);
    expect(await result).toMatchObject({ corrected: 0 });
    expect(await subscriptionStore.findByUser(user)).toMatchObject({ status: 'canceled', eventAt: NOW - 60_000 });
    expect(await tierOf(user)).toBe('free');
    expect(await events('stale')).toBe(1);
  });

  it('does not withdraw a subscription that an event wrote after the run began', async () => {
    const user = await account();
    await seed(user, 'a', { eventAt: NOW + 1000 });
    const { result } = reconcile([[listed({ id: sub('other') })], [listed({ id: sub('other2') })]]);
    expect(await result).toMatchObject({ downgraded: 0 });
    expect(await tierOf(user)).toBe('paid');
  });
});

describe('an account is never made up', () => {
  it('only logs and counts a subscription that gives a plan and has no binding and no index entry', async () => {
    const forged = { easyconvertUserId: 'someone', easyconvertBinding: 'forged' };
    const { result } = reconcile([[listed({ id: sub('a'), customData: forged }), listed({ id: sub('b'), status: 'canceled' })]]);
    expect(await result).toMatchObject({ outcome: 'completed', listed: 2, corrected: 0, unattributed: 1 });
    expect(await subscriptionStore.listRecords()).toEqual([]);
    expect(await subscriptionStore.userOfSubscription(sub('a'))).toBeNull();
    expect(await events('unattributed')).toBe(1);
    expect(errorLogSpy).toHaveBeenCalledWith(expect.stringContaining(`subscription ${sub('a')}`));
  });

  it('counts a live subscription of an account that is gone as unknown_user and keeps nothing', async () => {
    const user = await account();
    const customData = bound(user);
    await redisUserStore.deleteUser(user);
    const { result } = reconcile([[listed({ id: sub('a'), customData })]]);
    expect(await result).toMatchObject({ corrected: 0, unattributed: 1 });
    expect(await events('unknown_user')).toBe(1);
    expect(await subscriptionStore.listRecords()).toEqual([]);
  });

  it('finds the account of an unbound subscription by the index of the store', async () => {
    const user = await account();
    await seed(user, 'a');
    const { result } = reconcile([[listed({ id: sub('a'), status: 'canceled', customData: null, updatedAt: NOW - DAY })]]);
    expect((await result).corrected).toBe(1);
    expect(await tierOf(user)).toBe('free');
  });
});

describe('a stored subscription the provider no longer lists', () => {
  it('withdraws its plan after a complete list', async () => {
    const gone = await account('gone');
    const kept = await account('kept');
    await seed(gone, 'gone');
    await seed(kept, 'kept');
    const { result } = reconcile([[listed({ id: sub('kept') }), listed({ id: sub('another'), status: 'canceled' })]]);
    expect(await result).toMatchObject({ outcome: 'completed', downgraded: 1 });
    expect(await subscriptionStore.findByUser(gone)).toMatchObject({ status: 'canceled' });
    expect(await tierOf(gone)).toBe('free');
    expect(await tierOf(kept)).toBe('paid');
    expect(await events('missing')).toBe(1);
  });

  it('leaves every plan alone when the list is empty (a key of another environment)', async () => {
    const user = await account();
    await seed(user, 'a');
    const { result } = reconcile([[]]);
    expect(await result).toMatchObject({ outcome: 'completed', downgraded: 0, note: expect.stringContaining('left alone') });
    expect(await tierOf(user)).toBe('paid');
  });

  it('leaves them alone when most of them are missing at once', async () => {
    const users = await Promise.all(['a', 'b', 'c', 'd'].map((name) => account(name)));
    await Promise.all(users.map((user, index) => seed(user, `s${index}`)));
    const { result } = reconcile([[listed({ id: sub('s0') }), listed({ id: sub('unrelated'), status: 'canceled' })]]);
    expect(await result).toMatchObject({ downgraded: 0, note: expect.stringContaining('3 of 4') });
    expect(await Promise.all(users.map(tierOf))).toEqual(['paid', 'paid', 'paid', 'paid']);
  });

  it('does not touch a record that already gives nothing', async () => {
    const user = await account();
    await seed(user, 'ended', { status: 'past_due', currentPeriodEnd: NOW - DAY, eventAt: NOW - 3 * DAY });
    const apply = vi.spyOn(subscriptionStore, 'apply');
    const { result } = reconcile([[listed({ id: sub('other'), status: 'canceled' })]]);
    expect(await result).toMatchObject({ downgraded: 0 });
    expect(apply).not.toHaveBeenCalled();
  });
});

describe('the run is bounded', () => {
  it('reads at most the page cap and then withdraws nothing', async () => {
    const user = await account();
    await seed(user, 'a');
    const pages = Array.from({ length: RECONCILE_MAX_PAGES + 5 }, (_, index) => [listed({ id: sub(`p${index}`), status: 'canceled' })]);
    const { list, result } = reconcile(pages);
    expect(await result).toMatchObject({ outcome: 'partial', listed: RECONCILE_MAX_PAGES, downgraded: 0 });
    expect(list.calls).toBe(RECONCILE_MAX_PAGES + 1);
    expect(await tierOf(user)).toBe('paid');
  });

  it('ends at its deadline when the provider does not answer, and lets go of the lock', async () => {
    const { result } = reconcile(['hang'], { runTimeoutMs: 30 });
    expect(await result).toMatchObject({ outcome: 'failed', note: expect.stringContaining('timeout') });
    expect(await subscriptionStore.acquireLock('reconcile', 1000, NOW)).not.toBeNull();
  });

  it('asks again for a page after the provider says to wait', async () => {
    const wait = new ApiError({ type: 'request_error', code: 'too_many_requests', detail: 'slow down', documentation_url: 'https://example.test' }, 0);
    const user = await account();
    await seed(user, 'a');
    const { list, result } = reconcile([wait, [listed({ id: sub('a'), status: 'canceled', updatedAt: NOW - DAY })]]);
    expect(await result).toMatchObject({ outcome: 'completed', corrected: 1 });
    expect(list.calls).toBe(2);
  });

  it('ends as failed on an error of the provider, keeps what it corrected, and withdraws nothing', async () => {
    const user = await account();
    const missing = await account('missing');
    await seed(user, 'a');
    await seed(missing, 'm');
    const { result } = reconcile([[listed({ id: sub('a'), status: 'canceled', updatedAt: NOW - DAY })], new Error('provider is down')]);
    expect(await result).toMatchObject({ outcome: 'failed', corrected: 1, downgraded: 0, note: 'provider is down' });
    expect(await tierOf(user)).toBe('free');
    expect(await tierOf(missing)).toBe('paid');
  });
});

describe('one run at a time', () => {
  it('skips while another process holds the lock, and lets go after a run that failed', async () => {
    const held = await subscriptionStore.acquireLock('reconcile', 60_000, NOW);
    const blocked = reconcile([[]]);
    expect(await blocked.result).toMatchObject({ outcome: 'skipped' });
    expect(blocked.list.calls).toBe(0);
    if (held) await subscriptionStore.releaseLock('reconcile', held, 0, NOW);

    expect(await reconcile([new Error('down')]).result).toMatchObject({ outcome: 'failed' });
    expect(await reconcile([[listed({ id: sub('a'), status: 'canceled' })]]).result).toMatchObject({ outcome: 'completed' });
  });

  it('keeps the lock closed for the rest of the interval after a run that completed', async () => {
    expect(await reconcile([[]]).result).toMatchObject({ outcome: 'completed' });
    expect(await subscriptionStore.acquireLock('reconcile', 1000, NOW + RECONCILE_HOLD_MS - 1000)).toBeNull();
    expect(await subscriptionStore.acquireLock('reconcile', 1000, NOW + RECONCILE_HOLD_MS + 1000)).not.toBeNull();
  });
});

describe('without billing', () => {
  it('does nothing and asks the provider for nothing', async () => {
    getBillingProvider.mockReturnValue(null);
    expect(await reconcileSubscriptions()).toMatchObject({ outcome: 'disabled', listed: 0 });
  });
});

describe('a package payment the webhook missed', () => {
  const packageBound = (userId: string, credits: 500 | 1000 | 2500 | 5000 | 10000 = 1000) => new PaddleBillingProvider(config).createCheckout({ userId, email: 'a@b.test', product: { kind: 'package', credits } }).customData;
  const balanceOf = (userId: string) => redisKeyStore.packageBalance(userId);

  it('credits a completed payment the ledger lacks, to the account its checkout names, and reports it', async () => {
    const user = await account();
    const { result } = reconcile([[]], {}, [[payment(`txn_${run}_a`, 'pri_package_2500_fixture', packageBound(user, 2500))]]);
    expect(await result).toMatchObject({ outcome: 'completed', packagesListed: 1, packagesCredited: 1, packagesUnattributed: 0 });
    expect(await balanceOf(user)).toBe(2500);
    expect(await redisKeyStore.packageTransactionOwner(`txn_${run}_a`)).toBe(user);
    // The account's record keeps its tier: a package gives the paid limits through the balance (`withCreditTier`).
    expect(await tierOf(user)).toBe('free');
    expect((await redisKeyStore.withCreditTier({ id: user, tier: 'free' })).tier).toBe('paid');
    expect(await events('applied')).toBe(1);
    expect(errorLogSpy).toHaveBeenCalledWith(expect.stringContaining(`package payment txn_${run}_a was missing from the ledger`));
  });

  it('credits a payment once however often it is listed, and when the webhook credited it first', async () => {
    const user = await account();
    const first = reconcile([[]], {}, [[payment(`txn_${run}_a`, 'pri_package_1000_fixture', packageBound(user))]]);
    expect((await first.result).packagesCredited).toBe(1);
    const again = reconcile([[]], { now: () => NOW + RECONCILE_HOLD_MS + 1000 }, [[payment(`txn_${run}_a`, 'pri_package_1000_fixture', packageBound(user))]]);
    expect(await again.result).toMatchObject({ packagesListed: 1, packagesCredited: 0 });
    expect(await balanceOf(user)).toBe(1000);

    const other = await account('other');
    expect(await redisKeyStore.creditPackage(other, { transactionId: `txn_${run}_b`, credits: 500, paid: '999', at: NOW })).toBe('granted');
    const late = reconcile([[]], { now: () => NOW + 3 * RECONCILE_HOLD_MS }, [[payment(`txn_${run}_b`, 'pri_package_500_fixture', packageBound(other, 500), '999')]]);
    expect(await late.result).toMatchObject({ packagesListed: 1, packagesCredited: 0 });
    expect(await balanceOf(other)).toBe(500);
  });

  it('ignores a payment that buys no package, and only counts one that names no account', async () => {
    const { result } = reconcile([[]], {}, [[
      payment(`txn_${run}_sub`, 'pri_subscription_1000_fixture'),
      payment(`txn_${run}_unbound`, 'pri_package_1000_fixture', { easyconvertUserId: 'someone', easyconvertBinding: 'forged' }),
    ]]);
    expect(await result).toMatchObject({ packagesListed: 1, packagesCredited: 0, packagesUnattributed: 1 });
    expect(await events('unattributed')).toBe(1);
    expect(await redisKeyStore.packageTransactionOwner(`txn_${run}_unbound`)).toBeNull();
  });

  it('counts a payment of an account that is gone as unknown_user and credits nothing', async () => {
    const user = await account();
    const customData = packageBound(user);
    await redisUserStore.deleteUser(user);
    const { result } = reconcile([[]], {}, [[payment(`txn_${run}_gone`, 'pri_package_1000_fixture', customData)]]);
    expect(await result).toMatchObject({ packagesCredited: 0, packagesUnattributed: 1 });
    expect(await events('unknown_user')).toBe(1);
    expect(await balanceOf(user)).toBe(0);
  });

  it('reads at most the page cap of payments, says the oldest were not read, and ends as partial', async () => {
    const user = await account();
    const pages = Array.from({ length: RECONCILE_MAX_PAGES + 5 }, (_, index) => [payment(`txn_${run}_p${index}`, 'pri_package_500_fixture', packageBound(user, 500))]);
    const { paid, result } = reconcile([[]], {}, pages);
    expect(await result).toMatchObject({ outcome: 'partial', packagesListed: RECONCILE_MAX_PAGES, packagesCredited: RECONCILE_MAX_PAGES, note: expect.stringContaining('payments') });
    expect(paid.calls).toBe(RECONCILE_MAX_PAGES + 1);
    expect(await balanceOf(user)).toBe(500 * RECONCILE_MAX_PAGES);
  });

  it('ends as failed when the list of payments fails, keeping what the subscriptions pass corrected', async () => {
    const user = await account();
    await seed(user, 'a');
    const { result } = reconcile([[listed({ id: sub('a'), status: 'canceled', updatedAt: NOW - DAY })]], {}, [new Error('payments are down')]);
    expect(await result).toMatchObject({ outcome: 'failed', corrected: 1, note: 'payments are down' });
    expect(await tierOf(user)).toBe('free');
  });
});

describe('a refund or chargeback the webhook missed', () => {
  const packageBound = (userId: string, credits: 500 | 1000 | 2500 = 1000) => new PaddleBillingProvider(config).createCheckout({ userId, email: 'a@b.test', product: { kind: 'package', credits } }).customData;
  const balanceOf = (userId: string) => redisKeyStore.packageBalance(userId);
  const credited = async (userId: string, name: string, credits = 1000, paid = '1999') => {
    expect(await redisKeyStore.creditPackage(userId, { transactionId: `txn_${run}_${name}`, credits, paid, at: NOW - 2 * DAY })).toBe('granted');
  };

  it('takes back the credits of an approved full refund, and counts it', async () => {
    const user = await account();
    await credited(user, 'a');
    const { result, adjusted } = reconcile([[]], {}, [], [[adjustment(`adj_${run}_a`, `txn_${run}_a`)]]);
    expect(await result).toMatchObject({ outcome: 'completed', refundsListed: 1, refundsApplied: 1 });
    expect(await balanceOf(user)).toBe(0);
    expect(await events('applied')).toBe(1);
    expect(adjusted.calls).toBe(1);
  });

  it('takes the share of a partial refund and a chargeback in full', async () => {
    const user = await account();
    await credited(user, 'a', 1000, '2000');
    await credited(user, 'b', 500, '999');
    const { result } = reconcile([[]], {}, [], [[
      adjustment(`adj_${run}_a`, `txn_${run}_a`, { type: 'partial', total: '500' }),
      adjustment(`adj_${run}_b`, `txn_${run}_b`, { action: 'chargeback', total: '999' }),
    ]]);
    expect(await result).toMatchObject({ refundsListed: 2, refundsApplied: 2 });
    expect(await balanceOf(user)).toBe(750);
  });

  it('takes it back once however often it is listed, and when the webhook took it back first', async () => {
    const user = await account();
    await credited(user, 'a', 1000, '2000');
    const first = reconcile([[]], {}, [], [[adjustment(`adj_${run}_a`, `txn_${run}_a`, { type: 'partial', total: '500' })]]);
    expect((await first.result).refundsApplied).toBe(1);
    const again = reconcile([[]], { now: () => NOW + RECONCILE_HOLD_MS + 1000 }, [], [[adjustment(`adj_${run}_a`, `txn_${run}_a`, { type: 'partial', total: '500' })]]);
    expect(await again.result).toMatchObject({ refundsListed: 1, refundsApplied: 0 });
    expect(await balanceOf(user)).toBe(750);
  });

  it('takes back a refund that arrived before its payment was credited, after the payments pass credits the payment', async () => {
    const user = await account();
    const { result } = reconcile([[]], {}, [[payment(`txn_${run}_a`, 'pri_package_1000_fixture', packageBound(user))]], [[adjustment(`adj_${run}_a`, `txn_${run}_a`)]]);
    expect(await result).toMatchObject({ packagesCredited: 1, refundsListed: 1, refundsApplied: 1 });
    expect(await balanceOf(user)).toBe(0);
  });

  it('leaves a refund of a payment the ledger does not hold (a subscription renewal) for later and applies nothing', async () => {
    const user = await account();
    await credited(user, 'a');
    const { result } = reconcile([[]], {}, [], [[adjustment(`adj_${run}_x`, `txn_${run}_unknown`)]]);
    expect(await result).toMatchObject({ outcome: 'completed', refundsListed: 1, refundsApplied: 0 });
    expect(await balanceOf(user)).toBe(1000);
    expect(await events('applied')).toBe(0);
  });

  it('applies a refund of a payment that is credited by a later run, not only the first', async () => {
    const user = await account();
    const early = reconcile([[]], {}, [], [[adjustment(`adj_${run}_a`, `txn_${run}_a`)]]);
    expect((await early.result).refundsApplied).toBe(0);
    await credited(user, 'a');
    const late = reconcile([[]], { now: () => NOW + RECONCILE_HOLD_MS + 1000 }, [], [[adjustment(`adj_${run}_a`, `txn_${run}_a`)]]);
    expect((await late.result).refundsApplied).toBe(1);
    expect(await balanceOf(user)).toBe(0);
  });

  it('reads at most the page cap of adjustments, says the oldest were not read, and ends as partial with what it read applied', async () => {
    const user = await account();
    const pages = Array.from({ length: RECONCILE_MAX_PAGES + 5 }, (_, index) => [adjustment(`adj_${run}_p${index}`, `txn_${run}_p${index}`)]);
    await credited(user, 'p0', 500);
    const { adjusted, result } = reconcile([[]], {}, [], pages);
    expect(await result).toMatchObject({ outcome: 'partial', refundsListed: RECONCILE_MAX_PAGES, refundsApplied: 1, note: expect.stringContaining('adjustments') });
    expect(adjusted.calls).toBe(RECONCILE_MAX_PAGES + 1);
    expect(await balanceOf(user)).toBe(0);
  });

  it('asks for no adjustment when the list of subscriptions was not read to its end', async () => {
    const pages = Array.from({ length: RECONCILE_MAX_PAGES + 1 }, (_, index) => [listed({ id: sub(`p${index}`), updatedAt: NOW - DAY })]);
    const { adjusted, result } = reconcile(pages, {}, [], [[adjustment(`adj_${run}_a`, `txn_${run}_a`)]]);
    expect(await result).toMatchObject({ outcome: 'partial', refundsListed: 0 });
    expect(adjusted.calls).toBe(0);
  });

  it('ends as failed when the list of adjustments fails, keeping what the earlier passes did', async () => {
    const user = await account();
    const { result } = reconcile([[]], {}, [[payment(`txn_${run}_a`, 'pri_package_1000_fixture', packageBound(user))]], [new Error('adjustments are down')]);
    expect(await result).toMatchObject({ outcome: 'failed', packagesCredited: 1, note: 'adjustments are down' });
    expect(await balanceOf(user)).toBe(1000);
  });
});

describe('the schedule of the worker', () => {
  afterEach(() => {
    stopBillingReconcile();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('stays inert and schedules no timers when PRICING_ENABLED is false', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubEnv('PRICING_ENABLED', 'false');
    const lists: FakeList[] = [];
    getBillingProvider.mockImplementation(() => {
      const list = new FakeList([[]]);
      lists.push(list);
      return { provider: provider(list) };
    });
    startBillingReconcile();
    await vi.advanceTimersByTimeAsync(RECONCILE_FIRST_RUN_DELAY_MS + RECONCILE_INTERVAL_MS);
    expect(lists).toHaveLength(0);
  });

  it('runs once after the first delay and then every interval, and starting twice starts one timer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubEnv('PRICING_ENABLED', 'true');
    const lists: FakeList[] = [];
    getBillingProvider.mockImplementation(() => {
      const list = new FakeList([[]]);
      lists.push(list);
      return { provider: provider(list) };
    });
    startBillingReconcile();
    startBillingReconcile();

    await vi.advanceTimersByTimeAsync(RECONCILE_FIRST_RUN_DELAY_MS - 1000);
    expect(lists).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(lists).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(RECONCILE_INTERVAL_MS);
    expect(lists).toHaveLength(2);

    stopBillingReconcile();
    await vi.advanceTimersByTimeAsync(2 * RECONCILE_INTERVAL_MS);
    expect(lists).toHaveLength(2);
  });
});
