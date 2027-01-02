import type Redis from 'ioredis';
import { redisKeyStore } from '../api-keys/redis-key-store';
import {
  createConfiguredRedisClientForRole,
  hasDistinctRedisRoles,
  resolveRedisUrlForRole,
  type RedisRole,
} from '../redis/client-factory';
import { readyGatedRedis } from '../redis/when-ready';
import { clearRedisRoleHealth, setRedisHealth } from './instruments';

const DEFAULT_TIMEOUT_MS = 1_500;
const PONG = 'PONG';
const USED_MEMORY = /^used_memory:(\d+)\r?$/m;
const MAXMEMORY = /^maxmemory:(\d+)\r?$/m;
const AOF_ENABLED_OFF = /^aof_enabled:0\r?$/m;
const AOF_LAST_WRITE_STATUS = /^aof_last_write_status:(\S+)\r?$/m;
const AOF_LAST_BGREWRITE_STATUS = /^aof_last_bgrewrite_status:(\S+)\r?$/m;

/** The Redis commands the scrape needs; a test or another client shape can stand in for the shared client. */
export interface RedisHealthClient {
  ping(): Promise<string>;
  info(section?: string): Promise<string>;
}

export type RedisRoleHealthClients = Partial<Record<RedisRole, RedisHealthClient | null>>;

let cachedQueueSamplerClient: { key: string; client: Redis } | null = null;

function disconnectCachedQueueSamplerClient(): void {
  if (cachedQueueSamplerClient !== null) {
    cachedQueueSamplerClient.client.disconnect();
    cachedQueueSamplerClient = null;
  }
}

function toRedisHealthClient(client: Redis): RedisHealthClient {
  return {
    ping: () => client.ping(),
    info: (section?: string) => (section !== undefined ? client.info(section) : client.info()),
  };
}

function getQueueSamplerClient(): RedisHealthClient | null {
  if (!hasDistinctRedisRoles()) {
    disconnectCachedQueueSamplerClient();
    return null;
  }
  const key = resolveRedisUrlForRole('queue') ?? 'default';
  if (cachedQueueSamplerClient && cachedQueueSamplerClient.key === key && cachedQueueSamplerClient.client.status !== 'end') {
    return toRedisHealthClient(cachedQueueSamplerClient.client);
  }
  disconnectCachedQueueSamplerClient();
  try {
    const client = readyGatedRedis(
      createConfiguredRedisClientForRole('queue', {
        lazyConnect: true,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      })
    );
    cachedQueueSamplerClient = { key, client };
    return toRedisHealthClient(client);
  } catch {
    return null;
  }
}

function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('redis metric sample timed out')), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
}

function numericField(info: string, field: RegExp): number {
  const match = field.exec(info);
  if (!match) return 0;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function parseAofStatus(persistenceInfo: string): { aofLastWriteOk?: boolean; aofLastBgrewriteOk?: boolean } {
  if (AOF_ENABLED_OFF.test(persistenceInfo)) return {};
  const writeMatch = AOF_LAST_WRITE_STATUS.exec(persistenceInfo);
  const rewriteMatch = AOF_LAST_BGREWRITE_STATUS.exec(persistenceInfo);
  return {
    ...(writeMatch ? { aofLastWriteOk: writeMatch[1].toLowerCase() === 'ok' } : {}),
    ...(rewriteMatch ? { aofLastBgrewriteOk: rewriteMatch[1].toLowerCase() === 'ok' } : {}),
  };
}

function isHealthClient(value: RedisHealthClient | RedisRoleHealthClients): value is RedisHealthClient {
  return typeof (value as RedisHealthClient).ping === 'function' && typeof (value as RedisHealthClient).info === 'function';
}

async function sampleOneRole(role: RedisRole, client: RedisHealthClient | null, timeoutMs: number): Promise<void> {
  if (!client) {
    setRedisHealth(false, 0, 0, { role });
    return;
  }
  try {
    const [pong, memoryInfo, persistenceInfo] = await withTimeout(
      Promise.all([client.ping(), client.info('memory'), client.info('persistence')]),
      timeoutMs
    );
    if (pong !== PONG) throw new Error('redis ping did not answer PONG');
    const aof = parseAofStatus(persistenceInfo);
    setRedisHealth(true, numericField(memoryInfo, USED_MEMORY), numericField(memoryInfo, MAXMEMORY), {
      role,
      ...aof,
    });
  } catch {
    setRedisHealth(false, 0, 0, { role });
  }
}

/**
 * Reads Redis reachability, memory, and AOF durability status for the process metrics just before a scrape is answered.
 * When `REDIS_STATE_URL` and `REDIS_QUEUE_URL` (or `REDIS_URL`) resolve to distinct endpoints, both `role="state"` and
 * `role="queue"` are sampled; otherwise only `role="state"` is sampled. Endpoints and passwords are never written to a
 * label or a log, and a failed or slow sample records `easyconvert_redis_up{role=...} 0` and drops the detail gauges.
 */
export async function sampleRedisHealth(
  clientOrRoles?: RedisHealthClient | RedisRoleHealthClients | null,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<void> {
  if (clientOrRoles === undefined) {
    const stateClient = redisKeyStore.getRedisClient() as RedisHealthClient | null;
    if (hasDistinctRedisRoles()) {
      const queueClient = getQueueSamplerClient();
      await Promise.all([
        sampleOneRole('state', stateClient, timeoutMs),
        sampleOneRole('queue', queueClient, timeoutMs),
      ]);
      return;
    }
    clearRedisRoleHealth('queue');
    await sampleOneRole('state', stateClient, timeoutMs);
    return;
  }

  if (clientOrRoles === null || isHealthClient(clientOrRoles)) {
    clearRedisRoleHealth('queue');
    await sampleOneRole('state', clientOrRoles, timeoutMs);
    return;
  }

  const tasks: Promise<void>[] = [];
  if ('state' in clientOrRoles) {
    tasks.push(sampleOneRole('state', clientOrRoles.state ?? null, timeoutMs));
  }
  if ('queue' in clientOrRoles) {
    tasks.push(sampleOneRole('queue', clientOrRoles.queue ?? null, timeoutMs));
  } else {
    clearRedisRoleHealth('queue');
  }
  await Promise.all(tasks);
}
