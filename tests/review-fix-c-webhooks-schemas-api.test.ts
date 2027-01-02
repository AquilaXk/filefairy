import crypto from 'node:crypto';
import dns from 'node:dns';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DEFAULT_QUEUE_KEY_PREFIX, Queue, Worker } from '@/lib/queue/bullmq-engine';
import { DEFAULT_JOB_RETRY_OPTIONS } from '@/lib/queue/enqueue';
import { WebhookCircuitBreaker } from '@/lib/api-keys/webhook-circuit-breaker';
import {
  ADD_JOB_LUA_SCRIPT,
  COMPLETE_JOB_LUA_SCRIPT,
  FAIL_JOB_LUA_SCRIPT,
  RECOVER_STALLED_JOBS_LUA_SCRIPT,
} from '@/lib/queue/lua-scripts';
import { WebhookDispatcher } from '@/lib/api-keys/webhook-dispatcher';
import {
  drainAllWebhookOutbox,
  startWebhookOutboxRelay,
  stopWebhookOutboxRelay,
  webhookOutboxPendingKey,
  writeRedisWebhookOutboxRecord,
  type WebhookOutboxRecord,
} from '@/lib/api-keys/webhook-outbox';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { resetLocalSweepLocksForTests } from '@/lib/redis/leader-lock';
import { userStore } from '@/lib/auth/user-store';
import { parseToolOptions, WebToolRefusal } from '@/lib/tools/web-tools';
import { MAX_PASSWORD_LENGTH, MAX_REDACT_OVERLAY_TEXT_LENGTH } from '@/lib/api/contracts/pdf-operation-schemas';
import { InputPixelLimitError } from '@/lib/conversions/image-input-limits';
import {
  EngineUnavailableError,
  JobTimeoutError,
  PdfPostprocessError,
  UnsupportedOptionError,
} from '@/lib/types';
import { POST as batchPost } from '@/app/api/convert/batch/route';
import { POST as queueJobsPost } from '@/app/api/queue/jobs/route';
import { POST as captureJobsPost } from '@/app/api/capture/jobs/route';
import { POST as toolJobsPost } from '@/app/api/tools/jobs/route';
import { GET as getOpenApiSpec } from '@/app/api/openapi.json/route';
import { allConversionQueues } from '@/lib/queue/conversion-queue';

async function createPaidCaller() {
  const user = await userStore.createUser({
    emailVerified: true,
    email: `fix_c_${Date.now()}_${crypto.randomBytes(6).toString('hex')}@easyconvert.local`,
    name: 'Review Fix C User',
    tier: 'paid',
  });
  await redisKeyStore.creditPackage(user.id, {
    transactionId: `txn_${user.id}`,
    credits: 200,
    paid: '0',
    at: Date.now(),
  });
  const key = await redisKeyStore.generateApiKey(user.id, 'Fix C Key', {
    scopes: ['convert:write', 'convert:read'],
  });
  return { user, key: key.secretKey };
}

describe('F-08, NEW-02, F-12: Webhook idempotency, distributed circuit breaker, DLQ fallback, and indexed outbox relay', () => {
  const dispatchers: WebhookDispatcher[] = [];
  let savedRedis: ReturnType<typeof redisKeyStore.getRedisClient>;

  beforeEach(() => {
    savedRedis = redisKeyStore.getRedisClient();
    resetLocalSweepLocksForTests();
  });

  afterEach(async () => {
    stopWebhookOutboxRelay();
    resetLocalSweepLocksForTests();
    redisKeyStore.setRedisClient(savedRedis);
    for (const dispatcher of dispatchers.splice(0)) {
      await dispatcher.close();
    }
    vi.restoreAllMocks();
  });

  it('deduplicates concurrent enqueues with the same deliveryId via deterministic jobId and sets attempts=1 (F-08, NEW-02)', async () => {
    const dispatcher = new WebhookDispatcher(undefined, vi.fn(async () => new Response('', { status: 200 })) as never);
    dispatchers.push(dispatcher);
    const queue = new Queue('test-wh-dedup-' + Date.now());
    vi.spyOn(dispatcher, 'getQueue').mockReturnValue(queue as never);
    // Prevent immediate worker auto-run so we inspect the queued job directly
    vi.spyOn(dispatcher, 'getWorker').mockReturnValue({} as never);

    const deliveryId = 'wh_fixed_idempotent_42';
    const first = await dispatcher.enqueueDelivery(
      'https://hooks.example.com/a',
      'job.completed',
      { jobId: 'j1' },
      'whsec_secret_1',
      { deliveryId }
    );
    const second = await dispatcher.enqueueDelivery(
      'https://hooks.example.com/a',
      'job.completed',
      { jobId: 'j1' },
      'whsec_secret_1',
      { deliveryId }
    );

    expect(first.id).toBe(`job_wh_${deliveryId}_a1`);
    expect(second.id).toBe(first.id);
    expect(first.opts.attempts).toBe(1);
    expect((await queue.getJobCounts()).waiting).toBe(1);
    await queue.close();
  });

  it('moves delivery to WebhookDlqStore when enqueueNextRetry throws or worker emits failed (NEW-02)', async () => {
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const owner = await userStore.createUser({
      email: `wh_new02_${Date.now()}@test.local`,
      name: 'WH NEW02',
      tier: 'paid',
    });

    const dispatcher = new WebhookDispatcher(
      undefined,
      vi.fn(async () => new Response('upstream error', { status: 503 })) as never
    );
    dispatchers.push(dispatcher);

    const queue = new Queue('test-wh-retry-err-' + Date.now());
    vi.spyOn(dispatcher, 'getQueue').mockReturnValue(queue as never);
    const origAdd = queue.add.bind(queue);
    let addCalls = 0;
    vi.spyOn(queue, 'add').mockImplementation(async (name, data, opts) => {
      addCalls += 1;
      if (addCalls === 2) {
        throw new Error('redis cluster readonly');
      }
      return origAdd(name, data, opts);
    });

    await dispatcher.enqueueDelivery(
      'https://hooks.example.com/retry-fail',
      'job.completed',
      { jobId: 'j_retry_err' },
      'whsec_retry_err',
      { ownerUserId: owner.id, deliveryId: 'wh_retry_err_1', maxRetries: 4, retrySchedule: [10, 20] }
    );

    await vi.waitFor(async () => {
      const entries = await dispatcher.getDlqEntries(owner.id);
      expect(entries).toHaveLength(1);
      expect(entries[0].originalDeliveryId).toBe('wh_retry_err_1');
      expect(entries[0].errorMessage).toContain('redis cluster readonly');
    });

    // Also verify unhandled worker `failed` event (e.g. stalled job recovery) lands in WebhookDlqStore
    const worker = dispatcher.getWorker();
    const stalledDeliveryId = 'wh_stalled_fallback_1';
    const fakeStalledJob = {
      id: `job_wh_${stalledDeliveryId}_a1`,
      data: {
        deliveryId: stalledDeliveryId,
        targetUrl: 'https://hooks.example.com/stalled',
        event: 'job.failed',
        data: { jobId: 'j_stalled' },
        secret: '',
        options: { ownerUserId: owner.id },
        attemptNumber: 1,
        attempts: [],
        createdAt: Date.now(),
      },
    };
    worker.emit('failed', fakeStalledJob as never, new Error('Job stalled and exceeded max attempts'));

    await vi.waitFor(async () => {
      const entry = await dispatcher.getDlqEntry(`dlq_${stalledDeliveryId}`, owner.id);
      expect(entry).not.toBeNull();
      expect(entry?.errorMessage).toContain('Job stalled');
    });

    await queue.close();
  });

  it('keeps multi-worker circuit breaker state consistent in Redis via atomic Lua without local cache split-brain (F-08)', async () => {
    const kv = new Map<string, string>();
    const evalCalls: string[] = [];

    const mockRedis = {
      status: 'ready',
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, val: string) => {
        kv.set(key, val);
        return 'OK';
      }),
      del: vi.fn(async (key: string) => (kv.delete(key) ? 1 : 0)),
      eval: vi.fn(async (script: string, _numKeys: number, key: string, ...argv: string[]) => {
        evalCalls.push(script);
        const now = Number(argv[0]);
        const threshold = Number(argv[1]);
        const windowMs = Number(argv[2]);
        const baseCooldown = Number(argv[3]);
        const maxCooldown = Number(argv[4]);
        const prev = kv.has(key) ? JSON.parse(kv.get(key)!) : null;
        const inWindow = prev !== null && now - prev.windowStartedAt <= windowMs;
        const isHalfOpenReTrip = prev !== null && prev.tripCount > 0 && prev.openUntil <= now;
        const consecutiveFailures = inWindow ? prev.consecutiveFailures + 1 : 1;
        let tripCount = isHalfOpenReTrip || inWindow ? prev.tripCount : 0;
        let openUntil = inWindow ? prev.openUntil : 0;
        if ((isHalfOpenReTrip || consecutiveFailures >= threshold) && openUntil <= now) {
          tripCount += 1;
          openUntil = now + Math.min(maxCooldown, baseCooldown * 2 ** Math.min(tripCount - 1, 4));
        }
        const next = JSON.stringify({
          consecutiveFailures,
          windowStartedAt: inWindow ? prev.windowStartedAt : now,
          openUntil,
          tripCount,
        });
        kv.set(key, next);
        return next;
      }),
    };
    redisKeyStore.setRedisClient(mockRedis as never);

    const workerA = new WebhookDispatcher();
    const workerB = new WebhookDispatcher();
    dispatchers.push(workerA, workerB);
    const endpoint = 'https://hooks.example.com/shared-cb';
    const now = Date.now();

    const aInternal = workerA as unknown as {
      recordCircuitFailure(ep: string, now?: number): Promise<void>;
      recordCircuitSuccess(ep: string): Promise<void>;
      getCircuitOpenRemainingMs(ep: string, now?: number): Promise<number>;
    };
    const bInternal = workerB as unknown as {
      recordCircuitFailure(ep: string, now?: number): Promise<void>;
      getCircuitOpenRemainingMs(ep: string, now?: number): Promise<number>;
    };

    // Worker B records 2 failures (still closed), then Worker A records 3 more -> reaches threshold 5 and opens circuit
    await bInternal.recordCircuitFailure(endpoint, now);
    await bInternal.recordCircuitFailure(endpoint, now + 10);
    expect(await bInternal.getCircuitOpenRemainingMs(endpoint, now + 20)).toBe(0);

    await aInternal.recordCircuitFailure(endpoint, now + 30);
    await aInternal.recordCircuitFailure(endpoint, now + 40);
    await aInternal.recordCircuitFailure(endpoint, now + 50);

    expect(evalCalls).toHaveLength(5);
    // Worker B MUST immediately observe the open circuit written by Worker A (no stale local cache!)
    expect(await bInternal.getCircuitOpenRemainingMs(endpoint, now + 60)).toBeGreaterThan(0);

    // Worker A succeeds and clears Redis key -> Worker B MUST immediately observe circuit closed!
    await aInternal.recordCircuitSuccess(endpoint);
    expect(await bInternal.getCircuitOpenRemainingMs(endpoint, now + 70)).toBe(0);
  });

  it('indexes outbox keys in pending SETs, avoids SCAN on regular leader ticks, and emits same-slot pending SADD in Lua (F-12)', async () => {
    for (const script of [
      ADD_JOB_LUA_SCRIPT,
      COMPLETE_JOB_LUA_SCRIPT,
      FAIL_JOB_LUA_SCRIPT,
      RECOVER_STALLED_JOBS_LUA_SCRIPT,
    ]) {
      expect(script).toContain(':webhook_outbox:pending');
    }

    const hashes = new Map<string, Map<string, string>>();
    const sets = new Map<string, Set<string>>();
    const kv = new Map<string, string>();
    const scanSpy = vi.fn(async () => ['0', [] as string[]]);

    const mockRedis = {
      status: 'ready',
      hset: vi.fn(async (key: string, field: string, value: string) => {
        if (!hashes.has(key)) hashes.set(key, new Map());
        hashes.get(key)!.set(field, value);
        return 1;
      }),
      hgetall: vi.fn(async (key: string) => Object.fromEntries(hashes.get(key) ?? new Map())),
      hdel: vi.fn(async (key: string, field: string) => {
        const map = hashes.get(key);
        const removed = map?.delete(field) ? 1 : 0;
        if (map && map.size === 0) hashes.delete(key);
        return removed;
      }),
      hlen: vi.fn(async (key: string) => hashes.get(key)?.size ?? 0),
      del: vi.fn(async (key: string) => (hashes.delete(key) ? 1 : 0)),
      sadd: vi.fn(async (key: string, member: string) => {
        if (!sets.has(key)) sets.set(key, new Set());
        sets.get(key)!.add(member);
        return 1;
      }),
      srem: vi.fn(async (key: string, member: string) => (sets.get(key)?.delete(member) ? 1 : 0)),
      smembers: vi.fn(async (key: string) => [...(sets.get(key) ?? new Set())]),
      scan: scanSpy,
      set: vi.fn(async (key: string, val: string, ...args: string[]) => {
        if (args.includes('NX') && kv.has(key)) return null;
        kv.set(key, val);
        return 'OK';
      }),
      eval: vi.fn(async () => 1),
    };
    redisKeyStore.setRedisClient(mockRedis as never);

    const outboxKey = `${DEFAULT_QUEUE_KEY_PREFIX}{easyconvert-jobs}:job:job:colon:1:webhook_outbox`;
    const queuePendingKey = `${DEFAULT_QUEUE_KEY_PREFIX}{easyconvert-jobs}:webhook_outbox:pending`;
    const record: WebhookOutboxRecord = {
      id: 'outbox:job:job_idx_1:job.completed',
      deliveryId: 'wh_idx_delivery_1',
      event: 'job.completed',
      targetUrl: 'https://hooks.example.com/idx',
      payload: { jobId: 'job_idx_1', status: 'completed' },
      sealedSecret: '',
      source: 'job',
      sourceId: 'job_idx_1',
      createdAt: Date.now(),
      attempts: 0,
      nextAttemptAt: 0,
    };

    await writeRedisWebhookOutboxRecord(mockRedis as never, outboxKey, record);
    expect(sets.get(webhookOutboxPendingKey())?.has(outboxKey)).toBe(true);
    await mockRedis.sadd(queuePendingKey, outboxKey);

    await drainAllWebhookOutbox(mockRedis as never, {
      scanFallback: false,
      extraPendingIndexKeys: [queuePendingKey],
    });

    expect(scanSpy).not.toHaveBeenCalled();
    expect(hashes.has(outboxKey)).toBe(false);
    expect(sets.get(webhookOutboxPendingKey())?.has(outboxKey)).toBe(false);
    expect(sets.get(queuePendingKey)?.has(outboxKey)).toBe(false);

    // Start relay: regular initial tick runs under leader lock without calling SCAN
    startWebhookOutboxRelay(() => mockRedis as never, 60_000, {
      extraPendingIndexKeys: () => [queuePendingKey],
    });
    await vi.waitFor(() => {
      expect(mockRedis.set).toHaveBeenCalledWith(
        expect.stringContaining('sweep_lock:webhook-outbox-relay'),
        expect.any(String),
        'PX',
        expect.any(Number),
        'NX'
      );
    });
    expect(scanSpy).not.toHaveBeenCalled();
  });

  it('preserves open circuit state during long cooldowns past the 5m failure window in local fallback (F-08 regression)', async () => {
    redisKeyStore.setRedisClient(null);
    const cb = new WebhookCircuitBreaker();
    const endpoint = 'https://hooks.example.com/long-cooldown';
    const t0 = 1_700_000_000_000;

    for (let i = 0; i < 5; i += 1) {
      await cb.recordFailure(endpoint, t0 + i * 10);
    }
    const tTrip2 = t0 + 60_100;
    await cb.recordFailure(endpoint, tTrip2);
    const tTrip3 = tTrip2 + 120_100;
    await cb.recordFailure(endpoint, tTrip3);
    const tTrip4 = tTrip3 + 240_100;
    await cb.recordFailure(endpoint, tTrip4);
    expect((await cb.readState(endpoint, tTrip4 + 10))?.openUntil).toBe(tTrip4 + 8 * 60_000);

    // Failure arrives 6m after trip 4 (past 5m window, still inside 8m cooldown) -> must stay OPEN
    await cb.recordFailure(endpoint, tTrip4 + 6 * 60_000);
    const afterLate = await cb.readState(endpoint, tTrip4 + 6 * 60_000 + 10);
    expect(afterLate?.tripCount).toBe(4);
    expect(afterLate?.openUntil).toBe(tTrip4 + 8 * 60_000);
    expect(await cb.getOpenRemainingMs(endpoint, tTrip4 + 6 * 60_000 + 10)).toBeGreaterThan(100_000);
  });
});

describe('F-09 & NEW-05 (schema part): Web tool option parsers aligned with SSOT', () => {
  it('supports SSOT rotate.rotations[].rotation alongside legacy angle and enforces non-empty / mutual exclusion', () => {
    const ssot = parseToolOptions(
      'rotate',
      JSON.stringify({ rotate: { rotations: [{ rotation: 90, pages: '1-2' }, { rotation: 270, pages: '3' }] } })
    );
    expect(ssot.rotate?.rotations).toEqual([
      { rotation: 90, pages: '1-2' },
      { rotation: 270, pages: '3' },
    ]);

    const legacy = parseToolOptions('rotate', JSON.stringify({ rotate: { rotations: [{ angle: 180, pages: '2' }] } }));
    expect(legacy.rotate?.rotations).toEqual([{ rotation: 180, pages: '2' }]);

    expect(() => parseToolOptions('rotate', JSON.stringify({ rotate: { rotations: [] } }))).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('rotate', JSON.stringify({ rotate: { rotation: 90, rotations: [{ rotation: 90 }] } }))
    ).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('rotate', JSON.stringify({ rotate: { rotations: [{ rotation: 90, angle: 180 }] } }))
    ).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('rotate', JSON.stringify({ rotate: { rotations: [{ rotation: 45 }] } }))
    ).toThrow(WebToolRefusal);
  });

  it('preserves redact.dpi (150..300) and enforces SSOT overlayText max length (64 chars)', () => {
    const ok = parseToolOptions(
      'redact-pdf',
      JSON.stringify({
        redact: {
          preset: 'pii',
          dpi: 300,
          overlayText: 'X'.repeat(MAX_REDACT_OVERLAY_TEXT_LENGTH),
          color: '#112233',
          caseSensitive: true,
          stripMetadata: false,
        },
      })
    );
    expect(ok.redact?.dpi).toBe(300);
    expect(ok.redact?.overlayText).toHaveLength(64);
    expect(ok.redact?.color).toBe('#112233');

    expect(() => parseToolOptions('redact-pdf', JSON.stringify({ redact: { preset: 'pii', dpi: 72 } }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('redact-pdf', JSON.stringify({ redact: { preset: 'pii', dpi: 301 } }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('redact-pdf', JSON.stringify({ redact: { preset: 'pii', dpi: 200.5 } }))).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('redact-pdf', JSON.stringify({ redact: { preset: 'pii', overlayText: 'X'.repeat(65) } }))
    ).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('redact-pdf', JSON.stringify({ redact: { preset: 'pii', caseSensitive: 'yes' } }))
    ).toThrow(WebToolRefusal);
  });

  it('preserves sign.visible style fields (fontSize, borderColor, backgroundColor) and validates bounds', () => {
    const ok = parseToolOptions(
      'sign-pdf',
      JSON.stringify({
        sign: {
          p12Base64: 'AAAA',
          visible: {
            page: 1,
            x: 10,
            y: 20,
            width: 120,
            height: 40,
            text: 'Approved',
            fontSize: 12,
            borderColor: '#333333',
            backgroundColor: 'rgb(240, 240, 240)',
          },
        },
      })
    );
    expect(ok.sign?.visible).toEqual({
      page: 1,
      x: 10,
      y: 20,
      width: 120,
      height: 40,
      text: 'Approved',
      fontSize: 12,
      borderColor: '#333333',
      backgroundColor: 'rgb(240, 240, 240)',
    });

    expect(() =>
      parseToolOptions('sign-pdf', JSON.stringify({ sign: { p12Base64: 'AAAA', visible: { fontSize: 3 } } }))
    ).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('sign-pdf', JSON.stringify({ sign: { p12Base64: 'AAAA', visible: { borderColor: 'blue' } } }))
    ).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('sign-pdf', JSON.stringify({ sign: { p12Base64: 'AAAA', visible: { width: 0 } } }))
    ).toThrow(WebToolRefusal);
  });

  it('preserves watermark.fontFamily and rejects out-of-range or mistyped watermark fields', () => {
    for (const tool of ['watermark', 'watermark-image', 'watermark-video'] as const) {
      const ok = parseToolOptions(
        tool,
        JSON.stringify({
          watermark: {
            text: 'INTERNAL',
            fontFamily: 'Helvetica-Bold',
            fontSize: 24,
            fontColor: '#ff0000',
            opacity: 0.4,
            rotation: -45,
            position: 'bottom-right',
            layer: 'under',
          },
        })
      );
      expect(ok.watermark?.fontFamily).toBe('Helvetica-Bold');
      expect(ok.watermark?.layer).toBe('under');
      expect(ok.watermark?.position).toBe('bottom-right');
    }

    expect(() => parseToolOptions('watermark', JSON.stringify({ watermark: { fontSize: 5 } }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('watermark', JSON.stringify({ watermark: { fontSize: 201 } }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('watermark', JSON.stringify({ watermark: { fontSize: '24' } }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('watermark', JSON.stringify({ watermark: { opacity: 1.5 } }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('watermark', JSON.stringify({ watermark: { opacity: '0.5' } }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('watermark', JSON.stringify({ watermark: { position: 'diagonal' } }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('watermark', JSON.stringify({ watermark: { layer: 'middle' } }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('watermark', JSON.stringify({ watermark: { fontFamily: '' } }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('watermark', JSON.stringify({ watermark: { fontColor: 123 } }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('watermark', JSON.stringify({ watermark: { fontColor: 'not-a-color' } }))).toThrow(
      UnsupportedOptionError
    );
  });

  it('enforces split.everyNPages >= 1 and protect object/password length/permissions validation (NEW-05 schema)', () => {
    expect(parseToolOptions('split', JSON.stringify({ split: { everyNPages: 1 } })).split?.everyNPages).toBe(1);
    expect(() => parseToolOptions('split', JSON.stringify({ split: { everyNPages: 0 } }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('split', JSON.stringify({ split: { everyNPages: -5 } }))).toThrow(WebToolRefusal);

    const validProtect = parseToolOptions(
      'protect',
      JSON.stringify({
        protect: {
          userPassword: 'u'.repeat(MAX_PASSWORD_LENGTH),
          ownerPassword: 'o'.repeat(MAX_PASSWORD_LENGTH),
          keyLength: 256,
          permissions: { print: 'low', modify: 'annotate', extract: false, annotate: true },
        },
      })
    );
    expect(validProtect.protect?.permissions).toEqual({
      print: 'low',
      modify: 'annotate',
      extract: false,
      annotate: true,
    });

    expect(() => parseToolOptions('protect', JSON.stringify({ protect: 'not-an-object' }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('protect', JSON.stringify({ protect: null }))).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('protect', JSON.stringify({ protect: { userPassword: 'x'.repeat(MAX_PASSWORD_LENGTH + 1) } }))
    ).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('protect', JSON.stringify({ protect: { ownerPassword: 12345 } }))
    ).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('protect', JSON.stringify({ protect: { permissions: 'all' } }))
    ).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('protect', JSON.stringify({ protect: { permissions: { print: 'hd' } } }))
    ).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('protect', JSON.stringify({ protect: { permissions: { extract: 'yes' } } }))
    ).toThrow(WebToolRefusal);
    expect(() =>
      parseToolOptions('protect', JSON.stringify({ protect: { permissions: { extraFlag: true } } }))
    ).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('unlock', JSON.stringify({ unlock: 'bad' }))).toThrow(WebToolRefusal);
    for (const tool of ['split', 'rotate', 'protect', 'unlock', 'merge', 'archive-extract'] as const) {
      expect(() => parseToolOptions(tool, JSON.stringify({ password: 12345 }))).toThrow(WebToolRefusal);
      expect(() =>
        parseToolOptions(tool, JSON.stringify({ password: 'p'.repeat(MAX_PASSWORD_LENGTH + 1) }))
      ).toThrow(WebToolRefusal);
    }
  });
});

describe('F-14: Queue DLQ excludes deterministic 4xx client rejections while preserving 5xx and crashes', () => {
  it.each([
    ['UnsupportedOptionError (400)', new UnsupportedOptionError('bad option')],
    ['InputPixelLimitError (413)', new InputPixelLimitError(100_000_000, 15_000, 15_000)],
    ['PdfPostprocessError (422)', new PdfPostprocessError('invalid pages')],
    ['WebToolRefusal (400)', new WebToolRefusal(400, 'invalid_options', 'invalid option')],
  ])('does not enqueue %s into operational queue DLQ', async (_label, error) => {
    const queue = new Queue<{ n: number }, string>(`dlq-skip-4xx-${Date.now()}-${Math.random()}`);
    const worker = new Worker(
      queue,
      async () => {
        throw error;
      },
      { concurrency: 1 }
    );
    const failed = new Promise<void>((resolve) => worker.once('failed', () => resolve()));
    const job = await queue.add('convert', { n: 1 }, { attempts: 3 });
    await failed;
    await worker.close();

    expect(job.state).toBe('failed');
    expect(job.attemptsMade).toBe(1);
    expect(await queue.getDlqEntries()).toEqual([]);
    await queue.close();
  });

  it.each([
    ['EngineUnavailableError (503)', new EngineUnavailableError('soffice')],
    ['JobTimeoutError (504)', new JobTimeoutError(1000)],
    ['Untyped crash', new Error('unexpected worker crash')],
  ])('still enqueues operational failure %s into queue DLQ', async (_label, error) => {
    const queue = new Queue<{ n: number }, string>(`dlq-keep-5xx-${Date.now()}-${Math.random()}`);
    const worker = new Worker(
      queue,
      async () => {
        throw error;
      },
      { concurrency: 1 }
    );
    const failed = new Promise<void>((resolve) => worker.once('failed', () => resolve()));
    const job = await queue.add('convert', { n: 1 }, { attempts: 1 });
    await failed;
    await worker.close();

    expect(job.state).toBe('failed');
    const dlq = await queue.getDlqEntries();
    expect(dlq).toHaveLength(1);
    expect(dlq[0].jobId).toBe(job.id);
    await queue.close();
  });
});

describe('F-16 & F-17: Batch Problem Details, /api/tools/jobs aliases, OpenAPI sync, and unified retries', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns consistent RFC 9457 application/problem+json across /api/convert/batch 400 errors (F-16)', async () => {
    const caller = await createPaidCaller();
    const cases: Array<{ name: string; build: () => FormData; expectedCode?: string }> = [
      { name: 'no files', build: () => new FormData() },
      {
        name: 'invalid onError',
        build: () => {
          const f = new FormData();
          f.append('files', new Blob(['a,b\n1,2\n'], { type: 'text/csv' }), 'a.csv');
          f.append('onError', 'ignore');
          return f;
        },
      },
      {
        name: 'empty file',
        build: () => {
          const f = new FormData();
          f.append('files', new Blob([], { type: 'text/csv' }), 'empty.csv');
          return f;
        },
      },
      {
        name: 'invalid JSON options',
        build: () => {
          const f = new FormData();
          f.append('files', new Blob(['a,b\n1,2\n'], { type: 'text/csv' }), 'a.csv');
          f.append('options', '{bad-json');
          return f;
        },
      },
      {
        name: 'unsupported pair',
        build: () => {
          const f = new FormData();
          f.append('files', new Blob(['hello'], { type: 'application/octet-stream' }), 'unknown.zzznope');
          return f;
        },
        expectedCode: 'unsupported_pair',
      },
    ];

    for (const tc of cases) {
      const res = await batchPost(
        new NextRequest('http://localhost:3000/api/convert/batch', {
          method: 'POST',
          headers: { Authorization: `Bearer ${caller.key}` },
          body: tc.build(),
        })
      );
      expect(res.status, tc.name).toBe(400);
      expect(res.headers.get('content-type'), tc.name).toContain('application/problem+json');
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.success, tc.name).toBe(false);
      expect(body.status, tc.name).toBe(400);
      expect(typeof body.type, tc.name).toBe('string');
      expect(typeof body.title, tc.name).toBe('string');
      expect(typeof body.detail, tc.name).toBe('string');
      expect(body.error, tc.name).toBe(body.detail);
      expect(body.instance, tc.name).toBe('/api/convert/batch');
      if (tc.expectedCode) {
        expect(body.code, tc.name).toBe(tc.expectedCode);
      }
    }
  });

  it('keeps OpenAPI internal-tools.ts in sync with archive-extract, archive-create, merge, and /api/tools/jobs (F-16)', async () => {
    const spec = (await (await getOpenApiSpec()).json()) as {
      paths: Record<
        string,
        {
          post?: {
            description?: string;
            requestBody?: { content?: Record<string, { schema?: { properties?: Record<string, { description?: string }> } }> };
            responses?: Record<
              string,
              {
                content?: Record<
                  string,
                  {
                    schema?: {
                      properties?: Record<
                        string,
                        { items?: { required?: string[]; properties?: Record<string, unknown> }; enum?: string[] }
                      >;
                    };
                  }
                >;
              }
            >;
          };
        }
      >;
    };

    const extractOp = spec.paths['/api/tools/archive-extract']?.post;
    expect(extractOp?.description).not.toContain('base64');
    const extractOptionsDesc = extractOp?.requestBody?.content?.['multipart/form-data']?.schema?.properties?.options?.description ?? '';
    expect(extractOptionsDesc).toContain('password');
    const extractItemSchema =
      extractOp?.responses?.['200']?.content?.['application/json']?.schema?.properties?.entries?.items;
    expect(extractItemSchema?.required).toEqual(['name', 'size', 'mimeType', 'key', 'url']);
    expect(Object.keys(extractItemSchema?.properties ?? {}).sort()).toEqual(['key', 'mimeType', 'name', 'size', 'url']);

    const mergeOptionsDesc =
      spec.paths['/api/tools/merge']?.post?.requestBody?.content?.['multipart/form-data']?.schema?.properties?.options?.description ?? '';
    expect(mergeOptionsDesc).toContain('password');
    expect(mergeOptionsDesc).not.toContain('confirmEditRights');

    const archiveCreateOp = spec.paths['/api/tools/archive-create']?.post;
    const archiveCreateOptionsDesc =
      archiveCreateOp?.requestBody?.content?.['multipart/form-data']?.schema?.properties?.options?.description ?? '';
    expect(archiveCreateOptionsDesc).toContain('tar.bz2');
    expect(archiveCreateOptionsDesc).toContain('tar.xz');
    expect(archiveCreateOptionsDesc).toContain('tar.zst');
    expect(Object.keys(archiveCreateOp?.responses?.['200']?.content ?? {}).sort()).toEqual([
      'application/gzip',
      'application/x-7z-compressed',
      'application/x-bzip2',
      'application/x-tar',
      'application/x-xz',
      'application/zip',
      'application/zstd',
    ]);

    const toolJob201Props =
      spec.paths['/api/tools/jobs']?.post?.responses?.['201']?.content?.['application/json']?.schema?.properties;
    expect(Object.keys(toolJob201Props ?? {}).sort()).toEqual(['id', 'jobId', 'status', 'statusUrl', 'success']);
    expect(toolJob201Props?.status?.enum).toEqual(['queued']);
  });

  it('exposes consistent DEFAULT_JOB_RETRY_OPTIONS (3 attempts, exponential 1000ms) across queue, capture, and tool jobs (F-16, F-17)', async () => {
    expect(DEFAULT_JOB_RETRY_OPTIONS).toEqual({
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
    });

    const caller = await createPaidCaller();

    // 1. POST /api/queue/jobs
    const qForm = new FormData();
    qForm.append('file', new Blob(['a,b\n1,2\n'], { type: 'text/csv' }), 'sample.csv');
    qForm.append('targetFormat', 'json');
    const qRes = await queueJobsPost(
      new NextRequest('http://localhost:3000/api/queue/jobs', {
        method: 'POST',
        headers: { Authorization: `Bearer ${caller.key}` },
        body: qForm,
      })
    );
    expect(qRes.status).toBe(200);
    const qBody = (await qRes.json()) as { jobId: string };
    let queuedJob = undefined;
    for (const q of allConversionQueues) {
      queuedJob = await q.getJob(qBody.jobId);
      if (queuedJob) break;
    }
    expect(queuedJob?.opts.attempts).toBe(3);
    expect(queuedJob?.opts.backoff).toEqual({ type: 'exponential', delay: 1000 });

    // 2. POST /api/capture/jobs
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const capRes = await captureJobsPost(
      new NextRequest('http://localhost:3000/api/capture/jobs', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${caller.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ url: 'https://example.com', targetFormat: 'pdf' }),
      })
    );
    expect(capRes.status).toBe(201);
    const capBody = (await capRes.json()) as { jobId: string };
    let captureJob = undefined;
    for (const q of allConversionQueues) {
      captureJob = await q.getJob(capBody.jobId);
      if (captureJob) break;
    }
    expect(captureJob?.opts.attempts).toBe(3);
    expect(captureJob?.opts.backoff).toEqual({ type: 'exponential', delay: 1000 });

    // 3. POST /api/tools/jobs response includes backward-compatible id + jobId + statusUrl
    const toolForm = new FormData();
    toolForm.append('tool', 'archive-create');
    toolForm.append('files', new Blob(['hello'], { type: 'text/plain' }), 'hello.txt');
    const toolRes = await toolJobsPost(
      new NextRequest('http://localhost:3000/api/tools/jobs', {
        method: 'POST',
        headers: { Authorization: `Bearer ${caller.key}` },
        body: toolForm,
      })
    );
    expect(toolRes.status).toBe(201);
    const toolBody = (await toolRes.json()) as { id: string; jobId: string; status: string; statusUrl: string };
    expect(toolBody.id).toBeTruthy();
    expect(toolBody.jobId).toBe(toolBody.id);
    expect(toolBody.status).toBe('queued');
    expect(toolBody.statusUrl).toBe(`/api/tools/jobs/${toolBody.id}`);
  });
});
