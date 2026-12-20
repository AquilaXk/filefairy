import crypto from 'node:crypto';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DistributedBullMQAdapter, Queue } from '../src/lib/queue/bullmq-engine';
import { RedisGraphScheduler } from '../src/lib/queue/graph';
import { sealGraph } from '../src/lib/queue/graph/node-jobs';
import { QueueUnavailableError } from '../src/lib/types';

/**
 * The jobs of a user are listed from the ids of the user's index in windows, newest first: the hash of a job that is not wanted (another
 * state, or left out by the caller) is never transferred, the read stops once the page is full, and an id whose job is gone leaves
 * the index in the same step. The in-memory queue answers the same lists. Like the other Redis suites it runs when REDIS_URL is set.
 */
const REDIS_URL = process.env.REDIS_URL;

interface Data {
  userId: string;
  name: string;
  graphId?: string;
  tag?: string;
}
/** `node`: a graph node job (an id of the form `<graph>:<node>`); `bare`: a job that carries a graph id under an id without a colon. */
type Plan = { name: string; state: 'waiting' | 'active' | 'completed' | 'failed'; graph?: 'node' | 'bare' };

// skip-ok: mode selection. The shards run without REDIS_URL; the Redis-mode CI step (npm run test:redis) sets it and runs this file.
describe.skipIf(!REDIS_URL)('the windowed list of a user\'s jobs in Redis', () => {
  let keyPrefix: string;
  let admin: Redis;
  let client: Redis;
  let queue: DistributedBullMQAdapter<Data, string>;
  let user: string;

  beforeEach(() => {
    keyPrefix = `user-job-list-${crypto.randomBytes(6).toString('hex')}:`;
    user = `user-${crypto.randomUUID()}`;
    admin = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    client = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    queue = new DistributedBullMQAdapter<Data, string>('lists', { redisClient: client, keyPrefix });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const keys = await admin.keys(`${keyPrefix}*`);
    if (keys.length > 0) await admin.del(...keys);
    await admin.quit();
    await client.quit();
  });

  const jobKey = (id: string) => `${keyPrefix}{lists}:job:${id}`;

  /** Adds the jobs oldest first and puts each in the state the plan says, in Redis and in a memory queue that gets the same jobs. */
  async function seed(plan: Plan[], owner = user): Promise<{ ids: string[]; memory: Queue<Data, string> }> {
    const memory = new Queue<Data, string>('memory');
    const ids: string[] = [];
    for (const [n, step] of plan.entries()) {
      const data: Data = { userId: owner, name: step.name, ...(step.graph ? { graphId: `graph-${n}` } : {}) };
      const job = await queue.add('convert', data, { jobId: `job-${owner.slice(-6)}-${String(n).padStart(4, '0')}${step.graph === 'node' ? ':convert' : ''}` });
      await admin.hset(jobKey(job.id), 'state', step.state);
      const mirror = await memory.add('convert', data, { jobId: job.id });
      mirror.state = step.state;
      mirror.timestamp = n + 1;
      ids.push(job.id);
      // The score of a job is its creation time: space them so the order is the order of adding.
      await admin.zadd(queue.getUserJobsKey(owner), n + 1, job.id);
    }
    return { ids, memory };
  }

  const names = (jobs: { data: Data }[]) => jobs.map((job) => job.data.name);

  it('answers the same lists as the in-memory queue for any states, page and exclusion', async () => {
    const plan: Plan[] = Array.from({ length: 40 }, (_, n) => ({
      name: `j${n}`,
      state: (['completed', 'waiting', 'failed', 'active'] as const)[n % 4],
      graph: n % 5 === 0 ? (n % 10 === 0 ? 'node' : 'bare') : undefined,
    }));
    const { memory } = await seed(plan);

    for (const states of [undefined, ['waiting'], ['waiting', 'active'], ['completed', 'failed']] as const) {
      for (const [limit, offset] of [[5, 0], [7, 3], [100, 0], [3, 30]] as const) {
        for (const exclude of [undefined, { excludeGraphNodes: true }]) {
          const expected = await memory.getJobsByUser(user, states as never, limit, offset, exclude);
          const actual = await queue.getJobsByUser(user, states as never, limit, offset, exclude);
          expect(names(actual)).toEqual(names(expected));
        }
      }
    }
  });

  it('leaves the node jobs of graphs out on the server when the caller asks, and counts the page without them', async () => {
    await seed(Array.from({ length: 120 }, (_, n) => ({ name: `j${n}`, state: 'completed', graph: n % 3 !== 0 ? 'node' : undefined })));
    const replies: number[] = [];
    const evalOf = client.eval.bind(client) as (...args: unknown[]) => Promise<unknown>;
    const evalshaOf = client.evalsha.bind(client) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(client, 'evalsha').mockImplementation(async (...args: unknown[]) => {
      const reply = (await evalshaOf(...args)) as unknown[];
      if (Array.isArray(reply)) replies.push(reply.length);
      return reply as never;
    });
    vi.spyOn(client, 'eval').mockImplementation(async (...args: unknown[]) => {
      const reply = (await evalOf(...args)) as unknown[];
      if (Array.isArray(reply)) replies.push(reply.length);
      return reply as never;
    });

    const page = await queue.getJobsByUser(user, undefined, 10, 0, { excludeGraphNodes: true });

    expect(page).toHaveLength(10);
    expect(page.every((job) => !job.data.graphId)).toBe(true);
    // The first window is 50 ids, of which a third are plain jobs: the others were not transferred.
    expect(replies[0]).toBeLessThanOrEqual(17);
    expect(await queue.getJobsByUser(user, undefined, 200, 0)).toHaveLength(120);
  });

  it('reads the ids once and one window of jobs for a page that fits in it, and sends no job of another state', async () => {
    await seed(Array.from({ length: 300 }, (_, n) => ({ name: `j${n}`, state: n % 10 === 0 ? 'waiting' : 'completed' })));
    // Warm both LIST_USER_JOBS scripts so the read-trip check measures steady-state EVALSHA execution.
    await queue.getJobsByUser(user, undefined, 1, 0);
    await queue.getJobsByUser(user, ['waiting', 'completed'], 1, 0);
    const names: string[] = [];
    const evalArgs: unknown[][] = [];
    const prototype = Redis.prototype as unknown as { sendCommand: (this: unknown, command: { name: string; args: unknown[] }, ...rest: unknown[]) => unknown };
    const real = prototype.sendCommand;
    vi.spyOn(prototype, 'sendCommand').mockImplementation(function (this: unknown, command, ...rest) {
      names.push(command.name);
      if (command.name === 'evalsha' || command.name === 'eval') evalArgs.push(command.args);
      return real.call(this, command, ...rest);
    });

    const page = await queue.getJobsByUser(user, undefined, 5, 0);
    expect(page).toHaveLength(5);
    expect(names.filter((name) => name !== 'hgetall')).toEqual(['zrevrange', 'evalsha']);
    expect(evalArgs[0].length).toBeLessThan(70);

    names.length = 0;
    const waiting = await queue.getJobsByUser(user, ['waiting'], 5, 0);
    expect(waiting).toHaveLength(5);
    expect(names).toEqual(['zrevrange', 'evalsha']);
  });

  it('never lists the job of another user, not even one that a damaged index names', async () => {
    const other = `user-${crypto.randomUUID()}`;
    const { ids } = await seed([{ name: 'mine', state: 'completed' }]);
    const { ids: theirs } = await seed([{ name: 'theirs', state: 'completed' }], other);
    await admin.zadd(queue.getUserJobsKey(user), 1000, theirs[0]);

    expect(names(await queue.getJobsByUser(user))).toEqual(['mine']);
    expect(names(await queue.getJobsByUser(other))).toEqual(['theirs']);
    expect(ids).toHaveLength(1);
  });

  it('drops the id of a gone job from the index and keeps a job that has no state field as waiting', async () => {
    const { ids } = await seed([
      { name: 'kept', state: 'completed' },
      { name: 'gone', state: 'completed' },
      { name: 'legacy', state: 'completed' },
    ]);
    await admin.del(jobKey(ids[1]));
    await admin.hdel(jobKey(ids[2]), 'state');

    expect(names(await queue.getJobsByUser(user, ['waiting']))).toEqual(['legacy']);
    expect(names(await queue.getJobsByUser(user))).toEqual(['legacy', 'kept']);
    expect(await admin.zscore(queue.getUserJobsKey(user), ids[1])).toBeNull();
  });

  it('keeps an id whose job a new add put back, since the check is made in the step that drops', async () => {
    const { ids } = await seed([{ name: 'again', state: 'completed' }]);
    await admin.del(jobKey(ids[0]));
    await queue.add('convert', { userId: user, name: 'again' }, { jobId: ids[0] });

    expect(names(await queue.getJobsByUser(user))).toEqual(['again']);
    expect(await admin.zscore(queue.getUserJobsKey(user), ids[0])).not.toBeNull();
  });

  it('reads tag via Lua summaryOnly HMGET, schedules dependsOn, and removes graph from user_graphs on deleteGraph', async () => {
    await queue.add('convert', { userId: user, name: 'tagged-a', tag: 'batch-alpha' });
    await queue.add('convert', { userId: user, name: 'tagged-b', tag: 'batch-beta' });

    const summaryJobs = await queue.getJobsByUser(user, ['waiting'], 10, 0, { summaryOnly: true });
    expect(summaryJobs.map((j) => j.data.tag).sort()).toEqual(['batch-alpha', 'batch-beta']);

    const enqueuedNodes: string[] = [];
    const scheduler = new RedisGraphScheduler({
      redisClient: client,
      keyPrefix,
      enqueueNode: async (_gid, nodeId) => {
        enqueuedNodes.push(nodeId);
      },
    });
    const graphId = `g_redis_${crypto.randomBytes(4).toString('hex')}`;
    const graph = sealGraph(graphId, {
      failurePolicy: 'fail_fast',
      nodes: {
        first: { op: 'import.upload', storageKey: `uploads/${user}/a.txt` },
        second: { op: 'import.upload', storageKey: `uploads/${user}/b.txt`, dependsOn: ['first'] },
      },
    });
    await scheduler.initGraph(graphId, graph, {
      ownerUserId: user,
      tag: 'graph-tag-one',
      originalFilename: 'a.txt',
    });
    expect(enqueuedNodes).toEqual(['first']);

    const summaries = await scheduler.listGraphSummariesOfUser(user, 10);
    expect(summaries).toHaveLength(1);
    expect(summaries[0].tag).toBe('graph-tag-one');

    await scheduler.onNodeCompleted(graphId, 'first', [`uploads/${user}/a.txt`], 0);
    expect(enqueuedNodes).toEqual(['first', 'second']);

    expect(await admin.zscore(scheduler.userGraphsKey(user), graphId)).not.toBeNull();
    expect(await scheduler.deleteGraph(graphId)).toBe(true);
    expect(await scheduler.getGraphState(graphId)).toBeUndefined();
    expect(await admin.zscore(scheduler.userGraphsKey(user), graphId)).toBeNull();
  });

  it('seeks via ZREVRANGEBYSCORE for keyset cursor and pushes tag filter into Redis without 500-item truncation', async () => {
    const total = 40;
    for (let n = 0; n < total; n++) {
      const id = `job-cur-${String(n).padStart(4, '0')}`;
      const ts = 1_700_000_000_000 + Math.floor(n / 2) * 1000;
      const tag = n % 3 === 0 ? 'alpha' : 'beta';
      await queue.add('convert', { userId: user, name: `n${n}`, tag }, { jobId: id });
      await admin.hset(jobKey(id), 'timestamp', String(ts), 'state', 'completed');
      await admin.zadd(queue.getUserJobsKey(user), ts, id);
      await admin.zadd(`${keyPrefix}{lists}:by_state:${user}:completed`, ts, id);
      await admin.zrem(`${keyPrefix}{lists}:by_state:${user}:waiting`, id);
    }

    const firstPage = await queue.getJobsByUser(user, ['completed'], 5, 0, { summaryOnly: true, tag: 'alpha' });
    expect(firstPage).toHaveLength(5);
    expect(firstPage.every((j) => j.data.tag === 'alpha')).toBe(true);

    const last = firstPage[firstPage.length - 1];
    const secondPage = await queue.getJobsByUser(user, ['completed'], 5, 0, {
      summaryOnly: true,
      tag: 'alpha',
      before: { createdAt: last.timestamp, id: last.id },
    });
    expect(secondPage).toHaveLength(5);
    expect(secondPage.every((j) => j.data.tag === 'alpha')).toBe(true);
    expect(secondPage.every((j) => j.timestamp < last.timestamp || (j.timestamp === last.timestamp && j.id < last.id))).toBe(true);

    // Multi-state cursor + tag query exercises LIST_USER_JOBS_BY_STATE_LUA_SCRIPT with ZREVRANGEBYSCORE.
    const multiPage = await queue.getJobsByUser(user, ['waiting', 'completed'], 5, 0, {
      summaryOnly: true,
      tag: 'alpha',
      before: { createdAt: last.timestamp, id: last.id },
    });
    expect(multiPage.map((j) => j.id)).toEqual(secondPage.map((j) => j.id));

    // Unfiltered cursor query exercises LIST_USER_JOBS_CURSOR_LUA_SCRIPT on user_jobs.
    const unfilteredSecond = await queue.getJobsByUser(user, undefined, 5, 0, {
      summaryOnly: true,
      before: { createdAt: last.timestamp, id: last.id },
    });
    expect(unfilteredSecond).toHaveLength(5);
    expect(
      unfilteredSecond.every((j) => j.timestamp < last.timestamp || (j.timestamp === last.timestamp && j.id < last.id))
    ).toBe(true);

    // RedisGraphScheduler.listGraphSummariesOfUser pushes cursor + tag before loading node hashes.
    const scheduler = new RedisGraphScheduler({
      redisClient: client,
      keyPrefix,
      enqueueNode: async () => undefined,
    });
    const graphIds: string[] = [];
    const baseGraphTs = Date.now() - 10_000;
    for (let i = 0; i < 6; i++) {
      const gid = `g_cur_${String(i).padStart(2, '0')}`;
      await scheduler.initGraph(
        gid,
        sealGraph(gid, { nodes: { src: { op: 'import.upload', storageKey: `uploads/${user}/g_${i}.txt` } } }),
        {
          ownerUserId: user,
          tag: i % 2 === 0 ? 'g-even' : 'g-odd',
          createdAt: baseGraphTs + Math.floor(i / 2) * 1000,
        }
      );
      graphIds.push(gid);
    }
    const gPage1 = await scheduler.listGraphSummariesOfUser(user, 2, undefined, { tag: 'g-even' });
    expect(gPage1.map((g) => g.graphId)).toEqual(['g_cur_04', 'g_cur_02']);
    const gPage2 = await scheduler.listGraphSummariesOfUser(user, 2, undefined, {
      tag: 'g-even',
      before: { createdAt: gPage1[1].createdAt, id: gPage1[1].graphId },
    });
    expect(gPage2.map((g) => g.graphId)).toEqual(['g_cur_00']);
  });

  it('paginates cleanly across >1024 non-matching tags and interleaved stale keys without duplicates or gaps', async () => {
    const userKey = queue.getUserJobsKey(user);
    const completedKey = `${keyPrefix}{lists}:by_state:${user}:completed`;
    const baseTs = 1_700_100_000_000;
    const expectedHits: string[] = [];

    // Seed 1,150 entries via pipeline: 1,140 non-matching (100 of them stale/missing hashes) + 10 target-tagged jobs deep in the ZSET.
    const pipe = admin.pipeline();
    for (let n = 0; n < 1150; n++) {
      const id = `stress-${String(n).padStart(4, '0')}`;
      const ts = baseTs + n;
      const isHit = n < 10;
      const isStale = !isHit && n % 11 === 0;
      pipe.zadd(userKey, ts, id);
      pipe.zadd(completedKey, ts, id);
      if (!isStale) {
        pipe.hset(jobKey(id), {
          id,
          name: 'convert',
          state: 'completed',
          progress: '100',
          timestamp: String(ts),
          userId: user,
          isGraphNode: '0',
          isTransientSync: '0',
          tag: isHit ? 'needle' : '',
          data: JSON.stringify({ userId: user, name: id, ...(isHit ? { tag: 'needle' } : {}) }),
        });
      }
      if (isHit) expectedHits.push(id);
    }
    await pipe.exec();
    expectedHits.reverse(); // descending

    // 1. Unfiltered path (LIST_USER_JOBS_CURSOR_LUA_SCRIPT) crosses MAX_SCAN=1024 boundary with stale removal.
    const unfilteredP1 = await queue.getJobsByUser(user, undefined, 4, 0, { summaryOnly: true, tag: 'needle' });
    expect(unfilteredP1.map((j) => j.id)).toEqual(expectedHits.slice(0, 4));
    const unfilteredP2 = await queue.getJobsByUser(user, undefined, 4, 0, {
      summaryOnly: true,
      tag: 'needle',
      before: { createdAt: unfilteredP1[3].timestamp, id: unfilteredP1[3].id },
    });
    expect(unfilteredP2.map((j) => j.id)).toEqual(expectedHits.slice(4, 8));
    const unfilteredP3 = await queue.getJobsByUser(user, undefined, 4, 0, {
      summaryOnly: true,
      tag: 'needle',
      before: { createdAt: unfilteredP2[3].timestamp, id: unfilteredP2[3].id },
    });
    expect(unfilteredP3.map((j) => j.id)).toEqual(expectedHits.slice(8, 10));

    // 2. Multi-state path (LIST_USER_JOBS_BY_STATE_LUA_SCRIPT) returns the exact same sequence.
    const multiP1 = await queue.getJobsByUser(user, ['waiting', 'completed'], 6, 0, { summaryOnly: true, tag: 'needle' });
    expect(multiP1.map((j) => j.id)).toEqual(expectedHits.slice(0, 6));
    const multiP2 = await queue.getJobsByUser(user, ['waiting', 'completed'], 6, 0, {
      summaryOnly: true,
      tag: 'needle',
      before: { createdAt: multiP1[5].timestamp, id: multiP1[5].id },
    });
    expect(multiP2.map((j) => j.id)).toEqual(expectedHits.slice(6, 10));
  });

  it('wraps zrevrangebyscore failures as QueueUnavailableError and does not skip graphs after a corrupt summary entry', async () => {
    const scheduler = new RedisGraphScheduler({
      redisClient: client,
      keyPrefix,
      enqueueNode: async () => undefined,
    });
    const baseTs = Date.now() - 20_000;
    for (let i = 0; i < 6; i++) {
      const gid = `g_corr_${String(i).padStart(2, '0')}`;
      await scheduler.initGraph(
        gid,
        sealGraph(gid, { nodes: { src: { op: 'import.upload', storageKey: `uploads/${user}/c_${i}.txt` } } }),
        { ownerUserId: user, createdAt: baseTs + i * 1000 }
      );
    }
    // Corrupt g_corr_04's node JSON so it throws GraphStateCorruptError after matching meta filter (limit=3, page=50).
    await admin.hset(`${keyPrefix}graph:{g_corr_04}:nodes`, 'src', '{not-json');

    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const listed = await scheduler.listGraphSummariesOfUser(user, 3);
      // Should return g_corr_05, g_corr_03, g_corr_02 without skipping g_corr_02..g_corr_00!
      expect(listed.map((g) => g.graphId)).toEqual(['g_corr_05', 'g_corr_03', 'g_corr_02']);
    } finally {
      consoleSpy.mockRestore();
    }

    vi.spyOn(client, 'zrevrangebyscore').mockRejectedValueOnce(new Error('Connection is closed.'));
    await expect(
      scheduler.listGraphSummariesOfUser(user, 2, undefined, { before: { createdAt: baseTs + 5000, id: 'g_corr_05' } })
    ).rejects.toBeInstanceOf(QueueUnavailableError);
  });
});
