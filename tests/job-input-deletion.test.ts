import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Queue, type Job } from '../src/lib/queue/bullmq-engine';
import { attachInputCleanupOnCompletion, attachJobCancellationListeners, processConversionJob, startConversionWorker, stopConversionWorker } from '../src/lib/queue/conversion-queue';
import { dispatchEngine } from '../src/lib/queue/dispatch-engine';
import { InMemoryGraphScheduler } from '../src/lib/queue/graph/in-memory-scheduler';
import { withGraphInputsHeld } from '../src/lib/queue/graph/input-cleanup';
import { s3Storage } from '../src/lib/storage/s3-storage';
import { storageProvider } from '../src/lib/storage';
import { FileRetentionLedger, getRetentionLedger, setRetentionLedger } from '../src/lib/storage/retention-ledger';
import { restoreIsolatedRetentionLedger } from './helpers/isolated-retention-ledger';
import { holdResultForJob, recordServed, registerCompletedUpload, registerResult, releaseResultHold, removeStagedInput, sweepRetention, withInputHeld } from '../src/lib/storage/retention-service';
import { enqueueConversionJob } from '../src/lib/queue/enqueue';
import { dispatchSyncRouteConversion } from '../src/lib/queue/wait-for-job';
import { resetLocalLiveWorkersForTests } from '../src/lib/queue/worker-presence';
import { cleanupQueuedToolUploads } from '../src/lib/tools/queued-tool-runner';
import { StorageNotFoundError } from '../src/lib/storage/adapters/adapter-interface';
import {
  endUploadUse,
  holdRecord,
  JOB_INPUT_HOLD_MAX_MS,
  newUploadRecord,
  resolveRetentionPolicy,
  type RetentionRecord,
} from '../src/lib/storage/result-retention';
import { QueueUnavailableError, type ConversionJobData, type ConversionJobResult } from '../src/lib/types';
import { graphScheduler } from '../src/lib/queue/graph/scheduler';
import { sealGraph } from '../src/lib/queue/graph/node-jobs';

/**
 * An uploaded input is held for every job or graph that reads it and goes, after the grace period of a delivered
 * result, once the last of them ended, was cancelled or failed for the last time. It is kept while a retry may still run.
 */

const CSV_INPUT = 'name,score\nAlice,100\nBob,95\n';
const ATTEMPTS = 3;

const storedKeys: string[] = [];
const POLICY = resolveRetentionPolicy({});
let ledgerDir: string;

beforeEach(() => {
  ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-input-holds-'));
  setRetentionLedger(new FileRetentionLedger(ledgerDir));
});

afterEach(() => {
  vi.restoreAllMocks();
  restoreIsolatedRetentionLedger();
  fs.rmSync(ledgerDir, { recursive: true, force: true });
  for (const key of storedKeys.splice(0)) s3Storage.deleteObject(key);
});

const afterGrace = () => Date.now() + POLICY.deliveredGraceMs + 1000;
const beforeGraceEnds = () => Date.now() + POLICY.deliveredGraceMs - 1000;

/** Runs the sweep at the time the grace period of the last job has passed. */
async function sweepAfterGrace(): Promise<number> {
  return sweepRetention(s3Storage, afterGrace());
}

async function storeUpload(label: string): Promise<string> {
  const key = `uploads/input-deletion-${label}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.csv`;
  await s3Storage.saveObject(key, Buffer.from(CSV_INPUT, 'utf-8'), 'text/csv', 'scores.csv');
  storedKeys.push(key);
  return key;
}

function jobData(storageKey: string): ConversionJobData {
  return {
    jobId: '',
    originalFilename: 'scores.csv',
    sourceFormat: 'csv',
    targetFormat: 'json',
    fileSize: CSV_INPUT.length,
    options: {},
    storageKey,
  };
}

describe('the input of a single job', () => {
  it('stays while a retry is pending and goes with the final failed attempt', async () => {
    const key = await storeUpload('retry');
    const queue = new Queue<ConversionJobData, ConversionJobResult>('input-deletion-retry');
    const job = await enqueueConversionJob(queue, 'convert', jobData(key), { attempts: ATTEMPTS }, {});
    vi.spyOn(dispatchEngine, 'convert').mockRejectedValue(new Error('disk hiccup'));

    job.attemptsMade = 1;
    await expect(processConversionJob(job)).rejects.toThrow('disk hiccup');
    expect(await sweepAfterGrace()).toBe(0);
    expect(s3Storage.getObject(key)?.buffer.toString('utf-8')).toBe(CSV_INPUT);

    job.attemptsMade = ATTEMPTS;
    await expect(processConversionJob(job)).rejects.toThrow('disk hiccup');
    expect(await sweepRetention(s3Storage, beforeGraceEnds())).toBe(0);
    expect(await sweepAfterGrace()).toBe(1);
    expect(s3Storage.getObject(key)).toBeUndefined();
    await queue.close();
  });

  it('goes when the job is cancelled before it ran', async () => {
    const key = await storeUpload('cancel');
    const queue = new Queue<ConversionJobData, ConversionJobResult>('input-deletion-cancel');
    attachJobCancellationListeners(queue);
    const job = await enqueueConversionJob(queue, 'convert', jobData(key), { attempts: ATTEMPTS }, {});
    expect(await sweepAfterGrace()).toBe(0);
    expect(s3Storage.getObject(key)).toBeDefined();

    expect(await queue.cancelJob(job.id, 'Cancelled by user')).toBe(true);

    await vi.waitFor(async () => {
      await sweepAfterGrace();
      expect(s3Storage.getObject(key)).toBeUndefined();
    });
    await queue.close();
  });

  it('keeps an owner\'s earlier output that was chained as the input of a cancelled job', async () => {
    const key = `conversions/user-1/${Date.now()}_chained.csv`;
    await s3Storage.saveObject(key, Buffer.from(CSV_INPUT, 'utf-8'), 'text/csv', 'chained.csv');
    storedKeys.push(key);
    const queue = new Queue<ConversionJobData, ConversionJobResult>('input-deletion-chained');
    attachJobCancellationListeners(queue);
    const job = await queue.add('convert', jobData(key), { attempts: ATTEMPTS });

    expect(await queue.cancelJob(job.id, 'Cancelled by user')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(s3Storage.getObject(key)).toBeDefined();
    await queue.close();
  });
});

describe('the uploaded input of a graph', () => {
  function newGraphId(): string {
    return `g_input_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  }

  const twoNodes = (uploadKey: string) => ({
    nodes: {
      src: { op: 'import.upload' as const, storageKey: uploadKey },
      out: { op: 'convert' as const, input: 'src', targetFormat: 'json' },
    },
  });

  /** The queue job of the `import.upload` node `src` of graph `graphId`, as a worker takes it. */
  function uploadNodeJob(graphId: string, node: object): Job<ConversionJobData, ConversionJobResult> {
    return {
      id: `${graphId}:src`,
      data: { jobId: `${graphId}:src`, originalFilename: 'src.bin', sourceFormat: 'bin', targetFormat: 'bin', fileSize: 0, options: {}, graphId, graphNodeId: 'src', graphNode: node, inputArtifacts: [] },
      opts: { attempts: 1 },
      attemptsMade: 1,
      signal: new AbortController().signal,
      log: async () => {},
      updateProgress: async () => {},
    } as unknown as Job<ConversionJobData, ConversionJobResult>;
  }

  it('is kept while a node can still read it and goes when the graph completes', async () => {
    const key = await storeUpload('graph-complete');
    const scheduler = new InMemoryGraphScheduler();
    const graphId = newGraphId();
    await withGraphInputsHeld(graphId, twoNodes(key).nodes, () => scheduler.initGraph(graphId, sealGraph(graphId, twoNodes(key))));

    await scheduler.onNodeStarted(graphId, 'src');
    const first = await scheduler.onNodeCompleted(graphId, 'src', [key]);
    expect(first.graphCompleted).toBe(false);
    expect(await sweepAfterGrace()).toBe(0);
    expect(s3Storage.getObject(key)).toBeDefined();

    const last = await scheduler.onNodeCompleted(graphId, 'out', ['intermediate/none/out.json']);
    expect(last.graphCompleted).toBe(true);
    expect(await sweepAfterGrace()).toBe(1);
    expect(s3Storage.getObject(key)).toBeUndefined();
  });

  it('goes when a node fails the graph', async () => {
    const key = await storeUpload('graph-failed');
    const scheduler = new InMemoryGraphScheduler();
    const graphId = newGraphId();
    await withGraphInputsHeld(graphId, twoNodes(key).nodes, () => scheduler.initGraph(graphId, sealGraph(graphId, twoNodes(key))));

    const failure = await scheduler.onNodeFailed(graphId, 'src', 'boom');

    expect(failure.graphFailed).toBe(true);
    expect(await sweepAfterGrace()).toBe(1);
    expect(s3Storage.getObject(key)).toBeUndefined();
  });

  it('goes when the graph is cancelled', async () => {
    const key = await storeUpload('graph-cancelled');
    const scheduler = new InMemoryGraphScheduler();
    const graphId = newGraphId();
    await withGraphInputsHeld(graphId, twoNodes(key).nodes, () => scheduler.initGraph(graphId, sealGraph(graphId, twoNodes(key))));

    expect(await scheduler.cancelGraph(graphId)).toBe(true);

    expect(await sweepAfterGrace()).toBe(1);
    expect(s3Storage.getObject(key)).toBeUndefined();
  });

  it('is held from the moment its upload node runs when the start of the graph gave its hold up, until the graph ends', async () => {
    const key = await storeUpload('graph-late');
    const graphId = newGraphId();
    const graph = sealGraph(graphId, twoNodes(key));
    await expect(
      withGraphInputsHeld(graphId, graph.nodes, async () => {
        await graphScheduler.initGraph(graphId, graph);
        throw new QueueUnavailableError('light', 'the reply was lost');
      })
    ).rejects.toBeInstanceOf(QueueUnavailableError);
    expect((await getRetentionLedger().get(key))?.holds ?? {}).not.toHaveProperty(graphId);

    await processConversionJob(uploadNodeJob(graphId, graph.nodes.src));

    expect((await getRetentionLedger().get(key))?.holds?.[graphId]).toBeGreaterThan(Date.now());
    expect(await sweepAfterGrace()).toBe(0);
    expect(await graphScheduler.cancelGraph(graphId)).toBe(true);
    expect(await sweepAfterGrace()).toBe(1);
    expect(s3Storage.getObject(key)).toBeUndefined();
  });

  it('is kept by a graph that never held it, to its own lifetime', async () => {
    const key = await storeUpload('graph-unheld');
    const scheduler = new InMemoryGraphScheduler();
    const graphId = newGraphId();
    await scheduler.initGraph(graphId, sealGraph(graphId, twoNodes(key)));

    expect(await scheduler.cancelGraph(graphId)).toBe(true);

    expect(await sweepAfterGrace()).toBe(0);
    expect(s3Storage.getObject(key)).toBeDefined();
  });

  it('leaves an owner\'s earlier output used as the graph input alone', async () => {
    const key = `results/some-job/${Date.now()}_earlier.csv`;
    await s3Storage.saveObject(key, Buffer.from(CSV_INPUT, 'utf-8'), 'text/csv', 'earlier.csv');
    storedKeys.push(key);
    const scheduler = new InMemoryGraphScheduler();
    const graphId = newGraphId();
    await scheduler.initGraph(graphId, sealGraph(graphId, twoNodes(key)));

    expect(await scheduler.cancelGraph(graphId)).toBe(true);

    expect(s3Storage.getObject(key)).toBeDefined();
  });
});

describe('the hold on an owner\'s earlier output chained as a job input', () => {
  const deleted: string[] = [];
  const storage = { deleteObject: async (key: string) => (deleted.push(key), true) };

  afterEach(() => {
    deleted.length = 0;
  });

  async function deliveredResult(): Promise<string> {
    const key = `conversions/user-1/${Date.now()}_${crypto.randomBytes(4).toString('hex')}_chained.csv`;
    await registerResult(key);
    await recordServed(key, { first: 0, last: 9, size: 10 });
    return key;
  }

  const afterUndelivered = () => Date.now() + POLICY.undeliveredTtlMs + 1000;

  it('lasts while the job is queued and ends when the job is cancelled', async () => {
    const key = await deliveredResult();
    const queue = new Queue<ConversionJobData, ConversionJobResult>('input-hold-cancel');
    attachJobCancellationListeners(queue);
    const jobId = `hold_${crypto.randomBytes(4).toString('hex')}`;
    const job = await enqueueConversionJob(queue, 'convert', jobData(key), { jobId, attempts: ATTEMPTS }, {});
    expect(job.id).toBe(jobId);
    expect(await sweepRetention(storage, afterUndelivered())).toBe(0);

    expect(await queue.cancelJob(jobId, 'Cancelled by user')).toBe(true);

    await vi.waitFor(async () => expect(await sweepRetention(storage, afterUndelivered())).toBe(1));
    expect(deleted).toEqual([key]);
    await queue.close();
  });

  it('lasts while a graph that reads it runs and ends when the graph ends', async () => {
    const key = await deliveredResult();
    const scheduler = new InMemoryGraphScheduler();
    const graphId = `g_hold_${crypto.randomBytes(4).toString('hex')}`;
    const graph = {
      nodes: {
        src: { op: 'import.upload' as const, storageKey: key },
        out: { op: 'convert' as const, input: 'src', targetFormat: 'json' },
      },
    };
    await withGraphInputsHeld(graphId, graph.nodes, () => scheduler.initGraph(graphId, sealGraph(graphId, graph)));
    expect(await sweepRetention(storage, afterUndelivered())).toBe(0);

    expect(await scheduler.cancelGraph(graphId)).toBe(true);

    expect(await sweepRetention(storage, afterUndelivered())).toBe(1);
  });

  it('fails a job whose hand-off gave the hold up as a missing input when the output it reads was deleted before a worker took it', async () => {
    const key = await deliveredResult();
    expect(await sweepRetention(storage, afterUndelivered())).toBe(1);
    const queue = new Queue<ConversionJobData, ConversionJobResult>('input-hold-gone');
    const job = await queue.add('convert', jobData(key), { attempts: 1 });

    await expect(processConversionJob(job)).rejects.toBeInstanceOf(StorageNotFoundError);
    await queue.close();
  });

  it('is given up when the job cannot be queued, and refuses an input deleted before the job was queued', async () => {
    const key = await deliveredResult();
    await expect(withInputHeld(key, 'job-refused', () => Promise.reject(new Error('queue down')))).rejects.toThrow('queue down');
    expect(await sweepRetention(storage, afterUndelivered())).toBe(1);

    const start = vi.fn(async () => 'queued');
    await expect(withInputHeld(key, 'job-late', start)).rejects.toBeInstanceOf(StorageNotFoundError);
    expect(start).not.toHaveBeenCalled();
  });
});

describe('an upload that several jobs convert to different formats', () => {
  /** Reports that `job` completed, and waits until the input no longer holds it, which the listener writes after the event. */
  async function endJob(worker: EventEmitter, job: Job<ConversionJobData, ConversionJobResult>, key: string): Promise<void> {
    worker.emit('completed', job);
    await vi.waitFor(async () => expect((await getRetentionLedger().get(key))?.holds ?? {}).not.toHaveProperty(job.id));
  }

  it('converts for every job, one after the other and at the same time, and goes after the last one ends', async () => {
    const key = await storeUpload('shared');
    const queue = new Queue<ConversionJobData, ConversionJobResult>('input-deletion-shared');
    const worker = new EventEmitter();
    attachInputCleanupOnCompletion(worker as never);
    const enqueue = (label: string) => enqueueConversionJob(queue, 'convert', jobData(key), { jobId: `shared_${label}_${crypto.randomBytes(4).toString('hex')}` }, {});
    const [first, second, third] = [await enqueue('a'), await enqueue('b'), await enqueue('c')];

    const firstResult = await processConversionJob(first);
    await endJob(worker, first, key);
    expect(firstResult.resultKey).toBeDefined();
    expect(s3Storage.getObject(key)).toBeDefined();
    expect(await sweepAfterGrace()).toBe(0);

    const [secondResult, thirdResult] = await Promise.all([processConversionJob(second), processConversionJob(third)]);
    expect(secondResult.resultKey).toBeDefined();
    expect(thirdResult.resultKey).toBeDefined();
    await endJob(worker, second, key);
    expect(s3Storage.getObject(key)).toBeDefined();
    expect(await sweepAfterGrace()).toBe(0);

    await endJob(worker, third, key);
    expect(await sweepRetention(s3Storage, beforeGraceEnds())).toBe(0);
    expect(s3Storage.getObject(key)).toBeDefined();
    expect(await sweepAfterGrace()).toBe(1);
    expect(s3Storage.getObject(key)).toBeUndefined();
    await queue.close();
  });

  it('starts the grace period again whenever a later job ends, so an upload is never deleted sooner than the rule says', async () => {
    const MINUTE_MS = 60_000;
    const key = await storeUpload('grace-restart');
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      expect(await holdResultForJob(key, 'job-a')).toBe(true);
      await releaseResultHold(key, 'job-a');

      vi.setSystemTime(start + 8 * MINUTE_MS);
      expect(await holdResultForJob(key, 'job-b')).toBe(true);
      vi.setSystemTime(start + 8 * MINUTE_MS + 5000);
      await releaseResultHold(key, 'job-b');

      expect(await sweepRetention(s3Storage, start + 11 * MINUTE_MS)).toBe(0);
      expect(s3Storage.getObject(key)).toBeDefined();
      expect(await sweepRetention(s3Storage, start + 8 * MINUTE_MS + 5000 + POLICY.deliveredGraceMs + 1000)).toBe(1);
      expect(s3Storage.getObject(key)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not kept past its longest lifetime by the grace period of a late job', () => {
    const created = 1_000_000;
    const record = newUploadRecord('uploads/late.csv', created);
    const held = holdRecord(record, 'job-late', created + JOB_INPUT_HOLD_MAX_MS - 5 * 60_000) as RetentionRecord;
    const ended = endUploadUse(held, 'job-late', created + JOB_INPUT_HOLD_MAX_MS - 5 * 60_000, POLICY) as RetentionRecord;

    expect(ended.deleteAt).toBe(created + JOB_INPUT_HOLD_MAX_MS);
  });

  it('stays to its own lifetime when a job that held it could not be queued', async () => {
    const key = await storeUpload('unqueued');
    await expect(withInputHeld(key, 'job-unqueued', () => Promise.reject(new Error('queue down')))).rejects.toThrow('queue down');

    expect(await sweepAfterGrace()).toBe(0);
    expect(s3Storage.getObject(key)).toBeDefined();
  });

  it('is not freed for the other job when the end of one job is reported twice', async () => {
    const key = await storeUpload('twice');
    expect(await holdResultForJob(key, 'job-a')).toBe(true);
    expect(await holdResultForJob(key, 'job-b')).toBe(true);

    await releaseResultHold(key, 'job-a');
    await releaseResultHold(key, 'job-a');

    expect(await sweepAfterGrace()).toBe(0);
    expect(s3Storage.getObject(key)).toBeDefined();
    await releaseResultHold(key, 'job-b');
    expect(await sweepAfterGrace()).toBe(1);
    expect(s3Storage.getObject(key)).toBeUndefined();
  });
});

describe('immediate cleanup of staged sync and tool uploads', () => {
  it('forgets the retention record of a queue-only sync upload so the sweep does not double-delete or warn', async () => {
    const prevMode = process.env.WEB_EXECUTION_MODE;
    process.env.WEB_EXECUTION_MODE = 'queue-only';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const saveSpy = vi.spyOn(storageProvider, 'saveObject');
    startConversionWorker({ concurrency: 1 });
    try {
      const converted = await dispatchSyncRouteConversion({
        inputBuffer: Buffer.from(CSV_INPUT, 'utf-8'),
        sourceFormat: 'csv',
        targetFormat: 'json',
        options: {},
        originalFilename: 'scores.csv',
        userId: 'user-sync-cleanup',
        tier: 'free',
      });
      expect(JSON.parse(converted.buffer.toString('utf-8'))).toHaveLength(2);

      const stagedKey = saveSpy.mock.calls.map(([key]) => String(key)).find((key) => key.startsWith('uploads/'));
      expect(stagedKey).toMatch(/^uploads\/user-sync-cleanup\/sync_[0-9a-f-]+_scores\.csv$/);
      expect(stagedKey).not.toContain('sync_sync_');

      // Exercise the late-callback race explicitly instead of relying on a fixed sleep for the worker's `completed` listener.
      const jobId = /^uploads\/user-sync-cleanup\/(sync_[0-9a-f-]+)_/.exec(stagedKey!)?.[1];
      expect(jobId).toBeDefined();
      await releaseResultHold(stagedKey!, jobId!);

      expect(await storageProvider.getObject(stagedKey!)).toBeUndefined();
      expect(await getRetentionLedger().get(stagedKey!)).toBeUndefined();
      expect(await sweepRetention(storageProvider, afterGrace())).toBe(0);
      expect(warnSpy.mock.calls.map((args) => args.join(' ')).filter((msg) => msg.includes('found no object'))).toEqual([]);
    } finally {
      if (prevMode === undefined) delete process.env.WEB_EXECUTION_MODE;
      else process.env.WEB_EXECUTION_MODE = prevMode;
      await stopConversionWorker();
      resetLocalLiveWorkersForTests();
    }
  });

  it('leaves no retention record or sweep warning regardless of removeStagedInput vs releaseResultHold order', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    // Order A: worker releases its hold before staged input cleanup runs.
    const releaseFirstKey = await storeUpload('release-before-remove');
    expect(await holdResultForJob(releaseFirstKey, 'sync-job-a')).toBe(true);
    await releaseResultHold(releaseFirstKey, 'sync-job-a');
    await removeStagedInput(s3Storage, releaseFirstKey);

    // Order B: staged input cleanup forgets the record before the worker's completed callback releases its hold.
    const removeFirstKey = await storeUpload('remove-before-release');
    expect(await holdResultForJob(removeFirstKey, 'sync-job-b')).toBe(true);
    await removeStagedInput(s3Storage, removeFirstKey);
    await releaseResultHold(removeFirstKey, 'sync-job-b');

    for (const key of [releaseFirstKey, removeFirstKey]) {
      expect(s3Storage.getObject(key)).toBeUndefined();
      expect(await getRetentionLedger().get(key)).toBeUndefined();
    }
    expect(await sweepAfterGrace()).toBe(0);
    expect(warnSpy.mock.calls.map((args) => args.join(' ')).filter((msg) => msg.includes('found no object'))).toEqual([]);
  });

  it('forgets the retention record of a registered upload cleaned up by cleanupQueuedToolUploads', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const key = await storeUpload('tool-registered');
    await registerCompletedUpload(s3Storage, key);
    expect(await getRetentionLedger().get(key)).toBeDefined();

    await cleanupQueuedToolUploads(s3Storage, [key]);

    expect(s3Storage.getObject(key)).toBeUndefined();
    expect(await getRetentionLedger().get(key)).toBeUndefined();
    expect(await sweepRetention(s3Storage, afterGrace())).toBe(0);
    expect(warnSpy.mock.calls.map((args) => args.join(' ')).filter((msg) => msg.includes('found no object'))).toEqual([]);
  });
});
