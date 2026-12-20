import { afterEach, describe, expect, it, vi } from 'vitest';
import { Queue, Worker } from '@/lib/queue/bullmq-engine';
import { attachJobLifecycleListeners } from '@/lib/queue/conversion-queue';
import { handOffConversionJob } from '@/lib/queue/enqueue';
import { InMemoryGraphScheduler } from '@/lib/queue/graph';
import { sealGraph } from '@/lib/queue/graph/node-jobs';
import { webhookDispatcher } from '@/lib/api-keys/webhook-dispatcher';
import {
  drainMemoryWebhookOutbox,
  readPendingMemoryWebhookOutbox,
  WEBHOOK_OUTBOX_MAX_ATTEMPTS,
  type WebhookOutboxRecord,
} from '@/lib/api-keys/webhook-outbox';
import type { ReservedUnit } from '@/lib/api-keys/hand-off';
import type { ConversionJobData, ConversionJobResult } from '@/lib/types';

const HOOK_URL = 'https://hooks.example.com/outbox';
const HOOK_SECRET = 'whsec_outbox_secret';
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

function fakeUnit(reservationId = 'res_outbox_1'): ReservedUnit {
  return {
    reservationId,
    async handOff<T>(ops: { start: (resId: string) => Promise<T>; recover: () => Promise<unknown> }): Promise<T> {
      return ops.start(reservationId);
    },
  } as unknown as ReservedUnit;
}

function jobData(overrides: Partial<ConversionJobData> = {}): ConversionJobData {
  return {
    jobId: '',
    originalFilename: 'a.txt',
    sourceFormat: 'txt',
    targetFormat: 'pdf',
    fileSize: 10,
    options: {},
    userId: 'user_outbox',
    webhookUrl: HOOK_URL,
    webhookSecret: HOOK_SECRET,
    webhookKeyId: 'key_outbox',
    ...overrides,
  };
}

function outboxKeyOf(record: WebhookOutboxRecord): string {
  return `${record.source}:${record.sourceId}:${record.event}`;
}

async function settleDrain(): Promise<void> {
  await drainMemoryWebhookOutbox();
}

afterEach(async () => {
  const cleanup = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'cleanup' } as never);
  await drainMemoryWebhookOutbox({ force: true });
  cleanup.mockRestore();
  vi.restoreAllMocks();
});

describe('durable webhook outbox', () => {
  it('keeps a completed job webhook in the outbox when queueing fails and delivers it on retry', async () => {
    const queue = new Queue<ConversionJobData, ConversionJobResult>(`outbox-complete-${Date.now()}`);
    const worker = new Worker(queue, async (job) => ({ ...COMPLETED, jobId: job.id }), { concurrency: 1 });
    attachJobLifecycleListeners(worker);
    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockRejectedValueOnce(new Error('webhook queue unavailable'));
    try {
      const job = await queue.add('convert', jobData(), { attempts: 1 });
      await vi.waitFor(async () => {
        const pending = readPendingMemoryWebhookOutbox();
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({ event: 'job.completed', attempts: 1, targetUrl: HOOK_URL, sourceId: job.id });
      });
      await settleDrain();

      expect(enqueue).toHaveBeenCalledTimes(1);
      expect((await queue.getJob(job.id))?.state).toBe('completed');
      expect(readPendingMemoryWebhookOutbox().map(outboxKeyOf)).toEqual([`job:${job.id}:job.completed`]);

      enqueue.mockResolvedValue({ id: 'job_spy' } as never);
      await drainMemoryWebhookOutbox({ force: true });

      expect(enqueue).toHaveBeenCalledTimes(2);
      const [targetUrl, event, payload, secret, options] = enqueue.mock.calls[1];
      expect([targetUrl, event, secret]).toEqual([HOOK_URL, 'job.completed', HOOK_SECRET]);
      expect(payload).toMatchObject({ jobId: job.id, status: 'completed', filename: 'out.pdf' });
      expect(options).toEqual({
        deliveryId: expect.stringMatching(/^wh_/),
        ownerUserId: 'user_outbox',
        ownerKeyId: 'key_outbox',
      });
      expect(readPendingMemoryWebhookOutbox()).toEqual([]);
    } finally {
      await worker.close();
      await queue.close();
    }
  });

  it('moves an outbox event to the DLQ after every enqueue retry fails', async () => {
    const queue = new Queue<ConversionJobData, ConversionJobResult>(`outbox-dlq-${Date.now()}`);
    const worker = new Worker(queue, async (job) => ({ ...COMPLETED, jobId: job.id }), { concurrency: 1 });
    attachJobLifecycleListeners(worker);
    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockRejectedValue(new Error('webhook queue unavailable'));
    const saveToDlq = vi.spyOn(webhookDispatcher, 'saveToDlq').mockResolvedValue(undefined);
    try {
      const job = await queue.add('convert', jobData(), { attempts: 1 });
      await vi.waitFor(async () => {
        expect(readPendingMemoryWebhookOutbox()[0]?.attempts).toBe(1);
      });
      await settleDrain();
      for (let attempt = 1; attempt < WEBHOOK_OUTBOX_MAX_ATTEMPTS; attempt += 1) {
        await drainMemoryWebhookOutbox({ force: true });
      }

      expect(enqueue).toHaveBeenCalledTimes(WEBHOOK_OUTBOX_MAX_ATTEMPTS);
      expect(saveToDlq).toHaveBeenCalledTimes(1);
      const entry = saveToDlq.mock.calls[0][0];
      expect(entry).toMatchObject({
        targetUrl: HOOK_URL,
        event: 'job.completed',
        errorMessage: 'webhook queue unavailable',
        retryCount: WEBHOOK_OUTBOX_MAX_ATTEMPTS,
        ownerUserId: 'user_outbox',
        ownerKeyId: 'key_outbox',
      });
      expect(entry.payload).toMatchObject({ jobId: job.id, status: 'completed' });
      expect(readPendingMemoryWebhookOutbox()).toEqual([]);
    } finally {
      await worker.close();
      await queue.close();
    }
  });

  it('records job.created, job.completed, job.failed, graph.completed and graph.failed in the same outbox path', async () => {
    const deliveredEvents: string[] = [];
    const failedOnce = new Set(['job.created', 'job.completed', 'job.failed', 'graph.completed', 'graph.failed']);
    const enqueue = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockImplementation(async (_url, event) => {
      if (failedOnce.delete(event)) throw new Error(`${event} queue down`);
      deliveredEvents.push(event);
      return { id: `job_spy_${event}` } as never;
    });

    // job.created
    const createdQueue = new Queue<ConversionJobData, ConversionJobResult>(`outbox-created-${Date.now()}`);
    try {
      await handOffConversionJob(fakeUnit(), createdQueue, jobData(), { jobId: 'job_outbox_created' }, { tier: 'free', inputBytes: 10 });
      await vi.waitFor(async () => {
        expect(readPendingMemoryWebhookOutbox().map((record) => record.event)).toContain('job.created');
      });
      expect(readPendingMemoryWebhookOutbox().find((record) => record.event === 'job.created')?.attempts).toBe(1);
      await drainMemoryWebhookOutbox({ force: true });
      expect(readPendingMemoryWebhookOutbox()).toEqual([]);
      expect(deliveredEvents).toContain('job.created');
    } finally {
      await createdQueue.close();
    }

    // job.completed and job.failed
    for (const outcome of ['completed', 'failed'] as const) {
      const queue = new Queue<ConversionJobData, ConversionJobResult>(`outbox-${outcome}-${Date.now()}`);
      const worker = new Worker(
        queue,
        async (job) => {
          if (outcome === 'failed') throw new Error('conversion failed');
          return { ...COMPLETED, jobId: job.id };
        },
        { concurrency: 1 }
      );
      attachJobLifecycleListeners(worker);
      try {
        await queue.add('convert', jobData(), { attempts: 1 });
        const event = outcome === 'completed' ? 'job.completed' : 'job.failed';
        await vi.waitFor(async () => {
          expect(readPendingMemoryWebhookOutbox().find((record) => record.event === event)?.attempts).toBe(1);
        });
        await drainMemoryWebhookOutbox({ force: true });
        expect(readPendingMemoryWebhookOutbox().find((record) => record.event === event)).toBeUndefined();
        expect(deliveredEvents).toContain(event);
      } finally {
        await worker.close();
        await queue.close();
      }
    }

    // graph.completed and graph.failed
    for (const outcome of ['completed', 'failed'] as const) {
      const scheduler = new InMemoryGraphScheduler();
      const graphId = `graph_outbox_${outcome}_${Date.now()}`;
      const event = outcome === 'completed' ? 'graph.completed' : 'graph.failed';
      await scheduler.initGraph(
        graphId,
        sealGraph(graphId, { failurePolicy: 'fail_fast', nodes: { up: { op: 'import.upload', storageKey: 'uploads/outbox/a.txt' } } }),
        { ownerUserId: 'user_outbox', webhookUrl: HOOK_URL, webhookSecret: HOOK_SECRET, webhookKeyId: 'key_outbox' }
      );
      if (outcome === 'completed') await scheduler.onNodeCompleted(graphId, 'up', ['uploads/outbox/a.txt'], 1);
      else await scheduler.onNodeFailed(graphId, 'up', 'upload failed');
      await vi.waitFor(async () => {
        expect(readPendingMemoryWebhookOutbox().find((record) => record.event === event)?.attempts).toBe(1);
      });
      expect(readPendingMemoryWebhookOutbox().find((record) => record.event === event)?.sourceId).toBe(graphId);
      await drainMemoryWebhookOutbox({ force: true });
      expect(readPendingMemoryWebhookOutbox().find((record) => record.event === event)).toBeUndefined();
      expect(deliveredEvents).toContain(event);
    }

    expect(enqueue.mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(deliveredEvents.filter((event) => event === 'job.created')).toHaveLength(3);
    expect(deliveredEvents.filter((event) => event === 'graph.completed')).toHaveLength(1);
    expect(deliveredEvents.filter((event) => event === 'graph.failed')).toHaveLength(1);
  });
});
