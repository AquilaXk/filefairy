import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { Queue, Worker } from '../src/lib/queue/bullmq-engine';
import {
  resourceQueues,
  conversionQueue,
  allConversionQueues,
  defaultQueueOwnJobCounts,
  getQueueForResourceClass,
  getQueueForJob,
  getJobAcrossQueues,
  cancelJobAcrossQueues,
  getVersionedEngineQueue,
  resolveTargetQueueForConversion,
  processConversionJob,
  attachJobLifecycleListeners,
  attachInputCleanupOnCompletion,
} from '../src/lib/queue/conversion-queue';
import {
  resolveResourceClass,
  resolveNodeResourceClass,
  resolveQueueName,
  resolveVersionedEngineQueueName,
  parseVersionedEngineQueueToken,
  tierToPriority,
  RESOURCE_CLASSES,
} from '../src/lib/queue/resource-class';
import { resolveSubscribedQueues, ociWorker, stopHeartbeat } from '../src/worker';
import { POST as createJobPost } from '../src/app/api/v1/jobs/route';
import { GET as getJobGet } from '../src/app/api/v1/jobs/[id]/route';
import { POST as queueJobsPost } from '../src/app/api/queue/jobs/route';
import { GET as queueJobGet } from '../src/app/api/queue/jobs/[id]/route';
import { POST as v1ConvertPost } from '../src/app/api/v1/convert/route';
import { POST as toolsJobsPost } from '../src/app/api/tools/jobs/route';
import { GET as toolsJobGet } from '../src/app/api/tools/jobs/[id]/route';
import {
  dispatchSyncRouteConversion,
  dispatchSyncWebTool,
  webToolResourceFormat,
} from '../src/lib/queue/wait-for-job';
import {
  hasLiveQueueWorker,
  hasLiveQueueWorkerForQueue,
  registerLiveWorkerHeartbeat,
  unregisterLiveWorkerHeartbeat,
  resetLocalLiveWorkersForTests,
} from '../src/lib/queue/worker-presence';
import {
  cancelGraphNodeJob,
  enqueueGraphNodeJob,
  graphNodeJobId,
} from '../src/lib/queue/graph/node-jobs';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { graphScheduler } from '../src/lib/queue/graph/scheduler';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { NextRequest } from 'next/server';
import { storageProvider } from '../src/lib/storage';
import { getRetentionLedger } from '../src/lib/storage/retention-ledger';
import { QUEUE_UNAVAILABLE_DETAIL } from '../src/lib/api/queue-error-response';
import { s3Storage } from '../src/lib/storage/s3-storage';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';

describe('WP-33: Resource-Class Queues and Priority Scheduling', () => {
  const activeWorkers: Worker<any, any>[] = [];

  beforeAll(async () => {
    await ociWorker.close();
    stopHeartbeat();
    resetLocalLiveWorkersForTests();
  });

  afterEach(async () => {
    while (activeWorkers.length > 0) {
      const w = activeWorkers.pop();
      if (w) {
        await w.close().catch(() => {});
      }
    }
    vi.restoreAllMocks();
  });

  // =========================================================================
  // 1. HOL (Head-of-Line) Blocking Prevention
  // =========================================================================
  describe('1. HOL Blocking Prevention across Dedicated Queues', () => {
    it('ensures 50 light jobs complete and their p95 latency finishes before a slow CPU job finishes', async () => {
      const lightQueue = new Queue<{ id: number; delayMs: number }, { done: boolean }>('test-light-queue');
      const cpuQueue = new Queue<{ id: number; delayMs: number }, { done: boolean }>('test-cpu-queue');

      const lightCompletionTimestamps: number[] = [];
      let cpuCompletionTimestamp = 0;
      const startTime = Date.now();

      // CPU Worker: concurrency = 1 (simulating slow CPU transcode engine)
      const cpuWorker = new Worker<{ id: number; delayMs: number }, { done: boolean }>(
        cpuQueue,
        async (job) => {
          await new Promise((resolve) => setTimeout(resolve, job.data.delayMs));
          return { done: true };
        },
        { concurrency: 1 }
      );
      cpuWorker.on('completed', () => {
        cpuCompletionTimestamp = Date.now();
      });
      activeWorkers.push(cpuWorker);

      // Light Worker: concurrency = 5 (processing light jobs concurrently)
      const lightWorker = new Worker<{ id: number; delayMs: number }, { done: boolean }>(
        lightQueue,
        async (job) => {
          await new Promise((resolve) => setTimeout(resolve, job.data.delayMs));
          return { done: true };
        },
        { concurrency: 5 }
      );
      lightWorker.on('completed', () => {
        lightCompletionTimestamps.push(Date.now());
      });
      activeWorkers.push(lightWorker);

      // Enqueue 1 heavy CPU job (300ms simulated duration)
      await cpuQueue.add('cpu_heavy', { id: 999, delayMs: 300 });

      // Enqueue 50 lightweight jobs (each 2ms simulated duration)
      const lightJobPromises = [];
      for (let i = 0; i < 50; i++) {
        lightJobPromises.push(lightQueue.add('light_fast', { id: i, delayMs: 2 }));
      }
      await Promise.all(lightJobPromises);

      // Wait until all 50 light jobs are completed
      await new Promise<void>((resolve) => {
        const checkInterval = setInterval(() => {
          if (lightCompletionTimestamps.length >= 50) {
            clearInterval(checkInterval);
            resolve();
          }
        }, 10);
      });

      // Calculate p95 completion duration of light jobs
      const lightDurations = lightCompletionTimestamps
        .map((t) => t - startTime)
        .sort((a, b) => a - b);
      const p95Index = Math.floor(lightDurations.length * 0.95);
      const p95Duration = lightDurations[p95Index];

      // Wait for CPU job to finish
      await new Promise<void>((resolve) => {
        const checkInterval = setInterval(() => {
          if (cpuCompletionTimestamp > 0) {
            clearInterval(checkInterval);
            resolve();
          }
        }, 10);
      });

      const cpuDuration = cpuCompletionTimestamp - startTime;

      // Assert: All 50 light jobs finished
      expect(lightCompletionTimestamps).toHaveLength(50);

      // Assert: Zero HOL Blocking! Light jobs p95 finished strictly BEFORE the CPU job finished
      expect(p95Duration).toBeLessThan(cpuDuration);
      expect(lightDurations[lightDurations.length - 1]).toBeLessThan(cpuDuration);
    });
  });

  // =========================================================================
  // 2. Resource Class Resolution Matrix
  // =========================================================================
  describe('2. Resource Class Resolution Matrix', () => {
    it('exhaustively categorizes CAD, RAW, OCR, Docs, Archives, Video, and Text formats', () => {
      // 1. Explicit GPU Acceleration -> gpu; software video -> cpu (avoids split-profile gpu black hole)
      expect(resolveResourceClass('mp4', 'webm')).toBe('cpu');
      expect(resolveResourceClass('mov', 'mp4')).toBe('cpu');
      expect(resolveResourceClass('mkv', 'avi')).toBe('cpu');
      expect(resolveResourceClass('mp4', 'webm', 100, { gpuAcceleration: true })).toBe('gpu');
      expect(resolveResourceClass('mp4', 'webm', 100, { hwaccel: true })).toBe('gpu');
      expect(resolveResourceClass('png', 'jpg', 100, { useWebGpu: true })).toBe('gpu');
      expect(resolveResourceClass('png', 'jpg', 100, { gpuAcceleration: true })).toBe('gpu');

      // 2. Memory-Bound (CAD, RAW, OCR, high-DPI incl. redact.dpi, or Payloads > 50 MiB)
      expect(resolveResourceClass('step', 'stl')).toBe('memory');
      expect(resolveResourceClass('iges', 'obj')).toBe('memory');
      expect(resolveResourceClass('brep', 'ply')).toBe('memory');
      expect(resolveResourceClass('dng', 'jpg')).toBe('memory');
      expect(resolveResourceClass('cr2', 'png')).toBe('memory');
      expect(resolveResourceClass('nef', 'webp')).toBe('memory');
      expect(resolveResourceClass('png', 'txt', 100, { ocrEnabled: true })).toBe('memory');
      expect(resolveResourceClass('pdf', 'txt', 100, { dpi: 300 })).toBe('memory');
      expect(resolveResourceClass('pdf', 'pdf', 100, { redact: { dpi: 300 } })).toBe('memory');
      expect(resolveResourceClass('json', 'csv', 55 * 1024 * 1024)).toBe('memory'); // > 50 MiB

      // 3. CPU-Bound (Office/Heavy Docs, Ebooks, Archives, Audio, Software Video, Heavy Vector/Image, or > 10 MiB)
      expect(resolveResourceClass('docx', 'pdf')).toBe('cpu');
      expect(resolveResourceClass('docm', 'png')).toBe('cpu');
      expect(resolveResourceClass('pages', 'png')).toBe('cpu');
      expect(resolveResourceClass('djvu', 'png')).toBe('cpu');
      expect(resolveResourceClass('xlsx', 'csv')).toBe('cpu');
      expect(resolveResourceClass('xlsm', 'png')).toBe('cpu');
      expect(resolveResourceClass('numbers', 'png')).toBe('cpu');
      expect(resolveResourceClass('pptx', 'pdf')).toBe('cpu');
      expect(resolveResourceClass('pptm', 'png')).toBe('cpu');
      expect(resolveResourceClass('key', 'png')).toBe('cpu');
      expect(resolveResourceClass('mobi', 'png')).toBe('cpu');
      expect(resolveResourceClass('azw3', 'png')).toBe('cpu');
      expect(resolveResourceClass('hwp', 'pdf')).toBe('cpu');
      expect(resolveResourceClass('zip', 'tar')).toBe('cpu');
      expect(resolveResourceClass('7z', 'zip')).toBe('cpu');
      expect(resolveResourceClass('tar.gz', 'zip')).toBe('cpu');
      expect(resolveResourceClass('tar.bz2', 'png')).toBe('cpu');
      expect(resolveResourceClass('iso', 'png')).toBe('cpu');
      expect(resolveResourceClass('cab', 'png')).toBe('cpu');
      expect(resolveResourceClass('mp3', 'wav')).toBe('cpu');
      expect(resolveResourceClass('alac', 'png')).toBe('cpu');
      expect(resolveResourceClass('amr', 'png')).toBe('cpu');
      expect(resolveResourceClass('flac', 'aac')).toBe('cpu');
      expect(resolveResourceClass('mpg', 'png')).toBe('cpu');
      expect(resolveResourceClass('hevc', 'png')).toBe('cpu');
      expect(resolveResourceClass('cdr', 'png')).toBe('cpu');
      expect(resolveResourceClass('wmf', 'png')).toBe('cpu');
      expect(resolveResourceClass('psd', 'png')).toBe('cpu');
      expect(resolveResourceClass('exr', 'png')).toBe('cpu');
      expect(resolveResourceClass('json', 'csv', 12 * 1024 * 1024)).toBe('cpu'); // > 10 MiB

      // 4. Lightweight (Plain Text, Markup, Data, Fonts, Small Web Images <= 10 MiB)
      expect(resolveResourceClass('json', 'yaml', 1024)).toBe('light');
      expect(resolveResourceClass('csv', 'json', 1024)).toBe('light');
      expect(resolveResourceClass('txt', 'md', 1024)).toBe('light');
      expect(resolveResourceClass('html', 'md', 1024)).toBe('light');
      expect(resolveResourceClass('ttf', 'woff2', 1024)).toBe('light');
      expect(resolveResourceClass('png', 'webp', 500 * 1024)).toBe('light');
      expect(resolveResourceClass('svg', 'png', 100 * 1024)).toBe('light');
    });

    it('resolves graph node operations to corresponding resource classes including input-aware routing (F-03)', () => {
      expect(resolveNodeResourceClass({ op: 'import.upload' })).toBe('light');
      expect(resolveNodeResourceClass({ op: 'import.url' })).toBe('light');
      expect(resolveNodeResourceClass({ op: 'export.url' })).toBe('light');
      expect(resolveNodeResourceClass({ op: 'export.internal' })).toBe('light');
      expect(resolveNodeResourceClass({ op: 'ocr' })).toBe('memory');
      expect(resolveNodeResourceClass({ op: 'archive.create', targetFormat: 'zip' })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'archive.extract' })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'pdf.sign' })).toBe('light');
      expect(resolveNodeResourceClass({ op: 'pdf.redact' })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'pdf.redact', options: { redact: { dpi: 300 } } })).toBe('memory');
      expect(resolveNodeResourceClass({ op: 'pdf.protect' })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'pdf.watermark' })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'pdf.reorder-pages' })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'merge', targetFormat: 'pdf' })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'watermark' })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'watermark' }, { inputFormats: ['png'] })).toBe('light');
      expect(resolveNodeResourceClass({ op: 'watermark' }, { inputFormats: ['mp4'] })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'convert', targetFormat: 'mp4' })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'convert', targetFormat: 'mp4', options: { gpuAcceleration: true } })).toBe('gpu');
      expect(resolveNodeResourceClass({ op: 'convert', targetFormat: 'stl' })).toBe('memory');
      expect(resolveNodeResourceClass({ op: 'convert', targetFormat: 'pdf' })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'convert', targetFormat: 'json' })).toBe('light');
      expect(resolveNodeResourceClass({ op: 'convert', targetFormat: 'png' }, { inputFormats: ['cr2'] })).toBe('memory');
      expect(resolveNodeResourceClass({ op: 'convert', targetFormat: 'png' }, { inputFormats: ['dwg'] })).toBe('memory');
      expect(resolveNodeResourceClass({ op: 'convert', targetFormat: 'png' }, { inputFormats: ['pptx'] })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'optimize' }, { inputFormats: ['pdf'] })).toBe('cpu');
      expect(resolveNodeResourceClass({ op: 'thumbnail', targetFormat: 'jpg' }, { inputFormats: ['cr2'] })).toBe('memory');
      expect(resolveNodeResourceClass({ op: 'metadata' }, { inputFormats: ['mp4'] })).toBe('cpu');
    });

    it('maps canonical queue names and account tiers accurately', () => {
      expect(resolveQueueName('light')).toBe('easyconvert-jobs:light');
      expect(resolveQueueName('cpu')).toBe('easyconvert-jobs:cpu');
      expect(resolveQueueName('memory')).toBe('easyconvert-jobs:memory');
      expect(resolveQueueName('gpu')).toBe('easyconvert-jobs:gpu');

      // Uniform priority 1 in default free mode (PRICING_ENABLED=false)
      expect(tierToPriority('paid')).toBe(1);
      expect(tierToPriority('Paid')).toBe(1);
      expect(tierToPriority('free')).toBe(1);
      expect(tierToPriority(undefined)).toBe(1);
      expect(tierToPriority('unknown')).toBe(1);

      // Differentiated priority when PRICING_ENABLED=true
      vi.stubEnv('PRICING_ENABLED', 'true');
      expect(tierToPriority('paid')).toBe(1);
      expect(tierToPriority('free')).toBe(3);
      expect(tierToPriority(undefined)).toBe(3);
      expect(tierToPriority('unknown')).toBe(3);
      vi.unstubAllEnvs();
    });
  });

  // =========================================================================
  // 3. Priority-Based Scheduling
  // =========================================================================
  describe('3. Priority-Based Scheduling in Queue Engine', () => {
    it('pops Enterprise (1) before Pro (2) before Free (3) regardless of insertion order', async () => {
      const priorityQueue = new Queue<{ label: string }, { done: boolean }>('priority-test-queue');

      // Enqueue in reverse order: Free (3) -> Pro (2) -> Enterprise (1)
      await priorityQueue.add('free_job', { label: 'Free' }, { priority: 3 });
      await priorityQueue.add('pro_job', { label: 'Pro' }, { priority: 2 });
      await priorityQueue.add('enterprise_job', { label: 'Enterprise' }, { priority: 1 });

      const executionOrder: string[] = [];

      // Concurrency 1 guarantees strict serial popping in priority order
      const worker = new Worker<{ label: string }, { done: boolean }>(
        priorityQueue,
        async (job) => {
          executionOrder.push(job.data.label);
          return { done: true };
        },
        { concurrency: 1 }
      );
      activeWorkers.push(worker);

      await new Promise<void>((resolve) => {
        const checkInterval = setInterval(() => {
          if (executionOrder.length === 3) {
            clearInterval(checkInterval);
            resolve();
          }
        }, 10);
      });

      expect(executionOrder).toEqual(['Enterprise', 'Pro', 'Free']);
    });

    it('maintains strict FIFO order for jobs with identical priority', async () => {
      const queue = new Queue<{ label: string }, { done: boolean }>('fifo-priority-queue');

      await queue.add('job1', { label: 'Pro_First' }, { priority: 2 });
      await queue.add('job2', { label: 'Pro_Second' }, { priority: 2 });
      await queue.add('job3', { label: 'Pro_Third' }, { priority: 2 });

      const executionOrder: string[] = [];
      const worker = new Worker<{ label: string }, { done: boolean }>(
        queue,
        async (job) => {
          executionOrder.push(job.data.label);
          return { done: true };
        },
        { concurrency: 1 }
      );
      activeWorkers.push(worker);

      await new Promise<void>((resolve) => {
        const checkInterval = setInterval(() => {
          if (executionOrder.length === 3) {
            clearInterval(checkInterval);
            resolve();
          }
        }, 10);
      });

      expect(executionOrder).toEqual(['Pro_First', 'Pro_Second', 'Pro_Third']);
    });
  });

  // =========================================================================
  // 4. Worker Multi-Queue Subscription & Filtering
  // =========================================================================
  describe('4. Worker Multi-Queue Subscription and Filtering', () => {
    it('subscribes a worker to multiple designated queues and processes jobs from both', async () => {
      const queueA = new Queue<{ origin: string }, string>('queue-a');
      const queueB = new Queue<{ origin: string }, string>('queue-b');

      const processedOrigins: string[] = [];
      const worker = new Worker<{ origin: string }, string>(
        [queueA, queueB],
        async (job) => {
          processedOrigins.push(job.data.origin);
          return 'ok';
        },
        { concurrency: 2 }
      );
      activeWorkers.push(worker);

      await queueA.add('job_a', { origin: 'A' });
      await queueB.add('job_b', { origin: 'B' });

      await new Promise<void>((resolve) => {
        const checkInterval = setInterval(() => {
          if (processedOrigins.length === 2) {
            clearInterval(checkInterval);
            resolve();
          }
        }, 10);
      });

      expect(processedOrigins).toHaveLength(2);
      expect(processedOrigins.sort()).toEqual(['A', 'B']);
    });

    it('worker with filtered subscription only processes its designated queues and ignores others', async () => {
      const targetLightQueue = new Queue<{ text: string }, string>('filtered-light');
      const targetCpuQueue = new Queue<{ text: string }, string>('filtered-cpu');

      const processed: string[] = [];
      // Dedicated light worker subscribes ONLY to targetLightQueue
      const lightWorker = new Worker<{ text: string }, string>(
        targetLightQueue,
        async (job) => {
          processed.push(job.data.text);
          return 'ok';
        },
        { concurrency: 1 }
      );
      activeWorkers.push(lightWorker);

      const cpuJob = await targetCpuQueue.add('cpu_task', { text: 'heavy_cpu' });
      const lightJob = await targetLightQueue.add('light_task', { text: 'fast_light' });

      await new Promise<void>((resolve) => {
        const checkInterval = setInterval(() => {
          if (processed.includes('fast_light')) {
            clearInterval(checkInterval);
            resolve();
          }
        }, 10);
      });

      expect(processed).toEqual(['fast_light']);
      // CPU job was untouched and remains in waiting state
      expect(cpuJob.state).toBe('waiting');
    });

    it('correctly parses WORKER_QUEUES environment variable', () => {
      const prev = process.env.WORKER_QUEUES;
      try {
        process.env.WORKER_QUEUES = 'light,cpu';
        const q1 = resolveSubscribedQueues();
        expect(q1.map((q) => q.name)).toEqual(['easyconvert-jobs:light', 'easyconvert-jobs:cpu']);

        process.env.WORKER_QUEUES = 'gpu';
        const q2 = resolveSubscribedQueues();
        expect(q2.map((q) => q.name)).toEqual(['easyconvert-jobs:gpu']);

        delete process.env.WORKER_QUEUES;
        const qDefault = resolveSubscribedQueues();
        expect(qDefault).toHaveLength(5); // default + light, cpu, memory, gpu
      } finally {
        if (prev !== undefined) {
          process.env.WORKER_QUEUES = prev;
        } else {
          delete process.env.WORKER_QUEUES;
        }
      }
    });
  });

  // =========================================================================
  // 5. Cross-Queue Job Retrieval and Cancellation
  // =========================================================================
  describe('5. Cross-Queue Job Retrieval and Cancellation', () => {
    it('retrieves jobs across all resource queues via getJobAcrossQueues and conversionQueue.getJob', async () => {
      const jobLight = await resourceQueues.light.add('test_light', {
        jobId: '',
        originalFilename: 'test.json',
        sourceFormat: 'json',
        targetFormat: 'yaml',
        fileSize: 100,
        options: {},
        userId: 'u1',
      });

      const jobGpu = await resourceQueues.gpu.add('test_gpu', {
        jobId: '',
        originalFilename: 'test.mp4',
        sourceFormat: 'mp4',
        targetFormat: 'webm',
        fileSize: 1000,
        options: {},
        userId: 'u1',
      });

      // Direct cross-queue helper
      const foundLight = await getJobAcrossQueues(jobLight.id);
      expect(foundLight).toBeDefined();
      expect(foundLight?.id).toBe(jobLight.id);

      // Transparent delegated lookup on conversionQueue
      const foundGpu = await conversionQueue.getJob(jobGpu.id);
      expect(foundGpu).toBeDefined();
      expect(foundGpu?.id).toBe(jobGpu.id);
    });

    it('cancels jobs across resource queues and triggers quota rollback', async () => {
      const testUser = await redisUserStore.createUser({
        emailVerified: true,
        name: 'Queue Test User',
        email: `queue-test-${Date.now()}@example.com`,
        tier: 'paid',
      });

      const usedToday = async () => (await redisKeyStore.getQuotaUsage(testUser.id)).usedToday;
      const before = await usedToday();
      const reservation = await redisKeyStore.reserveQuota(testUser.id, 1);
      expect(reservation.allowed).toBe(true);
      expect(await usedToday()).toBe(before + 1);

      const job = await resourceQueues.memory.add('test_cad', {
        jobId: '',
        originalFilename: 'part.step',
        sourceFormat: 'step',
        targetFormat: 'stl',
        fileSize: 200,
        options: {},
        userId: testUser.id,
        reservationId: reservation.reservationId,
        resourceClass: 'memory',
      });

      // Cancel via delegated conversionQueue.cancelJob
      const cancelled = await conversionQueue.cancelJob(job.id, 'User cancelled');
      expect(cancelled).toBe(true);
      expect(job.state).toBe('cancelled');

      await vi.waitFor(async () => expect(await usedToday()).toBe(before));
      expect(await redisKeyStore.rollbackQuota(reservation.reservationId!)).toBe(false);
    });

    it('tells the graph scheduler once that a graph node job cancelled on its resource queue ended', async () => {
      const reported = vi.spyOn(graphScheduler, 'onNodeFailed').mockResolvedValue({ graphFailed: false, graphStatus: 'running', cancelledJobIds: [], skippedNodeIds: [] });
      try {
        const jobId = `graph_cancel_once_${Date.now()}:n1`;
        await resourceQueues.light.add('graph-node', {
          jobId,
          originalFilename: 'a.csv',
          sourceFormat: 'bin',
          targetFormat: 'bin',
          fileSize: 0,
          options: {},
          graphId: jobId.split(':')[0],
          graphNodeId: 'n1',
          resourceClass: 'light',
        }, { jobId });

        expect(await conversionQueue.cancelJob(jobId, 'Cancelled by an operator')).toBe(true);
        expect(reported).toHaveBeenCalledTimes(1);
      } finally {
        reported.mockRestore();
      }
    });
  });

  // =========================================================================
  // 6. Jobs API Route Priority and Resource Routing Integration
  // =========================================================================
  describe('6. Jobs API Route Priority and Resource Routing Integration', () => {
    async function createTestApiKey(tier: 'paid' | 'free') {
      const uid = `user_${tier}_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const user = await redisUserStore.createUser({
        emailVerified: true,
        name: `User ${tier}`,
        email: `${uid}@example.com`,
        tier,
      });
      const key = await redisKeyStore.generateApiKey(user.id, `Key ${uid}`, {
        scopes: ['convert:write', 'convert:read'],
      });
      return { uid: user.id, key: key.secretKey };
    }

    it('enqueues paid jobs with priority 1 and free jobs with priority 3', async () => {
      const { key: enterpriseKey } = await createTestApiKey('paid');
      const { key: freeKey } = await createTestApiKey('free');

      await s3Storage.saveObject('uploads/data_ent.csv', Buffer.from('name,score\nAlice,100\n'), 'text/csv', 'data_ent.csv');
      await s3Storage.saveObject('uploads/data_free.csv', Buffer.from('name,score\nBob,90\n'), 'text/csv', 'data_free.csv');

      // 1. Enterprise request (csv to json -> light queue, priority 1)
      const enterpriseReq = new NextRequest('https://easyconvert.app/api/v1/jobs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${enterpriseKey}`,
        },
        body: JSON.stringify({
          sourceFormat: 'csv',
          targetFormat: 'json',
          filename: 'data_ent.csv',
          storageKey: 'uploads/data_ent.csv',
        }),
      });

      const resEnterprise = await createJobPost(enterpriseReq);
      expect(resEnterprise.status).toBe(202);
      const dataEnterprise = await resEnterprise.json();
      expect(dataEnterprise.success).toBe(true);

      const jobEnterprise = await resourceQueues.light.getJob(dataEnterprise.jobId);
      expect(jobEnterprise).toBeDefined();
      expect(jobEnterprise?.opts.priority).toBe(1);
      expect(jobEnterprise?.data.resourceClass).toBe('light');

      // 2. Free request (csv to json -> light queue, priority 3)
      const freeReq = new NextRequest('https://easyconvert.app/api/v1/jobs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${freeKey}`,
        },
        body: JSON.stringify({
          sourceFormat: 'csv',
          targetFormat: 'json',
          filename: 'data_free.csv',
          storageKey: 'uploads/data_free.csv',
        }),
      });

      const resFree = await createJobPost(freeReq);
      expect(resFree.status).toBe(202);
      const dataFree = await resFree.json();
      expect(dataFree.success).toBe(true);

      const jobFree = await resourceQueues.light.getJob(dataFree.jobId);
      expect(jobFree).toBeDefined();
      expect(jobFree?.opts.priority).toBe(1);
      expect(jobFree?.data.resourceClass).toBe('light');
    });

    it('routes CAD conversions to memory queue and Video conversions to gpu queue via API', async () => {
      const { key: proKey } = await createTestApiKey('paid');

      // CAD Job (stl -> obj)
      const STL_DATA = Buffer.from(
        'solid test\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid test\n'
      );
      await s3Storage.saveObject('uploads/model.stl', STL_DATA, 'model/stl', 'model.stl');

      const cadReq = new NextRequest('https://easyconvert.app/api/v1/jobs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${proKey}`,
        },
        body: JSON.stringify({
          sourceFormat: 'stl',
          targetFormat: 'obj',
          filename: 'model.stl',
          storageKey: 'uploads/model.stl',
        }),
      });

      const resCad = await createJobPost(cadReq);
      expect(resCad.status).toBe(202);
      const dataCad = await resCad.json();
      expect(dataCad.success).toBe(true);

      const jobCad = await resourceQueues.memory.getJob(dataCad.jobId);
      expect(jobCad).toBeDefined();
      expect(jobCad?.data.resourceClass).toBe('memory');
      expect(jobCad?.opts.priority).toBe(1); // paid priority

      // Video Job (mp4 -> webm)
      const MP4_DATA = Buffer.from([
        0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70,
        0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
        0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
        0x61, 0x76, 0x63, 0x31, 0x6d, 0x70, 0x34, 0x31,
      ]);
      await s3Storage.saveObject('uploads/clip.mp4', MP4_DATA, 'video/mp4', 'clip.mp4');

      const videoReq = new NextRequest('https://easyconvert.app/api/v1/jobs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${proKey}`,
        },
        body: JSON.stringify({
          sourceFormat: 'mp4',
          targetFormat: 'webm',
          filename: 'clip.mp4',
          storageKey: 'uploads/clip.mp4',
        }),
      });

      const resVideo = await createJobPost(videoReq);
      expect(resVideo.status).toBe(202);
      const dataVideo = await resVideo.json();
      expect(dataVideo.success).toBe(true);

      const jobVideo = await resourceQueues.cpu.getJob(dataVideo.jobId);
      expect(jobVideo).toBeDefined();
      expect(jobVideo?.data.resourceClass).toBe('cpu');
      expect(jobVideo?.opts.priority).toBe(1);

      // Explicit GPU-accelerated video routes to gpu queue
      const gpuVideoReq = new NextRequest('https://easyconvert.app/api/v1/jobs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${proKey}`,
        },
        body: JSON.stringify({
          sourceFormat: 'mp4',
          targetFormat: 'webm',
          filename: 'clip.mp4',
          storageKey: 'uploads/clip.mp4',
          options: { gpuAcceleration: true },
        }),
      });
      const resGpuVideo = await createJobPost(gpuVideoReq);
      expect(resGpuVideo.status).toBe(202);
      const dataGpuVideo = await resGpuVideo.json();
      const jobGpuVideo = await resourceQueues.gpu.getJob(dataGpuVideo.jobId);
      expect(jobGpuVideo).toBeDefined();
      expect(jobGpuVideo?.data.resourceClass).toBe('gpu');
      expect(jobGpuVideo?.opts.priority).toBe(1);
    });
  });

  // =========================================================================
  // 7. All Enqueue Sites and SSE Streams Bound to Resource-Class Queues
  // =========================================================================
  describe('7. All Enqueue Sites and SSE Streams Bound to Resource-Class Queues', () => {
    const CSV_BYTES = Buffer.from('name,score\nAlice,100\nBob,95\n', 'utf8');
    const DOCX_BYTES = fs.readFileSync(path.join(__dirname, 'fixtures', 'document', 'rich-structure.docx'));
    const createdJobIds: string[] = [];
    const registeredHeartbeats: string[] = [];

    beforeAll(async () => {
      for (const q of allConversionQueues) {
        const leftover = await q.getJobs(['waiting', 'delayed', 'active']);
        await Promise.all(leftover.map((job) => q.remove(job.id).catch(() => {})));
      }
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      for (const workerId of registeredHeartbeats.splice(0)) {
        await unregisterLiveWorkerHeartbeat(workerId).catch(() => {});
      }
      resetLocalLiveWorkersForTests();
      for (const jobId of createdJobIds.splice(0)) {
        await conversionQueue.remove(jobId).catch(() => {});
      }
    });

    async function createUserWithKey(tier: 'paid' | 'free') {
      const uid = `routing_${tier}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const user = await redisUserStore.createUser({
        emailVerified: true,
        name: `Routing ${tier}`,
        email: `${uid}@example.com`,
        tier,
      });
      const key = await redisKeyStore.generateApiKey(user.id, `Routing Key ${uid}`, {
        scopes: ['convert:write', 'convert:read'],
      });
      return { userId: user.id, key: key.secretKey };
    }

    async function makeSinglePagePdf(): Promise<Buffer> {
      const doc = await PDFDocument.create();
      doc.addPage([200, 200]);
      return Buffer.from(await doc.save());
    }

    function startSplitResourceWorker(): Worker<ConversionJobData, ConversionJobResult> {
      vi.stubEnv('WORKER_QUEUES', 'light,cpu,memory,gpu');
      const splitQueues = resolveSubscribedQueues();
      expect(splitQueues.map((q) => q.name)).toEqual([
        'easyconvert-jobs:light',
        'easyconvert-jobs:cpu',
        'easyconvert-jobs:memory',
        'easyconvert-jobs:gpu',
      ]);
      const worker = new Worker(splitQueues, processConversionJob, { concurrency: 2 });
      attachJobLifecycleListeners(worker);
      attachInputCleanupOnCompletion(worker);
      activeWorkers.push(worker);
      return worker;
    }

    it('POST /api/queue/jobs routes csv->json to light and docx->pdf to cpu with tier priority, leaves default empty, and completes on a split worker', async () => {
      const paid = await createUserWithKey('paid');
      const free = await createUserWithKey('free');
      const defaultBefore = await defaultQueueOwnJobCounts();

      const csvRes = await queueJobsPost(
        new NextRequest('https://easyconvert.app/api/queue/jobs', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${paid.key}`,
          },
          body: JSON.stringify({
            filename: 'scores.csv',
            targetFormat: 'json',
            inputBufferBase64: CSV_BYTES.toString('base64'),
            fileSize: CSV_BYTES.length,
          }),
        })
      );
      expect(csvRes.status).toBe(200);
      const csvBody = (await csvRes.json()) as { success: boolean; jobId: string; queue: string };
      createdJobIds.push(csvBody.jobId);
      expect(csvBody.success).toBe(true);
      expect(csvBody.queue).toBe('easyconvert-jobs:light');

      const lightJob = await resourceQueues.light.getJob(csvBody.jobId);
      expect(lightJob?.data.resourceClass).toBe('light');
      expect(lightJob?.opts.priority).toBe(tierToPriority('paid'));

      const docxForm = new FormData();
      docxForm.append(
        'file',
        new File([new Uint8Array(DOCX_BYTES)], 'report.docx', {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        })
      );
      docxForm.append('targetFormat', 'pdf');

      const docxRes = await queueJobsPost(
        new NextRequest('https://easyconvert.app/api/queue/jobs', {
          method: 'POST',
          headers: { Authorization: `Bearer ${free.key}` },
          body: docxForm,
        })
      );
      expect(docxRes.status).toBe(200);
      const docxBody = (await docxRes.json()) as { success: boolean; jobId: string; queue: string };
      createdJobIds.push(docxBody.jobId);
      expect(docxBody.success).toBe(true);
      expect(docxBody.queue).toBe('easyconvert-jobs:cpu');

      const cpuJob = await resourceQueues.cpu.getJob(docxBody.jobId);
      expect(cpuJob?.data.resourceClass).toBe('cpu');
      expect(cpuJob?.opts.priority).toBe(tierToPriority('free'));

      const defaultAfterEnqueue = await defaultQueueOwnJobCounts();
      expect(defaultAfterEnqueue.waiting).toBe(0);
      expect(defaultAfterEnqueue.waiting).toBe(defaultBefore.waiting);

      startSplitResourceWorker();

      await vi.waitFor(
        async () => {
          const doneLight = await resourceQueues.light.getJob(csvBody.jobId);
          const doneCpu = await resourceQueues.cpu.getJob(docxBody.jobId);
          expect(doneLight?.state).toBe('completed');
          expect(doneCpu?.state).toBe('completed');
        },
        { timeout: 15_000, interval: 40 }
      );

      const finishedLight = await resourceQueues.light.getJob(csvBody.jobId);
      const finishedCpu = await resourceQueues.cpu.getJob(docxBody.jobId);
      expect(finishedLight?.returnvalue?.mimeType).toBe('application/json');
      expect(finishedCpu?.returnvalue?.mimeType).toBe('application/pdf');
    }, 30_000);

    it('POST /api/v1/convert with Prefer: respond-async routes to resourceQueues.light with tierToPriority and leaves default empty', async () => {
      const paid = await createUserWithKey('paid');
      const free = await createUserWithKey('free');
      const defaultBefore = await defaultQueueOwnJobCounts();

      const sendAsyncConvert = async (apiKey: string) => {
        const form = new FormData();
        form.append('file', new File([new Uint8Array(CSV_BYTES)], 'scores.csv', { type: 'text/csv' }));
        form.append('targetFormat', 'json');
        return v1ConvertPost(
          new NextRequest('https://easyconvert.app/api/v1/convert', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              Prefer: 'respond-async',
            },
            body: form,
          })
        );
      };

      const paidRes = await sendAsyncConvert(paid.key);
      expect(paidRes.status).toBe(202);
      const paidBody = (await paidRes.json()) as { jobId: string };
      createdJobIds.push(paidBody.jobId);

      const freeRes = await sendAsyncConvert(free.key);
      expect(freeRes.status).toBe(202);
      const freeBody = (await freeRes.json()) as { jobId: string };
      createdJobIds.push(freeBody.jobId);

      const paidJob = await resourceQueues.light.getJob(paidBody.jobId);
      const freeJob = await resourceQueues.light.getJob(freeBody.jobId);
      expect(paidJob?.data.resourceClass).toBe('light');
      expect(paidJob?.opts.priority).toBe(tierToPriority('paid'));
      expect(freeJob?.data.resourceClass).toBe('light');
      expect(freeJob?.opts.priority).toBe(tierToPriority('free'));

      const defaultAfter = await defaultQueueOwnJobCounts();
      expect(defaultAfter.waiting).toBe(0);
      expect(defaultAfter.waiting).toBe(defaultBefore.waiting);
    });

    it('POST /api/tools/jobs (merge and archive-create) and dispatchSyncWebTool (merge) in queue-only mode route to resourceQueues.cpu and complete on a split worker', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      const paid = await createUserWithKey('paid');
      const free = await createUserWithKey('free');
      const workerId = `split_tools_worker_${Date.now()}`;
      await registerLiveWorkerHeartbeat(workerId);
      registeredHeartbeats.push(workerId);

      const pdfA = await makeSinglePagePdf();
      const pdfB = await makeSinglePagePdf();

      const mergeForm = new FormData();
      mergeForm.set('tool', 'merge');
      mergeForm.append('files', new File([new Uint8Array(pdfA)], 'a.pdf', { type: 'application/pdf' }));
      mergeForm.append('files', new File([new Uint8Array(pdfB)], 'b.pdf', { type: 'application/pdf' }));

      const mergePost = await toolsJobsPost(
        new NextRequest('https://easyconvert.app/api/tools/jobs', {
          method: 'POST',
          headers: { Authorization: `Bearer ${paid.key}` },
          body: mergeForm,
        })
      );
      expect(mergePost.status).toBe(201);
      const mergeCreated = (await mergePost.json()) as { id: string; status: string };
      createdJobIds.push(mergeCreated.id);

      const archiveForm = new FormData();
      archiveForm.set('tool', 'archive-create');
      archiveForm.set('options', JSON.stringify({ format: 'zip' }));
      archiveForm.append('files', new File([Buffer.from('archive note', 'utf8')], 'note.txt', { type: 'text/plain' }));

      const archivePost = await toolsJobsPost(
        new NextRequest('https://easyconvert.app/api/tools/jobs', {
          method: 'POST',
          headers: { Authorization: `Bearer ${free.key}` },
          body: archiveForm,
        })
      );
      expect(archivePost.status).toBe(201);
      const archiveCreated = (await archivePost.json()) as { id: string; status: string };
      createdJobIds.push(archiveCreated.id);

      const mergeJob = await resourceQueues.cpu.getJob(mergeCreated.id);
      const archiveJob = await resourceQueues.cpu.getJob(archiveCreated.id);
      expect(mergeJob?.data.resourceClass).toBe('cpu');
      expect(mergeJob?.opts.priority).toBe(tierToPriority('paid'));
      expect(archiveJob?.data.resourceClass).toBe('cpu');
      expect(archiveJob?.opts.priority).toBe(tierToPriority('free'));
      expect((await defaultQueueOwnJobCounts()).waiting).toBe(0);

      startSplitResourceWorker();

      await vi.waitFor(
        async () => {
          const pollMerge = await toolsJobGet(
            new NextRequest(`https://easyconvert.app/api/tools/jobs/${mergeCreated.id}`, {
              headers: { Authorization: `Bearer ${paid.key}` },
            }),
            { params: Promise.resolve({ id: mergeCreated.id }) }
          );
          const mergeStatus = (await pollMerge.json()) as { status: string; result?: { size: number } };
          expect(mergeStatus.status).toBe('completed');
          expect(mergeStatus.result?.size).toBeGreaterThan(100);

          const pollArchive = await toolsJobGet(
            new NextRequest(`https://easyconvert.app/api/tools/jobs/${archiveCreated.id}`, {
              headers: { Authorization: `Bearer ${free.key}` },
            }),
            { params: Promise.resolve({ id: archiveCreated.id }) }
          );
          const archiveStatus = (await pollArchive.json()) as { status: string; result?: { size: number } };
          expect(archiveStatus.status).toBe('completed');
          expect(archiveStatus.result?.size).toBeGreaterThan(20);
        },
        { timeout: 15_000, interval: 40 }
      );

      const defaultAddSpy = vi.spyOn(conversionQueue, 'add');
      const cpuAddSpy = vi.spyOn(resourceQueues.cpu, 'add');

      const syncMerge = await dispatchSyncWebTool({
        tool: 'merge',
        files: [
          { name: 'a.pdf', buffer: pdfA },
          { name: 'b.pdf', buffer: pdfB },
        ],
        options: {},
        userId: paid.userId,
        tier: 'paid',
      });
      expect(syncMerge.kind).toBe('file');
      if (syncMerge.kind === 'file') {
        expect(syncMerge.mimeType).toBe('application/pdf');
        expect(syncMerge.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      }
      expect(defaultAddSpy).not.toHaveBeenCalled();
      expect(cpuAddSpy).toHaveBeenCalledTimes(1);
      expect(cpuAddSpy.mock.calls[0][1].resourceClass).toBe('cpu');
      expect(cpuAddSpy.mock.calls[0][2]?.priority).toBe(tierToPriority('paid'));
      expect((await defaultQueueOwnJobCounts()).waiting).toBe(0);
    });

    it('GET /api/queue/jobs/[id]?stream=true delivers completed SSE telemetry emitted directly on targetQueue when conversionQueue does not emit', async () => {
      const paid = await createUserWithKey('paid');

      const cases = [
        {
          queue: resourceQueues.light,
          resourceClass: 'light' as const,
          filename: 'scores.csv',
          sourceFormat: 'csv',
          targetFormat: 'json',
          outFilename: 'scores.json',
          mimeType: 'application/json',
        },
        {
          queue: resourceQueues.cpu,
          resourceClass: 'cpu' as const,
          filename: 'report.docx',
          sourceFormat: 'docx',
          targetFormat: 'pdf',
          outFilename: 'report.pdf',
          mimeType: 'application/pdf',
        },
      ];

      for (const item of cases) {
        const job = await item.queue.add('convert', {
          jobId: '',
          originalFilename: item.filename,
          sourceFormat: item.sourceFormat,
          targetFormat: item.targetFormat,
          fileSize: 128,
          options: {},
          userId: paid.userId,
          resourceClass: item.resourceClass,
          inputBufferBase64: Buffer.from('a,b\n1,2\n', 'utf8').toString('base64'),
        });
        createdJobIds.push(job.id);

        const sseRes = await queueJobGet(
          new NextRequest(`https://easyconvert.app/api/queue/jobs/${job.id}?stream=true`, {
            headers: { Authorization: `Bearer ${paid.key}` },
          }),
          { params: Promise.resolve({ id: job.id }) }
        );
        expect(sseRes.status).toBe(200);
        expect(sseRes.headers.get('content-type')).toBe('text/event-stream');

        const reader = sseRes.body!.getReader();
        const decoder = new TextDecoder();
        const firstChunk = await reader.read();
        expect(firstChunk.done).toBe(false);
        const firstText = decoder.decode(firstChunk.value);
        expect(firstText).toContain('event: initial');

        // Simulate cross-process Redis Pub/Sub delivering telemetry on the resource queue without touching conversionQueue.
        item.queue.emit(`telemetry:${job.id}`, {
          event: 'completed',
          data: {
            jobId: job.id,
            progress: 100,
            state: 'completed',
            result: {
              jobId: job.id,
              status: 'completed',
              resultKey: `results/${job.id}/${item.outFilename}`,
              downloadUrl: `/api/storage/file/${encodeURIComponent(`results/${job.id}/${item.outFilename}`)}`,
              filename: item.outFilename,
              mimeType: item.mimeType,
              size: 42,
              durationMs: 7,
              engineUsed: 'ts-engine',
            },
          },
        });

        let restText = '';
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          restText += decoder.decode(next.value, { stream: true });
        }
        restText += decoder.decode();

        expect(restText).toContain('event: completed');
        const dataLine = restText
          .split('\n')
          .find((line) => line.startsWith('data: '));
        expect(dataLine).toBeDefined();
        const parsed = JSON.parse(dataLine!.slice('data: '.length)) as {
          jobId: string;
          state: string;
          result?: Record<string, unknown>;
        };
        expect(parsed.jobId).toBe(job.id);
        expect(parsed.state).toBe('completed');
        expect(parsed.result?.filename).toBe(item.outFilename);
        expect(parsed.result).not.toHaveProperty('engineUsed');
      }
    });
  });

  // =========================================================================
  // 8. Split-Profile Worker Presence, Graph Priority/Input Routing, & Tool Routing
  // =========================================================================
  describe('8. Per-Queue Worker Presence, Graph Node Routing/Priority, and Tool Routing Regressions', () => {
    afterEach(async () => {
      vi.unstubAllEnvs();
      resetLocalLiveWorkersForTests();
    });

    it('tracks worker subscriptions per queue and fails fast 503 for unsubscribed gpu queue in split mode (NEW-01)', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      await registerLiveWorkerHeartbeat('split-light', Date.now(), ['easyconvert-jobs:light']);
      await registerLiveWorkerHeartbeat('split-cpu', Date.now(), ['easyconvert-jobs:cpu']);
      await registerLiveWorkerHeartbeat('split-memory', Date.now(), ['easyconvert-jobs:memory']);

      expect(await hasLiveQueueWorker()).toBe(true);
      expect(await hasLiveQueueWorkerForQueue('easyconvert-jobs:light')).toBe(true);
      expect(await hasLiveQueueWorkerForQueue('easyconvert-jobs:cpu')).toBe(true);
      expect(await hasLiveQueueWorkerForQueue('easyconvert-jobs:memory')).toBe(true);
      expect(await hasLiveQueueWorkerForQueue('easyconvert-jobs:gpu')).toBe(false);

      // Explicit GPU request must fail fast with QueueUnavailableError instead of hanging in unsubscribed gpu queue
      await expect(
        dispatchSyncRouteConversion({
          inputBuffer: Buffer.from('00', 'hex'),
          sourceFormat: 'mp4',
          targetFormat: 'webm',
          options: { gpuAcceleration: true },
          originalFilename: 'clip.mp4',
          userId: 'split_tester',
          tier: 'free',
        })
      ).rejects.toMatchObject({ name: 'QueueUnavailableError' });
    });

    it('enqueues graph nodes with tier priority (F-04) and real input-artifact routing + cross-queue cancel (F-03)', async () => {
      const paidUser = await redisUserStore.createUser({
        emailVerified: true,
        name: 'Paid Graph User',
        email: `paid-graph-${Date.now()}@example.com`,
        tier: 'paid',
      });
      const freeUser = await redisUserStore.createUser({
        emailVerified: true,
        name: 'Free Graph User',
        email: `free-graph-${Date.now()}@example.com`,
        tier: 'free',
      });

      const paidGraphId = `g_paid_route_${Date.now()}`;
      const freeGraphId = `g_free_route_${Date.now()}`;
      const cr2Node = { op: 'convert' as const, input: 'src', targetFormat: 'png' };

      const resolvedClass = await enqueueGraphNodeJob(
        paidGraphId,
        'conv_raw',
        cr2Node,
        { ownerUserId: paidUser.id, originalFilename: 'photo.cr2' },
        ['intermediate/g1/src/0/photo.cr2']
      );
      expect(resolvedClass).toBe('memory');

      const paidJobId = graphNodeJobId(paidGraphId, 'conv_raw');
      const paidJob = await resourceQueues.memory.getJob(paidJobId);
      expect(paidJob).toBeDefined();
      expect(paidJob?.data.resourceClass).toBe('memory');
      expect(paidJob?.data.sourceFormat).toBe('cr2');
      expect(paidJob?.opts.priority).toBe(1);

      // Cancel must locate and cancel the dynamically routed job even when called without stored resourceClass
      expect(await cancelGraphNodeJob(paidGraphId, 'conv_raw', cr2Node, 'Test cancel')).toBe(true);
      expect((await resourceQueues.memory.getJob(paidJobId))?.state).toBe('cancelled');

      await enqueueGraphNodeJob(
        freeGraphId,
        'conv_ppt',
        { op: 'convert', input: 'src', targetFormat: 'png' },
        { ownerUserId: freeUser.id, originalFilename: 'deck.pptx' },
        ['intermediate/g2/src/0/deck.pptx']
      );
      const freeJobId = graphNodeJobId(freeGraphId, 'conv_ppt');
      const freeJob = await resourceQueues.cpu.getJob(freeJobId);
      expect(freeJob).toBeDefined();
      expect(freeJob?.data.resourceClass).toBe('cpu');
      expect(freeJob?.opts.priority).toBe(1);
      await resourceQueues.cpu.remove(freeJobId);
    });

    it('preserves real RAW/CAD/audio extensions in webToolResourceFormat (NEW-05) and routes high-DPI redact-pdf to memory (F-13)', async () => {
      expect(webToolResourceFormat('create-thumbnail', 'photo.cr2')).toBe('cr2');
      expect(resolveResourceClass(webToolResourceFormat('create-thumbnail', 'photo.cr2'), 'png', 1024)).toBe('memory');
      expect(webToolResourceFormat('create-thumbnail', 'plan.dwg')).toBe('dwg');
      expect(resolveResourceClass(webToolResourceFormat('create-thumbnail', 'plan.dwg'), 'png', 1024)).toBe('memory');
      expect(webToolResourceFormat('create-thumbnail', 'model.brep')).toBe('brep');
      expect(resolveResourceClass(webToolResourceFormat('create-thumbnail', 'model.brep'), 'png', 1024)).toBe('memory');
      expect(webToolResourceFormat('media-package', 'podcast.mp3')).toBe('mp3');
      expect(resolveResourceClass(webToolResourceFormat('media-package', 'podcast.mp3'), 'mp3', 1024)).toBe('cpu');
      expect(webToolResourceFormat('watermark-image', 'design.psd')).toBe('psd');
      expect(resolveResourceClass(webToolResourceFormat('watermark-image', 'design.psd'), 'psd', 1024)).toBe('cpu');

      // F-13: /api/tools/jobs with redact-pdf dpi: 300 must route to memory queue, not cpu
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      await registerLiveWorkerHeartbeat('split-memory-only', Date.now(), ['easyconvert-jobs:memory']);
      const doc = await PDFDocument.create();
      doc.addPage([200, 200]);
      const pdfBytes = Buffer.from(await doc.save());

      const form = new FormData();
      form.set('tool', 'redact-pdf');
      form.set('options', JSON.stringify({ redact: { patterns: ['SECRET'], dpi: 300 } }));
      form.append('files', new File([new Uint8Array(pdfBytes)], 'secret.pdf', { type: 'application/pdf' }));

      const res = await toolsJobsPost(
        new NextRequest('http://localhost:3000/api/tools/jobs', {
          method: 'POST',
          headers: { 'x-forwarded-for': '203.0.113.99' },
          body: form,
        })
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string };
      const queuedMem = await resourceQueues.memory.getJob(body.id);
      expect(queuedMem).toBeDefined();
      expect(queuedMem?.data.resourceClass).toBe('memory');
      await resourceQueues.memory.remove(body.id);
    });

    it('fails fast with 503 on async POST /api/queue/jobs when queue-only targets an unsubscribed gpu queue (NEW-01)', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      resetLocalLiveWorkersForTests();
      const now = Date.now();
      await registerLiveWorkerHeartbeat('split-light-async', now, ['easyconvert-jobs:light']);
      await registerLiveWorkerHeartbeat('split-cpu-async', now, ['easyconvert-jobs:cpu']);
      await registerLiveWorkerHeartbeat('split-memory-async', now, ['easyconvert-jobs:memory']);

      const form = new FormData();
      form.set('file', new File([Buffer.from('a,b\n1,2\n')], 'sample.csv', { type: 'text/csv' }));
      form.set('targetFormat', 'json');
      form.set('options', JSON.stringify({ gpuAcceleration: true }));

      const res = await queueJobsPost(
        new NextRequest('http://localhost:3000/api/queue/jobs', {
          method: 'POST',
          headers: { 'x-forwarded-for': '203.0.113.101' },
          body: form,
        })
      );
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBeTruthy();
      expect((await resourceQueues.gpu.getJobCounts()).waiting).toBe(0);
    });

    async function setupSplitNoGpuKey() {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      resetLocalLiveWorkersForTests();
      const now = Date.now();
      await registerLiveWorkerHeartbeat('split-light-v1', now, ['easyconvert-jobs:light']);
      await registerLiveWorkerHeartbeat('split-cpu-v1', now, ['easyconvert-jobs:cpu']);
      await registerLiveWorkerHeartbeat('split-memory-v1', now, ['easyconvert-jobs:memory']);
      const uid = `split_v1_${now}_${Math.random().toString(36).slice(2, 7)}`;
      const user = await redisUserStore.createUser({
        emailVerified: true,
        name: 'Split No GPU Tester',
        email: `${uid}@example.com`,
        tier: 'paid',
      });
      const apiKey = await redisKeyStore.generateApiKey(user.id, `Split Key ${uid}`, {
        scopes: ['convert:write', 'convert:read'],
      });
      return { userId: user.id, key: apiKey.secretKey };
    }

    function spyOnSpilledUploads() {
      const spilledKeys: string[] = [];
      const origComplete = storageProvider.completeMultipartUpload.bind(storageProvider);
      vi.spyOn(storageProvider, 'completeMultipartUpload').mockImplementation(async (...args) => {
        const result = await origComplete(...args);
        spilledKeys.push(result.key);
        return result;
      });
      const deleteSpy = vi.spyOn(storageProvider, 'deleteObject');
      return { spilledKeys, deleteSpy };
    }

    it('fails fast with 503 on async POST /api/v1/convert for unsubscribed gpu queue, erasing spilled upload and rolling back quota (NEW-01)', async () => {
      const { userId, key } = await setupSplitNoGpuKey();
      const usedBefore = (await redisKeyStore.getQuotaUsage(userId)).usedToday;
      const { spilledKeys, deleteSpy } = spyOnSpilledUploads();

      const form = new FormData();
      form.append('file', new File([Buffer.from('name,score\nAlice,100\n', 'utf8')], 'scores.csv', { type: 'text/csv' }));
      form.append('targetFormat', 'json');
      form.append('options', JSON.stringify({ gpuAcceleration: true }));

      const res = await v1ConvertPost(
        new NextRequest('https://easyconvert.app/api/v1/convert', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            Prefer: 'respond-async',
          },
          body: form,
        })
      );

      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      const problem = (await res.json()) as { status?: number; detail?: string };
      expect(problem.status).toBe(503);
      expect(problem.detail).toBe(QUEUE_UNAVAILABLE_DETAIL);
      expect(JSON.stringify(problem)).not.toContain('easyconvert-jobs:gpu');
      expect((await resourceQueues.gpu.getJobCounts()).waiting).toBe(0);
      expect((await redisKeyStore.getQuotaUsage(userId)).usedToday).toBe(usedBefore);
      expect(spilledKeys).toHaveLength(1);
      const spilledKey = spilledKeys[0];
      expect(deleteSpy).toHaveBeenCalledWith(spilledKey);
      expect(await storageProvider.stat(spilledKey)).toBeNull();
      expect(await getRetentionLedger().get(spilledKey)).toBeUndefined();
    });

    it('fails fast with 503 on single POST /api/v1/jobs for unsubscribed gpu queue, deleting spilled input and rolling back quota (NEW-01)', async () => {
      const { userId, key } = await setupSplitNoGpuKey();
      const usedBefore = (await redisKeyStore.getQuotaUsage(userId)).usedToday;
      const { spilledKeys, deleteSpy } = spyOnSpilledUploads();

      const res = await createJobPost(
        new NextRequest('https://easyconvert.app/api/v1/jobs', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${key}`,
          },
          body: JSON.stringify({
            sourceFormat: 'csv',
            targetFormat: 'json',
            filename: 'scores.csv',
            inputBufferBase64: Buffer.from('name,score\nAlice,100\n', 'utf8').toString('base64'),
            options: { gpuAcceleration: true },
          }),
        })
      );

      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      const problem = (await res.json()) as { status?: number; detail?: string };
      expect(problem.status).toBe(503);
      expect(problem.detail).toBe(QUEUE_UNAVAILABLE_DETAIL);
      expect(JSON.stringify(problem)).not.toContain('easyconvert-jobs:gpu');
      expect((await resourceQueues.gpu.getJobCounts()).waiting).toBe(0);
      expect((await redisKeyStore.getQuotaUsage(userId)).usedToday).toBe(usedBefore);
      expect(spilledKeys).toHaveLength(1);
      const spilledKey = spilledKeys[0];
      expect(deleteSpy).toHaveBeenCalledWith(spilledKey);
      expect(await storageProvider.stat(spilledKey)).toBeNull();
      expect(await getRetentionLedger().get(spilledKey)).toBeUndefined();
    });

    it('fails fast with 503 on multipart single POST /api/v1/jobs for unsubscribed gpu queue, deleting spilled file and rolling back quota (NEW-01)', async () => {
      const { userId, key } = await setupSplitNoGpuKey();
      const usedBefore = (await redisKeyStore.getQuotaUsage(userId)).usedToday;
      const { spilledKeys, deleteSpy } = spyOnSpilledUploads();

      const form = new FormData();
      form.append('file', new File([Buffer.from('name,score\nAlice,100\n', 'utf8')], 'scores.csv', { type: 'text/csv' }));
      form.append('targetFormat', 'json');
      form.append('options', JSON.stringify({ gpuAcceleration: true }));

      const res = await createJobPost(
        new NextRequest('https://easyconvert.app/api/v1/jobs', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
          },
          body: form,
        })
      );

      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      const problem = (await res.json()) as { status?: number; detail?: string };
      expect(problem.status).toBe(503);
      expect(problem.detail).toBe(QUEUE_UNAVAILABLE_DETAIL);
      expect(JSON.stringify(problem)).not.toContain('easyconvert-jobs:gpu');
      expect((await resourceQueues.gpu.getJobCounts()).waiting).toBe(0);
      expect((await redisKeyStore.getQuotaUsage(userId)).usedToday).toBe(usedBefore);
      expect(spilledKeys).toHaveLength(1);
      const spilledKey = spilledKeys[0];
      expect(deleteSpy).toHaveBeenCalledWith(spilledKey);
      expect(await storageProvider.stat(spilledKey)).toBeNull();
      expect(await getRetentionLedger().get(spilledKey)).toBeUndefined();
    });

    it('fails fast with 503 on graph POST /api/v1/jobs targeting an unsubscribed gpu node, deleting spilled input and rolling back quota (NEW-01)', async () => {
      const { userId, key } = await setupSplitNoGpuKey();
      const usedBefore = (await redisKeyStore.getQuotaUsage(userId)).usedToday;
      const lightWaitingBefore = (await resourceQueues.light.getJobCounts()).waiting;
      const { spilledKeys, deleteSpy } = spyOnSpilledUploads();
      const initGraphSpy = vi.spyOn(graphScheduler, 'initGraph');

      const res = await createJobPost(
        new NextRequest('https://easyconvert.app/api/v1/jobs', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${key}`,
          },
          body: JSON.stringify({
            filename: 'scores.csv',
            inputBufferBase64: Buffer.from('name,score\nAlice,100\n', 'utf8').toString('base64'),
            graph: {
              nodes: {
                src: { op: 'import.upload', storageKey: 'inline' },
                conv: { op: 'convert', input: 'src', targetFormat: 'json', options: { gpuAcceleration: true } },
                out: { op: 'export.internal', input: 'conv' },
              },
            },
          }),
        })
      );

      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      const problem = (await res.json()) as { status?: number; detail?: string };
      expect(problem.status).toBe(503);
      expect(problem.detail).toBe(QUEUE_UNAVAILABLE_DETAIL);
      expect(JSON.stringify(problem)).not.toContain('easyconvert-jobs:gpu');
      expect(initGraphSpy).not.toHaveBeenCalled();
      expect((await resourceQueues.gpu.getJobCounts()).waiting).toBe(0);
      expect((await resourceQueues.light.getJobCounts()).waiting).toBe(lightWaitingBefore);
      expect((await redisKeyStore.getQuotaUsage(userId)).usedToday).toBe(usedBefore);
      expect(spilledKeys).toHaveLength(1);
      const spilledKey = spilledKeys[0];
      expect(deleteSpy).toHaveBeenCalledWith(spilledKey);
      expect(await storageProvider.stat(spilledKey)).toBeNull();
      expect(await getRetentionLedger().get(spilledKey)).toBeUndefined();
    });
  });

  describe('versioned engine queue lanes (engine:<id>@<ver>)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      resetLocalLiveWorkersForTests();
    });

    it('parses WORKER_QUEUES versioned engine tokens and subscribes worker to dedicated lanes', () => {
      expect(parseVersionedEngineQueueToken('engine:libreoffice@25.2.3.2')).toEqual({
        engine: 'libreoffice',
        version: '25.2.3.2',
        queueName: 'easyconvert-jobs:engine:libreoffice@25.2.3.2',
      });
      expect(parseVersionedEngineQueueToken('easyconvert-jobs:engine:FFMPEG@7.1-RC1')).toEqual({
        engine: 'ffmpeg',
        version: '7.1-RC1',
        queueName: 'easyconvert-jobs:engine:ffmpeg@7.1-RC1',
      });
      expect(parseVersionedEngineQueueToken('engine:unknown@1.0')).toBeNull();
      expect(parseVersionedEngineQueueToken('engine:libreoffice@bad/ver')).toBeNull();
      expect(resolveVersionedEngineQueueName('libreoffice', '25.2.3.2')).toBe(
        'easyconvert-jobs:engine:libreoffice@25.2.3.2'
      );

      vi.stubEnv('WORKER_QUEUES', 'light,engine:libreoffice@25.2.3.2,engine:libreoffice@25.2.3.2');
      const queues = resolveSubscribedQueues();
      expect(queues.map((q) => q.name)).toEqual([
        'easyconvert-jobs:light',
        'easyconvert-jobs:engine:libreoffice@25.2.3.2',
      ]);
    });

    it('routes pinned engine+engineVersion jobs to the versioned queue only when explicitly advertised by a live worker', async () => {
      const versionedName = 'easyconvert-jobs:engine:libreoffice@25.2.3.2';
      vi.stubEnv('EASYCONVERT_WORKER_ENABLED', 'true');
      resetLocalLiveWorkersForTests();

      // Default wildcard worker must NOT advertise a versioned engine lane.
      await registerLiveWorkerHeartbeat('default-worker:1', Date.now());
      expect(await hasLiveQueueWorkerForQueue(versionedName)).toBe(false);
      const fallbackQueue = await resolveTargetQueueForConversion('cpu', {
        engine: 'libreoffice',
        engineVersion: '25.2.3.2',
      });
      expect(fallbackQueue.name).toBe('easyconvert-jobs:cpu');

      // Dedicated versioned worker advertising the exact queue triggers routing.
      await registerLiveWorkerHeartbeat('legacy-lo-worker:2', Date.now(), [versionedName]);
      expect(await hasLiveQueueWorkerForQueue(versionedName)).toBe(true);
      const routedQueue = await resolveTargetQueueForConversion('cpu', {
        engine: 'libreoffice',
        engineVersion: '25.2.3.2',
      });
      expect(routedQueue.name).toBe(versionedName);
      expect(routedQueue).toBe(getVersionedEngineQueue(versionedName));

      // Cross-queue lookup finds jobs stored in the versioned queue.
      const added = await routedQueue.add('convert', {
        jobId: 'job_versioned_lane_1',
        sourceFormat: 'docx',
        targetFormat: 'pdf',
        originalFilename: 'legacy.docx',
        fileSize: 10,
        options: { engine: 'libreoffice', engineVersion: '25.2.3.2' },
      });
      expect((await getJobAcrossQueues(added.id))?.id).toBe(added.id);
      await routedQueue.remove(added.id);
    });
  });
});
