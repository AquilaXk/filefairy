import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { AuthStoreUnavailableError } from '../src/lib/auth/store-unavailable';
import { subscriptionStore } from '../src/lib/billing/subscription-store';
import type { SubscriptionChange } from '../src/lib/billing/types';
import { TERMS_VERSION } from '../src/lib/legal/documents';

/**
 * The subscription records and the tier they give, in memory and (`npm run test:redis`, REDIS_URL set) against a real Redis:
 * the atomic apply, the replay and ordering rules, and the expiry of a tier that has an end.
 */

const NOW = Date.UTC(2026, 10, 12, 12);
const DAY = 86_400_000;
const created: string[] = [];

async function account() {
  const record = await redisUserStore.createUser({ email: `billing_${crypto.randomUUID()}@billing.test`, name: 'Billing', acceptedTermsVersion: TERMS_VERSION });
  created.push(record.id);
  return record.id;
}

function change(userId: string, overrides: { eventId?: string; eventAt?: number; subscription?: Partial<SubscriptionChange['subscription']> } = {}): SubscriptionChange {
  return {
    eventId: overrides.eventId ?? `evt_${crypto.randomUUID()}`,
    eventAt: overrides.eventAt ?? NOW,
    userId,
    subscription: {
      provider: 'paddle',
      providerSubscriptionId: 'sub_A',
      providerCustomerId: 'ctm_A',
      status: 'active',
      credits: 1000,
      currentPeriodEnd: NOW + 20 * DAY,
      ...overrides.subscription,
    },
  };
}

const tierOf = async (userId: string) => (await redisUserStore.findById(userId))?.tier;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(async () => {
  vi.useRealTimers();
  for (const userId of created.splice(0)) {
    await subscriptionStore.forgetUser(userId);
    await redisUserStore.deleteUser(userId);
  }
});

describe('the subscription store', () => {
  it('stores the subscription, gives the account its plan and finds the account by subscription', async () => {
    const userId = await account();
    expect(await subscriptionStore.apply(change(userId))).toBe('applied');
    expect(await tierOf(userId)).toBe('paid');
    expect(await subscriptionStore.findByUser(userId)).toMatchObject({ userId, status: 'active', credits: 1000, providerSubscriptionId: 'sub_A', providerCustomerId: 'ctm_A' });
    expect(await subscriptionStore.userOfSubscription('sub_A')).toBe(userId);
  });

  it('applies an event id once: a replay changes nothing, whatever it carries', async () => {
    const userId = await account();
    const first = change(userId);
    expect(await subscriptionStore.apply(first)).toBe('applied');
    expect(await subscriptionStore.apply({ ...first, eventAt: NOW + 1000, subscription: { ...first.subscription, status: 'canceled' } })).toBe('duplicate');
    expect(await tierOf(userId)).toBe('paid');
    expect((await subscriptionStore.findByUser(userId))?.status).toBe('active');
  });

  it('does not let an older event undo a newer one', async () => {
    const userId = await account();
    await subscriptionStore.apply(change(userId, { eventAt: NOW + 5000, subscription: { status: 'canceled' } }));
    expect(await subscriptionStore.apply(change(userId, { eventAt: NOW }))).toBe('stale');
    expect(await tierOf(userId)).toBe('free');
    expect((await subscriptionStore.findByUser(userId))?.status).toBe('canceled');
  });

  it('returns the account to free when the subscription is canceled', async () => {
    const userId = await account();
    await subscriptionStore.apply(change(userId));
    await subscriptionStore.apply(change(userId, { eventAt: NOW + 1000, subscription: { status: 'canceled', currentPeriodEnd: undefined } }));
    expect(await tierOf(userId)).toBe('free');
  });

  it('keeps the plan to the end of a scheduled cancellation and no longer', async () => {
    const userId = await account();
    const cancelAt = NOW + 3 * DAY;
    await subscriptionStore.apply(change(userId, { subscription: { cancelAt } }));
    expect(await tierOf(userId)).toBe('paid');
    vi.setSystemTime(cancelAt - 1);
    expect(await tierOf(userId)).toBe('paid');
    vi.setSystemTime(cancelAt);
    expect(await tierOf(userId)).toBe('free');
  });

  it('keeps a past-due plan to the end of the paid period', async () => {
    const userId = await account();
    const currentPeriodEnd = NOW + DAY;
    await subscriptionStore.apply(change(userId, { subscription: { status: 'past_due', currentPeriodEnd } }));
    expect(await tierOf(userId)).toBe('paid');
    vi.setSystemTime(currentPeriodEnd + 1);
    expect(await tierOf(userId)).toBe('free');
  });

  it('answers unknown_user and keeps nothing for an account that is gone, without using up the event id', async () => {
    const userId = await account();
    const event = change(userId);
    await redisUserStore.deleteUser(userId);
    expect(await subscriptionStore.apply(event)).toBe('unknown_user');
    expect(await subscriptionStore.findByUser(userId)).toBeNull();
    expect(await subscriptionStore.userOfSubscription('sub_A')).toBeNull();
  });

  it('ignores a canceled subscription that is not the account\'s current one, and takes a new active one', async () => {
    const userId = await account();
    await subscriptionStore.apply(change(userId, { subscription: { providerSubscriptionId: 'sub_B' } }));
    expect(await subscriptionStore.apply(change(userId, { eventAt: NOW + 1000, subscription: { providerSubscriptionId: 'sub_A', status: 'canceled' } }))).toBe('other_subscription');
    expect(await tierOf(userId)).toBe('paid');
    expect((await subscriptionStore.findByUser(userId))?.providerSubscriptionId).toBe('sub_B');
    expect(await subscriptionStore.apply(change(userId, { eventAt: NOW + 2000, subscription: { providerSubscriptionId: 'sub_C', credits: 2500 } }))).toBe('applied');
    expect(await tierOf(userId)).toBe('paid');
    expect((await subscriptionStore.findByUser(userId))?.providerSubscriptionId).toBe('sub_C');
  });

  it('forgets the record and the index of an account, and nothing else', async () => {
    const userId = await account();
    const otherId = await account();
    await subscriptionStore.apply(change(userId));
    await subscriptionStore.apply(change(otherId, { subscription: { providerSubscriptionId: 'sub_other' } }));
    await subscriptionStore.forgetUser(userId);
    expect(await subscriptionStore.findByUser(userId)).toBeNull();
    expect(await subscriptionStore.userOfSubscription('sub_A')).toBeNull();
    expect(await subscriptionStore.userOfSubscription('sub_other')).toBe(otherId);
  });
});

describe('listing the records', () => {
  it('lists the record of every account that has one, and none after it is forgotten', async () => {
    const userId = await account();
    const otherId = await account();
    await subscriptionStore.apply(change(userId, { subscription: { providerSubscriptionId: `sub_${userId}` } }));
    await subscriptionStore.apply(change(otherId, { subscription: { providerSubscriptionId: `sub_${otherId}` } }));
    const ours = (await subscriptionStore.listRecords()).filter((record) => record.userId === userId || record.userId === otherId);
    expect(ours.map((record) => record.providerSubscriptionId).sort()).toEqual([`sub_${userId}`, `sub_${otherId}`].sort());

    await subscriptionStore.forgetUser(userId);
    expect((await subscriptionStore.listRecords()).some((record) => record.userId === userId)).toBe(false);
  });
});

describe('the lock of a job', () => {
  const name = () => `test-${crypto.randomUUID()}`;

  it('is held by one taker at a time, and only its holder lets go', async () => {
    const lock = name();
    const first = await subscriptionStore.acquireLock(lock, 60_000);
    expect(first).not.toBeNull();
    expect(await subscriptionStore.acquireLock(lock, 60_000)).toBeNull();

    await subscriptionStore.releaseLock(lock, 'not-the-token');
    expect(await subscriptionStore.acquireLock(lock, 60_000)).toBeNull();

    await subscriptionStore.releaseLock(lock, first as string);
    const second = await subscriptionStore.acquireLock(lock, 60_000);
    expect(second).not.toBeNull();
    await subscriptionStore.releaseLock(lock, second as string);
  });

  it('stays closed for the time its holder asks to keep it, then opens', async () => {
    const lock = name();
    const token = (await subscriptionStore.acquireLock(lock, 60_000)) as string;
    await subscriptionStore.releaseLock(lock, token, 1000);
    expect(await subscriptionStore.acquireLock(lock, 60_000)).toBeNull();
    if (!redisUserStore.getRedisClient()) {
      expect(await subscriptionStore.acquireLock(lock, 60_000, Date.now() + 1500)).not.toBeNull();
    } else {
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const again = await subscriptionStore.acquireLock(lock, 60_000);
      expect(again).not.toBeNull();
      await subscriptionStore.releaseLock(lock, again as string);
    }
  });

  it('renews a held lock only when the token matches and returns false after release', async () => {
    const lock = name();
    const token = (await subscriptionStore.acquireLock(lock, 2_000)) as string;
    expect(await subscriptionStore.renewLock(lock, 'wrong-token', 60_000)).toBe(false);
    expect(await subscriptionStore.renewLock(lock, token, 60_000)).toBe(true);
    await subscriptionStore.releaseLock(lock, token);
    expect(await subscriptionStore.renewLock(lock, token, 60_000)).toBe(false);
  });
});

describe('subscription reverse-index state invariants', () => {
  it('invariant 1 & 2: replacing sub_1 with sub_2 cleans up sub_1 index and preserves bijection (in-memory / real Redis)', async () => {
    const userId = await account();
    expect(await subscriptionStore.apply(change(userId, { eventAt: NOW, subscription: { providerSubscriptionId: 'sub_inv_1' } }))).toBe('applied');
    expect(await subscriptionStore.userOfSubscription('sub_inv_1')).toBe(userId);

    expect(await subscriptionStore.apply(change(userId, { eventAt: NOW + 1000, subscription: { providerSubscriptionId: 'sub_inv_2', credits: 2500 } }))).toBe('applied');
    expect((await subscriptionStore.findByUser(userId))?.providerSubscriptionId).toBe('sub_inv_2');
    expect(await subscriptionStore.userOfSubscription('sub_inv_2')).toBe(userId);
    expect(await subscriptionStore.userOfSubscription('sub_inv_1')).toBeNull();
  });

  it('invariant 4: replacing a subscription or forgetting a user never deletes a subindex owned by another user', async () => {
    const userA = await account();
    const userB = await account();
    expect(await subscriptionStore.apply(change(userA, { eventAt: NOW, subscription: { providerSubscriptionId: 'sub_shared_1' } }))).toBe('applied');
    // Reassign sub_shared_1 index to userB before userA moves to sub_next_A
    expect(await subscriptionStore.apply(change(userB, { eventAt: NOW + 500, subscription: { providerSubscriptionId: 'sub_shared_1' } }))).toBe('applied');
    expect(await subscriptionStore.userOfSubscription('sub_shared_1')).toBe(userB);

    expect(await subscriptionStore.apply(change(userA, { eventAt: NOW + 1000, subscription: { providerSubscriptionId: 'sub_next_A' } }))).toBe('applied');
    expect(await subscriptionStore.userOfSubscription('sub_shared_1')).toBe(userB);
    expect(await subscriptionStore.userOfSubscription('sub_next_A')).toBe(userA);

    // Same protection for forgetUser: if userB owns sub_next_A, forgetting userA must not delete userB's subindex
    expect(await subscriptionStore.apply(change(userB, { eventAt: NOW + 1500, subscription: { providerSubscriptionId: 'sub_next_A' } }))).toBe('applied');
    await subscriptionStore.forgetUser(userA);
    expect(await subscriptionStore.findByUser(userA)).toBeNull();
    expect(await subscriptionStore.userOfSubscription('sub_next_A')).toBe(userB);
  });

  it('invariant 2, 3, 4 & 5 (Redis atomic Lua CAS contract): single atomic commit, concurrent sub_1->sub_2->sub_3 retry without consuming eventId, ownership guard, and atomic forgetUser retry', async () => {
    const originalClient = redisUserStore.getRedisClient();
    const prefix = redisUserStore.getKeyPrefix();
    const kv = new Map<string, string>();
    const userA = 'usr_atomic_A';
    const userB = 'usr_atomic_B';
    kv.set(`${prefix}${userA}`, JSON.stringify({ id: userA, tier: 'free', updatedAt: NOW }));
    kv.set(`${prefix}${userB}`, JSON.stringify({ id: userB, tier: 'free', updatedAt: NOW }));

    const evalCalls: Array<{ script: string; numKeys: number; keys: string[]; argv: string[] }> = [];
    let onBeforeEval: ((callIndex: number) => void) | undefined;

    // Stateful Lua contract harness executing the exact key/argv protocol of APPLY_LUA and FORGET_USER_SUB_LUA.
    const fakeRedis = {
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      del: vi.fn(async () => {
        throw new Error('forgetUser must use FORGET_USER_SUB_LUA, not raw DEL');
      }),
      eval: vi.fn(async (script: string, numKeys: number, ...rest: string[]) => {
        const keys = rest.slice(0, numKeys);
        const argv = rest.slice(numKeys);
        const callIndex = evalCalls.length;
        evalCalls.push({ script, numKeys, keys, argv });
        onBeforeEval?.(callIndex);

        if (script.includes('need_old_subindex')) {
          expect(script).toContain("redis.call('DEL', KEYS[5])");
          const [eventKey, subKey, userKey, newSubIndexKey, oldSubIndexKey] = keys;
          const [, subJson, eventAtStr, newSubId, holdsPlan, tier, tierUntilStr, userId, nowStr, , , expectedOldSubId] = argv;
          const rawUser = kv.get(userKey);
          if (!rawUser) return 'unknown_user';
          const user = JSON.parse(rawUser) as Record<string, unknown>;
          if (user.erasingAt != null) return 'unknown_user';
          if (kv.has(eventKey)) return 'duplicate';

          const rawSub = kv.get(subKey);
          let oldSubId: string | null = null;
          let existing: Record<string, unknown> | null = null;
          let existingAt = 0;
          const incomingAt = Number(eventAtStr) || 0;
          if (rawSub) {
            existing = JSON.parse(rawSub) as Record<string, unknown>;
            existingAt = Number(existing.eventAt) || 0;
            if (existingAt <= incomingAt && existing.providerSubscriptionId !== newSubId && holdsPlan === '1') {
              oldSubId = String(existing.providerSubscriptionId ?? '');
              if (oldSubId && (oldSubId !== expectedOldSubId || !oldSubIndexKey)) {
                // Must NOT consume eventKey before returning need_old_subindex
                return ['need_old_subindex', oldSubId];
              }
            }
          }
          if (kv.has(eventKey)) return 'duplicate';
          kv.set(eventKey, '1');
          if (existing) {
            if (existingAt > incomingAt) return 'stale';
            if (existing.providerSubscriptionId !== newSubId && holdsPlan !== '1') return 'other_subscription';
          }
          kv.set(subKey, subJson);
          kv.set(newSubIndexKey, userId);
          if (oldSubId && oldSubIndexKey && kv.get(oldSubIndexKey) === userId) {
            kv.delete(oldSubIndexKey);
          }
          user.tier = tier;
          if (tierUntilStr === '') delete user.tierUntil;
          else user.tierUntil = Number(tierUntilStr);
          user.updatedAt = Number(nowStr);
          kv.set(userKey, JSON.stringify(user));
          return 'applied';
        }

        if (script.includes('need_subindex')) {
          const [subKey, subIndexKey] = keys;
          const [userId, expectedSubId] = argv;
          const rawSub = kv.get(subKey);
          if (!rawSub) return 'empty';
          const existing = JSON.parse(rawSub) as { providerSubscriptionId?: string };
          const currentSubId = existing.providerSubscriptionId ?? '';
          if (currentSubId && (currentSubId !== expectedSubId || !subIndexKey)) {
            return ['need_subindex', currentSubId];
          }
          kv.delete(subKey);
          if (currentSubId && subIndexKey && kv.get(subIndexKey) === userId) {
            kv.delete(subIndexKey);
          }
          return 'deleted';
        }

        throw new Error('Unexpected non-atomic Lua script invocation');
      }),
    };

    const assertBijection = (userId: string, expectedSubId: string | null) => {
      const raw = kv.get(`${prefix}billing:sub:${userId}`);
      const subId = raw ? (JSON.parse(raw) as { providerSubscriptionId: string }).providerSubscriptionId : null;
      expect(subId).toBe(expectedSubId);
      const pointingToUser = [...kv.entries()]
        .filter(([k, v]) => k.startsWith(`${prefix}billing:subindex:`) && v === userId)
        .map(([k]) => k.slice(`${prefix}billing:subindex:`.length));
      expect(pointingToUser).toEqual(expectedSubId ? [expectedSubId] : []);
    };

    redisUserStore.setRedisClient(fakeRedis as never);
    try {
      // Initial subscription sub_1 -> single EVAL with 4 keys
      expect(await subscriptionStore.apply(change(userA, { eventId: 'evt_1', eventAt: NOW, subscription: { providerSubscriptionId: 'sub_1' } }))).toBe('applied');
      expect(evalCalls).toHaveLength(1);
      expect(evalCalls[0].numKeys).toBe(4);
      assertBijection(userA, 'sub_1');

      // Clean replacement sub_1 -> sub_2: single atomic EVAL with 5 keys (no second DELETE_SUBINDEX_IF_OWNED_LUA call)
      expect(await subscriptionStore.apply(change(userA, { eventId: 'evt_2', eventAt: NOW + 1000, subscription: { providerSubscriptionId: 'sub_2' } }))).toBe('applied');
      expect(evalCalls).toHaveLength(2);
      expect(evalCalls[1].numKeys).toBe(5);
      expect(evalCalls[1].keys[4]).toBe(`${prefix}billing:subindex:sub_1`);
      expect(evalCalls[1].argv[11]).toBe('sub_1');
      assertBijection(userA, 'sub_2');

      // Invariant 3: Concurrent replacement between pre-read (sees sub_2) and APPLY_LUA (Redis moved to sub_2b) -> retry without consuming evt_3
      const beforeRace = evalCalls.length;
      onBeforeEval = (callIdx) => {
        if (callIdx === beforeRace) {
          kv.set(
            `${prefix}billing:sub:${userA}`,
            JSON.stringify({ provider: 'paddle', providerSubscriptionId: 'sub_2b', providerCustomerId: 'ctm_A', status: 'active', credits: 1000, userId: userA, eventAt: NOW + 1500, eventId: 'evt_2b' })
          );
          kv.delete(`${prefix}billing:subindex:sub_2`);
          kv.set(`${prefix}billing:subindex:sub_2b`, userA);
        }
      };
      expect(await subscriptionStore.apply(change(userA, { eventId: 'evt_3', eventAt: NOW + 2000, subscription: { providerSubscriptionId: 'sub_3' } }))).toBe('applied');
      onBeforeEval = undefined;
      expect(evalCalls.length - beforeRace).toBe(2);
      expect(evalCalls[beforeRace].argv[11]).toBe('sub_2');
      expect(evalCalls[beforeRace + 1].argv[11]).toBe('sub_2b');
      expect(evalCalls[beforeRace + 1].keys[4]).toBe(`${prefix}billing:subindex:sub_2b`);
      expect(kv.has(`${prefix}billing:event:evt_3`)).toBe(true);
      assertBijection(userA, 'sub_3');

      // Invariant 4: subindex[sub_3] now owned by userB -> replacing userA to sub_4 keeps userB's index intact
      kv.set(`${prefix}billing:subindex:sub_3`, userB);
      expect(await subscriptionStore.apply(change(userA, { eventId: 'evt_4', eventAt: NOW + 3000, subscription: { providerSubscriptionId: 'sub_4' } }))).toBe('applied');
      expect(kv.get(`${prefix}billing:subindex:sub_3`)).toBe(userB);
      assertBijection(userA, 'sub_4');

      // Invariant 5: forgetUser races with concurrent apply (sub_4 -> sub_5 between pre-read and FORGET_USER_SUB_LUA) -> retries and leaves zero orphans
      const beforeForget = evalCalls.length;
      onBeforeEval = (callIdx) => {
        if (callIdx === beforeForget) {
          kv.set(
            `${prefix}billing:sub:${userA}`,
            JSON.stringify({ provider: 'paddle', providerSubscriptionId: 'sub_5', providerCustomerId: 'ctm_A', status: 'active', credits: 1000, userId: userA, eventAt: NOW + 4000, eventId: 'evt_5' })
          );
          kv.delete(`${prefix}billing:subindex:sub_4`);
          kv.set(`${prefix}billing:subindex:sub_5`, userA);
        }
      };
      await subscriptionStore.forgetUser(userA);
      onBeforeEval = undefined;
      expect(evalCalls.length - beforeForget).toBe(2);
      expect(evalCalls[beforeForget + 1].keys[1]).toBe(`${prefix}billing:subindex:sub_5`);
      assertBijection(userA, null);
      expect(fakeRedis.del).not.toHaveBeenCalled();
    } finally {
      redisUserStore.setRedisClient(originalClient);
    }
  });
});

describe('a store that cannot answer', () => {
  it('refuses instead of answering from this process', async () => {
    const client = redisUserStore.getRedisClient();
    const down = () => vi.fn().mockRejectedValue(new Error('down'));
    const broken = { eval: down(), get: down(), del: down(), scan: down(), set: down() };
    const evalOnlyBroken = { eval: down(), get: vi.fn().mockResolvedValue(null), del: down(), scan: down(), set: down() };
    const userId = await account();
    redisUserStore.setRedisClient(broken as never);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(subscriptionStore.apply(change(userId))).rejects.toBeInstanceOf(AuthStoreUnavailableError);
      await expect(subscriptionStore.findByUser(userId)).rejects.toBeInstanceOf(AuthStoreUnavailableError);
      await expect(subscriptionStore.listRecords()).rejects.toBeInstanceOf(AuthStoreUnavailableError);
      await expect(subscriptionStore.acquireLock('reconcile', 1000)).rejects.toBeInstanceOf(AuthStoreUnavailableError);
      expect(broken.get).toHaveBeenCalledTimes(2);

      redisUserStore.setRedisClient(evalOnlyBroken as never);
      await expect(subscriptionStore.apply(change(userId))).rejects.toBeInstanceOf(AuthStoreUnavailableError);
      await expect(subscriptionStore.forgetUser(userId)).rejects.toBeInstanceOf(AuthStoreUnavailableError);
      expect(evalOnlyBroken.eval).toHaveBeenCalledTimes(2);
    } finally {
      redisUserStore.setRedisClient(client);
      vi.restoreAllMocks();
    }
  });
});
