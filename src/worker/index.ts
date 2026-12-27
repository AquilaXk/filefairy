// First imports on purpose: load `.env.local` and `.env` in non-production runs before validating
// `workerConfig`, so a bad production configuration stops the worker (non-zero exit, ConfigurationError
// on stderr) before any later import connects to a queue, a store or a bucket.
import '../lib/config/load-local-env';
import { readConfigVar } from '../lib/config';
import { workerConfig } from '../lib/config/worker-startup';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  conversionQueue,
  resourceQueues,
  allConversionQueues,
  getVersionedEngineQueue,
  attachJobLifecycleListeners,
  attachInputCleanupOnCompletion,
  defaultQueueOwnJobCounts,
  fastLaneReservationOptions,
  flushPendingCancellationListeners,
  flushPendingLifecycleListeners,
  startEndedRecordSweep,
} from '../lib/queue/conversion-queue';
import { Worker, Job, IQueueEngine, JobCancelledError } from '../lib/queue/bullmq-engine';
import { legacyJobTimeoutMs } from '../lib/queue/enqueue';
import { tenantSlotOptions } from '../lib/queue/tenant-fairness';
import type { ConversionJobData, ConversionJobResult, ResourceClass } from '../lib/types';
import { storageProvider as ociStorage } from '../lib/storage';
import { startBillingReconcile, stopBillingReconcile } from '../lib/billing/reconcile';
import { startUnverifiedAccountPurge, stopUnverifiedAccountPurge } from '../lib/auth/purge-unverified-accounts';
import { startRetentionSweep } from '../lib/storage/retention-service';
import { startWatchedSourcesPoller, stopWatchedSourcesPoller } from '../lib/watched-sources/poller';
import { processNodeJob, nativeEngine } from '../lib/queue/node-processor';
import { redisKeyStore } from '../lib/api-keys/redis-key-store';
import {
  DEFAULT_WORKER_RECYCLE_MARKER_TTL_MS,
  markWorkerRecycling,
  publishLiveWorkerEngines,
  registerLiveWorkerHeartbeat,
  unregisterLiveWorkerHeartbeat,
} from '../lib/queue/worker-presence';
import {
  describeEngines,
  probeEngineVersionsAtStartup,
  type EngineDescription,
  type StartupEngineProbeOptions,
  type StartupEngineProbeReport,
} from './engine-registry';
import { killProcessGroup } from '../lib/security/process-sandbox';
import { startSandboxLauncher, stopSandboxLauncher } from '../lib/security/sandbox-launcher';
import { libreOfficePool, probeNativeEngines } from './engines';
import { startWorkerSandboxSweep, stopWorkerSandboxSweep } from './sandbox-sweep';
import { startQpdfRunner, stopQpdfRunner } from '../lib/conversions/pdf-postprocess/qpdf-runner';
import { startTesseractRunner, stopTesseractRunner } from '../lib/conversions/ocr-tesseract-runner';
import { shutdownPdfTextThreads, warmPdfTextHost } from '../lib/conversions/pdf-text-host';
import { assertSealingKeyConfigured } from '../lib/security/job-secret-seal';
import { getFfmpegPath } from '../lib/conversions/media';
import { enforceFfmpegMinimumVersion } from '../lib/conversions/media-process';
import { findFfprobeBinary } from '../lib/conversions/media-ffprobe';
import { shutdownOcrWorkerPool } from '../lib/conversions/ocr';
import { shutdownOnnxLayoutHelpers } from '../lib/conversions/ocr-layout-onnx-helper';
import { startMetricsFromConfig } from '../lib/metrics/server';
import { sampleQueues, type QueueSource } from '../lib/metrics/queue-sampler';
import { sampleRedisHealth } from '../lib/metrics/redis-sampler';
import { webhookDispatcher } from '../lib/api-keys/webhook-dispatcher';
import { createLogger } from '../lib/logger';

const log = createLogger('worker');

export interface WorkerLifecycleConfig {
  concurrency: number;
  maxJobsBeforeRecycle: number;
  maxRssMbBeforeRecycle: number;
  drainTimeoutMs: number;
  heartbeatIntervalMs: number;
  heartbeatFilePath: string;
}

export function getWorkerLifecycleConfig(): WorkerLifecycleConfig {
  return {
    concurrency: workerConfig.WORKER_CONCURRENCY,
    maxJobsBeforeRecycle: workerConfig.WORKER_MAX_JOBS,
    maxRssMbBeforeRecycle: workerConfig.WORKER_MAX_RSS_MB,
    drainTimeoutMs: workerConfig.WORKER_DRAIN_TIMEOUT_MS,
    heartbeatIntervalMs: workerConfig.WORKER_HEARTBEAT_INTERVAL_MS,
    heartbeatFilePath: workerConfig.WORKER_HEARTBEAT_FILE ?? path.join(os.tmpdir(), 'worker-heartbeat.json'),
  };
}

export const activeJobs = new Set<Job<ConversionJobData, ConversionJobResult>>();
export let processedJobsCount = 0;
export let isDraining = false;
let heartbeatTimer: NodeJS.Timeout | null = null;

export function setProcessedJobsCount(count: number): void {
  processedJobsCount = count;
}

export function resetWorkerLifecycleState(): void {
  activeJobs.clear();
  processedJobsCount = 0;
  isDraining = false;
  cachedWorkerEngines = null;
  cachedWorkerEnginesAt = 0;
  enginePublishInFlight = false;
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

/**
 * Checks whether the worker should be recycled due to processed job count or RSS memory threshold.
 */
export function checkRecycleNeeded(
  config: WorkerLifecycleConfig = getWorkerLifecycleConfig()
): { needed: boolean; reason?: 'job_count' | 'rss_memory' } {
  if (config.maxJobsBeforeRecycle > 0 && processedJobsCount >= config.maxJobsBeforeRecycle) {
    return { needed: true, reason: 'job_count' };
  }

  if (config.maxRssMbBeforeRecycle > 0) {
    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    if (rssMb >= config.maxRssMbBeforeRecycle) {
      return { needed: true, reason: 'rss_memory' };
    }
  }

  return { needed: false };
}

/**
 * Writes heartbeat metadata to local filesystem for healthcheck monitoring.
 */
export function writeHeartbeatSync(
  status: 'healthy' | 'draining' | 'stopped' = 'healthy',
  filePath?: string
): void {
  const targetPath = filePath || getWorkerLifecycleConfig().heartbeatFilePath;
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  const payload = {
    pid: process.pid,
    timestamp: Date.now(),
    status,
    activeJobs: activeJobs.size,
    processedJobs: processedJobsCount,
    rssMb,
  };
  try {
    const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf-8', mode: 0o644 });
    fs.renameSync(tmpPath, targetPath);
  } catch {
    // Non-fatal error in restricted test/local environments
  }
}

/** How often heartbeat ticks re-scan native binaries; between ticks the cached startup/last inventory is republished. */
export const ENGINE_DESCRIBE_REFRESH_INTERVAL_MS = 5 * 60 * 1_000;
let enginePublishInFlight = false;
let cachedWorkerEngines: readonly EngineDescription[] | null = null;
let cachedWorkerEnginesAt = 0;

function refreshPublishedWorkerEngines(now: number = Date.now()): void {
  if (isDraining || enginePublishInFlight || !redisKeyStore.getRedisClient()) return;
  enginePublishInFlight = true;
  const hasFreshCache =
    cachedWorkerEngines !== null &&
    now >= cachedWorkerEnginesAt &&
    now - cachedWorkerEnginesAt < ENGINE_DESCRIBE_REFRESH_INTERVAL_MS;
  const resolveEngines = hasFreshCache
    ? Promise.resolve(cachedWorkerEngines!)
    : describeEngines().then((engines) => {
        if (engines.length > 0) {
          cachedWorkerEngines = engines;
          cachedWorkerEnginesAt = now;
        }
        return engines;
      });
  void resolveEngines
    .then((engines) => (!isDraining && engines.length > 0 ? publishLiveWorkerEngines(engines) : undefined))
    .catch(() => undefined)
    .finally(() => {
      enginePublishInFlight = false;
    });
}

/**
 * Probes installed engine versions once at worker startup without blocking job polling and publishes
 * the result to the live worker fleet hash when Redis is connected (docs/policy-decisions.md, entry 543).
 */
export function startWorkerEngineVersionProbe(
  options?: StartupEngineProbeOptions
): Promise<StartupEngineProbeReport> {
  return probeEngineVersionsAtStartup(options).then(async (report) => {
    if (report.engines.length > 0) {
      cachedWorkerEngines = report.engines;
      cachedWorkerEnginesAt = Date.now();
    }
    if (!isDraining && report.engines.length > 0 && redisKeyStore.getRedisClient()) {
      await publishLiveWorkerEngines(report.engines).catch(() => undefined);
    }
    return report;
  });
}

/**
 * Starts periodic heartbeat updates.
 */
export function startHeartbeat(
  intervalMs: number = getWorkerLifecycleConfig().heartbeatIntervalMs,
  filePath?: string,
  options: { publishEnginesImmediately?: boolean; queues?: readonly string[] } = {}
): NodeJS.Timeout {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
  }
  const queueNames = options.queues ?? resolveSubscribedQueues().map((q) => q.name);
  writeHeartbeatSync('healthy', filePath);
  void registerLiveWorkerHeartbeat(undefined, undefined, queueNames);
  if (options.publishEnginesImmediately !== false) {
    refreshPublishedWorkerEngines();
  }
  heartbeatTimer = setInterval(() => {
    if (!isDraining) {
      writeHeartbeatSync('healthy', filePath);
      void registerLiveWorkerHeartbeat(undefined, undefined, queueNames);
      refreshPublishedWorkerEngines();
    }
  }, intervalMs);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }
  return heartbeatTimer;
}

/**
 * Stops periodic heartbeat and marks heartbeat file as stopped/cleaned.
 */
export function stopHeartbeat(filePath?: string): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  void unregisterLiveWorkerHeartbeat();
  const targetPath = filePath || getWorkerLifecycleConfig().heartbeatFilePath;
  try {
    if (fs.existsSync(targetPath)) {
      writeHeartbeatSync('stopped', targetPath);
    }
  } catch (error) {
    log.debug('Failed to write stopped worker heartbeat', { error });
  }
}

/**
 * Parses WORKER_QUEUES environment variable (e.g. 'light,cpu,engine:libreoffice@25.2.3.2') to determine subscribed queues.
 * Defaults to all standard queues (all resource queues + default conversion queue) for unified local DX.
 */
export function resolveSubscribedQueues(): IQueueEngine<ConversionJobData, ConversionJobResult>[] {
  const envQueues = readConfigVar('WORKER_QUEUES')?.trim();
  if (!envQueues) {
    return allConversionQueues as IQueueEngine<ConversionJobData, ConversionJobResult>[];
  }

  const rawTokens = envQueues.split(',').map((t) => t.trim()).filter(Boolean);
  const selected: IQueueEngine<ConversionJobData, ConversionJobResult>[] = [];
  const seenNames = new Set<string>();
  const addQueue = (queue: IQueueEngine<ConversionJobData, ConversionJobResult> | null): void => {
    if (!queue || seenNames.has(queue.name)) return;
    seenNames.add(queue.name);
    selected.push(queue);
  };

  for (const rawToken of rawTokens) {
    const lower = rawToken.toLowerCase();
    if (lower === 'default' || lower === 'easyconvert-jobs') {
      addQueue(conversionQueue);
    } else if (lower in resourceQueues) {
      addQueue(resourceQueues[lower as ResourceClass]);
    } else if (lower.startsWith('easyconvert-jobs:') && lower.slice('easyconvert-jobs:'.length) in resourceQueues) {
      addQueue(resourceQueues[lower.slice('easyconvert-jobs:'.length) as ResourceClass]);
    } else {
      addQueue(getVersionedEngineQueue(rawToken));
    }
  }

  return selected.length > 0
    ? selected
    : (allConversionQueues as IQueueEngine<ConversionJobData, ConversionJobResult>[]);
}

/** The queues the metrics read, all of them whichever the worker subscribes to: a queue no worker serves is the one to see grow. */
export function metricsQueueSources(): QueueSource[] {
  return [
    { name: 'default', jobCounts: defaultQueueOwnJobCounts, oldestWaitingSince: () => conversionQueue.oldestWaitingSince?.() ?? Promise.resolve(undefined) },
    ...(Object.keys(resourceQueues) as ResourceClass[]).map((name) => ({
      name,
      jobCounts: () => resourceQueues[name].getJobCounts(),
      oldestWaitingSince: () => resourceQueues[name].oldestWaitingSince?.() ?? Promise.resolve(undefined),
    })),
  ];
}

// Fail closed before any job is popped: without a sealing key the worker could not open the
// secrets of the jobs it would take, so it refuses to start (SealingKeyConfigError).
assertSealingKeyConfigured();
// Under STRICT_SANDBOX an ffmpeg or ffprobe older than the minimum (or of unknown release) stops the worker before it takes a job.
const ffmpegBin = getFfmpegPath();
enforceFfmpegMinimumVersion(ffmpegBin, findFfprobeBinary(ffmpegBin));

const config = getWorkerLifecycleConfig();
const subscribedQueues = resolveSubscribedQueues();

log.info(`[FileFairy OCI Worker] Initializing daemon (Concurrency: ${config.concurrency}, Queues: ${subscribedQueues.map((q) => q.name).join(', ')})...`);

// Resolve the native binaries and probe ffmpeg's hardware encoders once at startup. The probe is
// synchronous and cached per binary, so jobs hit the cache instead of blocking the event loop.
probeNativeEngines();
if (readConfigVar('NODE_ENV') !== 'test') {
  void startQpdfRunner();
  void startTesseractRunner().catch(() => false);
}

export const ociWorker = new Worker<ConversionJobData, ConversionJobResult>(
  subscribedQueues,
  async (job: Job<ConversionJobData, ConversionJobResult>): Promise<ConversionJobResult> => {
    activeJobs.add(job);
    try {
      return await processNodeJob(job, nativeEngine, ociStorage);
    } finally {
      activeJobs.delete(job);
    }
  },
  {
    concurrency: config.concurrency,
    defaultTimeoutMs: legacyJobTimeoutMs,
    stuckProcessorMs: workerConfig.JOB_STUCK_RECYCLE_MS,
    ...fastLaneReservationOptions(subscribedQueues, config.concurrency),
    ...tenantSlotOptions(config.concurrency),
  }
);

// A conversion that ignored its abort at the job deadline cannot be stopped from inside the process: the worker
// drains and exits through the recycle path, and the supervisor starts a fresh one.
ociWorker.on('stuck', (job: Job<ConversionJobData, ConversionJobResult>) => {
  log.error(`[FileFairy OCI Worker] Job ${job.id} ignored its abort for ${workerConfig.JOB_STUCK_RECYCLE_MS}ms. Recycling the worker...`);
  if (isDraining) return;
  void drainWorker('RECYCLE').then(() => {
    if (readConfigVar('NODE_ENV') !== 'test') {
      process.exit(0);
    }
  });
});

// Attach 2-phase quota accounting, webhook dispatch listeners, and input cleanup
attachJobLifecycleListeners(ociWorker);
attachInputCleanupOnCompletion(ociWorker);
webhookDispatcher.getWorker();

// Evaluate self-recycling only after job completion/failure has been committed and emitted so
// drainWorker('RECYCLE') -> ociWorker.close() always waits for commitQuota/rollbackQuota to settle.
function onOciJobSettled(): void {
  processedJobsCount++;
  if (isDraining) return;
  const recycle = checkRecycleNeeded(config);
  if (!recycle.needed) return;
  log.info(`[FileFairy OCI Worker] Self-recycling triggered (reason: ${recycle.reason}, processed: ${processedJobsCount}). Draining worker cleanly...`);
  // Stop polling synchronously before the microtask execution.finally() can pop another job.
  ociWorker.pause();
  // Schedule outside the listener invocation so ociWorker.close() awaits all lifecycle listeners without deadlocking on itself.
  setImmediate(() => {
    if (isDraining) return;
    void drainWorker('RECYCLE').then(() => {
      if (readConfigVar('NODE_ENV') !== 'test') {
        process.exit(0);
      }
    });
  });
}
ociWorker.on('completed', onOciJobSettled);
ociWorker.on('failed', onOciJobSettled);

/** Longest wait for the engines to stop at the end of a drain; the container's stop grace period is longer. */
export const ENGINE_SHUTDOWN_TIMEOUT_MS = 10_000;

/**
 * Stops the engines the worker keeps between jobs: the LibreOffice pool (which removes its profile directories), the qpdf runner and
 * the PDF text threads. Each is stopped on its own, so one that fails or hangs does not keep the others running, and the wait is bounded.
 */
export async function shutdownEngines(timeoutMs: number = ENGINE_SHUTDOWN_TIMEOUT_MS): Promise<void> {
  const steps: Array<[string, () => void | Promise<void>]> = [
    ['LibreOffice pool', () => libreOfficePool.shutdown()],
    ['qpdf runner', () => stopQpdfRunner()],
    ['tesseract runner', () => stopTesseractRunner()],
    ['sandbox launcher', () => stopSandboxLauncher()],
    ['PDF text threads', () => shutdownPdfTextThreads()],
    ['ONNX layout helpers', () => shutdownOnnxLayoutHelpers()],
  ];
  const stopped = Promise.all(
    steps.map(async ([name, stop]) => {
      try {
        await stop();
      } catch (error) {
        log.warn(`[FileFairy OCI Worker] The ${name} did not stop cleanly: ${error instanceof Error ? error.message : String(error)}`);
      }
    })
  ).then(() => 'stopped' as const);
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    stopped,
    new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (outcome === 'timeout') {
    log.warn(`[FileFairy OCI Worker] The engines were still stopping after ${timeoutMs}ms; the process goes on without waiting for them.`);
  }
}

/**
 * Gracefully drains the worker daemon:
 * 1. Stops popping new jobs immediately.
 * 2. Updates heartbeat to 'draining'.
 * 3. Waits up to drainTimeoutMs for active jobs to finish.
 * 4. If timeout expires, aborts remaining active jobs and forces process group termination.
 * 5. Closes queue worker, stops the engines that outlive a job (bounded) and cleans up heartbeat state.
 */
export async function drainWorker(
  signal: string = 'SIGTERM',
  timeoutMs: number = getWorkerLifecycleConfig().drainTimeoutMs
): Promise<void> {
  if (isDraining) return;
  isDraining = true;
  const drainDeadline = Date.now() + Math.max(0, timeoutMs);
  log.info(`[FileFairy OCI Worker] Received ${signal}. Draining active jobs (active: ${activeJobs.size}, timeout: ${timeoutMs}ms)...`);
  writeHeartbeatSync('draining');
  // Stop polling for new jobs immediately while preserving lifecycle listeners
  ociWorker.pause();

  if (signal === 'RECYCLE') {
    // Write the recycle marker before removing this worker from workers:live so control-plane waiters see zero gap.
    await markWorkerRecycling(Math.max(DEFAULT_WORKER_RECYCLE_MARKER_TTL_MS, timeoutMs + DEFAULT_WORKER_RECYCLE_MARKER_TTL_MS));
  }
  await unregisterLiveWorkerHeartbeat();

  if (activeJobs.size > 0) {
    let timer: NodeJS.Timeout | null = null;
    let checkInterval: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });

    const drainPromise = new Promise<'drained'>((resolve) => {
      checkInterval = setInterval(() => {
        if (activeJobs.size === 0) {
          if (checkInterval) clearInterval(checkInterval);
          resolve('drained');
        }
      }, 50);
    });

    try {
      const outcome = await Promise.race([drainPromise, timeoutPromise]);
      if (outcome === 'timeout' && activeJobs.size > 0) {
        log.warn(`[FileFairy OCI Worker] Grace timeout (${timeoutMs}ms) expired with ${activeJobs.size} jobs still active. Forcing termination...`);
        for (const job of activeJobs) {
          try {
            job._abortAttempt(new JobCancelledError('Worker shutdown grace period expired'));
          } catch (error) {
            log.debug('Failed to abort active job during worker shutdown', { jobId: job.id, error });
          }
        }
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (checkInterval) clearInterval(checkInterval);
    }
  }

  // Close worker queue subscriptions after waiting for in-flight completion commits and quota settlement listeners,
  // bounded by the remaining drain budget (with a short floor for fast post-abort settlement) so shutdown never double-waits.
  const remainingDrainMs = Math.max(0, drainDeadline - Date.now());
  const closeTimeoutMs = Math.min(Math.max(0, timeoutMs), Math.max(remainingDrainMs, Math.min(Math.max(0, timeoutMs), 2_000)));
  await ociWorker.close({ awaitActive: true, timeoutMs: closeTimeoutMs });
  await flushPendingLifecycleListeners();
  await flushPendingCancellationListeners();
  await webhookDispatcher.close();
  await shutdownOcrWorkerPool();
  await shutdownEngines();
  stopWorkerSandboxSweep();
  stopWatchedSourcesPoller();
  stopBillingReconcile();
  stopUnverifiedAccountPurge();

  stopHeartbeat();
  if (signal === 'RECYCLE') {
    // Refresh the marker right before exit so container restart and Node startup get the full grace window.
    await markWorkerRecycling(DEFAULT_WORKER_RECYCLE_MARKER_TTL_MS);
  }
  log.info(`[FileFairy OCI Worker] Worker daemon drain completed cleanly.`);
}

// Attach signal listeners in non-test environments
if (readConfigVar('NODE_ENV') !== 'test') {
  // Boot and pin the small sandbox-launcher helper while the worker RSS is low, before heavy jobs inflate memory.
  void startSandboxLauncher({ idleMs: 0 }).catch(() => false);
  // Keep one pre-warmed PDF text thread resident so the first pdf -> docx or RTL pdf -> txt avoids cold pdfjs startup.
  void warmPdfTextHost();
  // Start local heartbeat monitoring; initial engine publication is handled by the bounded startup probe below.
  startHeartbeat(undefined, undefined, { publishEnginesImmediately: false });
  // Warm the engine version cache and log installed engine versions without blocking job consumption.
  void startWorkerEngineVersionProbe();
  startRetentionSweep(ociStorage);
  startEndedRecordSweep();
  // What a worker killed without a clean exit left in the temporary directory, which a restart does not clear (policy entry 244).
  startWorkerSandboxSweep();
  // The hourly comparison of subscriptions with the payment provider's list; a worker without the seven billing variables does nothing (policy entry 277).
  startBillingReconcile();
  // The daily deletion of accounts whose address stayed unverified for 30 days, with what they own (policy entry 364).
  startUnverifiedAccountPurge();
  // Leader-locked background polling for customer watched storage sources.
  startWatchedSourcesPoller();
  // The metrics listener stays up while the worker drains, so a drain can be watched; it is closed with the process.
  startMetricsFromConfig('worker', async () => {
    await Promise.all([sampleQueues(metricsQueueSources()), sampleRedisHealth()]);
  }).catch((error: unknown) => {
    log.error(`[metrics] worker metrics not started: ${error instanceof Error ? error.message : String(error)}`);
  });

  process.on('SIGINT', () => {
    void drainWorker('SIGINT')
      .then(() => process.exit(0))
      .catch((err) => {
        log.error(`[FileFairy OCI Worker] Shutdown error on SIGINT:`, { error: err });
        process.exit(1);
      });
  });

  process.on('SIGTERM', () => {
    void drainWorker('SIGTERM')
      .then(() => process.exit(0))
      .catch((err) => {
        log.error(`[FileFairy OCI Worker] Shutdown error on SIGTERM:`, { error: err });
        process.exit(1);
      });
  });
} else {
  // Start local heartbeat monitoring in test mode without booting the sandbox launcher or spawning startup probes.
  startHeartbeat();
}

log.info(`[FileFairy OCI Worker] Worker daemon online and listening for jobs.`);
