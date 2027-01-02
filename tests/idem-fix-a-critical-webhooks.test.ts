import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { Queue, Worker, type IQueueEngine } from '@/lib/queue/bullmq-engine';
import {
  attachJobLifecycleListeners,
  flushPendingLifecycleListeners,
} from '@/lib/queue/conversion-queue';
import { finishGraph } from '@/lib/queue/graph/graph-end';
import {
  FORGET_ENDED_GRAPH_LUA_SCRIPT,
  INIT_GRAPH_LUA_SCRIPT,
  NODE_COMPLETED_LUA_SCRIPT,
  NODE_FAILED_LUA_SCRIPT,
  PATCH_GRAPH_WEBHOOK_OUTBOX_LUA_SCRIPT,
} from '@/lib/queue/graph/lua-scripts';
import { RedisGraphScheduler } from '@/lib/queue/graph/redis-scheduler';
import {
  ADD_JOB_LUA_SCRIPT,
  COMPLETE_JOB_LUA_SCRIPT,
  FAIL_JOB_LUA_SCRIPT,
  KEEP_NEWEST_ENDED_LUA_SCRIPT,
  RECOVER_STALLED_JOBS_LUA_SCRIPT,
  REMOVE_AGED_ENDED_LUA_SCRIPT,
  REMOVE_JOB_LUA_SCRIPT,
} from '@/lib/queue/lua-scripts';
import {
  buildGraphWebhookRecord,
  buildJobCreatedWebhookRecord,
  CLAIM_OUTBOX_RECORDS_LUA,
  drainRedisWebhookOutbox,
  graphWebhookDeliveryId,
  graphWebhookOutboxKey,
  purgeMemoryWebhookOutboxForUser,
  readPendingMemoryWebhookOutbox,
  recordMemoryWebhookOutbox,
  REMOVE_OUTBOX_RECORD_LUA,
  UPDATE_OUTBOX_RECORD_IF_PRESENT_LUA,
  WEBHOOK_OUTBOX_CLAIM_LEASE_MS,
  webhookOutboxClaimKey,
  webhookOutboxPendingKey,
  type WebhookOutboxRecord,
} from '@/lib/api-keys/webhook-outbox';
import { webhookDispatcher } from '@/lib/api-keys/webhook-dispatcher';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { createSessionToken } from '@/lib/auth/session';
import { setIdempotencyStore } from '@/lib/api/idempotency';
import { ApiError } from '@/lib/billing/paddle-client';
import { PaddleBillingProvider } from '@/lib/billing/paddle-provider';
import type { BillingConfig } from '@/lib/billing/config';
import { subscriptionStore } from '@/lib/billing/subscription-store';
import type { SubscriptionRecord } from '@/lib/billing/types';
import { sealWebhookSecret } from '@/lib/security/sealed-webhook-secret';
import type { ConversionJobData, ConversionJobResult } from '@/lib/types';

const subscriptionUpdate = vi.hoisted(() => vi.fn());
const subscriptionGet = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/paddle-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/billing/paddle-client')>();
  class FakePaddle extends actual.Paddle {
    constructor(...args: ConstructorParameters<typeof actual.Paddle>) {
      super(...args);
      this.subscriptions = {
        ...this.subscriptions,
        get: subscriptionGet,
        update: subscriptionUpdate,
      } as never;
    }
  }
  return { ...actual, Paddle: FakePaddle };
});

const { POST: checkoutPost } = await import('@/app/api/billing/checkout/route');

const BILLING_ENV = {
  PADDLE_API_KEY: 'pdl_sdbx_idem_fix_a',
  PADDLE_WEBHOOK_SECRET: 'pdl_ntfset_idem_fix_a_secret',
  PADDLE_CLIENT_TOKEN: 'test_client_token_idem_a',
  PADDLE_ENVIRONMENT: 'sandbox',
  PADDLE_PRICE_ID_PACKAGE_500: 'pri_pkg_500',
  PADDLE_PRICE_ID_PACKAGE_1000: 'pri_pkg_1000',
  PADDLE_PRICE_ID_PACKAGE_2500: 'pri_pkg_2500',
  PADDLE_PRICE_ID_PACKAGE_5000: 'pri_pkg_5000',
  PADDLE_PRICE_ID_PACKAGE_10000: 'pri_pkg_10000',
  PADDLE_PRICE_ID_SUBSCRIPTION_1000: 'pri_sub_1000',
  PADDLE_PRICE_ID_SUBSCRIPTION_2500: 'pri_sub_2500',
  PADDLE_PRICE_ID_SUBSCRIPTION_5000: 'pri_sub_5000',
  PADDLE_PRICE_ID_SUBSCRIPTION_10000: 'pri_sub_10000',
};

const BILLING_CONFIG: BillingConfig = {
  apiKey: BILLING_ENV.PADDLE_API_KEY,
  webhookSecret: BILLING_ENV.PADDLE_WEBHOOK_SECRET,
  clientToken: BILLING_ENV.PADDLE_CLIENT_TOKEN,
  environment: 'sandbox',
  packagePriceIds: {
    500: BILLING_ENV.PADDLE_PRICE_ID_PACKAGE_500,
    1000: BILLING_ENV.PADDLE_PRICE_ID_PACKAGE_1000,
    2500: BILLING_ENV.PADDLE_PRICE_ID_PACKAGE_2500,
    5000: BILLING_ENV.PADDLE_PRICE_ID_PACKAGE_5000,
    10000: BILLING_ENV.PADDLE_PRICE_ID_PACKAGE_10000,
  },
  subscriptionPriceIds: {
    1000: BILLING_ENV.PADDLE_PRICE_ID_SUBSCRIPTION_1000,
    2500: BILLING_ENV.PADDLE_PRICE_ID_SUBSCRIPTION_2500,
    5000: BILLING_ENV.PADDLE_PRICE_ID_SUBSCRIPTION_5000,
    10000: BILLING_ENV.PADDLE_PRICE_ID_SUBSCRIPTION_10000,
  },
};

function stubBillingEnv(): void {
  vi.stubEnv('PRICING_ENABLED', 'true');
  for (const [k, v] of Object.entries(BILLING_ENV)) {
    vi.stubEnv(k, v);
  }
}

describe('CRITICAL-1 & HIGH-10: Webhook outbox atomicity, graph deliveryId uniqueness, TTL & cleanup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('produces unique deterministic graph delivery IDs per graph and event (no same-ms collision)', () => {
    const idA = graphWebhookDeliveryId('graph_alpha', 'graph.completed');
    const idB = graphWebhookDeliveryId('graph_beta', 'graph.completed');
    const idAFail = graphWebhookDeliveryId('graph_alpha', 'graph.failed');
    expect(idA).toBe('wh_graph_graph_alpha_graph.completed');
    expect(idA).not.toBe(idB);
    expect(idA).not.toBe(idAFail);

    const recA = buildGraphWebhookRecord({
      graphId: 'graph_alpha',
      event: 'graph.completed',
      targetUrl: 'https://hooks.example.com/a',
      payload: { graphId: 'graph_alpha' },
      secret: 'whsec_test',
    });
    const recB = buildGraphWebhookRecord({
      graphId: 'graph_beta',
      event: 'graph.completed',
      targetUrl: 'https://hooks.example.com/b',
      payload: { graphId: 'graph_beta' },
      secret: 'whsec_test',
    });
    expect(recA?.deliveryId).toBe(idA);
    expect(recB?.deliveryId).toBe(idB);

    const createdA = buildJobCreatedWebhookRecord({
      jobId: 'graph_alpha',
      graphId: 'graph_alpha',
      status: 'running',
      createdAt: 1000,
      webhookUrl: 'https://hooks.example.com/a',
      webhookSecret: 'whsec_test',
    });
    expect(createdA?.deliveryId).toBe('wh_graph_graph_alpha_job.created');
  });

  it('embeds gid in graph Lua deliveryId and sets PEXPIRE on all job and graph webhook outbox Lua scripts', () => {
    const graphDeliveryRe = /deliveryId\s*=\s*'wh_graph_' \.\. gid \.\. '_' \.\. event/;
    expect(graphDeliveryRe.test(NODE_COMPLETED_LUA_SCRIPT)).toBe(true);
    expect(graphDeliveryRe.test(NODE_FAILED_LUA_SCRIPT)).toBe(true);
    expect(NODE_COMPLETED_LUA_SCRIPT.includes("redis.call('PEXPIRE', outboxKey, ttl)")).toBe(true);
    expect(INIT_GRAPH_LUA_SCRIPT.includes("redis.call('PEXPIRE', webhookOutboxKey, ARGV[5])")).toBe(true);

    const ttlMatches = [
      ADD_JOB_LUA_SCRIPT,
      COMPLETE_JOB_LUA_SCRIPT,
      FAIL_JOB_LUA_SCRIPT,
      RECOVER_STALLED_JOBS_LUA_SCRIPT,
    ].map((script) => script.includes("redis.call('PEXPIRE', outboxKey, 604800000)"));
    expect(ttlMatches).toEqual([true, true, true, true]);

    const cleanupMatches = [
      REMOVE_JOB_LUA_SCRIPT,
      KEEP_NEWEST_ENDED_LUA_SCRIPT,
      REMOVE_AGED_ENDED_LUA_SCRIPT,
    ].map(
      (script) =>
        script.includes(':webhook_outbox') &&
        script.includes("':claim'") &&
        script.includes(':webhook_outbox:pending')
    );
    expect(cleanupMatches).toEqual([true, true, true]);

    expect(REMOVE_OUTBOX_RECORD_LUA.includes("redis.call('DEL'")).toBe(false);
    expect(REMOVE_OUTBOX_RECORD_LUA.includes("redis.call('HDEL', KEYS[1], ARGV[1])")).toBe(true);
    expect(UPDATE_OUTBOX_RECORD_IF_PRESENT_LUA.includes("redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0")).toBe(true);
    expect(CLAIM_OUTBOX_RECORDS_LUA.includes("redis.call('HSET', KEYS[2], field")).toBe(true);
  });

  it('uses REMOVE_OUTBOX_RECORD_LUA without calling DEL on outboxKey and prevents concurrent claim double-enqueue', async () => {
    const outboxKey = 'easyconvert:{easyconvert-jobs}:job:job_race_1:webhook_outbox';
    const claimKey = webhookOutboxClaimKey(outboxKey);
    const queuePending = 'easyconvert:{easyconvert-jobs}:webhook_outbox:pending';

    const hashes = new Map<string, Map<string, string>>();
    const sets = new Map<string, Set<string>>();
    const delCalls: string[] = [];

    const recordId1 = 'outbox:job:job_race_1:job.created';
    const recordId2 = 'outbox:job:job_race_1:job.completed';
    const rec1: WebhookOutboxRecord = {
      id: recordId1,
      deliveryId: 'wh_race_1_created',
      event: 'job.created',
      targetUrl: 'https://hooks.example.com/race',
      payload: { jobId: 'job_race_1', status: 'waiting' },
      sealedSecret: sealWebhookSecret('whsec_race_secret', recordId1) as string,
      secretBinding: recordId1,
      source: 'job',
      sourceId: 'job_race_1',
      createdAt: 1000,
      attempts: 0,
      nextAttemptAt: 0,
    };
    const rec2: WebhookOutboxRecord = {
      ...rec1,
      id: recordId2,
      deliveryId: 'wh_race_1_completed',
      event: 'job.completed',
      payload: { jobId: 'job_race_1', status: 'completed' },
      sealedSecret: sealWebhookSecret('whsec_race_secret', recordId2) as string,
      secretBinding: recordId2,
      createdAt: 1001,
    };

    hashes.set(outboxKey, new Map([[recordId1, JSON.stringify(rec1)]]));
    sets.set(queuePending, new Set([outboxKey]));

    const mockRedis = {
      del: vi.fn(async (key: string) => {
        delCalls.push(key);
        return hashes.delete(key) ? 1 : 0;
      }),
      exists: vi.fn(async (key: string) => ((hashes.get(key)?.size ?? 0) > 0 ? 1 : 0)),
      sadd: vi.fn(async (key: string, member: string) => {
        if (!sets.has(key)) sets.set(key, new Set());
        sets.get(key)!.add(member);
        return 1;
      }),
      srem: vi.fn(async (key: string, member: string) => (sets.get(key)?.delete(member) ? 1 : 0)),
      eval: vi.fn(async (script: string, numKeys: number, ...rest: string[]) => {
        const keys = rest.slice(0, numKeys);
        const argv = rest.slice(numKeys);
        if (script === CLAIM_OUTBOX_RECORDS_LUA) {
          const [ok, ck] = keys;
          const nowMs = Number(argv[0]);
          const leaseMs = Number(argv[1]);
          const force = argv[2] === '1';
          const outboxMap = hashes.get(ok);
          if (!outboxMap || outboxMap.size === 0) return [[], 0];
          if (!hashes.has(ck)) hashes.set(ck, new Map());
          const claimMap = hashes.get(ck)!;
          const claimed: string[] = [];
          let total = 0;
          for (const [field, rawVal] of outboxMap.entries()) {
            const parsed = JSON.parse(rawVal) as WebhookOutboxRecord;
            total += 1;
            const claimedUntil = Number(claimMap.get(field) ?? '0');
            if (force || (parsed.nextAttemptAt <= nowMs && claimedUntil <= nowMs)) {
              claimMap.set(field, String(nowMs + leaseMs));
              claimed.push(rawVal);
            }
          }
          return [claimed, total];
        }
        if (script === REMOVE_OUTBOX_RECORD_LUA) {
          const [ok, ck, qPending] = keys;
          const id = argv[0];
          const removed = hashes.get(ok)?.delete(id) ? 1 : 0;
          hashes.get(ck)?.delete(id);
          const remaining = hashes.get(ok)?.size ?? 0;
          if (remaining === 0 && qPending) {
            sets.get(qPending)?.delete(ok);
          }
          return [removed, remaining];
        }
        return [0];
      }),
    };

    let releaseFirstEnqueue!: () => void;
    const firstEnqueueGate = new Promise<void>((resolve) => {
      releaseFirstEnqueue = resolve;
    });
    let enqueueStarted!: () => void;
    const enqueueStartedPromise = new Promise<void>((resolve) => {
      enqueueStarted = resolve;
    });

    const enqueueSpy = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockImplementation(async (_url, event) => {
      if (event === 'job.created') {
        enqueueStarted();
        await firstEnqueueGate;
      }
      return { id: `job_${event}` } as never;
    });

    // Start first drain of outboxKey (claims rec1)
    const firstDrain = drainRedisWebhookOutbox(mockRedis as never, outboxKey, { now: 2000 });
    await enqueueStartedPromise;

    // While first drain is in-flight, a concurrent HSET adds rec2 AND another drainer runs simultaneously
    hashes.get(outboxKey)!.set(recordId2, JSON.stringify(rec2));
    // Simulate a second process calling CLAIM directly at t = 2000 + 1000 (< lease): rec1 MUST NOT be claimed again!
    const secondClaim = (await mockRedis.eval(
      CLAIM_OUTBOX_RECORDS_LUA,
      2,
      outboxKey,
      claimKey,
      String(2000 + Math.floor(WEBHOOK_OUTBOX_CLAIM_LEASE_MS / 2)),
      String(WEBHOOK_OUTBOX_CLAIM_LEASE_MS),
      '0'
    )) as [string[], number];
    expect(secondClaim[0].map((raw) => (JSON.parse(raw) as WebhookOutboxRecord).id)).toEqual([recordId2]);

    // Finish first drain -> removes rec1 via HDEL ONLY (no DEL on outboxKey!), preserving rec2!
    releaseFirstEnqueue();
    await firstDrain;

    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(delCalls).toEqual([]);
    expect(hashes.get(outboxKey)?.has(recordId1)).toBe(false);
    expect(hashes.get(outboxKey)?.has(recordId2)).toBe(true);
    // Queue pending index stays because rec2 is still present!
    expect(sets.get(queuePending)?.has(outboxKey)).toBe(true);
  });

  it('skips re-writing graph end webhook when the relay already drained the Lua marker, and deletes webhookOutbox on deleteGraph/forgetEndedGraph', async () => {
    const evalCalls: Array<{ script: string; keys: string[] }> = [];
    const delCalls: string[][] = [];
    const sremCalls: Array<[string, string]> = [];
    const hgetMock = vi.fn(async (_key: string, field: string) => {
      if (field === 'owner') return 'user_g1';
      return null; // Simulate Lua marker already drained by periodic relay!
    });

    const fakeRedis = {
      hget: hgetMock,
      del: vi.fn(async (...keys: string[]) => {
        delCalls.push(keys);
        return keys.length;
      }),
      srem: vi.fn(async (key: string, member: string) => {
        sremCalls.push([key, member]);
        return 1;
      }),
      zrem: vi.fn(async () => 1),
      eval: vi.fn(async (script: string, numKeys: number, ...rest: string[]) => {
        evalCalls.push({ script, keys: rest.slice(0, numKeys) });
        return 1;
      }),
      script: vi.fn(async () => 'sha'),
      evalsha: vi.fn(async () => {
        throw Object.assign(new Error('NOSCRIPT'), { name: 'ReplyError' });
      }),
    };

    const scheduler = new RedisGraphScheduler({ redisClient: fakeRedis as never, keyPrefix: 'test:' });
    const k = scheduler.graphKeys('g_idem_1');
    expect(k.webhookOutbox).toBe(graphWebhookOutboxKey('test:graph:{g_idem_1}'));

    const enqueueSpy = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'job_1' } as never);
    // Invoke private recordGraphEndWebhook when Lua marker was already drained (hget -> null)
    const internal = scheduler as unknown as {
      recordGraphEndWebhook: (state: unknown, outcome: { status: 'completed' }) => Promise<void>;
    };
    await internal.recordGraphEndWebhook(
      {
        graphId: 'g_idem_1',
        status: 'completed',
        webhookUrl: 'https://hooks.example.com/graph',
        webhookSecret: 'whsec_graph',
        nodes: {},
        graph: { nodes: {} },
      },
      { status: 'completed' }
    );
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(evalCalls.some((c) => c.script === PATCH_GRAPH_WEBHOOK_OUTBOX_LUA_SCRIPT)).toBe(false);

    // forgetEndedGraph sets TTL on all 7 keys including webhookOutbox
    await scheduler.forgetEndedGraph('g_idem_1');
    const forgetCall = evalCalls.find((c) => c.script === FORGET_ENDED_GRAPH_LUA_SCRIPT);
    expect(forgetCall?.keys).toHaveLength(7);
    expect(forgetCall?.keys).toContain(k.webhookOutbox);

    // deleteGraph deletes webhookOutbox + claim key and removes from pending index
    await scheduler.deleteGraph('g_idem_1');
    expect(delCalls[0]).toContain(k.webhookOutbox);
    expect(delCalls[0]).toContain(webhookOutboxClaimKey(k.webhookOutbox));
    expect(sremCalls).toContainEqual([webhookOutboxPendingKey(), k.webhookOutbox]);
  });

  it('purges only the erased user records from memory webhook outbox', () => {
    recordMemoryWebhookOutbox({
      id: 'outbox:job:erase_u1:job.completed',
      deliveryId: 'wh_erase_u1',
      event: 'job.completed',
      targetUrl: 'https://hooks.example.com/u1',
      payload: { jobId: 'erase_u1' },
      sealedSecret: '',
      ownerUserId: 'user_to_erase',
      source: 'job',
      sourceId: 'erase_u1',
      createdAt: 1,
      attempts: 0,
      nextAttemptAt: Date.now() + 60_000,
    });
    recordMemoryWebhookOutbox({
      id: 'outbox:job:keep_u2:job.completed',
      deliveryId: 'wh_keep_u2',
      event: 'job.completed',
      targetUrl: 'https://hooks.example.com/u2',
      payload: { jobId: 'keep_u2' },
      sealedSecret: '',
      ownerUserId: 'user_to_keep',
      source: 'job',
      sourceId: 'keep_u2',
      createdAt: 2,
      attempts: 0,
      nextAttemptAt: Date.now() + 60_000,
    });

    expect(purgeMemoryWebhookOutboxForUser('user_to_erase')).toBe(1);
    expect(readPendingMemoryWebhookOutbox().map((r) => r.id)).toEqual(['outbox:job:keep_u2:job.completed']);
    purgeMemoryWebhookOutboxForUser('user_to_keep');
  });

  it('never calls DEL in non-Lua ops.remove fallback and preserves re-indexed keys on concurrent writes when empty', async () => {
    const outboxKey = 'easyconvert:{easyconvert-jobs}:job:job_fallback_1:webhook_outbox';
    const queuePending = 'easyconvert:{easyconvert-jobs}:webhook_outbox:pending';
    const globalPending = webhookOutboxPendingKey();
    const recordId = 'outbox:job:job_fallback_1:job.completed';
    const rec: WebhookOutboxRecord = {
      id: recordId,
      deliveryId: 'wh_fallback_1',
      event: 'job.completed',
      targetUrl: 'https://hooks.example.com/fallback',
      payload: { jobId: 'job_fallback_1' },
      sealedSecret: sealWebhookSecret('whsec_fallback_secret', recordId) as string,
      secretBinding: recordId,
      source: 'job',
      sourceId: 'job_fallback_1',
      createdAt: 1000,
      attempts: 0,
      nextAttemptAt: 0,
    };

    const hash = new Map<string, string>([[recordId, JSON.stringify(rec)]]);
    const sets = new Map<string, Set<string>>([
      [globalPending, new Set([outboxKey])],
      [queuePending, new Set([outboxKey])],
    ]);
    const delCalls: string[] = [];

    const nonLuaRedis = {
      hgetall: vi.fn(async () => Object.fromEntries(hash.entries())),
      hdel: vi.fn(async (key: string, field: string) => {
        if (key === outboxKey) return hash.delete(field) ? 1 : 0;
        return 0;
      }),
      hlen: vi.fn(async () => hash.size),
      del: vi.fn(async (key: string) => {
        delCalls.push(key);
        hash.clear();
        return 1;
      }),
      srem: vi.fn(async (key: string, member: string) => (sets.get(key)?.delete(member) ? 1 : 0)),
      sadd: vi.fn(async (key: string, member: string) => {
        if (!sets.has(key)) sets.set(key, new Set());
        sets.get(key)!.add(member);
        return 1;
      }),
      exists: vi.fn(async (key: string) => (key === outboxKey && hash.size > 0 ? 1 : 0)),
    };

    vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'job_ok' } as never);
    await drainRedisWebhookOutbox(nonLuaRedis as never, outboxKey, { now: 2000 });
    expect(delCalls).toEqual([]);
    expect(sets.get(globalPending)?.has(outboxKey)).toBe(false);
    expect(sets.get(queuePending)?.has(outboxKey)).toBe(false);

    // Concurrent HSET arrives while totalValid === 0 cleanup runs: EXISTS == 1 re-adds to globalPending
    sets.get(globalPending)!.add(outboxKey);
    nonLuaRedis.hgetall.mockResolvedValueOnce({});
    nonLuaRedis.exists.mockResolvedValueOnce(1);
    await drainRedisWebhookOutbox(nonLuaRedis as never, outboxKey, { now: 2001 });
    expect(sets.get(globalPending)?.has(outboxKey)).toBe(true);
  });
});

describe('CRITICAL-2: Worker graceful close awaits completion commits & quota settlement listeners', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('awaits in-flight _onJobCompleted and async commitQuota listener before Worker.close() removes listeners', async () => {
    const queue = new Queue<ConversionJobData, ConversionJobResult>(`crit2-close-${Date.now()}`);
    let commitCompleted = false;
    let processorReturned!: () => void;
    const processorReturnedPromise = new Promise<void>((resolve) => {
      processorReturned = resolve;
    });

    const engine: IQueueEngine<ConversionJobData, ConversionJobResult> = queue;
    const origComplete = engine._onJobCompleted?.bind(engine);
    engine._onJobCompleted = async (job, result) => {
      // Simulate slow Redis Lua commit after processor returns
      await new Promise((resolve) => setTimeout(resolve, 40));
      return origComplete ? origComplete(job, result) : true;
    };

    const commitSpy = vi.spyOn(redisKeyStore, 'commitQuota').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      commitCompleted = true;
      return true;
    });

    const worker = new Worker<ConversionJobData, ConversionJobResult>(
      queue,
      async (job) => {
        const res: ConversionJobResult = {
          jobId: job.id,
          status: 'completed',
          resultKey: `results/${job.id}/out.pdf`,
          downloadUrl: `/api/storage/file/results/${job.id}/out.pdf`,
          filename: 'out.pdf',
          mimeType: 'application/pdf',
          size: 10,
          durationMs: 25,
        };
        queueMicrotask(() => processorReturned());
        return res;
      },
      { concurrency: 1 }
    );
    attachJobLifecycleListeners(worker);

    await queue.add(
      'convert',
      {
        jobId: '',
        originalFilename: 'doc.txt',
        sourceFormat: 'txt',
        targetFormat: 'pdf',
        fileSize: 10,
        options: {},
        userId: 'user_crit2',
        reservationId: 'res_crit2_recycle',
      },
      { attempts: 1 }
    );

    // Wait only until the processor returns (simulating recycle/SIGTERM right when activeJobs drops to 0!)
    await processorReturnedPromise;
    await worker.close({ awaitActive: true, timeoutMs: 5_000 });
    await flushPendingLifecycleListeners();

    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(commitSpy).toHaveBeenCalledWith('res_crit2_recycle', expect.any(Object));
    expect(commitCompleted).toBe(true);
    await queue.close();
  });

  it('closes webhookDispatcher queueWorker before ssrfAgent so in-flight deliveries are not aborted before settlement', async () => {
    const order: string[] = [];
    const dispatcher = webhookDispatcher as unknown as {
      queueWorker: { close: (opts?: unknown) => Promise<void> } | null;
      ssrfAgent: { close: () => Promise<void> };
      queueEngine: { close: () => Promise<void> } | null;
    };
    const origWorker = dispatcher.queueWorker;
    const origEngine = dispatcher.queueEngine;
    const origAgent = dispatcher.ssrfAgent;
    try {
      dispatcher.queueWorker = {
        close: vi.fn(async (opts?: unknown) => {
          expect(opts).toMatchObject({ awaitActive: true });
          order.push('worker');
        }),
      };
      dispatcher.ssrfAgent = {
        close: vi.fn(async () => {
          order.push('agent');
        }),
      };
      dispatcher.queueEngine = {
        close: vi.fn(async () => {
          order.push('engine');
        }),
      };
      await webhookDispatcher.close();
      expect(order).toEqual(['worker', 'agent', 'engine']);
    } finally {
      dispatcher.queueWorker = origWorker;
      dispatcher.ssrfAgent = origAgent;
      dispatcher.queueEngine = origEngine;
    }
  });

  it('retries transient commitQuota and graph settleQuota errors without double-charging on false', async () => {
    const queue = new Queue<ConversionJobData, ConversionJobResult>(`crit2-retry-${Date.now()}`);
    let attempts = 0;
    const commitSpy = vi.spyOn(redisKeyStore, 'commitQuota').mockImplementation(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('ECONNRESET transient');
      return true;
    });

    const worker = new Worker<ConversionJobData, ConversionJobResult>(
      queue,
      async (job) => ({
        jobId: job.id,
        status: 'completed',
        resultKey: `results/${job.id}/out.pdf`,
        downloadUrl: `/api/storage/file/results/${job.id}/out.pdf`,
        filename: 'out.pdf',
        mimeType: 'application/pdf',
        size: 10,
        durationMs: 10,
      }),
      { concurrency: 1 }
    );
    attachJobLifecycleListeners(worker);

    await queue.add(
      'convert',
      {
        jobId: '',
        originalFilename: 'retry.txt',
        sourceFormat: 'txt',
        targetFormat: 'pdf',
        fileSize: 10,
        options: {},
        userId: 'user_crit2_retry',
        reservationId: 'res_crit2_retry',
      },
      { attempts: 1 }
    );

    await vi.waitFor(() => expect(attempts).toBe(3), { timeout: 3000 });
    await worker.close({ awaitActive: true, timeoutMs: 3000 });
    await queue.close();
    expect(commitSpy).toHaveBeenCalledTimes(3);

    // Graph settleQuota transient retry
    let graphAttempts = 0;
    const settleSpy = vi.spyOn(redisKeyStore, 'settleQuota').mockImplementation(async () => {
      graphAttempts += 1;
      if (graphAttempts === 1) throw new Error('Redis blip');
      return { success: true, difference: 0 };
    });
    await finishGraph(
      {
        graphId: 'g_retry_settle',
        reservationId: 'res_graph_retry',
        inputKeys: [],
        readState: async () => undefined,
        forget: async () => undefined,
      },
      { outcome: { status: 'completed' }, reservation: { kind: 'settle', units: 2 } }
    );
    expect(settleSpy).toHaveBeenCalledTimes(2);
  });
});

describe('CRITICAL-3: Billing checkout idempotency, distributed lock, remote state check & immediate local apply', () => {
  const createdUsers: string[] = [];

  beforeEach(() => {
    stubBillingEnv();
    redisUserStore.resetStore();
    subscriptionStore.resetStore();
    redisKeyStore.resetStore();
    setIdempotencyStore(null);
    subscriptionGet.mockReset();
    subscriptionUpdate.mockReset();
  });

  afterEach(async () => {
    for (const userId of createdUsers.splice(0)) {
      await subscriptionStore.forgetUser(userId);
      await redisKeyStore.forgetUsage(userId);
      await redisUserStore.deleteUser(userId);
    }
    setIdempotencyStore(null);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function createSubscribedUser(credits: 1000 | 2500 = 1000) {
    const user = await redisUserStore.createUser({
      email: `crit3_${crypto.randomUUID()}@checkout.test`,
      name: 'Crit3 User',
    });
    createdUsers.push(user.id);
    const sanitized = redisUserStore.sanitizeUser(user);
    const cookie = `easyconvert_session=${createSessionToken(sanitized)}`;
    const subId = `sub_${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    await subscriptionStore.apply({
      eventId: `evt_seed_${subId}`,
      eventAt: now,
      userId: user.id,
      subscription: {
        provider: 'paddle',
        providerSubscriptionId: subId,
        providerCustomerId: 'ctm_crit3',
        status: 'active',
        credits,
        currentPeriodEnd: now + 20 * 86_400_000,
      },
    });
    return { user: sanitized, cookie, subId, now };
  }

  function checkoutReq(cookie: string, body: unknown, idempotencyKey?: string) {
    return new NextRequest('http://localhost:3000/api/billing/checkout', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:3000',
        'Content-Type': 'application/json',
        Cookie: cookie,
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  it('replays POST /api/billing/checkout with same Idempotency-Key, rejects body mismatch with 422, and immediately applies local subscription state', async () => {
    const { user, cookie, subId, now } = await createSubscribedUser(1000);
    subscriptionGet.mockResolvedValue({
      id: subId,
      status: 'active',
      customerId: 'ctm_crit3',
      customData: null,
      updatedAt: new Date(now).toISOString(),
      items: [{ price: { id: BILLING_ENV.PADDLE_PRICE_ID_SUBSCRIPTION_1000 } }],
      currentBillingPeriod: { endsAt: new Date(now + 20 * 86_400_000).toISOString() },
      scheduledChange: null,
    });
    subscriptionUpdate.mockResolvedValue({
      id: subId,
      status: 'active',
      customerId: 'ctm_crit3',
      customData: null,
      updatedAt: new Date(now + 1000).toISOString(),
      items: [{ price: { id: BILLING_ENV.PADDLE_PRICE_ID_SUBSCRIPTION_2500 } }],
      currentBillingPeriod: { endsAt: new Date(now + 30 * 86_400_000).toISOString() },
      scheduledChange: null,
    });

    const idemKey = `idem_checkout_${crypto.randomUUID()}`;
    const first = await checkoutPost(checkoutReq(cookie, { kind: 'subscription', credits: 2500 }, idemKey));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ success: true, changed: true });
    expect(subscriptionUpdate).toHaveBeenCalledTimes(1);

    // Local subscription store is ALREADY updated before any async webhook arrives!
    const stored = await subscriptionStore.findByUser(user.id);
    expect(stored?.credits).toBe(2500);

    // Replay with the same Idempotency-Key -> cached 200 without touching Paddle
    const replay = await checkoutPost(checkoutReq(cookie, { kind: 'subscription', credits: 2500 }, idemKey));
    expect(replay.status).toBe(200);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(subscriptionUpdate).toHaveBeenCalledTimes(1);

    // Reusing the same Idempotency-Key with a different product -> 422
    const mismatch = await checkoutPost(checkoutReq(cookie, { kind: 'subscription', credits: 5000 }, idemKey));
    expect(mismatch.status).toBe(422);

    // A fresh request for 2500 (different key) immediately sees local credits === 2500 -> 409 already_subscribed
    const dupSwitch = await checkoutPost(checkoutReq(cookie, { kind: 'subscription', credits: 2500 }, `idem_other_${crypto.randomUUID()}`));
    expect(dupSwitch.status).toBe(409);
    expect((await dupSwitch.json()).code).toBe('already_subscribed');
    expect(subscriptionUpdate).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent checkout requests per user with 409 Retry-After even across different keys', async () => {
    const { cookie, subId, now } = await createSubscribedUser(1000);
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    let updateEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      updateEntered = resolve;
    });

    subscriptionGet.mockResolvedValue({
      id: subId,
      status: 'active',
      customerId: 'ctm_crit3',
      customData: null,
      updatedAt: new Date(now).toISOString(),
      items: [{ price: { id: BILLING_ENV.PADDLE_PRICE_ID_SUBSCRIPTION_1000 } }],
      currentBillingPeriod: { endsAt: new Date(now + 20 * 86_400_000).toISOString() },
      scheduledChange: null,
    });
    subscriptionUpdate.mockImplementation(async () => {
      updateEntered();
      await updateGate;
      return {
        id: subId,
        status: 'active',
        customerId: 'ctm_crit3',
        customData: null,
        updatedAt: new Date(now + 1000).toISOString(),
        items: [{ price: { id: BILLING_ENV.PADDLE_PRICE_ID_SUBSCRIPTION_2500 } }],
        currentBillingPeriod: { endsAt: new Date(now + 30 * 86_400_000).toISOString() },
        scheduledChange: null,
      };
    });

    const firstPromise = checkoutPost(checkoutReq(cookie, { kind: 'subscription', credits: 2500 }, `idem_a_${crypto.randomUUID()}`));
    await enteredPromise;

    // Concurrent second request (different key & different plan) MUST be rejected by per-user checkout lock
    const second = await checkoutPost(checkoutReq(cookie, { kind: 'subscription', credits: 5000 }, `idem_b_${crypto.randomUUID()}`));
    expect(second.status).toBe(409);
    expect(second.headers.get('retry-after')).toBe('2');

    releaseUpdate();
    const first = await firstPromise;
    expect(first.status).toBe(200);
    expect(subscriptionUpdate).toHaveBeenCalledTimes(1);
  });

  it('reconciles via GET /subscriptions/{id} before PATCH and after ambiguous transport failures without duplicate PATCH', async () => {
    const baseSub: SubscriptionRecord = {
      userId: 'u_paddle_state',
      provider: 'paddle',
      providerSubscriptionId: 'sub_state_1',
      providerCustomerId: 'ctm_1',
      status: 'active',
      credits: 1000,
      eventAt: 1_700_000_000_000,
    };

    // Case 1: Remote subscription ALREADY moved to 2500 -> skip PATCH completely!
    const get1 = vi.fn().mockResolvedValue({
      id: 'sub_state_1',
      status: 'active',
      customerId: 'ctm_1',
      customData: null,
      updatedAt: '2026-11-12T12:05:00Z',
      items: [{ price: { id: BILLING_ENV.PADDLE_PRICE_ID_SUBSCRIPTION_2500 } }],
      currentBillingPeriod: { endsAt: '2026-12-12T12:05:00Z' },
      scheduledChange: null,
    });
    const update1 = vi.fn();
    const provider1 = new PaddleBillingProvider(BILLING_CONFIG, { subscriptions: { get: get1, update: update1 } } as never);
    const res1 = await provider1.changeSubscription(baseSub, 2500);
    expect(update1).not.toHaveBeenCalled();
    expect(res1.subscription.credits).toBe(2500);

    // Case 2: PATCH throws network timeout after Paddle actually applied 5000 -> recovery GET reconciles!
    const get2 = vi
      .fn()
      .mockResolvedValueOnce({
        id: 'sub_state_1',
        status: 'active',
        customerId: 'ctm_1',
        customData: null,
        updatedAt: '2026-11-12T12:00:00Z',
        items: [{ price: { id: BILLING_ENV.PADDLE_PRICE_ID_SUBSCRIPTION_1000 } }],
        currentBillingPeriod: { endsAt: '2026-12-12T12:00:00Z' },
        scheduledChange: null,
      })
      .mockResolvedValueOnce({
        id: 'sub_state_1',
        status: 'active',
        customerId: 'ctm_1',
        customData: null,
        updatedAt: '2026-11-12T12:06:00Z',
        items: [{ price: { id: BILLING_ENV.PADDLE_PRICE_ID_SUBSCRIPTION_5000 } }],
        currentBillingPeriod: { endsAt: '2026-12-12T12:06:00Z' },
        scheduledChange: null,
      });
    const update2 = vi.fn().mockRejectedValueOnce(new Error('socket hang up'));
    const provider2 = new PaddleBillingProvider(BILLING_CONFIG, { subscriptions: { get: get2, update: update2 } } as never);
    const res2 = await provider2.changeSubscription(baseSub, 5000);
    expect(update2).toHaveBeenCalledTimes(1);
    expect(get2).toHaveBeenCalledTimes(2);
    expect(res2.subscription.credits).toBe(5000);

    // Case 3: Deterministic 4xx ApiError rethrows immediately without recovery GET
    const get3 = vi.fn().mockResolvedValue({
      id: 'sub_state_1',
      status: 'active',
      customerId: 'ctm_1',
      customData: null,
      updatedAt: '2026-11-12T12:00:00Z',
      items: [{ price: { id: BILLING_ENV.PADDLE_PRICE_ID_SUBSCRIPTION_1000 } }],
      currentBillingPeriod: null,
      scheduledChange: null,
    });
    const update3 = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ type: 'request_error', code: 'subscription_locked_pending_changes', detail: 'Pending changes' }));
    const provider3 = new PaddleBillingProvider(BILLING_CONFIG, { subscriptions: { get: get3, update: update3 } } as never);
    await expect(provider3.changeSubscription(baseSub, 5000)).rejects.toThrow('Pending changes');
    expect(get3).toHaveBeenCalledTimes(1);
  });

  it('renews checkout lock only for the holding token and rejects expired or mismatched tokens', async () => {
    const token = await subscriptionStore.acquireLock('checkout:u_renew', 1_000, 10_000);
    expect(token).toBeTruthy();
    expect(await subscriptionStore.renewLock('checkout:u_renew', 'wrong-token', 5_000, 10_500)).toBe(false);
    expect(await subscriptionStore.renewLock('checkout:u_renew', token!, 5_000, 10_500)).toBe(true);
    // Still locked at t = 14_000 (past original 11_000 expiry, inside renewed 15_500 expiry)
    expect(await subscriptionStore.acquireLock('checkout:u_renew', 1_000, 14_000)).toBeNull();
    // Expired at t = 16_000 -> renew returns false and a new caller can acquire
    expect(await subscriptionStore.renewLock('checkout:u_renew', token!, 5_000, 16_000)).toBe(false);
    const nextToken = await subscriptionStore.acquireLock('checkout:u_renew', 1_000, 16_000);
    expect(nextToken).toBeTruthy();
    await subscriptionStore.releaseLock('checkout:u_renew', nextToken!);
  });
});
