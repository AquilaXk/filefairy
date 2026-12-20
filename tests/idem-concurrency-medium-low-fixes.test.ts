import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { FileFairyClient } from '../sdk/typescript/src/client';
import { runCli } from '../sdk/cli/src/cli.mjs';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { AuthStoreUnavailableError } from '../src/lib/auth/store-unavailable';
import { consumeAuthToken, issueAuthToken, resetAuthTokenMemory } from '../src/lib/auth/auth-email-token-store';
import { AccountErasureInProgressError, eraseAccount, planAccountErasure } from '../src/lib/auth/erase-account';
import { isUnknownHandOffError, RECOVERY_UNKNOWN } from '../src/lib/api-keys/hand-off';
import { withReservedUnit } from '../src/lib/api-keys/guard';
import { RedisKeyStore, redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { ApiKeyConflictError } from '../src/lib/api-keys/types';
import { MemoryReservationLedger } from '../src/lib/api-keys/reservation-ledger';
import { RESERVE_QUOTA_LUA_SCRIPT, EXTEND_QUOTA_LUA_SCRIPT, ROTATE_API_KEY_LUA_SCRIPT, UPDATE_API_KEY_LUA_SCRIPT } from '../src/lib/api-keys/quota-lua-scripts';
import { RedisReservationLedger } from '../src/lib/api-keys/reservation-ledger';
import { WebhookDispatcher } from '../src/lib/api-keys/webhook-dispatcher';
import { createSessionToken } from '../src/lib/auth/session';
import { EVENT_ID_TTL_SECONDS, subscriptionStore } from '../src/lib/billing/subscription-store';
import { creditPackagePurchase, refundPackagePurchase, resetPendingPackageRefunds } from '../src/lib/billing/package-credits';
import { RECONCILE_MISSING_CLOCK_SKEW_MS, reconcileSubscriptions } from '../src/lib/billing/reconcile';
import type { BillingProvider, SubscriptionChange } from '../src/lib/billing/types';
import { syncSlotKey } from '../src/lib/queue/concurrency-limit';
import { CLEANUP_EMPTY_USER_JOBS_INDEX_LUA_SCRIPT, forgetUserJobs } from '../src/lib/queue/ended-jobs';
import { COMPLETE_JOB_LUA_SCRIPT, FAIL_JOB_LUA_SCRIPT } from '../src/lib/queue/lua-scripts';
import { PresetStore } from '../src/lib/presets/preset-store';
import { receivePart } from '../src/lib/storage/part-admission';
import { getTusSessionStore, RedisTusSessionStore, setTusSessionStore, TusEngine } from '../src/lib/storage/tus-engine';
import { deleteTusSessionFromRedis } from '../src/lib/storage/tus-redis-staging';
import { executeServerlessCloudFallback } from '../src/lib/edge/pipelines/fallback-pipeline';
import { POST as rotateApiKeyRoute } from '../src/app/api/keys/[id]/rotate/route';
import { PATCH as patchApiKeyRoute } from '../src/app/api/keys/[id]/route';
import { POST as replayDlqRoute } from '../src/app/api/webhooks/dlq/[id]/replay/route';
import { POST as createPresetRoute } from '../src/app/api/v1/presets/route';
import { POST as createSignedUrlRoute } from '../src/app/api/v1/signed-urls/route';
import { POST as registerSandboxHashRoute } from '../src/app/api/v1/sandbox/hashes/route';
import { POST as rotateWebhookSecretRoute } from '../src/app/api/v1/webhooks/secrets/rotate/route';
import { TERMS_VERSION } from '../src/lib/legal/documents';
import { CredentialsVault } from '../src/lib/storage/credentials-vault';
import { toolPost } from '../src/app/api/tools/handler';
import { GET as googleCallbackRoute } from '../src/app/api/auth/google/callback/route';
import { createOAuthSession, OAUTH_STATE_COOKIE_NAME } from '../src/lib/auth/oauth';
import * as waitForJob from '../src/lib/queue/wait-for-job';
import * as retentionService from '../src/lib/storage/retention-service';

const ORIGIN = 'http://localhost:3000';

async function createTestUser(label: string) {
  const rec = await redisUserStore.createUser({
    email: `${label}_${crypto.randomUUID()}@idem-c.test`,
    name: label,
    acceptedTermsVersion: TERMS_VERSION,
  });
  return rec;
}

function makeCookie(user: Awaited<ReturnType<typeof createTestUser>>): string {
  return `easyconvert_session=${createSessionToken(redisUserStore.sanitizeUser(user))}`;
}

function makeJsonReq(pathname: string, method: string, body: unknown, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`${ORIGIN}${pathname}`, {
    method,
    headers: {
      Origin: ORIGIN,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe('Idempotency & Concurrency Medium/Low Fixes (Batch C)', () => {
  const originalKeyRedis = redisKeyStore.getRedisClient();
  const originalUserRedis = redisUserStore.getRedisClient();

  beforeEach(() => {
    redisUserStore.setRedisClient(null);
    redisKeyStore.setRedisClient(null);
    redisUserStore.resetStore();
    redisKeyStore.resetStore();
    subscriptionStore.resetStore();
    resetPendingPackageRefunds();
    resetAuthTokenMemory();
  });

  afterEach(() => {
    redisUserStore.setRedisClient(originalUserRedis);
    redisKeyStore.setRedisClient(originalKeyRedis);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('MEDIUM-1 & LOW-2: Billing ordering, subindex cleanup, early refunds, memory TTL', () => {
    it('enforces same-ms status precedence, Paddle ULID tie-breaking, old subindex cleanup, and memory event TTL', async () => {
      const user = await createTestUser('billing-order');
      const now = Date.UTC(2026, 10, 12, 12, 0, 0);
      const baseSub = {
        provider: 'paddle',
        providerSubscriptionId: 'sub_old',
        providerCustomerId: 'ctm_1',
        status: 'active' as const,
        credits: 1000 as const,
      };

      const ulidOld = 'evt_01aaaaaaaaaaaaaaaaaaaaaaaa';
      const ulidNew = 'evt_01bbbbbbbbbbbbbbbbbbbbbbbb';

      expect(await subscriptionStore.apply({ eventId: ulidNew, eventAt: now, userId: user.id, subscription: baseSub }, now)).toBe('applied');
      // Older ULID at exact same millisecond is rejected as stale.
      expect(await subscriptionStore.apply({ eventId: ulidOld, eventAt: now, userId: user.id, subscription: baseSub }, now)).toBe('stale');

      // Canceled at same millisecond advances status; active at same millisecond cannot overwrite canceled.
      expect(
        await subscriptionStore.apply(
          { eventId: 'evt_cancel_same_ms', eventAt: now, userId: user.id, subscription: { ...baseSub, status: 'canceled' } },
          now
        )
      ).toBe('applied');
      expect(
        await subscriptionStore.apply(
          { eventId: 'evt_active_late_same_ms', eventAt: now, userId: user.id, subscription: { ...baseSub, status: 'active' } },
          now
        )
      ).toBe('stale');

      // Replacing with a new active subscription cleans up the old subindex.
      expect(
        await subscriptionStore.apply(
          {
            eventId: 'evt_new_sub',
            eventAt: now + 1000,
            userId: user.id,
            subscription: { ...baseSub, providerSubscriptionId: 'sub_new', status: 'active' },
          },
          now + 1000
        )
      ).toBe('applied');
      expect(await subscriptionStore.userOfSubscription('sub_old')).toBeNull();
      expect(await subscriptionStore.userOfSubscription('sub_new')).toBe(user.id);

      // In-memory event id expires after EVENT_ID_TTL_SECONDS instead of leaking forever.
      const afterTtl = now + EVENT_ID_TTL_SECONDS * 1000 + 2000;
      expect(
        await subscriptionStore.apply(
          {
            eventId: 'evt_new_sub',
            eventAt: afterTtl,
            userId: user.id,
            subscription: { ...baseSub, providerSubscriptionId: 'sub_new', status: 'active' },
          },
          afterTtl
        )
      ).toBe('applied');
    });

    it('buffers an out-of-order refund arriving before transaction.completed and drains it immediately on credit', async () => {
      const user = await createTestUser('early-refund');
      const txnId = `txn_early_${crypto.randomUUID()}`;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const earlyRefund = await refundPackagePurchase({
        adjustmentId: `adj_${crypto.randomUUID()}`,
        transactionId: txnId,
        amount: '1999',
        currency: 'USD',
        full: true,
        action: 'chargeback',
        occurredAt: Date.now(),
      });
      expect(earlyRefund).toBe('unknown_transaction');

      const credited = await creditPackagePurchase(
        {
          transactionId: txnId,
          credits: 1000,
          paid: '1999',
          currency: 'USD',
          occurredAt: Date.now(),
          userId: user.id,
        },
        user.id
      );
      expect(credited).toBe('granted');
      expect(await redisKeyStore.packageBalance(user.id)).toBe(0);
      expect(await redisKeyStore.hasBillingHold(user.id)).toBe(true);
      expect(warnSpy).toHaveBeenCalled();
    });
  });

  describe('MEDIUM-12: Reconcile single-GET confirmation & clock-skew grace window', () => {
    it('reconciles instead of downgrading when getSubscription finds a subscription omitted by pagination', async () => {
      const user = await createTestUser('reconcile-get');
      const now = Date.UTC(2026, 10, 15, 12, 0, 0);
      const seedChange: SubscriptionChange = {
        eventId: 'evt_seed_live',
        eventAt: now - 10 * 86_400_000,
        userId: user.id,
        subscription: {
          provider: 'paddle',
          providerSubscriptionId: 'sub_missed_by_cursor',
          providerCustomerId: 'ctm_1',
          status: 'active',
          credits: 1000,
          currentPeriodEnd: now + 20 * 86_400_000,
        },
      };
      expect(await subscriptionStore.apply(seedChange, now)).toBe('applied');

      const fakeProvider: BillingProvider = {
        id: 'paddle',
        createCheckout: () => { throw new Error('unused'); },
        verifyWebhook: async () => { throw new Error('unused'); },
        mapEventToSubscription: () => null,
        mapEventToPackagePurchase: () => null,
        mapEventToPackageRefund: () => null,
        changeSubscription: async () => undefined,
        createPortalLink: async () => ({ url: 'https://portal.test' }),
        cancelSubscription: async () => undefined,
        async *listSubscriptions() {
          yield [{ providerSubscriptionId: 'sub_other', change: null }];
        },
        async *listPackagePurchases() {
          yield [];
        },
        async *listPackageRefunds() {
          yield [];
        },
        getSubscription: vi.fn(async (id: string) => ({
          providerSubscriptionId: id,
          change: {
            eventId: `get:${id}`,
            eventAt: now - 1000,
            userId: user.id,
            subscription: {
              provider: 'paddle' as const,
              providerSubscriptionId: id,
              providerCustomerId: 'ctm_1',
              status: 'active' as const,
              credits: 2500 as const,
              currentPeriodEnd: now + 20 * 86_400_000,
            },
          },
        })),
      };

      const report = await reconcileSubscriptions({ provider: fakeProvider, now: () => now, pagePauseMs: 0 });
      expect(report.outcome).toBe('completed');
      expect(report.downgraded).toBe(0);
      expect(report.corrected).toBe(1);
      expect((await subscriptionStore.findByUser(user.id))?.credits).toBe(2500);
      expect((await redisUserStore.findById(user.id))?.tier).toBe('paid');
    });

    it('protects recent webhooks inside the 60s clock-skew grace window even when getSubscription returns null', async () => {
      const user = await createTestUser('reconcile-skew');
      const now = Date.UTC(2026, 10, 15, 12, 0, 0);
      await subscriptionStore.apply(
        {
          eventId: 'evt_recent_webhook',
          eventAt: now - Math.floor(RECONCILE_MISSING_CLOCK_SKEW_MS / 2),
          userId: user.id,
          subscription: {
            provider: 'paddle',
            providerSubscriptionId: 'sub_recent',
            providerCustomerId: 'ctm_1',
            status: 'active',
            credits: 1000,
          },
        },
        now
      );

      const fakeProvider: BillingProvider = {
        id: 'paddle',
        createCheckout: () => { throw new Error('unused'); },
        verifyWebhook: async () => { throw new Error('unused'); },
        mapEventToSubscription: () => null,
        mapEventToPackagePurchase: () => null,
        mapEventToPackageRefund: () => null,
        changeSubscription: async () => undefined,
        createPortalLink: async () => ({ url: 'https://portal.test' }),
        cancelSubscription: async () => undefined,
        async *listSubscriptions() {
          yield [{ providerSubscriptionId: 'sub_other', change: null }];
        },
        async *listPackagePurchases() {
          yield [];
        },
        async *listPackageRefunds() {
          yield [];
        },
        getSubscription: vi.fn(async () => null),
      };

      const report = await reconcileSubscriptions({ provider: fakeProvider, now: () => now, pagePauseMs: 0 });
      expect(report.downgraded).toBe(0);
      expect((await redisUserStore.findById(user.id))?.tier).toBe('paid');
    });
  });

  describe('MEDIUM-3: FAIL_JOB_LUA_SCRIPT & COMPLETE_JOB_LUA_SCRIPT idempotency receipts', () => {
    it('makes FAIL_JOB_LUA_SCRIPT and COMPLETE_JOB_LUA_SCRIPT idempotent on same-attempt retries and removeOn* receipts', () => {
      expect(FAIL_JOB_LUA_SCRIPT.includes("if state == 'failed' and ownsAttempt then")).toBe(true);
      expect(FAIL_JOB_LUA_SCRIPT.includes("redis.call('GET', KEYS[5]) == ARGV[7]")).toBe(true);
      expect(FAIL_JOB_LUA_SCRIPT.includes("redis.call('SET', KEYS[5], ARGV[7], 'PX', 30000)")).toBe(true);
      expect(COMPLETE_JOB_LUA_SCRIPT.includes("redis.call('GET', KEYS[5]) == ARGV[6]")).toBe(true);
      expect(COMPLETE_JOB_LUA_SCRIPT.includes("redis.call('SET', KEYS[5], ARGV[6], 'PX', 30000)")).toBe(true);
    });
  });

  describe('MEDIUM-4, MEDIUM-7, LOW-1 & LOW-5: API key CAS, Cluster tenant prefix, quota idempotency, part TTL', () => {
    it('strips {keys}: hash tag for tenant-sharded keys in Redis Cluster mode', () => {
      const clusterStore = new RedisKeyStore('easyconvert:{keys}:', true);
      expect(clusterStore.getPrefix()).toBe('easyconvert:{keys}:');
      expect(clusterStore.getTenantPrefix()).toBe('easyconvert:');

      const standaloneStore = new RedisKeyStore('easyconvert:', true);
      expect(standaloneStore.getTenantPrefix()).toBe('easyconvert:');
      expect(syncSlotKey('user-1')).toContain('sync_slots:{user-1}');
    });

    it('throws ApiKeyConflictError without corrupting local memory when Redis CAS retries exhaust, and routes return 409', async () => {
      const user = await createTestUser('cas-conflict');
      const created = await redisKeyStore.generateApiKey(user.id, 'Original Name');
      const originalHash = created.key.keyHash;

      const fakeRedis = {
        hgetall: vi.fn(async () => ({
          data: JSON.stringify(created.key),
          status: 'active',
          keyHash: originalHash,
          version: '0',
        })),
        eval: vi.fn(async () => 'RETRY'),
      };
      redisKeyStore.setRedisClient(fakeRedis as never);

      await expect(redisKeyStore.updateApiKey(user.id, created.key.id, { name: 'Raced Name' })).rejects.toBeInstanceOf(
        ApiKeyConflictError
      );
      await expect(redisKeyStore.rotateApiKey(user.id, created.key.id, { gracePeriodSeconds: 600 })).rejects.toBeInstanceOf(
        ApiKeyConflictError
      );

      // Local in-memory copy was NOT mutated before Lua succeeded.
      redisKeyStore.setRedisClient(null);
      const listed = await redisKeyStore.listApiKeys(user.id);
      const current = listed.find((k) => k.id === created.key.id);
      expect(current?.name).toBe('Original Name');
      expect(current?.keyHash).toBe(originalHash);

      // Route handlers return 409 Conflict instead of 404 Not Found.
      const cookie = makeCookie(user);
      vi.spyOn(redisKeyStore, 'updateApiKey').mockRejectedValueOnce(new ApiKeyConflictError());
      const patchRes = await patchApiKeyRoute(
        makeJsonReq(`/api/keys/${created.key.id}`, 'PATCH', { name: 'New Name' }, { Cookie: cookie }),
        { params: Promise.resolve({ id: created.key.id }) }
      );
      expect(patchRes.status).toBe(409);

      vi.spyOn(redisKeyStore, 'rotateApiKey').mockRejectedValueOnce(new ApiKeyConflictError());
      const rotateRes = await rotateApiKeyRoute(
        makeJsonReq(`/api/keys/${created.key.id}/rotate`, 'POST', { gracePeriodSeconds: 600 }, { Cookie: cookie }),
        { params: Promise.resolve({ id: created.key.id }) }
      );
      expect(rotateRes.status).toBe(409);

      expect(UPDATE_API_KEY_LUA_SCRIPT).toContain("redis.call('HGET', KEYS[1], 'version')");
      expect(ROTATE_API_KEY_LUA_SCRIPT).toContain("redis.call('HGET', KEYS[1], 'version')");
    });

    it('guards RESERVE_QUOTA_LUA_SCRIPT and MemoryReservationLedger against duplicate reservationId and zero-window extend', async () => {
      expect(RESERVE_QUOTA_LUA_SCRIPT).toContain("if redis.call('HEXISTS', held, ARGV[3]) == 1 then");
      expect(RESERVE_QUOTA_LUA_SCRIPT).toContain("redis.call('SETNX', usage, '0')");

      const ledger = new MemoryReservationLedger(new Map(), () => undefined);
      await ledger.grantPackage('u-quota', { transactionId: 't1', credits: 10, paid: '100', at: Date.now() });

      // Reserve with limit = 0 (draws 2 units purely from package -> fromWindow = 0).
      const first = await ledger.reserve({
        owner: 'u-quota',
        day: '2026-11-15',
        dayLeftMs: 3600_000,
        reservationId: 'res-dup-1',
        units: 2,
        limit: 0,
        leaseMs: 60_000,
      });
      expect(first).toEqual({ allowed: true, remaining: 8 });

      // Duplicate reservationId must be idempotent and not deduct another 2 units.
      const dup = await ledger.reserve({
        owner: 'u-quota',
        day: '2026-11-15',
        dayLeftMs: 3600_000,
        reservationId: 'res-dup-1',
        units: 2,
        limit: 0,
        leaseMs: 60_000,
      });
      expect(dup).toEqual({ allowed: true, remaining: 8 });

      // Extending a zero-window reservation succeeds instead of returning no-reservation.
      const ext = await ledger.extend('res-dup-1', 'node-1', 3, 0);
      expect(ext).toEqual({ status: 'extended' });
    });

    it('sets EXPIRE on committedKey during seedRedisCommittedFromListParts even when ADMIT_REMOTE_PART_LUA refuses early', async () => {
      const expireCalls: Array<[string, number]> = [];
      const fakeRedis = {
        status: 'ready',
        hsetnx: vi.fn(async () => 1),
        expire: vi.fn(async (key: string, ttl: number) => {
          expireCalls.push([key, ttl]);
          return 1;
        }),
        eval: vi.fn(async () => [-413, 999, 0]),
      };
      const storage = {
        kind: 'remote',
        getUploadedParts: vi.fn(async () => [{ partNumber: 1, size: 500, etag: '"1"' }]),
        uploadPartStream: vi.fn(),
      };

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(10));
          controller.close();
        },
      });

      await expect(
        receivePart(
          storage as never,
          {
            uploadId: `up_early_refuse_${crypto.randomUUID()}`,
            partNumber: 2,
            declaredBytes: 600,
            totalSize: 700,
            maxPartBytes: 1000,
            redisClient: fakeRedis as never,
          },
          stream
        )
      ).rejects.toThrow(/past the 700 bytes/);

      expect(expireCalls).toHaveLength(1);
      expect(expireCalls[0][1]).toBeGreaterThan(0);
    });
  });

  describe('MEDIUM-5: DLQ replay returns 409/503 instead of 200 and verifies lock ownership', () => {
    it('returns HTTP 409 on skipped conflict and HTTP 503 when Redis lock fails', async () => {
      const user = await createTestUser('dlq-status');
      const cookie = makeCookie(user);
      const { webhookDispatcher } = await import('../src/lib/api-keys/webhook-dispatcher');

      vi.spyOn(webhookDispatcher, 'replayDlq').mockResolvedValueOnce({
        id: 'wh_1',
        url: 'https://hooks.example/cb',
        event: 'job.completed',
        success: false,
        skipped: true,
        totalAttempts: 0,
        finalStatusCode: 409,
        durationMs: 0,
        attempts: [],
      });
      const res409 = await replayDlqRoute(
        makeJsonReq('/api/webhooks/dlq/dlq_1/replay', 'POST', {}, { Cookie: cookie }),
        { params: Promise.resolve({ id: 'dlq_1' }) }
      );
      expect(res409.status).toBe(409);
      expect(res409.headers.get('retry-after')).toBe('5');

      vi.spyOn(webhookDispatcher, 'replayDlq').mockResolvedValueOnce({
        id: 'wh_1',
        url: 'https://hooks.example/cb',
        event: 'job.completed',
        success: false,
        skipped: true,
        totalAttempts: 0,
        finalStatusCode: 503,
        durationMs: 0,
        attempts: [],
      });
      const res503 = await replayDlqRoute(
        makeJsonReq('/api/webhooks/dlq/dlq_1/replay', 'POST', {}, { Cookie: cookie }),
        { params: Promise.resolve({ id: 'dlq_1' }) }
      );
      expect(res503.status).toBe(503);
      expect(res503.headers.get('retry-after')).toBe('5');
    });

    it('returns 503 skipped result when Redis SET throws during replayDlq lock acquisition', async () => {
      const user = await createTestUser('dlq-redis-err');
      const dispatcher = new WebhookDispatcher();
      const entryId = `dlq_err_${crypto.randomUUID()}`;
      await dispatcher.saveToDlq({
        id: entryId,
        originalDeliveryId: 'orig_err',
        targetUrl: 'https://hooks.example/cb',
        event: 'job.completed',
        payload: { ok: true },
        secret: 'sec',
        failedAt: Date.now(),
        retryCount: 1,
        status: 'failed',
        ownerUserId: user.id,
      });

      const fakeRedis = {
        set: vi.fn(async () => {
          throw new Error('ECONNREFUSED');
        }),
      };
      redisKeyStore.setRedisClient(fakeRedis as never);
      const result = await dispatcher.replayDlq(entryId, user.id);
      expect(result?.skipped).toBe(true);
      expect(result?.finalStatusCode).toBe(503);
    });
  });

  describe('MEDIUM-6: TUS lock loss AbortSignal & Cluster-safe delete', () => {
    it('aborts lockSignal when TUS_RENEW_LOCK_LUA returns 0', async () => {
      vi.useFakeTimers();
      try {
        const fakeRedis = {
          set: vi.fn(async () => 'OK'),
          eval: vi.fn(async (script: string) => {
            if (script.includes('PEXPIRE')) return 0;
            return 1;
          }),
        };
        const store = new RedisTusSessionStore(fakeRedis as never);
        let observedAborted = false;

        await store.withSessionLock('tus_lock_loss', async (lockSignal) => {
          expect(lockSignal.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(11_000);
          observedAborted = lockSignal.aborted;
        });

        expect(observedAborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('deletes remoteRecordKey and stage keys separately so Redis Cluster never hits CROSSSLOT', async () => {
      const delBatches: string[][] = [];
      const clusterRedis = {
        isCluster: true,
        del: vi.fn(async (...keys: string[]) => {
          delBatches.push(keys);
          return keys.length;
        }),
        zrem: vi.fn(async () => 1),
        hdel: vi.fn(async () => 1),
        srem: vi.fn(async () => 1),
      };

      const deleted = await deleteTusSessionFromRedis({
        redis: clusterRedis as never,
        sessionKey: 'tus:session:abc',
        sessionId: 'abc',
        remoteRecordKey: 'tus:remote:abc',
        remoteExpiryKey: 'tus:remote_expiry',
        stageChunksKey: 'tus:stage:{abc}:chunks',
        stageLengthKey: 'tus:stage:{abc}:len',
        ownerIndexKey: 'tus:owner:u1',
      });

      expect(deleted).toBe(true);
      for (const batch of delBatches) {
        expect(batch.length).toBe(1);
      }
    });
  });

  describe('MEDIUM-8, LOW-3, LOW-4, LOW-6, LOW-2(hand-off): Erasure lock/tombstone, auth token fail-closed, preset atomic update, ended-jobs Lua', () => {
    it('blocks billing writes via erasingAt tombstone and rejects concurrent eraseAccount with AccountErasureInProgressError', async () => {
      const user = await createTestUser('erase-tombstone');
      await redisUserStore.updateUser(user.id, { erasingAt: Date.now() });

      expect(
        await subscriptionStore.apply({
          eventId: 'evt_during_erase',
          eventAt: Date.now(),
          userId: user.id,
          subscription: {
            provider: 'paddle',
            providerSubscriptionId: 'sub_erasing',
            providerCustomerId: 'ctm_1',
            status: 'active',
            credits: 1000,
          },
        })
      ).toBe('unknown_user');

      expect(
        await creditPackagePurchase(
          {
            transactionId: 'txn_during_erase',
            credits: 500,
            paid: '999',
            currency: 'USD',
            occurredAt: Date.now(),
            userId: user.id,
          },
          user.id
        )
      ).toBe('unknown_user');

      // Concurrent eraseAccount calls acquire a per-user lock; second fails with AccountErasureInProgressError.
      const user2 = await createTestUser('erase-concurrent');
      const plan = await planAccountErasure(user2.id);
      expect(plan).not.toBeNull();
      const origDelete = redisUserStore.deleteUser.bind(redisUserStore);
      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      vi.spyOn(redisUserStore, 'deleteUser').mockImplementationOnce(async (id: string) => {
        await gate;
        return origDelete(id);
      });

      const firstRun = eraseAccount(plan!, { drainMs: 10 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      await expect(eraseAccount(plan!, { drainMs: 10 })).rejects.toBeInstanceOf(AccountErasureInProgressError);
      releaseFirst();
      expect((await firstRun).runningJobIds).toEqual([]);
    });

    it('fails closed with AuthStoreUnavailableError when Redis errors in auth-email-token-store', async () => {
      const brokenRedis = {
        eval: vi.fn(async () => {
          throw new Error('Redis down');
        }),
        get: vi.fn(async () => {
          throw new Error('Redis down');
        }),
        del: vi.fn(async () => {
          throw new Error('Redis down');
        }),
      };
      redisUserStore.setRedisClient(brokenRedis as never);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      let issueErr: unknown;
      try {
        await issueAuthToken('verify', { userId: 'u1', email: 'a@b.test' });
      } catch (err) {
        issueErr = err;
      }
      expect(issueErr instanceof AuthStoreUnavailableError).toBe(true);
      expect(brokenRedis.eval).toHaveBeenCalledTimes(1);

      const validShapeToken = crypto.randomBytes(32).toString('base64url');
      let consumeErr: unknown;
      try {
        await consumeAuthToken('verify', validShapeToken);
      } catch (err) {
        consumeErr = err;
      }
      expect(consumeErr instanceof AuthStoreUnavailableError).toBe(true);
      expect(brokenRedis.eval).toHaveBeenCalledTimes(2);
    });

    it('marks RECOVERY_UNKNOWN hand-off errors so callers preserve staged inputs', async () => {
      const user = await createTestUser('handoff-unknown');
      const res = await redisKeyStore.reserveQuota(user.id, 1);
      expect(res.allowed).toBe(true);
      const boom = new Error('socket closed mid-write');

      let caught: unknown;
      try {
        await withReservedUnit(res.reservationId, (unit) =>
          unit.handOff({
            start: async () => {
              throw boom;
            },
            recover: async () => RECOVERY_UNKNOWN,
          })
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBe(boom);
      expect(isUnknownHandOffError(caught)).toBe(true);
    });

    it('updates presets atomically via Lua without resurrecting deleted presets', async () => {
      const evalSpy = vi.fn(async () => null);
      const fakeRedis = { status: 'ready', eval: evalSpy };
      const store = new PresetStore(fakeRedis as never);

      const res = await store.update(`prs_${'a'.repeat(32)}`, 'u1', {
        name: 'Updated',
        kind: 'convert',
        sourceFormat: 'png',
        targetFormat: 'webp',
      });
      expect(res).toBeNull();
      expect(evalSpy).toHaveBeenCalledTimes(1);
    });

    it('cleans up empty user job indices atomically via Lua in forgetUserJobs', async () => {
      const evalCalls: unknown[][] = [];
      const fakeRedis = {
        zrange: vi.fn(async () => []),
        smembers: vi.fn(async () => []),
        llen: vi.fn(async () => 0),
        eval: vi.fn(async (...args: unknown[]) => {
          evalCalls.push(args);
          return 1;
        }),
        del: vi.fn(async () => 1),
      };

      const left = await forgetUserJobs(
        fakeRedis as never,
        {
          jobKey: (id) => `q:job:${id}`,
          stateKeys: ['q:waiting', 'q:delayed', 'q:active', 'q:completed', 'q:failed', 'q:cancelled'] as const,
          userJobsKey: (uid) => `q:user_jobs:${uid ?? ''}`,
          dlqKey: 'q:dlq',
        },
        'u1',
        new Set()
      );
      expect(left).toEqual([]);
      expect(evalCalls.length).toBeGreaterThan(0);
      expect(evalCalls.some((args) => args[0] === CLEANUP_EMPTY_USER_JOBS_INDEX_LUA_SCRIPT)).toBe(true);
      expect(fakeRedis.del).not.toHaveBeenCalled();
    });
  });

  describe('MEDIUM-9: Resource creation & secret rotation routes enforce Idempotency-Key', () => {
    it('replays identical responses on repeated Idempotency-Key for presets, signed-urls, sandbox-hashes, key rotation, and webhook secret rotation', async () => {
      const user = await createTestUser('idem-routes');
      const cookie = makeCookie(user);
      const createdKey = await redisKeyStore.generateApiKey(user.id, 'Rotate Me');
      const idem = () => `idem_${crypto.randomUUID()}`;

      // 1. POST /api/v1/presets
      const presetKey = idem();
      const presetBody = { name: 'WebP Preset', kind: 'convert', sourceFormat: 'png', targetFormat: 'webp' };
      const p1 = await createPresetRoute(makeJsonReq('/api/v1/presets', 'POST', presetBody, { Cookie: cookie, 'Idempotency-Key': presetKey }));
      const p2 = await createPresetRoute(makeJsonReq('/api/v1/presets', 'POST', presetBody, { Cookie: cookie, 'Idempotency-Key': presetKey }));
      expect(p1.status).toBe(201);
      expect(p2.status).toBe(201);
      expect(p2.headers.get('idempotent-replayed')).toBe('true');
      expect((await p1.json()).preset.id).toBe((await p2.json()).preset.id);

      // 2. POST /api/v1/signed-urls
      const suKey = idem();
      const suBody = { name: 'Thumb Base' };
      const su1 = await createSignedUrlRoute(makeJsonReq('/api/v1/signed-urls', 'POST', suBody, { Cookie: cookie, 'Idempotency-Key': suKey }));
      const su2 = await createSignedUrlRoute(makeJsonReq('/api/v1/signed-urls', 'POST', suBody, { Cookie: cookie, 'Idempotency-Key': suKey }));
      expect(su1.status).toBe(201);
      expect(su2.status).toBe(201);
      expect(su2.headers.get('idempotent-replayed')).toBe('true');
      expect((await su1.json()).signingSecret).toBe((await su2.json()).signingSecret);

      // 3. POST /api/v1/sandbox/hashes
      const shKey = idem();
      const shBody = { hash: 'a'.repeat(64), label: 'fixture' };
      const sh1 = await registerSandboxHashRoute(makeJsonReq('/api/v1/sandbox/hashes', 'POST', shBody, { Cookie: cookie, 'Idempotency-Key': shKey }));
      const sh2 = await registerSandboxHashRoute(makeJsonReq('/api/v1/sandbox/hashes', 'POST', shBody, { Cookie: cookie, 'Idempotency-Key': shKey }));
      expect(sh1.status).toBe(201);
      expect(sh2.status).toBe(201);
      expect(sh2.headers.get('idempotent-replayed')).toBe('true');

      // 4. POST /api/keys/[id]/rotate — does NOT double-rotate and destroy grace period!
      const rotKey = idem();
      const r1 = await rotateApiKeyRoute(
        makeJsonReq(`/api/keys/${createdKey.key.id}/rotate`, 'POST', { gracePeriodSeconds: 3600 }, { Cookie: cookie, 'Idempotency-Key': rotKey }),
        { params: Promise.resolve({ id: createdKey.key.id }) }
      );
      const r2 = await rotateApiKeyRoute(
        makeJsonReq(`/api/keys/${createdKey.key.id}/rotate`, 'POST', { gracePeriodSeconds: 3600 }, { Cookie: cookie, 'Idempotency-Key': rotKey }),
        { params: Promise.resolve({ id: createdKey.key.id }) }
      );
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r2.headers.get('idempotent-replayed')).toBe('true');
      expect((await r1.json()).secretKey).toBe((await r2.json()).secretKey);

      // 5. POST /api/v1/webhooks/secrets/rotate
      const whKey = idem();
      const whBody = { endpointId: 'ep_idem_test', graceSeconds: 3600 };
      const w1 = await rotateWebhookSecretRoute(
        makeJsonReq('/api/v1/webhooks/secrets/rotate', 'POST', whBody, { Cookie: cookie, 'Idempotency-Key': whKey })
      );
      const w2 = await rotateWebhookSecretRoute(
        makeJsonReq('/api/v1/webhooks/secrets/rotate', 'POST', whBody, { Cookie: cookie, 'Idempotency-Key': whKey })
      );
      expect(w1.status).toBe(200);
      expect(w2.status).toBe(200);
      expect(w2.headers.get('idempotent-replayed')).toBe('true');
      expect((await w1.json()).secret).toBe((await w2.json()).secret);
    });

    it('CredentialsVault.ensureUserIndex uses a random lock token and token-checked Lua release', async () => {
      let capturedToken = '';
      let luaReleaseToken = '';
      const fakeRedis = {
        exists: vi.fn(async () => 0),
        set: vi.fn(async (key: string, value: string) => {
          if (key.includes('index:lock')) capturedToken = value;
          return 'OK';
        }),
        scan: vi.fn(async () => ['0', []]),
        smembers: vi.fn(async () => []),
        eval: vi.fn(async (_script: string, _numKeys: number, _key: string, token: string) => {
          luaReleaseToken = token;
          return 1;
        }),
        del: vi.fn(async () => 1),
      };
      const vault = new CredentialsVault(fakeRedis as never);
      const list = await vault.list('u_lock_test');
      expect(list).toEqual([]);
      expect(capturedToken).not.toBe('');
      expect(capturedToken).not.toBe('1');
      expect(luaReleaseToken).toBe(capturedToken);
      expect(fakeRedis.del).not.toHaveBeenCalled();
    });
  });

  describe('MEDIUM-8 (Google OAuth TOCTOU) & MEDIUM-11 (Sync /api/tools/* Idempotency-Key)', () => {
    it('recovers from duplicate-email createUser race in GET /api/auth/google/callback', async () => {
      const racedEmail = `oauth_race_${crypto.randomUUID()}@idem-c.test`;
      const createdByCompetitor = await redisUserStore.createUser({
        email: racedEmail,
        name: 'Competitor User',
        provider: 'google',
        acceptedTermsVersion: TERMS_VERSION,
      });
      const { state, nonce } = await createOAuthSession({ locale: 'en', acceptedTermsVersion: TERMS_VERSION });
      const idTokenPayload = Buffer.from(
        JSON.stringify({
          iss: 'https://accounts.google.com',
          aud: 'test-client-id',
          sub: 'g_race_1',
          nonce,
          exp: Math.floor(Date.now() / 1000) + 600,
        })
      ).toString('base64url');
      const fakeIdToken = `eyJhbGciOiJSUzI1NiJ9.${idTokenPayload}.sig`;

      vi.stubGlobal('fetch', async (url: unknown) => {
        const href = String(url);
        if (href.includes('oauth2.googleapis.com/token')) {
          return new Response(JSON.stringify({ access_token: 'tok_race', id_token: fakeIdToken }), { status: 200 });
        }
        if (href.includes('googleapis.com/oauth2/v3/userinfo')) {
          return new Response(
            JSON.stringify({
              sub: 'g_race_1',
              email: racedEmail,
              name: 'Competitor User',
              email_verified: true,
            }),
            { status: 200 }
          );
        }
        throw new Error(`unexpected fetch: ${href}`);
      });

      const origFindByEmail = redisUserStore.findByEmail.bind(redisUserStore);
      let findCalls = 0;
      vi.spyOn(redisUserStore, 'findByEmail').mockImplementation(async (email: string) => {
        findCalls += 1;
        if (findCalls === 1 && email === racedEmail) return null;
        return origFindByEmail(email);
      });

      const origClientId = process.env.GOOGLE_CLIENT_ID;
      const origClientSecret = process.env.GOOGLE_CLIENT_SECRET;
      process.env.GOOGLE_CLIENT_ID = 'test-client-id';
      process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
      try {
        const req = new NextRequest(`${ORIGIN}/api/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`, {
          headers: {
            Cookie: `${OAUTH_STATE_COOKIE_NAME}=${state}`,
          },
        });
        const res = await googleCallbackRoute(req);
        expect(res.status).toBe(307);
        const loc = res.headers.get('location') ?? '';
        expect(loc).toContain('/dashboard');
        expect(loc).not.toContain('error=');
        expect(findCalls).toBeGreaterThanOrEqual(2);
        expect(res.headers.get('set-cookie') ?? '').toContain('easyconvert_session=');
        expect(createdByCompetitor.email).toBe(racedEmail);
      } finally {
        if (origClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
        else process.env.GOOGLE_CLIENT_ID = origClientId;
        if (origClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
        else process.env.GOOGLE_CLIENT_SECRET = origClientSecret;
      }
    });

    it('replays sync /api/tools/* responses under Idempotency-Key without double execution or double debit', async () => {
      vi.spyOn(retentionService, 'admitsNewFiles').mockResolvedValue(true);
      const user = await createTestUser('tool-idem');
      const cookie = makeCookie(user);
      const dispatchSpy = vi.spyOn(waitForJob, 'dispatchSyncWebTool').mockResolvedValue({
        kind: 'file',
        buffer: Buffer.from('converted-bytes'),
        filename: 'result.txt',
        mimeType: 'text/plain',
      });

      const handler = toolPost('archive-create');
      const makeToolReq = (idemKey: string) => {
        const form = new FormData();
        form.append('files', new File(['hello'], 'input.txt', { type: 'text/plain' }));
        return new NextRequest(`${ORIGIN}/api/tools/archive-create`, {
          method: 'POST',
          headers: {
            Origin: ORIGIN,
            Cookie: cookie,
            'Idempotency-Key': idemKey,
          },
          body: form,
        });
      };

      const key = `tool-idem-${crypto.randomUUID()}`;
      const r1 = await handler(makeToolReq(key));
      const r2 = await handler(makeToolReq(key));
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r2.headers.get('idempotent-replayed')).toBe('true');
      expect(Buffer.from(await r1.arrayBuffer()).toString()).toBe('converted-bytes');
      expect(Buffer.from(await r2.arrayBuffer()).toString()).toBe('converted-bytes');
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('MEDIUM-10: Frontend fallback, TypeScript SDK, and CLI idempotent retries', () => {
    it('fallback-pipeline sends a consistent Idempotency-Key and retries transient 503', async () => {
      const seenKeys: Array<string | null> = [];
      let calls = 0;
      vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
        calls += 1;
        const headers = new Headers(init?.headers);
        seenKeys.push(headers.get('Idempotency-Key'));
        if (calls === 1) {
          return new Response(JSON.stringify({ detail: 'busy' }), { status: 503, headers: { 'Retry-After': '0' } });
        }
        return new Response(new Blob(['pdf-bytes']), { status: 200, headers: { 'Content-Type': 'application/pdf' } });
      });
      const origCreateObjectURL = URL.createObjectURL;
      URL.createObjectURL = () => 'blob:test-retry';
      try {
        const result = await executeServerlessCloudFallback(new Blob(['hello']), 'pdf');
        expect(calls).toBe(2);
        expect(seenKeys[0]).toBeTruthy();
        expect(seenKeys[0]).toBe(seenKeys[1]);
        expect(result.url).toBe('blob:test-retry');
      } finally {
        URL.createObjectURL = origCreateObjectURL;
      }
    });

    it('TypeScript FileFairyClient auto-generates Idempotency-Key, retries 409/503 with same key, and exposes lastIdempotentReplayed', async () => {
      const seen: Array<{ url: string; key: string | null }> = [];
      let presetCalls = 0;
      const client = new FileFairyClient({
        apiKey: 'ec_live_retry_test_key',
        baseUrl: 'https://api.example.test',
        maxRetries: 2,
        retryBaseDelayMs: 1,
        fetch: async (input, init) => {
          const req = input instanceof Request ? input : new Request(input, init);
          seen.push({ url: req.url, key: req.headers.get('Idempotency-Key') });
          if (req.url.endsWith('/api/v1/presets')) {
            presetCalls += 1;
            if (presetCalls === 1) {
              return new Response(JSON.stringify({ detail: 'in-flight' }), {
                status: 409,
                headers: { 'Content-Type': 'application/problem+json', 'Retry-After': '0' },
              });
            }
            return new Response(JSON.stringify({ success: true, preset: { id: 'pst_1' } }), {
              status: 201,
              headers: { 'Content-Type': 'application/json', 'Idempotent-Replayed': 'true' },
            });
          }
          return new Response(JSON.stringify({ success: true, secret: 'whsec_1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      });

      const preset = await client.createPreset({ name: 'Auto Key' });
      expect(preset).toEqual({ success: true, preset: { id: 'pst_1' } });
      expect(client.lastIdempotentReplayed).toBe(true);
      expect(seen).toHaveLength(2);
      expect(seen[0].key).toBeTruthy();
      expect(seen[0].key).toBe(seen[1].key);

      await client.rotateWebhookSecret({ endpointId: 'ep1', idempotencyKey: 'explicit-wh-key' });
      expect(client.lastIdempotentReplayed).toBe(false);
      expect(seen[2].key).toBe('explicit-wh-key');
    });

    it('CLI forwards --idempotency-key and retries 503 when --max-retries > 0', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-cli-idem-'));
      const payloadFile = path.join(tmpDir, 'preset.json');
      await fs.writeFile(payloadFile, JSON.stringify({ name: 'CLI Preset' }));
      const keys: Array<string | null> = [];
      let attempts = 0;
      let stdout = '';
      let stderr = '';
      try {
        const code = await runCli(
          [
            'presets',
            'create',
            '--file',
            payloadFile,
            '--api-key',
            'ec_live_cli_key',
            '--base-url',
            'https://api.example.test',
            '--idempotency-key',
            'cli-idem-1',
            '--max-retries',
            '2',
          ],
          {
            retryBaseDelayMs: 1,
            stdout: (s: string) => { stdout += s; },
            stderr: (s: string) => { stderr += s; },
            fetch: async (_url: string, init?: RequestInit) => {
              attempts += 1;
              keys.push(new Headers(init?.headers).get('Idempotency-Key'));
              if (attempts === 1) {
                return new Response(JSON.stringify({ detail: 'temporary outage' }), {
                  status: 503,
                  headers: { 'Retry-After': '0' },
                });
              }
              return new Response(JSON.stringify({ success: true, preset: { id: 'pst_cli' } }), { status: 201 });
            },
          }
        );
        expect(code).toBe(0);
        expect(stderr).toBe('');
        expect(attempts).toBe(2);
        expect(keys).toEqual(['cli-idem-1', 'cli-idem-1']);
        expect(JSON.parse(stdout)).toEqual({ success: true, preset: { id: 'pst_cli' } });
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('Review-round hardening regressions', () => {
    it('getTenantPrefix respects getPrefix() overrides and deductQuota uses tenant prefix in Cluster mode', async () => {
      const store = new RedisKeyStore('easyconvert:{keys}:', true);
      const evalCalls: Array<{ key: string }> = [];
      store.setRedisClient({
        eval: vi.fn(async (_script: string, _numKeys: number, key: string) => {
          evalCalls.push({ key });
          return [1, 9];
        }),
      } as never);

      const res = await store.deductQuota('user-cluster-1', 1);
      expect(res.allowed).toBe(true);
      expect(evalCalls[0]?.key).toMatch(/^easyconvert:usage:\{user-cluster-1\}:/);
      expect(evalCalls[0]?.key).not.toContain('{keys}');

      vi.spyOn(store, 'getPrefix').mockReturnValue('custom:{keys}:ns:');
      expect(store.getTenantPrefix()).toBe('custom:ns:');
      store.setRedisClient(null);
    });

    it('eraseAccount wraps Redis lock acquisition failure in AuthStoreUnavailableError (503)', async () => {
      const user = await createTestUser('erase-lock-down');
      const plan = await planAccountErasure(user.id);
      expect(plan).not.toBeNull();
      const brokenRedis = {
        set: vi.fn(async () => {
          throw new Error('ECONNREFUSED');
        }),
      };
      redisUserStore.setRedisClient(brokenRedis as never);
      await expect(eraseAccount(plan!)).rejects.toBeInstanceOf(AuthStoreUnavailableError);
    });

    it('TusEngine.appendChunk aborts an in-flight stream pipeline immediately when lockSignal fires', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-tus-abort-'));
      const prevStore = getTusSessionStore();
      let releaseAbort: (() => void) | null = null;
      const sessions = new Map<string, ReturnType<typeof Object.assign>>();
      const mockStore = {
        saveSession: async (s: Record<string, unknown>) => {
          sessions.set(String(s.id), { ...s });
        },
        getSession: async (id: string) => (sessions.get(id) ? { ...sessions.get(id) } : null),
        deleteSession: async (id: string) => sessions.delete(id),
        withSessionLock: async <T>(_id: string, fn: (sig: AbortSignal) => Promise<T>) => {
          const ac = new AbortController();
          releaseAbort = () => ac.abort(new Error('distributed lock lost mid-stream'));
          return fn(ac.signal);
        },
      };
      setTusSessionStore(mockStore as never);
      const engine = new TusEngine({ tusDir: tmpDir });
      try {
        const created = await engine.createSession({
          uploadLength: 1024,
          metadataHeader: `filename ${Buffer.from('slow.txt').toString('base64')},filetype ${Buffer.from('text/plain').toString('base64')}`,
        });
        let emitted = 0;
        const slowStream = new Readable({
          read() {
            if (emitted === 0) {
              emitted += 1;
              this.push(Buffer.from('hello '));
              setTimeout(() => releaseAbort?.(), 15);
            }
          },
        });
        await expect(engine.appendChunk(created.id, 0, slowStream)).rejects.toThrow('distributed lock lost mid-stream');
      } finally {
        setTusSessionStore(prevStore);
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // skip-ok: mode selection. Runs real Redis Lua execution tests when REDIS_URL is set.
  describe.skipIf(!process.env.REDIS_URL)('Real Redis Lua verification for Batch C scripts', () => {
    let redis: Redis;
    let ns: string;

    beforeEach(async () => {
      ns = `idemc_${crypto.randomBytes(6).toString('hex')}`;
      redis = new Redis(process.env.REDIS_URL as string, { maxRetriesPerRequest: 1 });
      await redis.ping();
    });

    afterEach(async () => {
      const keys = await redis.keys(`*${ns}*`);
      if (keys.length > 0) await redis.del(...keys);
      await redis.quit();
    });

    it('verifies APPLY_LUA with erasingAt null vs number, same-ms ULID/status precedence, and explicit old subindex deletion', async () => {
      const userPrefix = `${ns}:{user}:`;
      const prevClient = redisUserStore.getRedisClient();
      const origPrefix = redisUserStore.getKeyPrefix.bind(redisUserStore);
      redisUserStore.setRedisClient(redis);
      vi.spyOn(redisUserStore, 'getKeyPrefix').mockReturnValue(userPrefix);
      try {
        const userId = `u_${ns}`;
        await redis.set(
          `${userPrefix}${userId}`,
          JSON.stringify({ id: userId, email: `${userId}@test.io`, tier: 'free', erasingAt: null })
        );
        const now = Date.UTC(2026, 11, 1, 12, 0, 0);
        const sub1 = {
          provider: 'paddle',
          providerSubscriptionId: `sub_1_${ns}`,
          providerCustomerId: 'ctm_1',
          status: 'active' as const,
          credits: 1000 as const,
        };
        // erasingAt: null must NOT be treated as erasing.
        expect(
          await subscriptionStore.apply(
            { eventId: 'evt_01bbbbbbbbbbbbbbbbbbbbbbbb', eventAt: now, userId, subscription: sub1 },
            now
          )
        ).toBe('applied');
        // Older ULID at same ms rejected as stale.
        expect(
          await subscriptionStore.apply(
            { eventId: 'evt_01aaaaaaaaaaaaaaaaaaaaaaaa', eventAt: now, userId, subscription: sub1 },
            now
          )
        ).toBe('stale');
        // Replacing subscription removes old subindex via explicit key.
        expect(
          await subscriptionStore.apply(
            {
              eventId: 'evt_01cccccccccccccccccccccccc',
              eventAt: now + 1000,
              userId,
              subscription: { ...sub1, providerSubscriptionId: `sub_2_${ns}` },
            },
            now + 1000
          )
        ).toBe('applied');
        expect(await redis.get(`${userPrefix}billing:subindex:sub_1_${ns}`)).toBeNull();
        expect(await redis.get(`${userPrefix}billing:subindex:sub_2_${ns}`)).toBe(userId);

        // Numeric erasingAt blocks subsequent subscription updates.
        const rawUser = JSON.parse((await redis.get(`${userPrefix}${userId}`))!) as Record<string, unknown>;
        rawUser.erasingAt = now + 2000;
        await redis.set(`${userPrefix}${userId}`, JSON.stringify(rawUser));
        expect(
          await subscriptionStore.apply(
            {
              eventId: 'evt_01dddddddddddddddddddddddd',
              eventAt: now + 3000,
              userId,
              subscription: { ...sub1, providerSubscriptionId: `sub_2_${ns}`, status: 'canceled' },
            },
            now + 3000
          )
        ).toBe('unknown_user');
      } finally {
        vi.spyOn(redisUserStore, 'getKeyPrefix').mockImplementation(origPrefix);
        redisUserStore.setRedisClient(prevClient);
      }
    });

    it('verifies COMPLETE_JOB_LUA_SCRIPT, FAIL_JOB_LUA_SCRIPT, and CLEANUP_EMPTY_USER_JOBS_INDEX_LUA_SCRIPT in real Redis', async () => {
      const qPrefix = `${ns}:{q}`;
      const jobKey = `${qPrefix}:job:j1`;
      const activeKey = `${qPrefix}:active`;
      const completedKey = `${qPrefix}:completed`;
      const failedKey = `${qPrefix}:failed`;
      const hbKey = `${qPrefix}:hb:j1`;
      const receiptKey = `${jobKey}:complete_receipt`;

      // Seed active job for COMPLETE with removeOnComplete=0.
      await redis.hset(jobKey, { state: 'active', attemptToken: 'tok-c1', attemptsMade: '1' });
      await redis.sadd(activeKey, 'j1');
      const c1 = await redis.eval(COMPLETE_JOB_LUA_SCRIPT, 5, jobKey, activeKey, completedKey, hbKey, receiptKey, 'j1', '1000', '"ok"', '1', '1', 'tok-c1', '');
      expect(Number(c1)).toBe(1);
      expect(await redis.exists(jobKey)).toBe(0);
      expect(await redis.get(receiptKey)).toBe('tok-c1');
      // Lost-reply retry succeeds via KEYS[5] receipt even though jobKey was deleted.
      const c2 = await redis.eval(COMPLETE_JOB_LUA_SCRIPT, 5, jobKey, activeKey, completedKey, hbKey, receiptKey, 'j1', '1000', '"ok"', '1', '1', 'tok-c1', '');
      expect(Number(c2)).toBe(1);
      // Wrong token is rejected.
      const cWrong = await redis.eval(COMPLETE_JOB_LUA_SCRIPT, 5, jobKey, activeKey, completedKey, hbKey, receiptKey, 'j1', '1000', '"ok"', '1', '1', 'tok-other', '');
      expect(Number(cWrong)).toBe(0);

      // Seed active job for FAIL (keep job, then idempotent retry by same attempt).
      const jobKey2 = `${qPrefix}:job:j2`;
      const failReceipt = `${jobKey2}:fail_receipt`;
      await redis.hset(jobKey2, { state: 'active', attemptToken: 'tok-f1', attemptsMade: '1' });
      await redis.sadd(activeKey, 'j2');
      const f1 = await redis.eval(FAIL_JOB_LUA_SCRIPT, 5, jobKey2, activeKey, failedKey, `${qPrefix}:hb:j2`, failReceipt, 'j2', '2000', 'boom', '[]', '1', '0', 'tok-f1', '', '', '', '');
      expect(Number(f1)).toBe(1);
      const f2 = await redis.eval(FAIL_JOB_LUA_SCRIPT, 5, jobKey2, activeKey, failedKey, `${qPrefix}:hb:j2`, failReceipt, 'j2', '2000', 'boom', '[]', '1', '0', 'tok-f1', '', '', '', '');
      expect(Number(f2)).toBe(1);
      const fWrong = await redis.eval(FAIL_JOB_LUA_SCRIPT, 5, jobKey2, activeKey, failedKey, `${qPrefix}:hb:j2`, failReceipt, 'j2', '2000', 'boom', '[]', '1', '0', 'tok-f2', '', '', '', '');
      expect(Number(fWrong)).toBe(0);

      // CLEANUP_EMPTY_USER_JOBS_INDEX_LUA_SCRIPT refuses when non-empty, deletes when all empty.
      const idx1 = `${qPrefix}:u:{u1}`;
      const idx2 = `${qPrefix}:u:{u1}:active`;
      await redis.zadd(idx1, 1, 'j1');
      expect(Number(await redis.eval(CLEANUP_EMPTY_USER_JOBS_INDEX_LUA_SCRIPT, 2, idx1, idx2))).toBe(0);
      await redis.zrem(idx1, 'j1');
      expect(await redis.zcard(idx1)).toBe(0);
      await redis.eval(CLEANUP_EMPTY_USER_JOBS_INDEX_LUA_SCRIPT, 2, idx1, idx2);
      expect(await redis.exists(idx1)).toBe(0);
    });

    it('verifies RESERVE_QUOTA_LUA_SCRIPT duplicate guard, zero-window SETNX + EXTEND, and UPDATE/ROTATE_API_KEY_LUA_SCRIPT version CAS in real Redis', async () => {
      const ledger = new RedisReservationLedger(redis, `${ns}:`);
      const owner = `u_q_${ns}`;
      const day = '2026-12-20';
      await ledger.grantPackage(owner, { transactionId: `tx_${ns}`, credits: 10, paid: '100', at: Date.now() });

      // Reserve with limit = 0 (fromWindow == 0 -> SETNX usage '0').
      const r1 = await ledger.reserve({
        owner,
        day,
        dayLeftMs: 3600_000,
        reservationId: `res_${owner}_${day}_1_aaaa`,
        units: 2,
        limit: 0,
        leaseMs: 60_000,
      });
      expect(r1).toEqual({ allowed: true, remaining: 8 });
      // Duplicate reservationId is idempotent.
      const rDup = await ledger.reserve({
        owner,
        day,
        dayLeftMs: 3600_000,
        reservationId: `res_${owner}_${day}_1_aaaa`,
        units: 2,
        limit: 0,
        leaseMs: 60_000,
      });
      expect(rDup).toEqual({ allowed: true, remaining: 8 });
      // Usage key was initialized via SETNX so EXTEND_QUOTA_LUA_SCRIPT succeeds instead of no-reservation.
      expect(await redis.get(`${ns}:usage:{${owner}}:${day}`)).toBe('0');
      const ext = await ledger.extend(`res_${owner}_${day}_1_aaaa`, 'ext-1', 1, 0);
      expect(ext.status).toBe('extended');
      expect(EXTEND_QUOTA_LUA_SCRIPT).toContain("redis.call('EXISTS', usage)");

      // UPDATE_API_KEY_LUA_SCRIPT & ROTATE_API_KEY_LUA_SCRIPT version CAS.
      const keyHashKey = `${ns}:{keys}:apikeys:k1`;
      const hashesKey = `${ns}:{keys}:apikey_hashes`;
      await redis.hset(keyHashKey, { userId: owner, status: 'active', keyHash: 'h1', version: '1', data: '{}' });
      expect(await redis.eval(UPDATE_API_KEY_LUA_SCRIPT, 1, keyHashKey, owner, 'h1', '{"v":2}', '0', '1')).toBe('RETRY');
      expect(await redis.eval(UPDATE_API_KEY_LUA_SCRIPT, 1, keyHashKey, owner, 'h1', '{"v":2}', '1', '2')).toBe('OK');
      expect(await redis.hget(keyHashKey, 'version')).toBe('2');
      expect(await redis.eval(ROTATE_API_KEY_LUA_SCRIPT, 2, keyHashKey, hashesKey, owner, 'h1', 'h2', 'h1', '', '9999', '{"v":3}', 'k1', '1', '2')).toBe('RETRY');
      expect(await redis.eval(ROTATE_API_KEY_LUA_SCRIPT, 2, keyHashKey, hashesKey, owner, 'h1', 'h2', 'h1', '', '9999', '{"v":3}', 'k1', '2', '3')).toBe('OK');
      expect(await redis.hget(keyHashKey, 'version')).toBe('3');
    });

    it('verifies PresetStore.update Lua preserves empty arrays [] and prevents resurrection after delete in real Redis', async () => {
      const store = new PresetStore(redis);
      const userId = `u_p_${ns}`;
      const arrayOptions = { filters: [], nested: { list: [], emptyObj: {} } } as unknown as NonNullable<
        Parameters<PresetStore['create']>[1]['options']
      >;
      const created = await store.create(userId, {
        name: 'Original',
        kind: 'convert',
        targetFormat: 'pdf',
        options: arrayOptions,
      });
      const updated = await store.update(created.id, userId, {
        name: 'Updated',
        kind: 'convert',
        targetFormat: 'pdf',
        options: arrayOptions,
      });
      expect(updated).not.toBeNull();
      expect(updated?.createdAt).toBe(created.createdAt);
      const updatedOpts = updated?.options as Record<string, unknown> | undefined;
      expect(Array.isArray(updatedOpts?.filters)).toBe(true);
      expect(updatedOpts?.filters).toEqual([]);
      expect(Array.isArray((updatedOpts?.nested as Record<string, unknown>)?.list)).toBe(true);
      expect((updatedOpts?.nested as Record<string, unknown>)?.emptyObj).toEqual({});

      await store.delete(created.id, userId);
      const afterDelete = await store.update(created.id, userId, {
        name: 'Zombie',
        kind: 'convert',
        targetFormat: 'pdf',
      });
      expect(afterDelete).toBeNull();
    });
  });
});
