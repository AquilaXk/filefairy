import crypto from 'node:crypto';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import {
  PartRefusedError,
  forgetUploadParts,
  receivePart,
  type PartStore,
} from '../src/lib/storage/part-admission';
import { clusterKeySlot } from './helpers/redis-cluster-slot';

const REDIS_URL = process.env.REDIS_URL;
const MIB = 1024 * 1024;

function emptyBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
}

function distributedKeys(prefix: string, uploadId: string): { committedKey: string; inflightKey: string } {
  const digest = crypto.createHash('sha256').update(uploadId).digest('hex').slice(0, 32);
  const tag = `{mp:${digest}}`;
  return {
    committedKey: `${prefix}${tag}:committed`,
    inflightKey: `${prefix}${tag}:inflight`,
  };
}

function remoteStore(
  initialParts: ReadonlyArray<{ partNumber: number; size: number }> = [],
  onUpload?: (args: {
    uploadId: string;
    partNumber: number;
    maxPartBytes: number;
    maxTotalBytes: number;
    currentSessionBytes: number;
  }) => Promise<number>
): PartStore & { kind: 'remote' } {
  const stored = new Map<number, number>(initialParts.map((p) => [p.partNumber, p.size]));
  return {
    kind: 'remote',
    getUploadedParts: async () => [...stored.entries()].map(([partNumber, size]) => ({ partNumber, size })),
    uploadPartStream: async (uploadId, partNumber, _stream, maxPartBytes, maxTotalBytes, currentSessionBytes) => {
      const size = onUpload
        ? await onUpload({ uploadId, partNumber, maxPartBytes, maxTotalBytes, currentSessionBytes })
        : maxPartBytes;
      stored.set(partNumber, size);
      return { partNumber, size, etag: `etag-${partNumber}` };
    },
  };
}

// skip-ok: mode selection. The shards run without REDIS_URL; the Redis-mode CI step (npm run test:redis) sets it and runs this file.
describe.skipIf(!REDIS_URL)('distributed upload part admission in real Redis Lua', () => {
  let admin: Redis;
  let client: Redis;
  let prefix: string;
  let uploadIds: string[];

  const newUploadId = (): string => {
    const id = `up-redis-${crypto.randomBytes(6).toString('hex')}`;
    uploadIds.push(id);
    return id;
  };

  beforeEach(async () => {
    const suffix = crypto.randomBytes(6).toString('hex');
    prefix = `partadm:${suffix}:`;
    uploadIds = [];
    admin = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    client = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    await Promise.all([admin.ping(), client.ping()]);
    vi.spyOn(redisKeyStore, 'getPrefix').mockReturnValue(prefix);
  });

  afterEach(async () => {
    for (const id of uploadIds) {
      forgetUploadParts(id);
    }
    redisKeyStore.setRedisClient(null);
    vi.restoreAllMocks();
    const keys = await admin.keys(`${prefix}*`);
    if (keys.length > 0) await admin.del(...keys);
    await Promise.all([admin.quit(), client.quit()]);
  });

  it('seeds Redis committed hash from listParts via HSETNX without overwriting newer Redis entries and settles committed size', async () => {
    const uploadId = newUploadId();
    const { committedKey, inflightKey } = distributedKeys(prefix, uploadId);
    expect(clusterKeySlot(committedKey)).toBe(clusterKeySlot(inflightKey));

    // Pre-existing Redis value for part 1 (4 MiB) must NOT be overwritten by stale listParts (1 MiB).
    await admin.hset(committedKey, '1', String(4 * MIB));

    let observedArgs: { maxPartBytes: number; currentSessionBytes: number } | null = null;
    const store = remoteStore(
      [
        { partNumber: 1, size: 1 * MIB },
        { partNumber: 2, size: 2 * MIB },
      ],
      async ({ maxPartBytes, currentSessionBytes }) => {
        observedArgs = { maxPartBytes, currentSessionBytes };
        // Commit fewer bytes than reserved (1 MiB instead of 4 MiB) so settlement shrinks budget cleanly.
        return 1 * MIB;
      }
    );

    const part = await receivePart(
      store,
      {
        uploadId,
        partNumber: 3,
        declaredBytes: undefined,
        totalSize: 10 * MIB,
        maxPartBytes: 5 * MIB,
        redisClient: client,
      },
      emptyBody()
    );

    expect(part).toEqual({ partNumber: 3, size: 1 * MIB, etag: 'etag-3' });
    // Committed before part 3: part 1 kept at 4 MiB (HSETNX preserved), part 2 seeded at 2 MiB -> 6 MiB total; remaining = 4 MiB.
    expect(observedArgs).toEqual({ maxPartBytes: 4 * MIB, currentSessionBytes: 6 * MIB });
    expect(await admin.hgetall(committedKey)).toEqual({
      '1': String(4 * MIB),
      '2': String(2 * MIB),
      '3': String(1 * MIB),
    });
    expect(await admin.hget(inflightKey, '3')).toBeNull();
  });

  it('refuses cross-replica duplicate in-flight part with -503 and evicts expired in-flight locks', async () => {
    const uploadId = newUploadId();
    const { inflightKey } = distributedKeys(prefix, uploadId);
    const store = remoteStore();

    // Simulate another replica currently holding an active lock for part 1.
    await admin.hset(inflightKey, '1', `other-replica-tok:${2 * MIB}:${Date.now() + 60_000}`);

    const err = await receivePart(
      store,
      {
        uploadId,
        partNumber: 1,
        declaredBytes: 2 * MIB,
        totalSize: 10 * MIB,
        maxPartBytes: 5 * MIB,
        redisClient: client,
      },
      emptyBody()
    ).catch((cause: unknown) => cause);

    expect(err).toBeInstanceOf(PartRefusedError);
    expect((err as PartRefusedError).statusCode).toBe(503);

    // Replace with an expired reservation; ADMIT_REMOTE_PART_LUA must evict it and admit part 1.
    await admin.hset(inflightKey, '1', `stale-tok:${2 * MIB}:${Date.now() - 1_000}`);
    const admitted = await receivePart(
      store,
      {
        uploadId,
        partNumber: 1,
        declaredBytes: 2 * MIB,
        totalSize: 10 * MIB,
        maxPartBytes: 5 * MIB,
        redisClient: client,
      },
      emptyBody()
    );
    expect(admitted.size).toBe(2 * MIB);
    expect(await admin.hget(inflightKey, '1')).toBeNull();
  });

  it('refuses parts exceeding totalSize across committed + other-replica in-flight bytes with -413', async () => {
    const uploadId = newUploadId();
    const { committedKey, inflightKey } = distributedKeys(prefix, uploadId);
    const store = remoteStore();

    // Part 1 committed 3 MiB; part 2 in flight on another replica for 4 MiB -> 7 MiB bound of 8 MiB total.
    await admin.hset(committedKey, '1', String(3 * MIB));
    await admin.hset(inflightKey, '2', `replica-b:${4 * MIB}:${Date.now() + 60_000}`);

    // Declared 2 MiB -> projected 9 MiB > 8 MiB -> -413 with projected byte detail.
    const overDeclared = await receivePart(
      store,
      {
        uploadId,
        partNumber: 3,
        declaredBytes: 2 * MIB,
        totalSize: 8 * MIB,
        maxPartBytes: 5 * MIB,
        redisClient: client,
      },
      emptyBody()
    ).catch((cause: unknown) => cause);
    expect(overDeclared).toBeInstanceOf(PartRefusedError);
    expect((overDeclared as PartRefusedError).statusCode).toBe(413);
    expect((overDeclared as Error).message).toContain(`${9 * MIB} bytes`);

    // Fill remaining 1 MiB in flight on part 3 from another replica -> undeclared part 4 hits bytes <= 0 (-413).
    await admin.hset(inflightKey, '3', `replica-c:${1 * MIB}:${Date.now() + 60_000}`);
    const noRoom = await receivePart(
      store,
      {
        uploadId,
        partNumber: 4,
        declaredBytes: undefined,
        totalSize: 8 * MIB,
        maxPartBytes: 5 * MIB,
        redisClient: client,
      },
      emptyBody()
    ).catch((cause: unknown) => cause);
    expect(noRoom).toBeInstanceOf(PartRefusedError);
    expect((noRoom as PartRefusedError).statusCode).toBe(413);
    expect((noRoom as Error).message).toContain(`already hold or are bringing the ${8 * MIB} bytes`);
  });

  it('releases inflight lock without writing committed on failed upload and protects newer tokens during settlement', async () => {
    const uploadId = newUploadId();
    const { committedKey, inflightKey } = distributedKeys(prefix, uploadId);

    const failingStore = remoteStore([], async () => {
      // Confirm inflight entry is present while stream is uploading.
      expect(await admin.hget(inflightKey, '1')).toMatch(/^[0-9a-f]{32}:/);
      throw new Error('s3 stream reset');
    });

    await expect(
      receivePart(
        failingStore,
        {
          uploadId,
          partNumber: 1,
          declaredBytes: 2 * MIB,
          totalSize: 5 * MIB,
          maxPartBytes: 5 * MIB,
          redisClient: client,
        },
        emptyBody()
      )
    ).rejects.toThrow('s3 stream reset');

    expect(await admin.hget(inflightKey, '1')).toBeNull();
    expect(await admin.hget(committedKey, '1')).toBeNull();

    // Token-ownership guard in SETTLE_REMOTE_PART_LUA: if another replica overwrote inflight, our settle must neither delete it nor overwrite committed bytes.
    const hijackedLock = `newer-replica-token:${2 * MIB}:${Date.now() + 60_000}`;
    const hijackedStore = remoteStore([], async () => {
      await admin.hset(inflightKey, '2', hijackedLock);
      return 2 * MIB;
    });

    await receivePart(
      hijackedStore,
      {
        uploadId,
        partNumber: 2,
        declaredBytes: 2 * MIB,
        totalSize: 5 * MIB,
        maxPartBytes: 5 * MIB,
        redisClient: client,
      },
      emptyBody()
    );
    expect(await admin.hget(inflightKey, '2')).toBe(hijackedLock);
    expect(await admin.hget(committedKey, '2')).toBeNull();
  });

  it('deletes both Redis hash keys when forgetUploadParts is called with a ready shared Redis client', async () => {
    const uploadId = newUploadId();
    const { committedKey, inflightKey } = distributedKeys(prefix, uploadId);
    redisKeyStore.setRedisClient(client);

    const store = remoteStore();
    await receivePart(
      store,
      {
        uploadId,
        partNumber: 1,
        declaredBytes: 1 * MIB,
        totalSize: 5 * MIB,
        maxPartBytes: 5 * MIB,
      },
      emptyBody()
    );
    await admin.hset(inflightKey, '2', `active-tok:${1 * MIB}:${Date.now() + 60_000}`);
    expect(await admin.exists(committedKey, inflightKey)).toBe(2);

    forgetUploadParts(uploadId);
    await vi.waitFor(async () => {
      expect(await admin.exists(committedKey, inflightKey)).toBe(0);
    });
  });

  it('atomically admits only one of two concurrent replicas racing past totalSize and supports replacing a committed part', async () => {
    const uploadId = newUploadId();
    const { committedKey } = distributedKeys(prefix, uploadId);
    const secondClient = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    try {
      await secondClient.ping();
      let releaseUpload!: () => void;
      const uploadGate = new Promise<void>((resolve) => {
        releaseUpload = resolve;
      });
      let markLoserRejected!: () => void;
      const loserRejected = new Promise<void>((resolve) => {
        markLoserRejected = resolve;
      });
      const store = remoteStore([], async ({ maxPartBytes }) => {
        await uploadGate;
        return maxPartBytes;
      });

      const settle = <T>(p: Promise<T>): Promise<PromiseSettledResult<T>> =>
        p.then(
          (value) => ({ status: 'fulfilled' as const, value }),
          (reason: unknown) => {
            markLoserRejected();
            return { status: 'rejected' as const, reason };
          }
        );

      const p1 = settle(
        receivePart(
          store,
          { uploadId, partNumber: 1, declaredBytes: 4 * MIB, totalSize: 6 * MIB, maxPartBytes: 5 * MIB, redisClient: client },
          emptyBody()
        )
      );
      const p2 = settle(
        receivePart(
          store,
          { uploadId, partNumber: 2, declaredBytes: 4 * MIB, totalSize: 6 * MIB, maxPartBytes: 5 * MIB, redisClient: secondClient },
          emptyBody()
        )
      );
      // Confirm the losing replica is refused by Lua while the winning upload is still in flight.
      await loserRejected;
      releaseUpload();

      const outcomes = await Promise.all([p1, p2]);
      const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
      const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toBeInstanceOf(PartRefusedError);
      expect((rejected[0]!.reason as PartRefusedError).statusCode).toBe(413);

      // Re-uploading the committed part replaces its own slot rather than double-counting it against totalSize.
      const winnerPart = fulfilled[0]!.value.partNumber;
      const replaceStore = remoteStore([], async ({ currentSessionBytes }) => {
        expect(currentSessionBytes).toBe(0);
        return 5 * MIB;
      });
      const replaced = await receivePart(
        replaceStore,
        { uploadId, partNumber: winnerPart, declaredBytes: 5 * MIB, totalSize: 6 * MIB, maxPartBytes: 5 * MIB, redisClient: client },
        emptyBody()
      );
      expect(replaced.size).toBe(5 * MIB);
      expect(await admin.hget(committedKey, String(winnerPart))).toBe(String(5 * MIB));
    } finally {
      await secondClient.quit();
    }
  });

  it('reclaims more than 64 simultaneously expired inflight reservations instead of falsely refusing with 413', async () => {
    const uploadId = newUploadId();
    const { inflightKey } = distributedKeys(prefix, uploadId);

    const pastExp = Date.now() - 10_000;
    const pipe = admin.pipeline();
    for (let i = 1; i <= 70; i++) {
      pipe.hset(inflightKey, String(i), `tok${i}:15:${pastExp}`);
    }
    pipe.hset(inflightKey, '__meta__', `0:70:0:1050:${pastExp}`);
    await pipe.exec();

    const store = remoteStore();
    const part = await receivePart(
      store,
      { uploadId, partNumber: 71, declaredBytes: 1050, totalSize: 1100, maxPartBytes: 1100, redisClient: client },
      emptyBody()
    );
    expect(part.size).toBe(1050);
    // All 70 expired inflight fields and settled part 71 must be cleared, leaving only the O(1) `__meta__` entry.
    expect(await admin.hkeys(inflightKey)).toEqual(['__meta__']);
    expect(await admin.hget(inflightKey, '__meta__')).toBe('1:0:1050:1050:0');
  });

  it('resyncs desynced meta aggregates when an expired target part is retried and never over-admits past totalSize', async () => {
    const uploadId = newUploadId();
    const { committedKey, inflightKey } = distributedKeys(prefix, uploadId);

    const pastExp = Date.now() - 10_000;
    await admin.hset(committedKey, '2', '600');
    await admin.hset(inflightKey, '1', `tok1:500:${pastExp}`);
    // Intentionally drift `__meta__` infCount=0 while inflightKey actually holds expired part 1.
    await admin.hset(inflightKey, '__meta__', '1:0:600:600:0');

    const store = remoteStore([{ partNumber: 2, size: 600 }]);
    await expect(
      receivePart(
        store,
        { uploadId, partNumber: 1, declaredBytes: 800, totalSize: 1000, maxPartBytes: 1000, redisClient: client },
        emptyBody()
      )
    ).rejects.toMatchObject({ statusCode: 413 });

    // A part that truly fits within the remaining 400 bytes succeeds after resync.
    const valid = await receivePart(
      store,
      { uploadId, partNumber: 1, declaredBytes: 400, totalSize: 1000, maxPartBytes: 1000, redisClient: client },
      emptyBody()
    );
    expect(valid.size).toBe(400);
    expect(await admin.hget(inflightKey, '__meta__')).toBe('2:0:1000:1000:0');
  });

  it('re-seeds a committed part on the next request if SETTLE_REMOTE_PART_LUA returned 0 due to lock loss instead of over-admitting', async () => {
    const uploadId = newUploadId();
    const { committedKey, inflightKey } = distributedKeys(prefix, uploadId);

    // Simulate lock expiration + sweep during uploadPartStream so SETTLE_REMOTE_PART_LUA returns 0 and skips HSET.
    const store = remoteStore([], async ({ partNumber, maxPartBytes }) => {
      if (partNumber === 1) {
        await admin.hdel(inflightKey, '1');
      }
      return maxPartBytes;
    });

    const p1 = await receivePart(
      store,
      { uploadId, partNumber: 1, declaredBytes: 600, totalSize: 1000, maxPartBytes: 1000, redisClient: client },
      emptyBody()
    );
    expect(p1.size).toBe(600);
    // Settle saw no matching lock token, so committedKey['1'] was not written during settlement.
    expect(await admin.hget(committedKey, '1')).toBeNull();

    // Next request on the same worker must seed part 1 via HSETNX and refuse 600 more bytes (600 + 600 > 1000).
    await expect(
      receivePart(
        store,
        { uploadId, partNumber: 2, declaredBytes: 600, totalSize: 1000, maxPartBytes: 1000, redisClient: client },
        emptyBody()
      )
    ).rejects.toMatchObject({ statusCode: 413 });
    expect(await admin.hget(committedKey, '1')).toBe('600');

    // A 400-byte part 2 fits within the remaining budget.
    const p2 = await receivePart(
      store,
      { uploadId, partNumber: 2, declaredBytes: 400, totalSize: 1000, maxPartBytes: 1000, redisClient: client },
      emptyBody()
    );
    expect(p2.size).toBe(400);
    expect(await admin.hget(inflightKey, '__meta__')).toBe('2:0:1000:1000:0');
  });

  it('evicts expired inflight entries even when __meta__ carries a corrupted zero minExpMs for a different part', async () => {
    const uploadId = newUploadId();
    const { inflightKey } = distributedKeys(prefix, uploadId);

    const pastExp = Date.now() - 10_000;
    await admin.hset(inflightKey, '1', `tok1:600:${pastExp}`);
    // Matching infCount=1 but corrupted minExpMs=0 while a different part (part 2) is admitted.
    await admin.hset(inflightKey, '__meta__', '0:1:0:600:0');

    const store = remoteStore();
    const part = await receivePart(
      store,
      { uploadId, partNumber: 2, declaredBytes: 600, totalSize: 1000, maxPartBytes: 1000, redisClient: client },
      emptyBody()
    );
    expect(part.size).toBe(600);
    expect(await admin.hget(inflightKey, '1')).toBeNull();
    expect(await admin.hget(inflightKey, '__meta__')).toBe('1:0:600:600:0');
  });

  it('computes exact boundTotal across needExpirySweep when committed overlaps exceed or trail expired inflight entries', async () => {
    const uploadId = newUploadId();
    const { committedKey, inflightKey } = distributedKeys(prefix, uploadId);

    const pastExp = Date.now() - 10_000;
    const futureExp = Date.now() + 60_000;
    // Part 1: comm=300, expired inf=500 (delta -200); Part 2: comm=400, expired inf=200 (delta 0);
    // Part 3: comm=0, expired inf=150 (delta -150); Part 4: comm=0, live inf=100 (kept).
    // Initial: commTotal=700, boundTotal=max(300,500)+max(400,200)+150+100 = 1150.
    // After sweep: commTotal=700, boundTotal=300+400+100 = 800, infCount=1, minExpMs=futureExp.
    await admin.hset(committedKey, '1', '300', '2', '400');
    await admin.hset(
      inflightKey,
      '1', `tok1:500:${pastExp}`,
      '2', `tok2:200:${pastExp}`,
      '3', `tok3:150:${pastExp}`,
      '4', `tok4:100:${futureExp}`,
      '__meta__', `2:4:700:1150:${pastExp}`
    );

    const store = remoteStore([
      { partNumber: 1, size: 300 },
      { partNumber: 2, size: 400 },
    ]);

    // 201 bytes exceeds remaining 200 (800 + 201 > 1000) -> 413, and sweep must still persist cleaned meta.
    await expect(
      receivePart(
        store,
        { uploadId, partNumber: 5, declaredBytes: 201, totalSize: 1000, maxPartBytes: 1000, redisClient: client },
        emptyBody()
      )
    ).rejects.toMatchObject({ statusCode: 413 });
    expect(await admin.hget(inflightKey, '__meta__')).toBe(`2:1:700:800:${futureExp}`);

    // Exactly 200 bytes fits (800 + 200 = 1000).
    let observedOtherStored = -1;
    const p5 = await receivePart(
      remoteStore(
        [
          { partNumber: 1, size: 300 },
          { partNumber: 2, size: 400 },
        ],
        async ({ maxPartBytes, currentSessionBytes }) => {
          observedOtherStored = currentSessionBytes;
          return maxPartBytes;
        }
      ),
      { uploadId, partNumber: 5, declaredBytes: 200, totalSize: 1000, maxPartBytes: 1000, redisClient: client },
      emptyBody()
    );
    expect(p5.size).toBe(200);
    expect(observedOtherStored).toBe(700);
    expect(await admin.hget(inflightKey, '__meta__')).toBe(`3:1:900:1000:${futureExp}`);
  });

  it('does not issue a racing HSETNX pipeline for a part whose SETTLE_REMOTE_PART_LUA is still in flight', async () => {
    const uploadId = newUploadId();
    let releaseSettle!: () => void;
    const settleHold = new Promise<void>((resolve) => {
      releaseSettle = resolve;
    });
    let markSettleEntered!: () => void;
    const settleEntered = new Promise<void>((resolve) => {
      markSettleEntered = resolve;
    });

    const origEval = client.eval.bind(client);
    const pipelineSpy = vi.spyOn(client, 'pipeline');
    const evalSpy = vi.spyOn(client, 'eval').mockImplementation((async (...args: unknown[]) => {
      const script = String(args[0]);
      // Delay settlement of part 1 so part 2 starts while part 1 is settling.
      if (script.includes('hasCommitted') && args[4] === '1') {
        markSettleEntered();
        await settleHold;
      }
      return (origEval as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as typeof client.eval);

    const store = remoteStore();
    const p1Promise = receivePart(
      store,
      { uploadId, partNumber: 1, declaredBytes: 100, totalSize: 1000, maxPartBytes: 500, redisClient: client },
      emptyBody()
    );
    await settleEntered;

    const p2 = await receivePart(
      store,
      { uploadId, partNumber: 2, declaredBytes: 100, totalSize: 1000, maxPartBytes: 500, redisClient: client },
      emptyBody()
    );
    releaseSettle();
    const p1 = await p1Promise;

    expect(p1.size).toBe(100);
    expect(p2.size).toBe(100);
    // Neither part came from listParts; part 2 must not fire a spurious pipeline HSETNX for settling part 1.
    expect(pipelineSpy).not.toHaveBeenCalled();
    expect(evalSpy).toHaveBeenCalled();
  });
});
