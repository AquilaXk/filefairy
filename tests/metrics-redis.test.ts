import { beforeEach, describe, expect, it } from 'vitest';
import { sampleRedisHealth, type RedisHealthClient } from '../src/lib/metrics/redis-sampler';
import { allSamples, reading, resetMetrics } from './helpers/metrics-readings';

const INFO = '# Memory\r\nused_memory:134217728\r\nused_memory_human:128.00M\r\nmaxmemory:268435456\r\n';

function client(overrides: Partial<RedisHealthClient> = {}): RedisHealthClient {
  return {
    ping: async () => 'PONG',
    info: async () => INFO,
    ...overrides,
  };
}

beforeEach(() => resetMetrics());

describe('easyconvert_redis_up and its memory gauges', () => {
  it('records reachability and the used and maximum memory of a healthy Redis', async () => {
    await sampleRedisHealth(client());

    expect(await reading('easyconvert_redis_up')).toBe(1);
    expect(await reading('easyconvert_redis_used_memory_bytes')).toBe(134_217_728);
    expect(await reading('easyconvert_redis_maxmemory_bytes')).toBe(268_435_456);
  });

  it('records zero for no client, a failed ping, a bad answer or a timeout, and drops the memory gauges', async () => {
    await sampleRedisHealth(client());
    await sampleRedisHealth(client({ ping: async () => 'NO' }));
    expect(await reading('easyconvert_redis_up')).toBe(0);
    expect(await reading('easyconvert_redis_used_memory_bytes')).toBe(0);
    expect(await reading('easyconvert_redis_maxmemory_bytes')).toBe(0);

    await sampleRedisHealth(client());
    await sampleRedisHealth(client({ ping: async () => Promise.reject(new Error('redis://:secret@host refused')) }));
    expect(await reading('easyconvert_redis_up')).toBe(0);
    expect((await allSamples()).some((sample) => sample.metricName === 'easyconvert_redis_used_memory_bytes')).toBe(false);

    await sampleRedisHealth(null);
    expect(await reading('easyconvert_redis_up')).toBe(0);

    const slow: RedisHealthClient = {
      ping: () => new Promise(() => undefined),
      info: async () => INFO,
    };
    await sampleRedisHealth(slow, 10);
    expect(await reading('easyconvert_redis_up')).toBe(0);
  });
});
