import { afterEach, describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import {
  PartRefusedError,
  forgetUploadParts,
  receivePart,
  type PartStore,
} from '../src/lib/storage/part-admission';

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function createMemoryPartStore(options: {
  kind?: 'local' | 'remote';
  initialParts?: Array<{ partNumber: number; size: number }>;
  failInitialLoad?: boolean;
  onUpload?: (partNumber: number, maxPartBytes: number, currentSessionBytes: number) => Promise<number>;
} = {}): PartStore & {
  kind?: string;
  uploads: Array<{ partNumber: number; maxPartBytes: number; currentSessionBytes: number }>;
  listCalls: number;
} {
  const parts = new Map<number, number>((options.initialParts ?? []).map((p) => [p.partNumber, p.size]));
  let listCalls = 0;
  const uploads: Array<{ partNumber: number; maxPartBytes: number; currentSessionBytes: number }> = [];

  return {
    ...(options.kind ? { kind: options.kind } : {}),
    get listCalls() {
      return listCalls;
    },
    uploads,
    async getUploadedParts() {
      listCalls += 1;
      if (options.failInitialLoad) throw new Error('storage list unavailable');
      return [...parts.entries()].map(([partNumber, size]) => ({ partNumber, size }));
    },
    async uploadPartStream(_uploadId, partNumber, _stream, maxPartBytes, _maxTotalBytes, currentSessionBytes) {
      uploads.push({ partNumber, maxPartBytes, currentSessionBytes });
      const size = options.onUpload
        ? await options.onUpload(partNumber, maxPartBytes, currentSessionBytes)
        : Math.min(maxPartBytes, 100);
      parts.set(partNumber, size);
      return { partNumber, etag: `etag-${partNumber}`, size };
    },
  };
}

describe('part admission policy guards (`src/lib/storage/part-admission.ts`)', () => {
  const createdIds: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const id of createdIds.splice(0)) {
      forgetUploadParts(id);
    }
  });

  function freshUploadId(label: string): string {
    const id = `mp-policy-${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    createdIds.push(id);
    return id;
  }

  it('enforces exact local size boundaries, undeclared remaining budget, and concurrent in-flight 503 locks', async () => {
    const uploadId = freshUploadId('local');
    let releasePart1!: () => void;
    const part1Started = new Promise<void>((resolve) => {
      releasePart1 = resolve;
    });
    let allowPart1Finish!: () => void;
    const part1Hold = new Promise<void>((resolve) => {
      allowPart1Finish = resolve;
    });

    const store = createMemoryPartStore({
      initialParts: [{ partNumber: 1, size: 40 }],
      onUpload: async (partNumber, maxPartBytes) => {
        if (partNumber === 2) {
          releasePart1();
          await part1Hold;
          return 60;
        }
        return maxPartBytes;
      },
    });

    // Part 2 starts (declared 60, exact fit: 40 + 60 === 100 -> allowed).
    const inflightPart2 = receivePart(
      store,
      { uploadId, partNumber: 2, declaredBytes: 60, totalSize: 100, maxPartBytes: 80, redisClient: null },
      streamOf(new Uint8Array(60))
    );
    await part1Started;

    // Duplicate concurrent part 2 is refused with 503.
    await expect(
      receivePart(
        store,
        { uploadId, partNumber: 2, declaredBytes: 60, totalSize: 100, maxPartBytes: 80, redisClient: null },
        streamOf(new Uint8Array(60))
      )
    ).rejects.toMatchObject({ statusCode: 503 });

    // Part 3 with undeclared size while budget is full (100 - 100 === 0 <= 0) -> 413 "already hold or are bringing".
    await expect(
      receivePart(
        store,
        { uploadId, partNumber: 3, declaredBytes: undefined, totalSize: 100, maxPartBytes: 80, redisClient: null },
        streamOf(new Uint8Array(1))
      )
    ).rejects.toThrow(/already hold or are bringing/);

    // Part 3 with declared 1 byte -> projected 101 > 100 -> 413 "would bring the upload to 101 bytes".
    await expect(
      receivePart(
        store,
        { uploadId, partNumber: 3, declaredBytes: 1, totalSize: 100, maxPartBytes: 80, redisClient: null },
        streamOf(new Uint8Array(1))
      )
    ).rejects.toThrow(/would bring the upload to 101 bytes/);

    // Part 1 overwrite with 0 declared bytes -> 413 (<= 0 boundary).
    await expect(
      receivePart(
        store,
        { uploadId, partNumber: 1, declaredBytes: 0, totalSize: 100, maxPartBytes: 80, redisClient: null },
        streamOf(new Uint8Array(0))
      )
    ).rejects.toBeInstanceOf(PartRefusedError);

    allowPart1Finish();
    const res2 = await inflightPart2;
    expect(res2.size).toBe(60);
    // Stored bytes besides part 2 was part 1's 40 bytes.
    expect(store.uploads[0]).toEqual({ partNumber: 2, maxPartBytes: 60, currentSessionBytes: 40 });
  });

  it('evicts failed initial ledger loads and sweeps idle ledgers only past IDLE_LEDGER_MS', async () => {
    const failId = freshUploadId('fail-load');
    const failingStore = createMemoryPartStore({ failInitialLoad: true });
    await expect(
      receivePart(
        failingStore,
        { uploadId: failId, partNumber: 1, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
        streamOf(new Uint8Array(10))
      )
    ).rejects.toThrow(/storage list unavailable/);

    // Retry on same uploadId re-reads storage because the failed ledger was evicted.
    const okStore = createMemoryPartStore();
    await receivePart(
      okStore,
      { uploadId: failId, partNumber: 1, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    expect(okStore.listCalls).toBe(1);

    // Idle sweep evicts ledgers strictly older than 1 hour, and keeps ledgers at/under 1 hour.
    const t0 = Date.now() + 120_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);
    const idA = freshUploadId('sweep-a');
    const idB = freshUploadId('sweep-b');
    const idC = freshUploadId('sweep-c');
    const idD = freshUploadId('sweep-d');
    const storeA = createMemoryPartStore();
    const storeB = createMemoryPartStore();
    const storeC = createMemoryPartStore();
    const storeD = createMemoryPartStore();

    await receivePart(
      storeA,
      { uploadId: idA, partNumber: 1, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    await receivePart(
      storeC,
      { uploadId: idC, partNumber: 1, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    await receivePart(
      storeD,
      { uploadId: idD, partNumber: 1, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    expect(storeA.listCalls).toBe(1);
    expect(storeC.listCalls).toBe(1);
    expect(storeD.listCalls).toBe(1);

    // Exactly 1 hour later (now - usedAt === 3600s, NOT > 3600s): idA, idC, and idD stay cached,
    // and sweep sets nextSweepAt = t0 + 3600s + 60s.
    vi.setSystemTime(t0 + 60 * 60 * 1000);
    await receivePart(
      storeB,
      { uploadId: idB, partNumber: 1, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    await receivePart(
      storeA,
      { uploadId: idA, partNumber: 2, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    expect(storeA.listCalls).toBe(1);

    // 1 ms before nextSweepAt (now < nextSweepAt): sweep is throttled even though idD is past 1 hour.
    vi.setSystemTime(t0 + 60 * 60 * 1000 + 60 * 1000 - 1);
    await receivePart(
      storeB,
      { uploadId: idB, partNumber: 2, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    await receivePart(
      storeD,
      { uploadId: idD, partNumber: 2, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    expect(storeD.listCalls).toBe(1);

    // At exactly nextSweepAt (now === nextSweepAt, NOT < nextSweepAt): sweep must run and evict idle idC.
    vi.setSystemTime(t0 + 60 * 60 * 1000 + 60 * 1000);
    await receivePart(
      storeB,
      { uploadId: idB, partNumber: 3, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    await receivePart(
      storeC,
      { uploadId: idC, partNumber: 2, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    expect(storeC.listCalls).toBe(2);

    // More than 1 hour + sweep interval later: idA is swept and re-listed on next call.
    vi.setSystemTime(t0 + 2 * 60 * 60 * 1000 + 120_000);
    await receivePart(
      storeB,
      { uploadId: idB, partNumber: 4, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    await receivePart(
      storeA,
      { uploadId: idA, partNumber: 3, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    expect(storeA.listCalls).toBe(2);
  });

  it('routes remote storage through distributed Redis Lua admission, settlement, refusal codes, and cleanup', async () => {
    const uploadId = freshUploadId('remote');
    const hsetnx = vi.fn(async () => 1);
    const del = vi.fn(async () => 2);
    const evalCalls: Array<unknown[]> = [];
    const evalFn = vi.fn(async (...args: unknown[]) => {
      evalCalls.push(args);
      if (evalCalls.length === 1) return [1, 50, 20];
      if (evalCalls.length === 2) return 1;
      if (evalCalls.length === 3) return [-503, 0, 0];
      return [-413, 120, 0];
    });

    const fakeRedis = { status: 'ready', hsetnx, eval: evalFn, del } as unknown as Redis;
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(fakeRedis);

    const remoteStore = createMemoryPartStore({
      kind: 'remote',
      initialParts: [{ partNumber: 1, size: 20 }],
    });

    // 1. Remote admit + settle with committed bytes.
    const uploaded = await receivePart(
      remoteStore,
      { uploadId, partNumber: 2, declaredBytes: 50, totalSize: 100, maxPartBytes: 80 },
      streamOf(new Uint8Array(50))
    );
    expect(uploaded.size).toBe(50);
    expect(hsetnx).toHaveBeenCalledTimes(1);
    expect(evalCalls).toHaveLength(2);
    expect(evalCalls[0][4]).toBe('2');
    expect(evalCalls[0][5]).toBe('1'); // declaredBytes !== undefined
    expect(evalCalls[1][6]).toBe('1'); // committedSize !== undefined
    expect(evalCalls[1][7]).toBe('50');

    // 2. Remote -503 reply surfaces as PartRefusedError(503) without re-seeding already-seeded parts.
    await expect(
      receivePart(
        remoteStore,
        { uploadId, partNumber: 3, declaredBytes: undefined, totalSize: 100, maxPartBytes: 80 },
        streamOf(new Uint8Array(10))
      )
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(evalCalls[2][5]).toBe('0'); // declaredBytes === undefined
    expect(hsetnx).toHaveBeenCalledTimes(1);

    // 3. Remote -413 reply surfaces as PartRefusedError(413) with projected byte count.
    await expect(
      receivePart(
        remoteStore,
        { uploadId, partNumber: 4, declaredBytes: 60, totalSize: 100, maxPartBytes: 80 },
        streamOf(new Uint8Array(60))
      )
    ).rejects.toThrow(/120 bytes/);

    // 4. Non-ready Redis client on remote storage fails closed (503) instead of calling eval or falling back locally.
    const notReadyRedis = { status: 'connecting', eval: vi.fn(), del: vi.fn() } as unknown as Redis;
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(notReadyRedis);
    const fallbackUploadId = freshUploadId('not-ready');
    const localFallbackStore = createMemoryPartStore({ kind: 'remote' });
    await expect(
      receivePart(
        localFallbackStore,
        { uploadId: fallbackUploadId, partNumber: 1, declaredBytes: 25, totalSize: 100, maxPartBytes: 80 },
        streamOf(new Uint8Array(25))
      )
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(localFallbackStore.uploads).toHaveLength(0);
    expect((notReadyRedis as unknown as { eval: ReturnType<typeof vi.fn> }).eval).not.toHaveBeenCalled();

    // 5. forgetUploadParts deletes Redis keys only when Redis is ready (or statusless).
    forgetUploadParts(fallbackUploadId);
    expect((notReadyRedis as unknown as { del: ReturnType<typeof vi.fn> }).del).not.toHaveBeenCalled();

    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(fakeRedis);
    forgetUploadParts(uploadId);
    expect(del).toHaveBeenCalledTimes(1);
  });

  it('fails closed with 503 for remote storage when REDIS_URL is configured and Redis is not ready', async () => {
    const uploadId = freshUploadId('remote-fail-closed');
    const notReadyRedis = { status: 'reconnecting', eval: vi.fn(), del: vi.fn() } as unknown as Redis;
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(notReadyRedis);
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:6379');
    try {
      const store = createMemoryPartStore({ kind: 'remote' });
      await expect(
        receivePart(
          store,
          { uploadId, partNumber: 1, declaredBytes: 25, totalSize: 100, maxPartBytes: 80 },
          streamOf(new Uint8Array(25))
        )
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(store.uploads).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('falls back locally on remote storage when Redis client is null unless Redis is configured and enabled', async () => {
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(null);

    try {
      // 1. No Redis configured and not explicitly disabled -> falls back to local admission.
      vi.stubEnv('REDIS_URL', '');
      vi.stubEnv('REDIS_HOST', '');
      vi.stubEnv('REDIS_MODE', '');
      const disabledSpy = vi.spyOn(redisKeyStore, 'isRedisExplicitlyDisabled').mockReturnValue(false);

      const unconfiguredStore = createMemoryPartStore({ kind: 'remote' });
      const resUnconfigured = await receivePart(
        unconfiguredStore,
        { uploadId: freshUploadId('remote-no-redis'), partNumber: 1, declaredBytes: 25, totalSize: 100, maxPartBytes: 80 },
        streamOf(new Uint8Array(25))
      );
      expect(resUnconfigured.size).toBe(25);
      expect(unconfiguredStore.uploads).toHaveLength(1);

      // 2. Redis configured, but explicitly disabled -> falls back to local admission.
      vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:6379');
      disabledSpy.mockReturnValue(true);
      const disabledStore = createMemoryPartStore({ kind: 'remote' });
      const resDisabled = await receivePart(
        disabledStore,
        { uploadId: freshUploadId('remote-disabled-redis'), partNumber: 1, declaredBytes: 25, totalSize: 100, maxPartBytes: 80 },
        streamOf(new Uint8Array(25))
      );
      expect(resDisabled.size).toBe(25);
      expect(disabledStore.uploads).toHaveLength(1);

      // 3. Redis configured and NOT disabled, yet client is null -> fails closed with 503.
      disabledSpy.mockReturnValue(false);
      const failClosedStore = createMemoryPartStore({ kind: 'remote' });
      await expect(
        receivePart(
          failClosedStore,
          { uploadId: freshUploadId('remote-null-client-fail-closed'), partNumber: 1, declaredBytes: 25, totalSize: 100, maxPartBytes: 80 },
          streamOf(new Uint8Array(25))
        )
      ).rejects.toMatchObject({ statusCode: 503 });
      expect(failClosedStore.uploads).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('seeds committed parts via Redis pipeline without overrunning pending bounds and skips seeded or in-flight parts', async () => {
    const uploadId = freshUploadId('remote-pipeline');
    vi.spyOn(redisKeyStore, 'getPrefix').mockReturnValue('ec:{global}:');
    const pipeHsetnx = vi.fn();
    const pipeExpire = vi.fn();
    const pipeline = vi.fn(() => {
      const replies: Array<[Error | null, number]> = [];
      return {
        hsetnx(key: string, field: string, value: string) {
          pipeHsetnx(key, field, value);
          replies.push([null, 1]);
          return this;
        },
        expire(key: string, ttl: number) {
          pipeExpire(key, ttl);
          replies.push([null, 1]);
          return this;
        },
        async exec() {
          return replies;
        },
      };
    });

    const evalFn = vi.fn(async (_script: string, _numKeys: number, _k1: string, _k2: string, _part: string, arg2: string) => {
      // Admit calls pass '0' or '1' as hasDeclared in arg2; settle calls pass a 32-hex token.
      if (arg2 === '0' || arg2 === '1') return [1, 30, 20];
      return 1;
    });

    const fakeRedis = { status: 'ready', pipeline, eval: evalFn, del: vi.fn(async () => 2) } as unknown as Redis;
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(fakeRedis);

    const store = createMemoryPartStore({
      kind: 'remote',
      initialParts: [{ partNumber: 1, size: 20 }],
    });

    // First request seeds part 1 via pipeline using tenant prefix (hash tag stripped from global prefix)
    // and handles results with length pending.length + 1 (trailing expire).
    const part2 = await receivePart(
      store,
      { uploadId, partNumber: 2, declaredBytes: 30, totalSize: 100, maxPartBytes: 80 },
      streamOf(new Uint8Array(30))
    );
    expect(part2.size).toBe(30);
    expect(pipeline).toHaveBeenCalledTimes(1);
    expect(pipeHsetnx).toHaveBeenCalledTimes(1);
    expect(pipeHsetnx).toHaveBeenCalledWith(expect.stringMatching(/^ec:\{mp:[0-9a-f]{32}\}:committed$/), '1', '20');
    expect(pipeExpire).toHaveBeenCalledTimes(1);
    expect(pipeExpire).toHaveBeenCalledWith(expect.stringMatching(/^ec:\{mp:[0-9a-f]{32}\}:committed$/), 86_400);

    // Second request must not re-seed already-seeded part 1 or settled part 2.
    const part3 = await receivePart(
      store,
      { uploadId, partNumber: 3, declaredBytes: 30, totalSize: 100, maxPartBytes: 80 },
      streamOf(new Uint8Array(30))
    );
    expect(part3.size).toBe(30);
    expect(pipeline).toHaveBeenCalledTimes(1);

    // Part that finished uploadPartStream but is still settling (still in onTheWay) must not be seeded concurrently.
    const racingUploadId = freshUploadId('remote-pipeline-inflight');
    let markSettleEntered!: () => void;
    const settleEntered = new Promise<void>((resolve) => {
      markSettleEntered = resolve;
    });
    let releaseSettle!: () => void;
    const settleHold = new Promise<void>((resolve) => {
      releaseSettle = resolve;
    });
    const racingPipeline = vi.fn(() => ({
      hsetnx() {
        return this;
      },
      expire() {
        return this;
      },
      async exec() {
        return [];
      },
    }));
    const racingEval = vi.fn(async (_script: string, _numKeys: number, _k1: string, _k2: string, part: string, arg2: string) => {
      if (arg2 === '0' || arg2 === '1') return [1, 20, 0];
      if (part === '1') {
        markSettleEntered();
        await settleHold;
      }
      return 1;
    });
    const racingRedis = { status: 'ready', pipeline: racingPipeline, eval: racingEval, del: vi.fn(async () => 2) } as unknown as Redis;
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(racingRedis);

    const racingStore = createMemoryPartStore({ kind: 'remote' });
    const p1Promise = receivePart(
      racingStore,
      { uploadId: racingUploadId, partNumber: 1, declaredBytes: 20, totalSize: 100, maxPartBytes: 80 },
      streamOf(new Uint8Array(20))
    );
    await settleEntered;

    let p2Size: number;
    try {
      const p2 = await receivePart(
        racingStore,
        { uploadId: racingUploadId, partNumber: 2, declaredBytes: 20, totalSize: 100, maxPartBytes: 80 },
        streamOf(new Uint8Array(20))
      );
      p2Size = p2.size;
    } finally {
      releaseSettle();
    }
    const p1 = await p1Promise;
    expect(p1.size).toBe(20);
    expect(p2Size).toBe(20);
    expect(racingPipeline).not.toHaveBeenCalled();
  });

  it('retries failed pipeline seed entries and seeds committed parts whose settlement did not confirm ownership', async () => {
    const uploadId = freshUploadId('remote-pipeline-retry');
    const seededAttempts: Array<[string, string]> = [];
    let failFirstPartOnce = true;

    const pipeline = vi.fn(() => {
      const replies: Array<[Error | null, number | null]> = [];
      return {
        hsetnx(_key: string, field: string, value: string) {
          seededAttempts.push([field, value]);
          if (field === '1' && failFirstPartOnce) {
            failFirstPartOnce = false;
            replies.push([new Error('transient pipeline failure'), null]);
          } else {
            replies.push([null, 1]);
          }
          return this;
        },
        expire() {
          replies.push([null, 1]);
          return this;
        },
        async exec() {
          return replies;
        },
      };
    });

    // Settle returns 0 for part 3 (ownership lost / expired lock), so part 3 must be seeded on the next call.
    const evalFn = vi.fn(async (_script: string, _numKeys: number, _k1: string, _k2: string, part: string, arg2: string) => {
      if (arg2 === '0' || arg2 === '1') return [1, 20, 30];
      return part === '3' ? 0 : 1;
    });

    const fakeRedis = { status: 'ready', pipeline, eval: evalFn, del: vi.fn(async () => 2) } as unknown as Redis;
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(fakeRedis);

    const store = createMemoryPartStore({
      kind: 'remote',
      initialParts: [
        { partNumber: 1, size: 10 },
        { partNumber: 2, size: 20 },
      ],
    });

    // Call 1: seeds part 1 (fails) and part 2 (succeeds); uploads part 3 whose settle returns 0.
    await receivePart(
      store,
      { uploadId, partNumber: 3, declaredBytes: 20, totalSize: 100, maxPartBytes: 80 },
      streamOf(new Uint8Array(20))
    );
    expect(seededAttempts).toEqual([
      ['1', '10'],
      ['2', '20'],
    ]);

    // Call 2: retries failed part 1 and seeds unsettled part 3, without re-seeding succeeded part 2.
    await receivePart(
      store,
      { uploadId, partNumber: 4, declaredBytes: 20, totalSize: 100, maxPartBytes: 80 },
      streamOf(new Uint8Array(20))
    );
    expect(seededAttempts).toEqual([
      ['1', '10'],
      ['2', '20'],
      ['1', '10'],
      ['3', '20'],
    ]);

    // Call 3: all parts are now seeded/settled, so pipeline is not called again.
    await receivePart(
      store,
      { uploadId, partNumber: 5, declaredBytes: 20, totalSize: 100, maxPartBytes: 80 },
      streamOf(new Uint8Array(20))
    );
    expect(pipeline).toHaveBeenCalledTimes(2);
  });
});
