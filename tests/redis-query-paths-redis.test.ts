import crypto from 'node:crypto';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisIdempotencyStore } from '../src/lib/api/idempotency';
import { DistributedBullMQAdapter } from '../src/lib/queue/bullmq-engine';
import { getMonotonicPriorityTimestamp } from '../src/lib/queue/bullmq-in-memory';
import { CLEANUP_EMPTY_USER_JOBS_INDEX_LUA_SCRIPT, forgetUserJobs, keepNewestEnded, removeStoredJob, scanEndedBefore, type QueueKeySpace } from '../src/lib/queue/ended-jobs';
import { ensureQueueLuaLoaded } from '../src/lib/queue/eval-lua';
import { POP_NEXT_WAITING_JOB_LUA_SCRIPT, REMOVE_JOB_DEAD_LETTERS_LUA_SCRIPT, REMOVE_JOB_LUA_SCRIPT } from '../src/lib/queue/lua-scripts';
import { ownerOf } from '../src/lib/queue/stored-job';
import { RedisGraphScheduler, type GraphNode, type JobGraph } from '../src/lib/queue/graph';
import { sealGraph } from '../src/lib/queue/graph/node-jobs';
import { clearKeysMatching } from '../src/lib/redis/clear-keys';

/**
 * The Redis paths that read or delete many records do it in a few round trips: the erasure of a user's jobs and dead letters, the
 * job listing of a queue, the graphs of a user, and the clearing of a keyspace. Each answer equals the one the one-command-at-a-time
 * path gave. Like the other Redis suites it runs when REDIS_URL is set.
 */
const REDIS_URL = process.env.REDIS_URL;

interface Trips {
  names: string[];
  /** One per command sent alone and one per pipeline. */
  trips: number;
  /** The number of keys each EVAL names. */
  evalKeyCounts: number[];
}

// skip-ok: mode selection. The shards run without REDIS_URL; the Redis-mode CI step (npm run test:redis) sets it and runs this file.
describe.skipIf(!REDIS_URL)('the Redis query paths on a real Redis server', () => {
  let admin: Redis;
  let prefix: string;
  const clients: Redis[] = [];

  beforeEach(() => {
    prefix = `query-paths-${crypto.randomBytes(6).toString('hex')}:`;
    admin = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (clients.length > 0) await clients.pop()!.quit();
    const keys = await admin.keys(`${prefix}*`);
    if (keys.length > 0) await admin.del(...keys);
    await admin.quit();
  });

  function connect(): Redis {
    const client = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    clients.push(client);
    return client;
  }

  /** Records the commands every client but the test's own `admin` sends from now on (a scheduler sends its pipelines through a wrapper of its client). */
  function countTrips(): Trips {
    const tally: Trips = { names: [], trips: 0, evalKeyCounts: [] };
    const seen = new WeakSet<object>();
    const prototype = Redis.prototype as unknown as { sendCommand: (this: unknown, command: { name: string; args: unknown[] }, stream?: object, node?: unknown) => unknown };
    const real = prototype.sendCommand;
    vi.spyOn(prototype, 'sendCommand').mockImplementation(function (this: unknown, command, stream, node) {
      if (this !== admin) {
        tally.names.push(command.name);
        if (command.name === 'eval' || command.name === 'evalsha') tally.evalKeyCounts.push(Number(command.args[1]));
        if (stream === undefined) tally.trips += 1;
        else if (!seen.has(stream)) {
          seen.add(stream);
          tally.trips += 1;
        }
      }
      return real.call(this, command, stream, node);
    });
    return tally;
  }

  describe('forgetUserJobs', () => {
    const USER = 'user_erased';
    const OTHER = 'user_kept';

    function keySpace(space: string): QueueKeySpace {
      return {
        jobKey: (id) => `${space}{q}:job:${id}`,
        userJobsKey: (userId) => `${space}{q}:user_jobs:${userId ?? 'none'}`,
        dlqKey: `${space}{q}:dlq`,
        stateKeys: ['waiting', 'delayed', 'active', 'completed', 'failed', 'cancelled'].map((name) => `${space}{q}:${name}`) as unknown as QueueKeySpace['stateKeys'],
      };
    }

    interface Seed {
      /** Index order is the order of the ids. */
      jobs: { id: string; data?: unknown; state?: string; indexed?: boolean }[];
      letters: string[];
    }

    async function seed(keys: QueueKeySpace, { jobs, letters }: Seed): Promise<void> {
      const pipeline = admin.pipeline();
      jobs.forEach(({ id, data, state }, at) => {
        const fields: string[] = ['id', id];
        if (data !== undefined) fields.push('data', JSON.stringify(data));
        if (state !== undefined) fields.push('state', state);
        pipeline.hset(keys.jobKey(id), ...fields);
        if (state === 'active') pipeline.sadd(keys.stateKeys[2], id);
        if (state === 'completed') pipeline.sadd(keys.stateKeys[3], id);
        if (state === 'waiting') pipeline.zadd(keys.stateKeys[0], String(at), id);
      });
      jobs.forEach(({ id, indexed = true }, at) => {
        if (indexed) pipeline.zadd(keys.userJobsKey(USER), String(at), id);
      });
      for (const raw of letters) pipeline.rpush(keys.dlqKey, raw);
      await pipeline.exec();
    }

    const letter = (jobId: string, owner: string | undefined, extra = ''): string =>
      JSON.stringify({ jobId, name: 'convert', data: owner ? { userId: owner } : {}, failedReason: `failed${extra}`, attemptsMade: 1, timestamp: 1, stacktrace: [] });

    /** The behaviour before the batching, one command at a time: the oracle the batched version must equal. */
    async function forgetOneByOne(client: Redis, keys: QueueKeySpace, userId: string, processed: ReadonlySet<string>): Promise<string[]> {
      const parse = (text: string | null): unknown => {
        try {
          return text ? JSON.parse(text) : undefined;
        } catch {
          return undefined;
        }
      };
      const index = keys.userJobsKey(userId);
      const left: string[] = [];
      for (const id of await client.zrange(index, '0', '-1')) {
        const owner = ownerOf(parse(await client.hget(keys.jobKey(id), 'data')));
        if (owner !== userId) await client.zrem(index, id);
        else if (!processed.has(id) || !(await removeStoredJob(client, keys, id, true))) left.push(id);
      }
      for (const raw of await client.lrange(keys.dlqKey, 0, -1)) {
        const entry = parse(raw) as { jobId?: string; data?: unknown } | undefined;
        if (ownerOf(entry?.data) !== userId) continue;
        const jobId = entry?.jobId ?? '';
        if (processed.has(jobId) || (await client.exists(keys.jobKey(jobId))) === 0) await client.lrem(keys.dlqKey, 0, raw);
      }
      if (left.length === 0) await client.del(index);
      return left;
    }

    /** Every key of the space with its content, the space name left out, so two runs on two spaces compare. */
    async function snapshot(space: string): Promise<Record<string, unknown>> {
      const out: Record<string, unknown> = {};
      for (const key of (await admin.keys(`${space}*`)).sort()) {
        const type = await admin.type(key);
        const name = key.slice(space.length);
        if (type === 'hash') out[name] = await admin.hgetall(key);
        else if (type === 'list') out[name] = await admin.lrange(key, 0, -1);
        else if (type === 'zset') out[name] = await admin.zrange(key, '0', '-1', 'WITHSCORES');
        else if (type === 'set') out[name] = (await admin.smembers(key)).sort();
        else out[name] = type;
      }
      return out;
    }

    async function forgetOnBoth(input: Seed, processed: ReadonlySet<string>) {
      const before = keySpace(`${prefix}before:`);
      const after = keySpace(`${prefix}after:`);
      await seed(before, input);
      await seed(after, input);
      const client = connect();
      const expectedLeft = await forgetOneByOne(client, before, USER, processed);
      const trips = countTrips();
      const left = await forgetUserJobs(client, after, USER, processed);
      return { left, expectedLeft, trips, snapshotBefore: await snapshot(`${prefix}before:`), snapshotAfter: await snapshot(`${prefix}after:`), after };
    }

    it('answers and leaves what the one-command-at-a-time run did, for every kind of job and letter', async () => {
      const input: Seed = {
        jobs: [
          { id: 'done1', data: { userId: USER }, state: 'completed' },
          { id: 'done2', data: { userId: USER }, state: 'completed' },
          { id: 'active', data: { userId: USER }, state: 'active' },
          { id: 'beyond', data: { userId: USER }, state: 'waiting' },
          { id: 'foreign', data: { userId: OTHER }, state: 'completed' },
          { id: 'ghost', indexed: true },
          { id: 'nostate', data: { userId: USER } },
          { id: 'damaged', data: undefined, state: 'completed' },
        ],
        letters: [
          letter('done1', USER),
          letter('done1', undefined),
          letter('done2', USER, '-twice'),
          letter('done2', USER, '-twice'),
          letter('vanished', USER),
          letter('vanished', OTHER),
          letter('foreign', OTHER),
          letter('beyond', USER),
          letter('active', USER),
          letter('active', undefined),
          letter('nostate', undefined),
          'not json at all',
          letter('somebody-else', OTHER),
        ],
      };
      // `ghost` has no hash data at all; `damaged` has none that names a user.
      const processed = new Set(['done1', 'done2', 'active', 'foreign', 'ghost', 'nostate', 'damaged']);

      const { left, expectedLeft, snapshotBefore, snapshotAfter } = await forgetOnBoth(input, processed);

      expect(left).toEqual(expectedLeft);
      expect(left).toEqual(['active', 'beyond', 'nostate']);
      expect(snapshotAfter).toEqual(snapshotBefore);
      // The index stays for the jobs left, and the letters that name the user and a job that is processed or gone are gone.
      const remaining = (snapshotAfter['{q}:dlq'] as string[]).map((raw) => {
        try {
          return `${(JSON.parse(raw) as { jobId: string }).jobId}:${ownerOf((JSON.parse(raw) as { data: unknown }).data) ?? '-'}`;
        } catch {
          return raw;
        }
      });
      expect(remaining).toEqual(['vanished:user_kept', 'foreign:user_kept', 'beyond:user_erased', 'active:-', 'not json at all', 'somebody-else:user_kept']);
    });

    it('removes a user whole, across more jobs and letters than one batch, in a handful of round trips', async () => {
      const jobs = Array.from({ length: 1100 }, (_, n) => ({ id: `job${n}`, data: { userId: USER }, state: n % 7 === 0 ? 'active' : 'completed' }));
      const letters = [
        ...jobs.filter((_, n) => n % 3 === 0).map((job) => letter(job.id, USER)),
        ...Array.from({ length: 600 }, (_, n) => letter(`gone${n}`, USER)),
        ...Array.from({ length: 600 }, (_, n) => letter(`other${n}`, `user_${n % 9}`)),
      ];
      const processed = new Set(jobs.map((job) => job.id));

      const { left, expectedLeft, trips, snapshotBefore, snapshotAfter, after } = await forgetOnBoth({ jobs, letters }, processed);

      expect(left).toEqual(expectedLeft);
      expect(left).toEqual(jobs.filter((job) => job.state === 'active').map((job) => job.id));
      expect(snapshotAfter).toEqual(snapshotBefore);
      // No letter of the user is left: every one named a processed or a gone job.
      const letterOwners = (await admin.lrange(after.dlqKey, 0, -1)).map((raw) => ownerOf((JSON.parse(raw) as { data: unknown }).data));
      expect(letterOwners).not.toContain(USER);
      expect(letterOwners).toHaveLength(600);
      // Reads and removals go a batch at a time: no command is sent for a single job or letter.
      expect(trips.trips).toBeLessThanOrEqual(20);
      expect(trips.names).not.toContain('hget');
      expect(trips.names.filter((name) => name === 'lrange')).toHaveLength(1);
    }, 20_000);

    it('deletes the index when no job is left, and keeps the jobs of a user it does not name', async () => {
      const input: Seed = {
        jobs: [{ id: 'only', data: { userId: USER }, state: 'completed' }],
        letters: [letter('only', USER)],
      };
      const { left, snapshotAfter, snapshotBefore } = await forgetOnBoth(input, new Set(['only']));

      expect(left).toEqual([]);
      expect(snapshotAfter).toEqual(snapshotBefore);
      expect(Object.keys(snapshotAfter).filter((name) => name.includes('user_jobs'))).toEqual([]);
    });

    it('does not read the dead-letter list once for each job it removes', async () => {
      const jobs = Array.from({ length: 60 }, (_, n) => ({ id: `job${n}`, data: { userId: USER }, state: 'completed' }));
      const keys = keySpace(`${prefix}scripts:`);
      await seed(keys, { jobs, letters: [letter('job1', USER)] });
      const client = connect();
      await ensureQueueLuaLoaded(client, REMOVE_JOB_LUA_SCRIPT);
      await ensureQueueLuaLoaded(client, REMOVE_JOB_DEAD_LETTERS_LUA_SCRIPT);
      await ensureQueueLuaLoaded(client, CLEANUP_EMPTY_USER_JOBS_INDEX_LUA_SCRIPT);
      const trips = countTrips();

      await forgetUserJobs(client, keys, USER, new Set(jobs.map((job) => job.id)));

      // The removal script gets the job, the six states and the index (8 keys), not the dead-letter key; the letters of the 60 jobs go in one more
      // script (1 key: dead-letter key), and emptying the user's index + 6 per-state sets runs atomically in one 7-key Lua cleanup script.
      expect(trips.evalKeyCounts.filter((count) => count === 8)).toHaveLength(60);
      expect(trips.evalKeyCounts.filter((count) => count !== 8)).toEqual([1, 7]);
    });

    it('takes the removed job out of the per-state sets of its owner and of no other user, without a third read of the job', async () => {
      const keys = keySpace(`${prefix}by-state:`);
      const stem = `${prefix}by-state:{q}:by_state:`;
      const client = connect();
      await seed(keys, {
        jobs: [
          { id: 'mine', data: { userId: USER }, state: 'failed' },
          { id: 'theirs', data: { userId: OTHER }, state: 'failed' },
        ],
        letters: [],
      });
      await admin.zadd(`${stem}${USER}:failed`, '1', 'mine');
      await admin.zadd(`${stem}${OTHER}:failed`, '1', 'theirs');
      await admin.zadd(`${stem}${USER}:cancelled`, '1', 'mine');
      const reads = await admin.info('commandstats').then((text) => Number(/cmdstat_hget:calls=(\d+)/.exec(text)?.[1] ?? 0));

      expect(await removeStoredJob(client, keys, 'mine')).toBe(true);

      expect(await admin.keys(`${stem}*`)).toEqual([`${stem}${OTHER}:failed`]);
      expect(await admin.zrange(`${stem}${OTHER}:failed`, '0', '-1')).toEqual(['theirs']);
      // The owner read in JavaScript and the state read by the script; the script does not read the job a third time.
      const after = await admin.info('commandstats').then((text) => Number(/cmdstat_hget:calls=(\d+)/.exec(text)?.[1] ?? 0));
      expect(after - reads).toBe(2);
    });
  });

  describe('DistributedBullMQAdapter.getJobs', () => {
    it('lists the same jobs in the same order from one pipeline, and leaves out an id whose job is gone', async () => {
      // The adapter closes its client.
      const client = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
      const adapter = new DistributedBullMQAdapter<{ userId: string; n: number }, string>('lists', { redisClient: client, keyPrefix: prefix });
      try {
        const added = [];
        for (let n = 0; n < 30; n += 1) added.push(await adapter.add('convert', { userId: `u${n % 3}`, n }, n % 5 === 0 ? { delay: 60_000 } : {}));
        await adapter.cancelJob(added[1].id);
        await adapter.cancelJob(added[2].id);
        await admin.sadd(`${prefix}{lists}:completed`, 'job_that_is_gone');
        const types = ['waiting', 'delayed', 'cancelled', 'completed'] as const;
        const waiting = await admin.zrange(`${prefix}{lists}:waiting`, '0', '-1');
        const delayed = await admin.zrange(`${prefix}{lists}:delayed`, '0', '-1');
        const cancelled = await admin.smembers(`${prefix}{lists}:cancelled`);
        const expected = [...new Set([...waiting, ...delayed, ...cancelled, 'job_that_is_gone'])];
        expect(expected.length).toBe(31);

        const trips = countTrips();
        const listed = await adapter.getJobs([...types]);

        expect(listed.map((job) => job.id)).toEqual(expected.filter((id) => id !== 'job_that_is_gone'));
        expect(listed).toHaveLength(30);
        expect(listed.every((job) => job !== undefined && job.data.n >= 0)).toBe(true);
        // One read for each state and one pipeline for the hashes, not a round trip for each job.
        expect(trips.trips).toBeLessThanOrEqual(types.length + 2);
        expect(trips.names.filter((name) => name === 'hgetall')).toHaveLength(31);
        const page = await adapter.getJobs([...types], 2, 4);
        expect(page.map((job) => job.id)).toEqual(expected.slice(2, 5).filter((id) => id !== 'job_that_is_gone'));
      } finally {
        await adapter.close();
      }
    });
  });

  describe('RedisGraphScheduler.graphsOfUser', () => {
    it('finds the graphs of the user with one pipeline for each page of the scan', async () => {
      const client = connect();
      const scheduler = new RedisGraphScheduler({ redisClient: client, keyPrefix: prefix });
      const pipeline = admin.pipeline();
      const mine: string[] = [];
      for (let n = 0; n < 700; n += 1) {
        const owner = n % 4 === 0 ? 'user_erased' : `user_${n % 9}`;
        if (owner === 'user_erased') mine.push(`g${n}`);
        pipeline.hset(`${prefix}graph:{g${n}}`, 'owner', owner, 'status', 'running');
        pipeline.hset(`${prefix}graph:{g${n}}:nodes`, 'a', 'x');
      }
      await pipeline.exec();
      const trips = countTrips();

      const found = await scheduler.graphsOfUser('user_erased');

      expect(found).toEqual([...mine].sort((a, b) => a.localeCompare(b)));
      expect(trips.names.filter((name) => name === 'hget')).toHaveLength(700);
      const scans = trips.names.filter((name) => name === 'scan').length;
      expect(trips.trips).toBeLessThanOrEqual(scans * 2);
    });
  });

  describe('clearKeysMatching', () => {
    it('deletes the keys of the patterns in batches with UNLINK, never with KEYS, and no others', async () => {
      const pipeline = admin.pipeline();
      for (let n = 0; n < 1300; n += 1) pipeline.set(`${prefix}idem:${n}`, '1');
      for (let n = 0; n < 5; n += 1) pipeline.set(`${prefix}sec:${n}`, '1');
      for (let n = 0; n < 5; n += 1) pipeline.set(`${prefix}keep:${n}`, '1');
      await pipeline.exec();
      const client = connect();
      const trips = countTrips();

      await clearKeysMatching(client, [`${prefix}idem:*`, `${prefix}sec:*`]);

      expect((await admin.keys(`${prefix}*`)).sort()).toEqual([0, 1, 2, 3, 4].map((n) => `${prefix}keep:${n}`));
      expect(trips.names).not.toContain('keys');
      expect(trips.names).not.toContain('del');
      expect(trips.names.filter((name) => name === 'unlink').length).toBeGreaterThanOrEqual(3);
    });

    it('is what the idempotency store clears its records with', async () => {
      const client = connect();
      const store = new RedisIdempotencyStore({ redisClient: client });
      await admin.set('idem:query-paths-1', '{}');
      await admin.set('idem:query-paths-2', '{}');
      const trips = countTrips();
      try {
        await store.reset();

        expect(await admin.keys('idem:query-paths-*')).toEqual([]);
        expect(trips.names).not.toContain('keys');
      } finally {
        await admin.del('idem:query-paths-1', 'idem:query-paths-2');
      }
    });
  });

  describe('single-RTT delayed pop, scalar job flags, SCARD ended short-circuit, and linear DAG failure BFS', () => {
    it('promotes due delayed jobs and pops in 1 EVAL command, stores userId/isGraphNode scalars, and short-circuits keepNewestEnded via SCARD', async () => {
      const client = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
      const adapter = new DistributedBullMQAdapter<{ userId?: string; graphId?: string; tag: string }, string>('q1', {
        redisClient: client,
        keyPrefix: prefix,
      });
      try {
        await ensureQueueLuaLoaded(client, POP_NEXT_WAITING_JOB_LUA_SCRIPT);
        const delayed = await adapter.add('convert', { userId: 'u_fast', graphId: 'g_1', tag: 'd1' }, { delay: 15, jobId: 'g_1:n1' });
        const rawHash = await admin.hgetall(`${prefix}{q1}:job:${delayed.id}`);
        expect(rawHash.userId).toBe('u_fast');
        expect(rawHash.isGraphNode).toBe('1');

        // Wait for the job's own due time, not for a guessed span: the pop must find it due on the first try.
        const dueAt = Number(await admin.zscore(`${prefix}{q1}:delayed`, delayed.id));
        for (let left = dueAt - Date.now(); left > 0; left = dueAt - Date.now()) await new Promise((r) => setTimeout(r, left));

        const trips = countTrips();
        const popped = await adapter._popNextWaiting();
        expect(popped?.id).toBe(delayed.id);
        expect(trips.names.filter((name) => name === 'evalsha')).toHaveLength(1);
        expect(trips.names.filter((name) => name === 'eval')).toHaveLength(0);
        vi.restoreAllMocks();

        await adapter._onJobCompleted(popped!, 'ok');
        const keys: QueueKeySpace = {
          jobKey: (id) => `${prefix}{q1}:job:${id}`,
          userJobsKey: (uid) => `${prefix}{q1}:user_jobs:${uid ?? 'none'}`,
          dlqKey: `${prefix}{q1}:dlq`,
          stateKeys: [
            `${prefix}{q1}:waiting`,
            `${prefix}{q1}:delayed`,
            `${prefix}{q1}:active`,
            `${prefix}{q1}:completed`,
            `${prefix}{q1}:failed`,
            `${prefix}{q1}:cancelled`,
          ],
        };
        const scardTrips = countTrips();
        await keepNewestEnded(client, keys, `${prefix}{q1}:completed`, 5);
        expect(scardTrips.names).toContain('scard');
        expect(scardTrips.names).not.toContain('smembers');
        vi.restoreAllMocks();

        const agedScan = await scanEndedBefore(client, keys, `${prefix}{q1}:completed`, Date.now() + 1000, 10, false);
        expect(agedScan.removed).toEqual([delayed.id]);
      } finally {
        await adapter.close();
      }
    });

    it('counts a delay from the wall clock even when the priority clock runs ahead of it', async () => {
      const client = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
      const adapter = new DistributedBullMQAdapter<{ tag: string }, string>('q_skew', { redisClient: client, keyPrefix: prefix });
      try {
        // A burst of timestamps in one millisecond pushes the priority clock far ahead of Date.now().
        for (let n = 0; n < 5_000; n += 1) getMonotonicPriorityTimestamp();
        const delayed = await adapter.add('convert', { tag: 'late' }, { delay: 15 });
        const returnedAt = Date.now();
        const dueAt = Number(await admin.zscore(`${prefix}{q_skew}:delayed`, delayed.id));
        // The due time was taken before add returned, so it cannot lie more than the delay past the moment add returned.
        expect(dueAt).toBeLessThanOrEqual(returnedAt + 15);
      } finally {
        await adapter.close();
      }
    });

    it('skips deep descendant chains under continue failure policy in RedisGraphScheduler', async () => {
      const client = connect();
      const enqueuedNodes: string[] = [];
      const scheduler = new RedisGraphScheduler({
        redisClient: client,
        keyPrefix: prefix,
        enqueueNode: async (_gid, nodeId) => {
          enqueuedNodes.push(nodeId);
        },
        cancelNode: async () => false,
      });
      const chainLen = 60;
      const nodes: Record<string, GraphNode> = {
        n0: { op: 'import.upload', storageKey: 'uploads/test/in.txt' },
      };
      for (let i = 1; i < chainLen; i++) {
        nodes[`n${i}`] = { op: 'convert', input: `n${i - 1}`, targetFormat: 'pdf' };
      }
      const graph: JobGraph = { failurePolicy: 'continue', nodes };
      const created = await scheduler.initGraph('g_chain', sealGraph('g_chain', graph), { ownerUserId: 'u_dag' });
      expect(created.status).toBe('running');
      expect(enqueuedNodes).toEqual(['n0']);

      const outcome = await scheduler.onNodeFailed('g_chain', 'n0', 'bad source');
      expect(outcome.graphStatus).toBe('completed');
      expect(outcome.skippedNodeIds).toHaveLength(chainLen - 1);
    });
  });
});
