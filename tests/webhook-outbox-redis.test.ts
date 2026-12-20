import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import Redis from 'ioredis';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DistributedBullMQAdapter, Worker } from '../src/lib/queue/bullmq-engine';
import { attachJobLifecycleListeners } from '../src/lib/queue/conversion-queue';
import { RedisGraphScheduler } from '../src/lib/queue/graph';
import { sealGraph } from '../src/lib/queue/graph/node-jobs';
import { NODE_COMPLETED_LUA_SCRIPT } from '../src/lib/queue/graph/lua-scripts';
import { webhookDispatcher } from '../src/lib/api-keys/webhook-dispatcher';
import { WebhookCircuitBreaker, circuitRedisKey } from '../src/lib/api-keys/webhook-circuit-breaker';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { sealWebhookSecret } from '../src/lib/security/sealed-webhook-secret';
import {
  CLAIM_OUTBOX_RECORDS_LUA,
  drainAllWebhookOutbox,
  drainRedisWebhookOutbox,
  readPendingMemoryWebhookOutbox,
  REMOVE_OUTBOX_RECORD_LUA,
  webhookOutboxClaimKey,
  webhookOutboxPendingKey,
} from '../src/lib/api-keys/webhook-outbox';
import { STALLED_JOB_FAILURE_REASON } from '../src/lib/queue/bullmq-constants';
import { ADD_JOB_LUA_SCRIPT } from '../src/lib/queue/lua-scripts';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';

const REDIS_URL = process.env.REDIS_URL;
const CRASH_CHILD = path.join(__dirname, 'helpers', 'webhook-outbox-crash-child.ts');
const COMPLETED: ConversionJobResult = {
  jobId: 'job',
  status: 'completed',
  resultKey: 'results/job/out.pdf',
  downloadUrl: '/api/storage/file/results/job/out.pdf',
  filename: 'out.pdf',
  mimeType: 'application/pdf',
  size: 12,
  durationMs: 3,
};

function keyOf(prefix: string, queueName: string, suffix: string): string {
  return `${prefix}{${queueName}}:${suffix}`;
}

function parseRecords(raw: Record<string, string>): Record<string, unknown>[] {
  return Object.values(raw).map((entry) => JSON.parse(entry) as Record<string, unknown>);
}

const CREATED_JOB_DATA = {
  jobId: '',
  originalFilename: 'new.txt',
  sourceFormat: 'txt',
  targetFormat: 'pdf',
  fileSize: 4,
  options: {},
  userId: 'user_created_outbox',
  webhookUrl: 'https://hooks.example.com/created',
  webhookSecret: 'whsec_created',
  webhookKeyId: 'key_created',
};

function runCrashChild(args: string[]): Promise<NodeJS.Signals | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CRASH_CHILD, ...args], {
      cwd: path.resolve(__dirname, '..'),
      env: process.env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('exit', (_code, signal) => {
      if (signal === null) reject(new Error(`the crash-test child ended before the kill: ${stderr}`));
      else resolve(signal);
    });
  });
}

// skip-ok: mode selection. The shards run without REDIS_URL; the Redis-mode CI step (npm run test:redis) sets it and runs this file.
describe.skipIf(!REDIS_URL)('webhook outbox on a real Redis server', () => {
  let keyPrefix: string;
  let admin: Redis;

  beforeEach(() => {
    keyPrefix = `outbox-test-${crypto.randomBytes(6).toString('hex')}:`;
    admin = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const keys = await admin.keys(`${keyPrefix}*`);
    if (keys.length > 0) await admin.del(...keys);
    await admin.quit();
  });

  it('keeps the completed result and webhook outbox record together, and retries the delivery after a queue failure', async () => {
    const queueName = 'outbox-retry';
    const client = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    const adapter = new DistributedBullMQAdapter<ConversionJobData, ConversionJobResult>(queueName, { redisClient: client, keyPrefix });
    const worker = new Worker(adapter, async (job) => ({ ...COMPLETED, jobId: job.id }), { concurrency: 1 });
    attachJobLifecycleListeners(worker);
    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockRejectedValue(new Error('webhook queue down'));
    try {
      const job = await adapter.add(
        'convert',
        {
          jobId: '',
          originalFilename: 'a.txt',
          sourceFormat: 'txt',
          targetFormat: 'pdf',
          fileSize: 4,
          options: {},
          userId: 'user_redis_outbox',
          webhookUrl: 'https://hooks.example.com/redis-outbox',
          webhookSecret: 'whsec_redis_outbox',
          webhookKeyId: 'key_redis',
        },
        { attempts: 1 }
      );
      const jobKey = keyOf(keyPrefix, queueName, `job:${job.id}`);
      const outboxKey = `${jobKey}:webhook_outbox`;
      await vi.waitFor(async () => {
        const stored = await admin.hgetall(jobKey);
        expect(stored.state).toBe('completed');
        const outbox = await admin.hgetall(outboxKey);
        expect(Object.values(outbox).map((raw) => JSON.parse(raw).event)).toEqual(['job.completed']);
      });
      const [record] = Object.values(await admin.hgetall(outboxKey)).map((raw) => JSON.parse(raw) as Record<string, unknown>);
      expect(record).toMatchObject({ event: 'job.completed', sourceId: job.id, attempts: 1 });

      enqueue.mockResolvedValue({ id: 'job_spy' } as never);
      const restartClient = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
      try {
        await drainAllWebhookOutbox(restartClient, { force: true });
      } finally {
        await restartClient.quit();
      }

      expect(enqueue).toHaveBeenCalledTimes(2);
      const [url, event, payload, secret, options] = enqueue.mock.calls[1];
      expect([url, event, secret]).toEqual(['https://hooks.example.com/redis-outbox', 'job.completed', 'whsec_redis_outbox']);
      expect(payload).toMatchObject({ jobId: job.id, status: 'completed' });
      expect(options).toEqual({ deliveryId: expect.stringMatching(/^wh_/), ownerUserId: 'user_redis_outbox', ownerKeyId: 'key_redis' });
      expect(await admin.exists(outboxKey)).toBe(0);
      expect((await adapter.getJob(job.id))?.state).toBe('completed');
    } finally {
      await worker.close();
      await client.quit();
    }
  });

  it('recovers a completed job webhook from the outbox after the completing process dies before queueing it', async () => {
    const queueName = 'outbox-crash';
    const jobId = `job_crash_${crypto.randomBytes(4).toString('hex')}`;
    const signal = await runCrashChild([REDIS_URL as string, keyPrefix, queueName, jobId]);
    expect(signal).toBe('SIGKILL');

    const jobKey = keyOf(keyPrefix, queueName, `job:${jobId}`);
    const outboxKey = `${jobKey}:webhook_outbox`;
    expect((await admin.hgetall(jobKey)).state).toBe('completed');
    const records = Object.values(await admin.hgetall(outboxKey)).map((raw) => JSON.parse(raw) as Record<string, unknown>);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: 'job.completed', sourceId: jobId, attempts: 0 });

    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'job_spy' } as never);
    const recoveryClient = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    try {
      await drainAllWebhookOutbox(recoveryClient, { force: true });
    } finally {
      await recoveryClient.quit();
    }

    expect(enqueue).toHaveBeenCalledTimes(1);
    const [url, event, payload, secret, options] = enqueue.mock.calls[0];
    expect([url, event, secret]).toEqual(['https://hooks.example.com/crash', 'job.completed', 'whsec_crash']);
    expect(payload).toMatchObject({ jobId, status: 'completed', filename: 'out.pdf' });
    expect(options).toEqual({ deliveryId: expect.stringMatching(/^wh_/), ownerUserId: 'user_outbox_crash', ownerKeyId: undefined });
    expect(await admin.exists(outboxKey)).toBe(0);
  });

  it('stores the job.created record in the call that adds the job, and recovers it after the adding process dies', async () => {
    const queueName = 'outbox-created-crash';
    const jobId = `job_created_${crypto.randomBytes(4).toString('hex')}`;
    // The child dies at the first step after the add script returned, before any JavaScript ran for the event.
    const signal = await runCrashChild([REDIS_URL as string, keyPrefix, queueName, jobId, 'created']);
    expect(signal).toBe('SIGKILL');

    const jobKey = keyOf(keyPrefix, queueName, `job:${jobId}`);
    const outboxKey = `${jobKey}:webhook_outbox`;
    expect((await admin.hgetall(jobKey)).state).toBe('waiting');
    const records = parseRecords(await admin.hgetall(outboxKey));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: 'job.created', source: 'job', sourceId: jobId, attempts: 0 });

    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'job_spy' } as never);
    const recoveryClient = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    try {
      await drainAllWebhookOutbox(recoveryClient, { force: true });
    } finally {
      await recoveryClient.quit();
    }

    expect(enqueue).toHaveBeenCalledTimes(1);
    const [url, event, payload, secret, options] = enqueue.mock.calls[0];
    expect([url, event, secret]).toEqual(['https://hooks.example.com/crash', 'job.created', 'whsec_crash']);
    expect(payload).toEqual({
      jobId,
      status: 'waiting',
      createdAt: expect.any(Number),
      sourceFormat: 'txt',
      targetFormat: 'pdf',
      originalFilename: 'crash.txt',
    });
    expect(options).toEqual({ deliveryId: expect.stringMatching(/^wh_/), ownerUserId: 'user_outbox_crash', ownerKeyId: undefined });
    expect(await admin.exists(outboxKey)).toBe(0);
  });

  it('queues the job.created webhook of an added job once, and records nothing for a repeat add, a plain add or a sync-wait job', async () => {
    const queueName = 'outbox-created';
    const client = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    const adapter = new DistributedBullMQAdapter<ConversionJobData, ConversionJobResult>(queueName, { redisClient: client, keyPrefix });
    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'job_spy' } as never);
    try {
      const job = await adapter.add('convert', { ...CREATED_JOB_DATA }, { jobId: 'job_created_once', recordCreatedWebhook: true });
      expect(enqueue).toHaveBeenCalledTimes(1);
      const [url, event, payload, , options] = enqueue.mock.calls[0];
      expect([url, event]).toEqual(['https://hooks.example.com/created', 'job.created']);
      expect(payload).toMatchObject({ jobId: job.id, status: 'waiting', createdAt: job.timestamp, originalFilename: 'new.txt' });
      expect(options).toEqual({ deliveryId: expect.stringMatching(/^wh_/), ownerUserId: 'user_created_outbox', ownerKeyId: 'key_created' });
      const jobKey = keyOf(keyPrefix, queueName, `job:${job.id}`);
      expect(await admin.exists(`${jobKey}:webhook_outbox`)).toBe(0);
      // The flag asks for the record; it is not stored with the job.
      expect(JSON.parse((await admin.hgetall(jobKey)).opts)).not.toHaveProperty('recordCreatedWebhook');

      await adapter.add('convert', { ...CREATED_JOB_DATA }, { jobId: 'job_created_once', recordCreatedWebhook: true });
      await adapter.add('convert', { ...CREATED_JOB_DATA }, { jobId: 'job_created_plain' });
      await adapter.add('convert', { ...CREATED_JOB_DATA, transientSyncWait: true }, { jobId: 'job_created_sync', recordCreatedWebhook: true });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(await admin.keys(`${keyPrefix}*:webhook_outbox`)).toEqual([]);
    } finally {
      await client.quit();
    }
  });

  it('keeps the outbox record of a job.created webhook when the delivery queue refuses it, and retries it later', async () => {
    const queueName = 'outbox-created-retry';
    const client = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    const adapter = new DistributedBullMQAdapter<ConversionJobData, ConversionJobResult>(queueName, { redisClient: client, keyPrefix });
    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockRejectedValue(new Error('webhook queue down'));
    try {
      const job = await adapter.add('convert', { ...CREATED_JOB_DATA }, { jobId: 'job_created_retry', recordCreatedWebhook: true });
      const outboxKey = `${keyOf(keyPrefix, queueName, `job:${job.id}`)}:webhook_outbox`;
      const [record] = parseRecords(await admin.hgetall(outboxKey));
      expect(record).toMatchObject({ event: 'job.created', sourceId: job.id, attempts: 1 });

      enqueue.mockResolvedValue({ id: 'job_spy' } as never);
      await drainAllWebhookOutbox(client, { force: true });
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(await admin.exists(outboxKey)).toBe(0);
    } finally {
      await client.quit();
    }
  });

  it('refuses an add whose outbox record cannot be read, so no job is stored without its event', async () => {
    const queueName = 'outbox-created-refused';
    const jobKey = keyOf(keyPrefix, queueName, 'job:job_refused');
    const waitingKey = keyOf(keyPrefix, queueName, 'waiting');
    await expect(
      admin.eval(
        ADD_JOB_LUA_SCRIPT,
        4,
        jobKey,
        waitingKey,
        keyOf(keyPrefix, queueName, 'delayed'),
        keyOf(keyPrefix, queueName, 'user_jobs:none'),
        'job_refused',
        '0',
        '0',
        '1000',
        '1000',
        '',
        keyOf(keyPrefix, queueName, 'events'),
        keyOf(keyPrefix, queueName, 'job:job_refused:events'),
        '{this is not json',
        'id',
        'job_refused',
        'state',
        'waiting'
      )
    ).rejects.toThrow();
    expect(await admin.exists(jobKey)).toBe(0);
    expect(await admin.exists(waitingKey)).toBe(0);
    expect(await admin.exists(`${jobKey}:webhook_outbox`)).toBe(0);
  });

  it('recovers the job.failed webhook of a job the stalled sweep failed after the sweeping process dies', async () => {
    const queueName = 'outbox-stalled-crash';
    const jobId = `job_stalled_${crypto.randomBytes(4).toString('hex')}`;
    // The child dies right after the sweep script returned, before it reads the failed job or moves it to the dead letters.
    const signal = await runCrashChild([REDIS_URL as string, keyPrefix, queueName, jobId, 'stalled']);
    expect(signal).toBe('SIGKILL');

    const jobKey = keyOf(keyPrefix, queueName, `job:${jobId}`);
    const outboxKey = `${jobKey}:webhook_outbox`;
    expect((await admin.hgetall(jobKey)).state).toBe('failed');
    const records = parseRecords(await admin.hgetall(outboxKey));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      event: 'job.failed',
      source: 'job',
      sourceId: jobId,
      targetUrl: 'https://hooks.example.com/crash',
      secretBinding: jobId,
      ownerUserId: 'user_outbox_crash',
      attempts: 0,
    });

    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'job_spy' } as never);
    const recoveryClient = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    try {
      await drainAllWebhookOutbox(recoveryClient, { force: true });
    } finally {
      await recoveryClient.quit();
    }

    expect(enqueue).toHaveBeenCalledTimes(1);
    const [url, event, payload, secret, options] = enqueue.mock.calls[0];
    expect([url, event, secret]).toEqual(['https://hooks.example.com/crash', 'job.failed', 'whsec_crash']);
    expect(payload).toEqual({ jobId, error: STALLED_JOB_FAILURE_REASON, originalFilename: 'crash.txt' });
    expect(options).toEqual({ deliveryId: expect.stringMatching(/^wh_/), ownerUserId: 'user_outbox_crash', ownerKeyId: undefined });
    expect(await admin.exists(outboxKey)).toBe(0);
  });

  it('queues the job.failed webhook of a stalled job once, with no memory fallback record left by the lifecycle listener', async () => {
    const queueName = 'outbox-stalled-live';
    const client = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    const adapter = new DistributedBullMQAdapter<ConversionJobData, ConversionJobResult>(queueName, { redisClient: client, keyPrefix });
    let worker: Worker<ConversionJobData, ConversionJobResult> | undefined;
    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'job_spy' } as never);
    try {
      const job = await adapter.add('convert', { ...CREATED_JOB_DATA }, { jobId: 'job_stalled_live', attempts: 1 });
      await adapter._popNextWaiting();
      await admin.del(keyOf(keyPrefix, queueName, `heartbeat:${job.id}`));
      const failedJobs = await adapter._recoverStalledJobs();
      expect(failedJobs.map((failed) => failed.id)).toEqual([job.id]);
      // A worker that starts after the sweep has no job to run; it reports the swept job to its listeners as a failure.
      worker = new Worker(adapter, async () => COMPLETED, { concurrency: 1 });
      attachJobLifecycleListeners(worker);
      worker.emit('failed', failedJobs[0], new Error(STALLED_JOB_FAILURE_REASON));
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalled());
      // Give the asynchronous listener time to run; a fallback record would be delivered as a second call.
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(enqueue.mock.calls.map((call) => call[1])).toEqual(['job.failed']);
      expect(enqueue.mock.calls[0][2]).toMatchObject({ jobId: job.id, error: STALLED_JOB_FAILURE_REASON, originalFilename: 'new.txt' });
      expect(readPendingMemoryWebhookOutbox()).toEqual([]);
      expect(await admin.exists(`${keyOf(keyPrefix, queueName, `job:${job.id}`)}:webhook_outbox`)).toBe(0);
    } finally {
      await worker?.close();
      await client.quit();
    }
  });

  it('stores the graph job.created record in the call that initializes the graph, and keeps it for the retry when the delivery queue refuses it', async () => {
    const scheduler = new RedisGraphScheduler({ redisClient: admin, keyPrefix, enqueueNode: async () => undefined });
    const graphId = `graph_created_${crypto.randomBytes(4).toString('hex')}`;
    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockRejectedValue(new Error('webhook queue down'));
    await scheduler.initGraph(
      graphId,
      sealGraph(graphId, { failurePolicy: 'fail_fast', nodes: { up: { op: 'import.upload', storageKey: 'uploads/outbox/b.csv' } } }),
      { ownerUserId: 'user_graph_created', webhookUrl: 'https://hooks.example.com/graph-created', webhookSecret: 'whsec_graph_created', webhookKeyId: 'key_graph' }
    );
    const outboxKey = `${scheduler.graphKeys(graphId).graph}:webhook_outbox`;
    const [record] = parseRecords(await admin.hgetall(outboxKey));
    expect(record).toMatchObject({ event: 'job.created', source: 'graph', sourceId: graphId, attempts: 1 });
    expect(enqueue).toHaveBeenCalledTimes(1);

    enqueue.mockResolvedValue({ id: 'job_spy' } as never);
    await drainAllWebhookOutbox(admin, { force: true });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[1].slice(0, 4)).toEqual([
      'https://hooks.example.com/graph-created',
      'job.created',
      expect.objectContaining({ jobId: graphId, graphId, status: 'running' }),
      'whsec_graph_created',
    ]);
    expect(await admin.exists(outboxKey)).toBe(0);
  });

  it('materializes a graph end webhook left as a Lua outbox marker when the process died before reading the state', async () => {
    const scheduler = new RedisGraphScheduler({ redisClient: admin, keyPrefix, enqueueNode: async () => undefined });
    const graphId = `graph_outbox_crash_${crypto.randomBytes(4).toString('hex')}`;
    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'job_spy' } as never);
    await scheduler.initGraph(
      graphId,
      sealGraph(graphId, { failurePolicy: 'fail_fast', nodes: { up: { op: 'import.upload', storageKey: 'uploads/outbox/a.csv' } } }),
      { ownerUserId: 'user_graph_outbox', webhookUrl: 'https://hooks.example.com/graph-outbox', webhookSecret: 'whsec_graph_outbox', webhookKeyId: 'key_graph' }
    );
    const keys = scheduler.graphKeys(graphId);
    await admin.eval(
      NODE_COMPLETED_LUA_SCRIPT,
      6,
      keys.graph,
      keys.deps,
      keys.children,
      keys.nodes,
      keys.outputs,
      keys.outbox,
      'up',
      JSON.stringify(['uploads/outbox/a.csv']),
      String(Date.now()),
      '1',
      '',
      '',
      ''
    );
    const outboxKey = `${keys.graph}:webhook_outbox`;
    const [marker] = Object.values(await admin.hgetall(outboxKey)).map((raw) => JSON.parse(raw) as Record<string, unknown>);
    expect(marker).toMatchObject({ event: 'graph.completed', sourceId: graphId, secretBinding: graphId });
    expect(marker.payload).toBeUndefined();

    await drainAllWebhookOutbox(admin, { force: true });

    const graphCall = enqueue.mock.calls.find((call) => call[1] === 'graph.completed');
    expect(graphCall).toBeDefined();
    expect(graphCall?.[0]).toBe('https://hooks.example.com/graph-outbox');
    expect(graphCall?.[2]).toMatchObject({
      jobId: graphId,
      graphId,
      status: 'completed',
      nodes: { up: { status: 'completed', outputs: ['uploads/outbox/a.csv'] } },
    });
    expect(graphCall?.[3]).toBe('whsec_graph_outbox');
    expect(graphCall?.[4]).toEqual({ deliveryId: expect.stringMatching(/^wh_/), ownerUserId: 'user_graph_outbox', ownerKeyId: 'key_graph' });
    expect(await admin.exists(outboxKey)).toBe(0);
  });

  it('indexes Lua-written job outbox records in the queue pending SET and drains them without SCAN', async () => {
    const queueName = 'outbox-indexed-drain';
    const adapter = new DistributedBullMQAdapter<ConversionJobData, ConversionJobResult>(queueName, {
      url: REDIS_URL,
      keyPrefix,
    });
    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'job_spy' } as never);
    const scanSpy = vi.spyOn(admin, 'scan');
    try {
      const pendingKey = adapter.getWebhookOutboxPendingKey();
      expect(pendingKey).toBe(keyOf(keyPrefix, queueName, 'webhook_outbox:pending'));

      const jobId = `job_idx_${crypto.randomBytes(4).toString('hex')}`;
      const jobKey = keyOf(keyPrefix, queueName, `job:${jobId}`);
      const outboxKey = `${jobKey}:webhook_outbox`;
      const recordId = `outbox:job:${jobId}:job.created`;
      const createdRecord = {
        id: recordId,
        deliveryId: `wh_idx_${crypto.randomBytes(4).toString('hex')}`,
        event: 'job.created',
        targetUrl: 'https://hooks.example.com/indexed',
        payload: { jobId, status: 'waiting' },
        sealedSecret: sealWebhookSecret('whsec_indexed_secret', recordId),
        source: 'job',
        sourceId: jobId,
        createdAt: Date.now(),
        attempts: 0,
        nextAttemptAt: 0,
      };
      // Execute ADD_JOB_LUA_SCRIPT directly (simulating process crash right after atomic Lua write before JS drain)
      await admin.eval(
        ADD_JOB_LUA_SCRIPT,
        4,
        jobKey,
        keyOf(keyPrefix, queueName, 'waiting'),
        keyOf(keyPrefix, queueName, 'delayed'),
        '',
        jobId,
        '0',
        '0',
        String(Date.now()),
        String(Date.now()),
        '',
        `${keyPrefix}${queueName}:events`,
        `${keyPrefix}${queueName}:job:${jobId}:events`,
        JSON.stringify(createdRecord),
        'id',
        jobId,
        'name',
        'convert',
        'state',
        'waiting',
        'data',
        '{}',
        'opts',
        '{}'
      );

      expect(await admin.smembers(pendingKey)).toContain(outboxKey);
      expect(await admin.exists(outboxKey)).toBe(1);

      await drainAllWebhookOutbox(admin, {
        scanFallback: false,
        extraPendingIndexKeys: [pendingKey],
      });

      expect(scanSpy).not.toHaveBeenCalled();
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue.mock.calls[0]?.[4]).toMatchObject({ deliveryId: createdRecord.deliveryId });
      expect(await admin.exists(outboxKey)).toBe(0);
      expect(await admin.smembers(pendingKey)).not.toContain(outboxKey);
    } finally {
      await adapter.close();
    }
  });

  it('executes RECORD_CIRCUIT_FAILURE_LUA on real Redis without split-brain or premature close during long cooldowns', async () => {
    const savedRedis = redisKeyStore.getRedisClient();
    redisKeyStore.setRedisClient(admin);
    const endpoint = `https://hooks.example.com/real-redis-cb-${crypto.randomBytes(4).toString('hex')}`;
    const cbKey = circuitRedisKey(endpoint);
    try {
      const workerA = new WebhookCircuitBreaker();
      const workerB = new WebhookCircuitBreaker();
      const t0 = 1_700_000_000_000;

      // Worker B records 2 failures, Worker A records 3 -> trips on 5th failure (tripCount=1, cooldown=60s)
      await workerB.recordFailure(endpoint, t0);
      await workerB.recordFailure(endpoint, t0 + 10);
      expect(await workerB.getOpenRemainingMs(endpoint, t0 + 20)).toBe(0);

      await workerA.recordFailure(endpoint, t0 + 30);
      await workerA.recordFailure(endpoint, t0 + 40);
      await workerA.recordFailure(endpoint, t0 + 50);

      const rem1 = await workerB.getOpenRemainingMs(endpoint, t0 + 60);
      expect(rem1).toBeGreaterThan(50_000);

      // Half-open re-trips: trip 2 (2m), trip 3 (4m), trip 4 (8m > 5m failure window)
      const tTrip2 = t0 + 60_100;
      await workerA.recordFailure(endpoint, tTrip2);
      const tTrip3 = tTrip2 + 120_100;
      await workerA.recordFailure(endpoint, tTrip3);
      const tTrip4 = tTrip3 + 240_100;
      await workerA.recordFailure(endpoint, tTrip4);
      const stateAtTrip4 = await workerB.readState(endpoint, tTrip4 + 100);
      expect(stateAtTrip4?.tripCount).toBe(4);
      expect(stateAtTrip4?.openUntil).toBe(tTrip4 + 8 * 60_000);

      // In-flight failure arrives 6 minutes later (past 5m failure window, but STILL inside 8m cooldown!)
      const tDuringLongCooldown = tTrip4 + 6 * 60_000;
      await workerB.recordFailure(endpoint, tDuringLongCooldown);
      const stateAfterLateFailure = await workerA.readState(endpoint, tDuringLongCooldown + 100);
      expect(stateAfterLateFailure?.tripCount).toBe(4);
      expect(stateAfterLateFailure?.openUntil).toBe(tTrip4 + 8 * 60_000);
      expect(await workerA.getOpenRemainingMs(endpoint, tDuringLongCooldown + 100)).toBeGreaterThan(100_000);

      // Half-open probe fails after 8m cooldown -> trip 5 (15m max cooldown) and Redis TTL exceeds 15m
      const tTrip5 = tTrip4 + 8 * 60_000 + 100;
      await workerA.recordFailure(endpoint, tTrip5);
      const stateAtTrip5 = await workerB.readState(endpoint, tTrip5 + 100);
      expect(stateAtTrip5?.tripCount).toBe(5);
      expect(stateAtTrip5?.openUntil).toBe(tTrip5 + 15 * 60_000);
      const pttl = await admin.pttl(cbKey);
      expect(pttl).toBeGreaterThan(15 * 60_000);

      // Success clears Redis key and Worker B immediately sees closed circuit
      await workerA.recordSuccess(endpoint);
      expect(await workerB.getOpenRemainingMs(endpoint, tTrip5 + 200)).toBe(0);
    } finally {
      await admin.del(cbKey);
      redisKeyStore.setRedisClient(savedRedis);
    }
  });

  it('prevents concurrent outbox claim double-delivery, preserves sibling fields on HDEL, ensures unique graph deliveryIds and sets/cleans outbox TTLs on real Redis', async () => {
    const scheduler = new RedisGraphScheduler({ redisClient: admin, keyPrefix, enqueueNode: async () => undefined });
    const g1 = `graph_same_ms_a_${crypto.randomBytes(4).toString('hex')}`;
    const g2 = `graph_same_ms_b_${crypto.randomBytes(4).toString('hex')}`;
    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'job_spy' } as never);

    for (const gid of [g1, g2]) {
      await scheduler.initGraph(
        gid,
        sealGraph(gid, { failurePolicy: 'fail_fast', nodes: { up: { op: 'import.upload', storageKey: `uploads/${gid}/a.csv` } } }),
        { ownerUserId: 'user_same_ms', webhookUrl: 'https://hooks.example.com/same-ms', webhookSecret: 'whsec_same_ms', webhookKeyId: 'key_same_ms' }
      );
    }

    // Complete BOTH graphs at the exact same millisecond -> deliveryIds MUST include gid and differ!
    const fixedNow = Date.now();
    for (const gid of [g1, g2]) {
      const k = scheduler.graphKeys(gid);
      await admin.eval(
        NODE_COMPLETED_LUA_SCRIPT,
        6,
        k.graph,
        k.deps,
        k.children,
        k.nodes,
        k.outputs,
        k.outbox,
        'up',
        JSON.stringify([`uploads/${gid}/a.csv`]),
        String(fixedNow),
        '1',
        '',
        '',
        ''
      );
      // Outbox key MUST have a positive TTL (no infinite leak!)
      expect(await admin.pttl(k.webhookOutbox)).toBeGreaterThan(0);
    }

    const [rec1] = parseRecords(await admin.hgetall(scheduler.graphKeys(g1).webhookOutbox));
    const [rec2] = parseRecords(await admin.hgetall(scheduler.graphKeys(g2).webhookOutbox));
    expect(rec1.deliveryId).toBe(`wh_graph_${g1}_graph.completed`);
    expect(rec2.deliveryId).toBe(`wh_graph_${g2}_graph.completed`);
    expect(rec1.deliveryId).not.toBe(rec2.deliveryId);

    // Concurrent claim on real Redis: first claim takes rec1, second immediate claim gets []!
    const outboxKey1 = scheduler.graphKeys(g1).webhookOutbox;
    const claimKey1 = webhookOutboxClaimKey(outboxKey1);
    const claimA = (await admin.eval(CLAIM_OUTBOX_RECORDS_LUA, 2, outboxKey1, claimKey1, String(fixedNow), '30000', '0')) as [string[], number];
    const claimB = (await admin.eval(CLAIM_OUTBOX_RECORDS_LUA, 2, outboxKey1, claimKey1, String(fixedNow + 1000), '30000', '0')) as [string[], number];
    expect(claimA[0]).toHaveLength(1);
    expect(claimB[0]).toHaveLength(0);
    expect(await admin.pttl(claimKey1)).toBeGreaterThan(0);

    // Sibling field preservation: add a second field to outboxKey1, remove the first via REMOVE_OUTBOX_RECORD_LUA -> sibling stays intact!
    await admin.hset(outboxKey1, 'sibling_record', JSON.stringify({ id: 'sibling_record', event: 'job.created', targetUrl: 'https://hooks.example.com/s', sealedSecret: '' }));
    const removeRes = (await admin.eval(REMOVE_OUTBOX_RECORD_LUA, 2, outboxKey1, claimKey1, String(rec1.id))) as [number, number];
    expect(removeRes).toEqual([1, 1]);
    expect(await admin.hexists(outboxKey1, 'sibling_record')).toBe(1);

    // deleteGraph deletes webhookOutbox + claimKey + pending index entry
    await admin.sadd(webhookOutboxPendingKey(), outboxKey1);
    await scheduler.deleteGraph(g1);
    expect(await admin.exists(outboxKey1)).toBe(0);
    expect(await admin.exists(claimKey1)).toBe(0);
    expect(await admin.sismember(webhookOutboxPendingKey(), outboxKey1)).toBe(0);

    // Relay drains g2's Lua marker before recordGraphEndWebhook runs -> no duplicate delivery!
    enqueue.mockClear();
    await drainRedisWebhookOutbox(admin, scheduler.graphKeys(g2).webhookOutbox, { force: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const state2 = await scheduler.getGraphState(g2);
    const internal = scheduler as unknown as {
      recordGraphEndWebhook: (state: unknown, outcome: { status: 'completed' }) => Promise<void>;
    };
    await internal.recordGraphEndWebhook(state2, { status: 'completed' });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(await admin.exists(scheduler.graphKeys(g2).webhookOutbox)).toBe(0);

    // 3-key CLAIM_OUTBOX_RECORDS_LUA atomically cleans queue pending SET only when outboxKey is empty
    const queuePendingKey = `${keyPrefix}{outbox-atomic-empty}:webhook_outbox:pending`;
    const emptyOutboxKey = `${keyPrefix}{outbox-atomic-empty}:job:j_empty:webhook_outbox`;
    const emptyClaimKey = webhookOutboxClaimKey(emptyOutboxKey);
    await admin.sadd(queuePendingKey, emptyOutboxKey);
    const emptyReply = (await admin.eval(
      CLAIM_OUTBOX_RECORDS_LUA,
      3,
      emptyOutboxKey,
      emptyClaimKey,
      queuePendingKey,
      String(Date.now()),
      '30000',
      '0'
    )) as [string[], number];
    expect(emptyReply).toEqual([[], 0]);
    expect(await admin.sismember(queuePendingKey, emptyOutboxKey)).toBe(0);
  });
});
