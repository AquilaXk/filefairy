import { probeRedis, probeStorage } from '../health/required-probes';
import { hasLiveQueueWorker } from '../queue/worker-presence';

const WORKER_PROBE_TIMEOUT_MS = 2_000;

export type PublicComponentState = 'operational' | 'degraded' | 'down';
export type PublicOverallState = 'operational' | 'degraded' | 'unavailable';
export type PublicComponentId = 'website' | 'conversions' | 'storage';

export interface PublicComponentStatus {
  readonly id: PublicComponentId;
  readonly state: PublicComponentState;
}

export interface PublicStatus {
  readonly state: PublicOverallState;
  readonly components: readonly PublicComponentStatus[];
  readonly checkedAt: string;
}

export interface PublicStatusProbes {
  redis(): Promise<boolean>;
  storage(): Promise<boolean>;
  worker(): Promise<boolean>;
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('status probe timed out')), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
}

async function safeCheck(check: () => Promise<boolean>): Promise<boolean> {
  try {
    return await check();
  } catch {
    return false;
  }
}

/** Turns the dependency readings into the public states the status page shows. */
export function buildPublicStatus(readings: { redis: boolean; storage: boolean; worker: boolean }, now: Date = new Date()): PublicStatus {
  const conversions: PublicComponentState = readings.redis && readings.worker ? 'operational' : 'down';
  const storage: PublicComponentState = readings.storage ? 'operational' : 'down';
  let state: PublicOverallState = 'operational';
  if (!readings.redis || !readings.storage) state = 'unavailable';
  else if (!readings.worker) state = 'degraded';
  return {
    state,
    components: [
      { id: 'website', state: 'operational' },
      { id: 'conversions', state: conversions },
      { id: 'storage', state: storage },
    ],
    checkedAt: now.toISOString(),
  };
}

const DEFAULT_PROBES: PublicStatusProbes = {
  redis: async () => (await probeRedis()).status !== 'failed',
  storage: async () => (await probeStorage()).status !== 'failed',
  worker: () => withTimeout(hasLiveQueueWorker(), WORKER_PROBE_TIMEOUT_MS),
};

/** Reads the required dependencies for the public status page; failures become a down component, never a thrown page error. */
export async function getPublicStatus(probes: PublicStatusProbes = DEFAULT_PROBES): Promise<PublicStatus> {
  const [redis, storage, worker] = await Promise.all([
    safeCheck(() => probes.redis()),
    safeCheck(() => probes.storage()),
    safeCheck(() => probes.worker()),
  ]);
  return buildPublicStatus({ redis, storage, worker });
}
