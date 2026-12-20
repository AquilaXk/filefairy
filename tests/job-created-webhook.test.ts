import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Queue } from '@/lib/queue/bullmq-engine';
import { handOffConversionJob } from '@/lib/queue/enqueue';
import { InMemoryGraphScheduler } from '@/lib/queue/graph';
import { sealGraph } from '@/lib/queue/graph/node-jobs';
import { webhookDispatcher, MISSING_WEBHOOK_SECRET_REASON } from '@/lib/api-keys/webhook-dispatcher';
import type { ConversionJobData, ConversionJobResult } from '@/lib/types';
import type { ReservedUnit } from '@/lib/api-keys/hand-off';

function fakeUnit(reservationId = 'res_test_1'): ReservedUnit {
  return {
    reservationId,
    async handOff<T>(ops: { start: (resId: string) => Promise<T>; recover: () => Promise<unknown> }): Promise<T> {
      return ops.start(reservationId);
    },
  } as unknown as ReservedUnit;
}

describe('job.created webhook emission', () => {
  let enqueueSpy: ReturnType<typeof vi.spyOn>;
  let dlqSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    enqueueSpy = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'wh_delivery_1' } as never);
    dlqSpy = vi.spyOn(webhookDispatcher, 'saveToDlq').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('emits job.created when an async conversion job is handed off with webhookUrl and webhookSecret', async () => {
    const queue = new Queue<ConversionJobData, ConversionJobResult>('test-job-created');
    const job = await handOffConversionJob(
      fakeUnit(),
      queue,
      {
        jobId: '',
        originalFilename: 'report.pdf',
        sourceFormat: 'pdf',
        targetFormat: 'docx',
        fileSize: 1024,
        options: {},
        tag: 'batch-42',
        webhookUrl: 'https://hooks.example.com/events',
        webhookSecret: 'whsec_test_secret_1234567890',
        webhookKeyId: 'key_1',
        userId: 'user_1',
      },
      { jobId: 'job_created_1' },
      { tier: 'pro', inputBytes: 1024 }
    );

    expect(job.id).toBe('job_created_1');
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    const [url, event, payload, secret, opts] = enqueueSpy.mock.calls[0];
    expect(url).toBe('https://hooks.example.com/events');
    expect(event).toBe('job.created');
    expect(payload).toMatchObject({
      jobId: 'job_created_1',
      status: 'waiting',
      sourceFormat: 'pdf',
      targetFormat: 'docx',
      originalFilename: 'report.pdf',
      tag: 'batch-42',
    });
    expect(typeof (payload as Record<string, unknown>).createdAt).toBe('number');
    expect(secret).toBe('whsec_test_secret_1234567890');
    expect(opts).toEqual({
      ownerUserId: 'user_1',
      ownerKeyId: 'key_1',
      deliveryId: expect.stringMatching(/^wh_/),
    });
  });

  it('does not emit job.created for transientSyncWait jobs or jobs without webhookUrl', async () => {
    const queue = new Queue<ConversionJobData, ConversionJobResult>('test-job-created-skip');
    await handOffConversionJob(
      fakeUnit('res_2'),
      queue,
      {
        jobId: '',
        originalFilename: 'a.txt',
        sourceFormat: 'txt',
        targetFormat: 'pdf',
        fileSize: 10,
        options: {},
        webhookUrl: 'https://hooks.example.com/events',
        webhookSecret: 'whsec_secret',
        transientSyncWait: true,
        userId: 'user_1',
      },
      { jobId: 'job_sync_1' },
      { tier: 'free', inputBytes: 10 }
    );

    await handOffConversionJob(
      fakeUnit('res_3'),
      queue,
      {
        jobId: '',
        originalFilename: 'b.txt',
        sourceFormat: 'txt',
        targetFormat: 'pdf',
        fileSize: 10,
        options: {},
        userId: 'user_1',
      },
      { jobId: 'job_no_hook' },
      { tier: 'free', inputBytes: 10 }
    );

    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(dlqSpy).not.toHaveBeenCalled();
  });

  it('records DLQ entry when webhookUrl is configured without webhookSecret', async () => {
    const queue = new Queue<ConversionJobData, ConversionJobResult>('test-job-created-dlq');
    await handOffConversionJob(
      fakeUnit('res_dlq'),
      queue,
      {
        jobId: '',
        originalFilename: 'c.csv',
        sourceFormat: 'csv',
        targetFormat: 'json',
        fileSize: 20,
        options: {},
        webhookUrl: 'https://hooks.example.com/events',
        userId: 'user_1',
      },
      { jobId: 'job_missing_secret' },
      { tier: 'free', inputBytes: 20 }
    );

    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(dlqSpy).toHaveBeenCalledTimes(1);
    expect(dlqSpy.mock.calls[0][0]).toMatchObject({
      targetUrl: 'https://hooks.example.com/events',
      event: 'job.created',
      errorMessage: MISSING_WEBHOOK_SECRET_REASON,
      ownerUserId: 'user_1',
    });
  });

  it('emits job.created when a graph job is initialized and swallows webhook enqueue errors', async () => {
    const scheduler = new InMemoryGraphScheduler();
    const graphId = 'graph_created_1';
    const sealed = sealGraph(graphId, {
      nodes: {
        imp: { op: 'import.upload', storageKey: 'uploads/test.txt', filename: 'test.txt', inputFormat: 'txt' },
        conv: { op: 'convert', input: 'imp', targetFormat: 'pdf', options: {} },
      },
    });

    const state = await scheduler.initGraph(graphId, sealed, {
      ownerUserId: 'user_9',
      sourceFormat: 'txt',
      targetFormat: 'pdf',
      originalFilename: 'test.txt',
      tag: 'graph-tag',
      webhookUrl: 'https://hooks.example.com/graph',
      webhookSecret: 'whsec_graph_secret',
      webhookKeyId: 'key_9',
    });

    expect(state.graphId).toBe(graphId);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    const [url, event, payload, secret, opts] = enqueueSpy.mock.calls[0];
    expect(url).toBe('https://hooks.example.com/graph');
    expect(event).toBe('job.created');
    expect(payload).toMatchObject({
      jobId: graphId,
      graphId,
      status: 'running',
      sourceFormat: 'txt',
      targetFormat: 'pdf',
      originalFilename: 'test.txt',
      tag: 'graph-tag',
    });
    expect(secret).toBe('whsec_graph_secret');
    expect(opts).toEqual({
      ownerUserId: 'user_9',
      ownerKeyId: 'key_9',
      deliveryId: `wh_graph_${graphId}_job.created`,
    });

    // Even if enqueueDelivery rejects, graph creation still succeeds.
    enqueueSpy.mockRejectedValueOnce(new Error('redis down'));
    const graphId2 = 'graph_created_2';
    const sealed2 = sealGraph(graphId2, {
      nodes: {
        imp: { op: 'import.upload', storageKey: 'uploads/test2.txt', filename: 'test2.txt', inputFormat: 'txt' },
      },
    });
    const state2 = await scheduler.initGraph(graphId2, sealed2, {
      ownerUserId: 'user_9',
      webhookUrl: 'https://hooks.example.com/graph',
      webhookSecret: 'whsec_graph_secret',
    });
    expect(state2.graphId).toBe(graphId2);
  });
});
