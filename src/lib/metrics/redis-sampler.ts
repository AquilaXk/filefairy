import { redisKeyStore } from '../api-keys/redis-key-store';
import { setRedisHealth } from './instruments';

const DEFAULT_TIMEOUT_MS = 1_500;
const PONG = 'PONG';
const USED_MEMORY = /^used_memory:(\d+)\r?$/m;
const MAXMEMORY = /^maxmemory:(\d+)\r?$/m;

/** The Redis commands the scrape needs; a test or another client shape can stand in for the shared client. */
export interface RedisHealthClient {
  ping(): Promise<string>;
  info(section?: string): Promise<string>;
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

/**
 * Reads Redis reachability and memory for the process metrics just before a scrape is answered. The password and endpoint
 * are never written to a label or a log; a failed or slow sample records `easyconvert_redis_up 0` and drops the memory
 * gauges, so a stale reading never passes for a current one.
 */
export async function sampleRedisHealth(
  client: RedisHealthClient | null = redisKeyStore.getRedisClient() as RedisHealthClient | null,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<void> {
  if (!client) {
    setRedisHealth(false);
    return;
  }
  try {
    const [pong, info] = await withTimeout(Promise.all([client.ping(), client.info('memory')]), timeoutMs);
    if (pong !== PONG) throw new Error('redis ping did not answer PONG');
    setRedisHealth(true, numericField(info, USED_MEMORY), numericField(info, MAXMEMORY));
  } catch {
    setRedisHealth(false);
  }
}
