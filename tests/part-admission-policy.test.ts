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
    const storeA = createMemoryPartStore();
    const storeB = createMemoryPartStore();

    await receivePart(
      storeA,
      { uploadId: idA, partNumber: 1, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
      streamOf(new Uint8Array(10))
    );
    expect(storeA.listCalls).toBe(1);

    // Exactly 1 hour later (now - usedAt === 3600s, NOT > 3600s): idA stays cached.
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

    // More than 1 hour + sweep interval later: idA is swept and re-listed on next call.
    vi.setSystemTime(t0 + 2 * 60 * 60 * 1000 + 120_000);
    await receivePart(
      storeB,
      { uploadId: idB, partNumber: 2, declaredBytes: 10, totalSize: 100, maxPartBytes: 50, redisClient: null },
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

    // 2. Remote -503 reply surfaces as PartRefusedError(503).
    await expect(
      receivePart(
        remoteStore,
        { uploadId, partNumber: 3, declaredBytes: undefined, totalSize: 100, maxPartBytes: 80 },
        streamOf(new Uint8Array(10))
      )
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(evalCalls[2][5]).toBe('0'); // declaredBytes === undefined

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
});
