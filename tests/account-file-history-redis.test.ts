import crypto from 'node:crypto';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { MAX_FILE_HISTORY_PER_USER, RedisUserFileHistory } from '../src/lib/api-keys/user-file-history';

/**
 * The history of converted files is kept in Redis, next to the other account data: every process sees a record the others
 * wrote, a delete removes it for all of them, and the record expires with the result it names. Like the other Redis suites it
 * runs when REDIS_URL is set.
 */
const REDIS_URL = process.env.REDIS_URL;

function file(userId: string, name: string, extra: { id?: string; ttlMs?: number } = {}) {
  return {
    userId,
    fileName: name,
    fromFormat: 'csv',
    toFormat: 'json',
    size: 4,
    downloadUrl: `/api/storage/file/${encodeURIComponent(`results/${name}`)}`,
    storageKey: `results/${name}`,
    ...extra,
  };
}

// skip-ok: mode selection. The shards run without REDIS_URL; the Redis-mode CI step (npm run test:redis) sets it and runs this file.
describe.skipIf(!REDIS_URL)('the history of converted files in Redis', () => {
  let keyPrefix: string;
  let admin: Redis;
  const stores: RedisKeyStore[] = [];
  let userId: string;

  /** A store as another process would hold it: its own memory and connection, the same Redis. */
  function processStore(): RedisKeyStore {
    const store = new RedisKeyStore({ keyPrefix, isolated: true, redisClient: new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 }) });
    stores.push(store);
    return store;
  }

  beforeEach(() => {
    keyPrefix = `file-history-${crypto.randomBytes(6).toString('hex')}:`;
    userId = `user-${crypto.randomUUID()}`;
    admin = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (stores.length > 0) await stores.pop()!.close();
    const keys = await admin.keys(`${keyPrefix}*`);
    if (keys.length > 0) await admin.del(...keys);
    await admin.quit();
  });

  it('lists in one process a record another process wrote, newest first, and finds it by id', async () => {
    const web = processStore();
    const worker = processStore();
    const first = await worker.recordUserFile(file(userId, 'one.json'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await worker.recordUserFile(file(userId, 'two.json'));

    expect((await web.listUserFiles(userId)).map((entry) => entry.id)).toEqual([second.id, first.id]);
    expect(await web.findUserFile(userId, first.id)).toEqual(first);
  });

  it('deletes a record for every process, and only for its owner', async () => {
    const web = processStore();
    const worker = processStore();
    const record = await worker.recordUserFile(file(userId, 'gone.json'));
    const other = `user-${crypto.randomUUID()}`;

    expect(await web.deleteUserFile(other, record.id)).toBe(false);
    expect(await web.findUserFile(other, record.id)).toBeUndefined();
    expect(await web.deleteUserFile(userId, record.id)).toBe(true);
    expect(await worker.listUserFiles(userId)).toEqual([]);
    expect(await web.deleteUserFile(userId, record.id)).toBe(false);
  });

  it('keeps the records of one user apart from those of another', async () => {
    const store = processStore();
    const other = `user-${crypto.randomUUID()}`;
    await store.recordUserFile(file(userId, 'mine.json'));
    await store.recordUserFile(file(other, 'theirs.json'));

    expect((await store.listUserFiles(userId)).map((entry) => entry.fileName)).toEqual(['mine.json']);
  });

  it('expires a record with the result: the key lives as long as the retention says and the list leaves it out after', async () => {
    const store = processStore();
    const record = await store.recordUserFile(file(userId, 'short.json', { ttlMs: 400 }));
    const longer = await store.recordUserFile(file(userId, 'long.json', { ttlMs: 60_000 }));

    const ttl = await admin.pttl(`${keyPrefix}user_file:{${userId}}:${record.id}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(400);
    expect(await admin.pttl(`${keyPrefix}user_files:{${userId}}`)).toBeGreaterThan(400);

    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await store.listUserFiles(userId)).map((entry) => entry.id)).toEqual([longer.id]);
    expect(await store.findUserFile(userId, record.id)).toBeUndefined();
    const newest = await store.recordUserFile(file(userId, 'next.json', { ttlMs: 60_000 }));
    expect(new Set(await admin.zrange(`${keyPrefix}user_files:{${userId}}`, '0', '-1'))).toEqual(new Set([longer.id, newest.id]));
  });

  it('records a job result once whatever the number of times it is recorded', async () => {
    const store = processStore();
    await store.recordUserFile(file(userId, 'job.json', { id: 'job_1' }));
    await store.recordUserFile(file(userId, 'job.json', { id: 'job_1' }));

    expect(await store.listUserFiles(userId)).toHaveLength(1);
    expect(await admin.zcard(`${keyPrefix}user_files:{${userId}}`)).toBe(1);
  });

  it('keeps at most the cap, dropping the records that expire first together with their keys', async () => {
    const history = new RedisUserFileHistory(admin, keyPrefix, 3);
    const now = Date.now();
    const files = [1, 2, 3, 4].map((n) => ({ ...file(userId, `f${n}.json`, { id: `f${n}` }), id: `f${n}`, createdAt: now + n, expiresAt: now + 60_000 + n }));
    for (const entry of files) await history.record(entry, now);

    expect((await history.list(userId, now)).map((entry) => entry.id)).toEqual(['f4', 'f3', 'f2']);
    expect(await admin.exists(`${keyPrefix}user_file:{${userId}}:f1`)).toBe(0);
    expect(MAX_FILE_HISTORY_PER_USER).toBeGreaterThan(3);
  });

  it('forgets every record of a user, in Redis and in this process, and counts them', async () => {
    const store = processStore();
    const other = `user-${crypto.randomUUID()}`;
    await store.recordUserFile(file(userId, 'a.json'));
    await store.recordUserFile(file(userId, 'b.json'));
    const kept = await store.recordUserFile(file(other, 'kept.json'));

    expect(await store.forgetUsage(userId)).toBe(2);

    expect(await store.listUserFiles(userId)).toEqual([]);
    expect(await admin.keys(`${keyPrefix}*{${userId}}*`)).toEqual([]);
    expect((await store.listUserFiles(other)).map((entry) => entry.id)).toEqual([kept.id]);
  });

  it('keeps a record in this process when Redis does not answer, and still lists it', async () => {
    const store = processStore();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(RedisUserFileHistory.prototype, 'record').mockRejectedValueOnce(new Error('connection lost'));

    const record = await store.recordUserFile(file(userId, 'local.json'));

    expect((await store.listUserFiles(userId)).map((entry) => entry.id)).toEqual([record.id]);
    expect(await store.deleteUserFile(userId, record.id)).toBe(true);
  });

  it('lists a record once and deletes it from both stores when the same id is in this process and in Redis', async () => {
    const store = processStore();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // The outage: the record stays in this process; the same job then completes again into Redis under the same id.
    vi.spyOn(RedisUserFileHistory.prototype, 'record').mockRejectedValueOnce(new Error('connection lost'));
    await store.recordUserFile(file(userId, 'twice.json', { id: 'job_twice' }));
    await store.recordUserFile(file(userId, 'twice.json', { id: 'job_twice' }));

    expect((await store.listUserFiles(userId)).map((entry) => entry.id)).toEqual(['job_twice']);
    expect(await store.deleteUserFile(userId, 'job_twice')).toBe(true);

    expect(await store.listUserFiles(userId)).toEqual([]);
    expect(await store.findUserFile(userId, 'job_twice')).toBeUndefined();
    expect(await processStore().listUserFiles(userId)).toEqual([]);
  });

  it('gives Redis an integer expiry when the retention comes out fractional', async () => {
    const store = processStore();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const record = await store.recordUserFile(file(userId, 'fraction.json', { ttlMs: 1500.5 }));

    expect(warn).not.toHaveBeenCalled();
    const ttl = await admin.pttl(`${keyPrefix}user_file:{${userId}}:${record.id}`);
    expect(ttl).toBeGreaterThan(1000);
    expect(ttl).toBeLessThanOrEqual(1501);
    expect((await processStore().listUserFiles(userId)).map((entry) => entry.id)).toEqual([record.id]);
  });

  it('paginates via createdAt ZSET and prunes both ZSETs on cap eviction and delete', async () => {
    const history = new RedisUserFileHistory(admin, keyPrefix, 4);
    const now = Date.now();
    for (let n = 1; n <= 5; n++) {
      await history.record(
        {
          ...file(userId, `p${n}.json`, { id: `p${n}` }),
          id: `p${n}`,
          createdAt: now + n * 10,
          expiresAt: now + 60_000 + n * 10,
        },
        now
      );
    }

    // Cap = 4 evicted p1 from both expiry and createdAt sets
    expect(await admin.zcard(`${keyPrefix}user_files:{${userId}}`)).toBe(4);
    expect(await admin.zcard(`${keyPrefix}user_files_created:{${userId}}`)).toBe(4);

    const page1 = await history.list(userId, now, { limit: 2, offset: 0 });
    const page2 = await history.list(userId, now, { limit: 2, offset: 2 });
    const page3 = await history.list(userId, now, { limit: 2, offset: 4 });
    expect(page1.map((e) => e.id)).toEqual(['p5', 'p4']);
    expect(page2.map((e) => e.id)).toEqual(['p3', 'p2']);
    expect(page3).toEqual([]);

    expect(await history.remove(userId, 'p4')).toBe(true);
    expect(await admin.zcard(`${keyPrefix}user_files_created:{${userId}}`)).toBe(3);
    expect((await history.list(userId, now, { limit: 10, offset: 0 })).map((e) => e.id)).toEqual(['p5', 'p3', 'p2']);
  });

  it('does not drop legacy records when createdAt index is partially populated and backfills it', async () => {
    const history = new RedisUserFileHistory(admin, keyPrefix, 50);
    const now = Date.now();

    // Simulate 3 legacy records written before user_files_created existed
    for (let n = 1; n <= 3; n++) {
      const legacy = {
        ...file(userId, `legacy-${n}.json`, { id: `legacy_${n}` }),
        id: `legacy_${n}`,
        createdAt: now + n * 10,
        expiresAt: now + 60_000 + n * 10,
      };
      await admin.set(`${keyPrefix}user_file:{${userId}}:${legacy.id}`, JSON.stringify(legacy), 'PX', 60_000);
      await admin.zadd(`${keyPrefix}user_files:{${userId}}`, String(legacy.expiresAt), legacy.id);
    }

    // Now write 1 new record so createdAt index has 1 entry while expiry index has 4
    await history.record(
      {
        ...file(userId, 'new-4.json', { id: 'new_4' }),
        id: 'new_4',
        createdAt: now + 40,
        expiresAt: now + 60_040,
      },
      now
    );
    expect(await admin.zcard(`${keyPrefix}user_files_created:{${userId}}`)).toBe(1);
    expect(await admin.zcard(`${keyPrefix}user_files:{${userId}}`)).toBe(4);

    // Paginated list must return all 4 files (not just new_4) and backfill createdAt index
    const listed = await history.list(userId, now, { limit: 10, offset: 0 });
    expect(listed.map((e) => e.id)).toEqual(['new_4', 'legacy_3', 'legacy_2', 'legacy_1']);
    expect(await admin.zcard(`${keyPrefix}user_files_created:{${userId}}`)).toBe(4);
  });
});
