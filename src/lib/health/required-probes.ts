import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { readConfigVar } from '../config';
import { createConfiguredRedisClient, hasConfiguredRedis, resolveRedisMode, resolveRedisPort } from '../redis/client-factory';
import { assertSigningSecretConfigured, resolveLocalStorageDir, resolveStorageConfig } from '../storage/storage-config';
import { memoizeVerdict } from './verdict-memo';

/**
 * Required dependency probes behind GET /api/health: Redis (when configured) and storage. Without
 * them no upload, job or download can work, so a failed probe answers 503. This module holds no
 * advisory binary or worker-engine import, so the anonymous readiness path stays light.
 */

/** Longest a single probe may take before its component counts as failed. */
export const HEALTH_PROBE_TIMEOUT_MS = 2_000;
/** How long a probe result is reused. */
export const HEALTH_CACHE_TTL_MS = 5_000;
/** Object key the storage probe asks the object store about; it is never written and need not exist. */
export const HEALTH_STORAGE_CANARY_KEY = 'health/canary';

const PROBE_FILE_PREFIX = '.health-';
const REDIS_PONG = 'PONG';

export type HealthStatus = 'healthy' | 'unhealthy';
export type ComponentStatus = 'ok' | 'failed' | 'not_configured';
export type FailureReason = 'timeout' | 'unreachable' | 'missing' | 'not_writable' | 'misconfigured';

export interface ComponentReport {
  status: ComponentStatus;
  reason?: FailureReason;
  /** Storage only: the configured driver (`local`, `oci` or `s3`). */
  driver?: string;
  /** Whether a failure of this component makes the instance unhealthy (Redis, storage) or is advisory (CLIs). */
  required: boolean;
}

/** What one probe finds; whether it is required is decided when the report is assembled. */
export type ProbeResult = Omit<ComponentReport, 'required'>;

export interface HealthReport {
  status: HealthStatus;
  checkedAt: string;
  components: Record<string, ComponentReport>;
}

/** A probe failed for a known, coarse reason. Anything else a probe throws is reported as unreachable. */
export class HealthProbeFailure extends Error {
  constructor(
    readonly reason: FailureReason,
    readonly driver?: string
  ) {
    super(`health probe failed: ${reason}`);
    this.name = 'HealthProbeFailure';
  }
}

function isRedisConfigured(): boolean {
  return hasConfiguredRedis();
}

let cachedRedisClient: { key: string; client: Redis } | null = null;

function disconnectCachedRedis(): void {
  if (cachedRedisClient !== null) {
    cachedRedisClient.client.disconnect();
    cachedRedisClient = null;
  }
}

function redisProbeKey(): string {
  const mode = resolveRedisMode();
  if (mode === 'sentinel') {
    return `sentinel:${readConfigVar('REDIS_SENTINELS') ?? ''}:${readConfigVar('REDIS_SENTINEL_NAME') ?? ''}`;
  }
  if (mode === 'cluster') {
    return `cluster:${readConfigVar('REDIS_CLUSTER_NODES') ?? ''}`;
  }
  const url = readConfigVar('REDIS_URL');
  if (url) return `url:${url}`;
  const port = resolveRedisPort();
  return `host:${readConfigVar('REDIS_HOST') ?? ''}:${port}`;
}

async function waitProbeClientReady(client: Redis, timeoutMs: number): Promise<void> {
  if (typeof (client as { connect?: unknown }).connect === 'function' && client.status === 'wait') {
    await client.connect();
  }
  if (client.status === 'ready' || typeof (client as { once?: unknown }).once !== 'function') {
    return;
  }
  if (client.status === 'connecting' || client.status === 'reconnecting') {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new HealthProbeFailure('unreachable'));
      }, timeoutMs);
      timer.unref?.();
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onError = (err: unknown) => {
        cleanup();
        reject(err instanceof Error ? err : new HealthProbeFailure('unreachable'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        client.off?.('ready', onReady);
        client.off?.('error', onError);
      };
      client.once('ready', onReady);
      client.once('error', onError);
    });
  }
}

export async function probeRedis(): Promise<ProbeResult> {
  if (!isRedisConfigured()) {
    disconnectCachedRedis();
    return { status: 'not_configured' };
  }
  const key = redisProbeKey();

  if (cachedRedisClient !== null && cachedRedisClient.key === key && cachedRedisClient.client.status === 'ready') {
    try {
      if ((await cachedRedisClient.client.ping()) === REDIS_PONG) {
        return { status: 'ok' };
      }
    } catch {
      // Reconnect on a fresh socket below if the cached connection was reset.
    }
    disconnectCachedRedis();
  } else if (cachedRedisClient !== null) {
    disconnectCachedRedis();
  }

  const options = {
    lazyConnect: true,
    enableOfflineQueue: false,
    enableReadyCheck: false,
    maxRetriesPerRequest: 0,
    connectTimeout: HEALTH_PROBE_TIMEOUT_MS,
    commandTimeout: HEALTH_PROBE_TIMEOUT_MS,
    retryStrategy: () => null,
  };
  const client = createConfiguredRedisClient(options);
  // A refused or reset connection is reported through the rejected command, not through an unhandled event.
  client.on('error', () => undefined);
  try {
    await waitProbeClientReady(client, HEALTH_PROBE_TIMEOUT_MS);
    if ((await client.ping()) !== REDIS_PONG) throw new HealthProbeFailure('unreachable');
    const connector: unknown = Reflect.get(client, 'connector');
    const stream: unknown =
      typeof connector === 'object' && connector !== null ? Reflect.get(connector, 'stream') : undefined;
    if (typeof stream === 'object' && stream !== null && typeof Reflect.get(stream, 'unref') === 'function') {
      (stream as { unref: () => void }).unref();
    }
    cachedRedisClient = { key, client };
    return { status: 'ok' };
  } catch (error) {
    client.disconnect();
    throw error;
  }
}

/** Writes and removes an empty file: the only proof that the directory is writable on a read-only mount or ACL. */
async function assertDirectoryWritable(directory: string): Promise<void> {
  try {
    await fs.promises.mkdir(directory, { recursive: true });
    const probeFile = path.join(directory, `${PROBE_FILE_PREFIX}${crypto.randomUUID()}`);
    await fs.promises.writeFile(probeFile, '', { flag: 'wx' });
    await fs.promises.rm(probeFile, { force: true });
  } catch {
    throw new HealthProbeFailure('not_writable');
  }
}

/**
 * Validates the storage selection without loading the remote store on local deployments. The remote
 * store module (S3 client, upload backend and its dependencies) is imported only for oci/s3 probes.
 */
export async function probeStorage(): Promise<ProbeResult> {
  let driver: string;
  try {
    assertSigningSecretConfigured();
    driver = resolveStorageConfig().driver;
  } catch {
    throw new HealthProbeFailure('misconfigured');
  }
  try {
    if (driver === 'local') {
      await assertDirectoryWritable(resolveLocalStorageDir());
    } else {
      const selection = await import('../storage/selected-storage');
      // A HEAD on a key that does not exist answers "not found" without error: it proves endpoint, bucket and credentials.
      await selection.objectStorage.head(HEALTH_STORAGE_CANARY_KEY);
    }
  } catch (error) {
    if (error instanceof HealthProbeFailure) throw new HealthProbeFailure(error.reason, driver);
    throw new HealthProbeFailure('unreachable', driver);
  }
  return { status: 'ok', driver };
}

/** Runs one probe under the probe deadline and turns every outcome into a component report. */
export async function runProbe(probe: () => Promise<ProbeResult>): Promise<ProbeResult> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new HealthProbeFailure('timeout')), HEALTH_PROBE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([Promise.resolve().then(probe), deadline]);
  } catch (error) {
    if (error instanceof HealthProbeFailure) {
      return { status: 'failed', reason: error.reason, ...(error.driver ? { driver: error.driver } : {}) };
    }
    return { status: 'failed', reason: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

async function collectHealthStatus(): Promise<HealthStatus> {
  const results = await Promise.all([runProbe(probeRedis), runProbe(probeStorage)]);
  return results.every((result) => result.status !== 'failed') ? 'healthy' : 'unhealthy';
}

const healthStatusVerdict = memoizeVerdict<HealthStatus>(HEALTH_CACHE_TTL_MS, () => ({ verdict: collectHealthStatus() }));

/** The public readiness verdict, from the required probes only, probed once per TTL and once at a time. */
export const getHealthStatus = healthStatusVerdict.get;

/** Drops the cached public status and pooled Redis probe connection; also called by the full report reset. */
export const resetRequiredHealthProbes = (): void => {
  disconnectCachedRedis();
  healthStatusVerdict.reset();
};
