import { beforeEach, describe, expect, it } from 'vitest';
import { sampleRedisHealth, type RedisHealthClient } from '../src/lib/metrics/redis-sampler';
import {
  hasConfiguredRedis,
  hasConfiguredRedisForRole,
  hasDistinctRedisRoles,
  resolveRedisUrlForRole,
} from '../src/lib/redis/client-factory';
import { allSamples, reading, resetMetrics } from './helpers/metrics-readings';

const MEMORY_INFO = '# Memory\r\nused_memory:134217728\r\nused_memory_human:128.00M\r\nmaxmemory:268435456\r\n';
const AOF_OK_INFO = '# Persistence\r\naof_enabled:1\r\naof_last_write_status:ok\r\naof_last_bgrewrite_status:ok\r\n';
const AOF_DISABLED_INFO = '# Persistence\r\naof_enabled:0\r\naof_last_write_status:ok\r\naof_last_bgrewrite_status:ok\r\n';

function client(overrides: Partial<RedisHealthClient> = {}): RedisHealthClient {
  return {
    ping: async () => 'PONG',
    info: async (section?: string) => (section === 'persistence' ? AOF_OK_INFO : MEMORY_INFO),
    ...overrides,
  };
}

beforeEach(() => resetMetrics());

describe('easyconvert_redis_up, memory, and AOF gauges', () => {
  it('records reachability, memory, and AOF status of a healthy Redis under role="state"', async () => {
    await sampleRedisHealth(client());

    expect(await reading('easyconvert_redis_up', { role: 'state' })).toBe(1);
    expect(await reading('easyconvert_redis_used_memory_bytes', { role: 'state' })).toBe(134_217_728);
    expect(await reading('easyconvert_redis_maxmemory_bytes', { role: 'state' })).toBe(268_435_456);
    expect(await reading('easyconvert_redis_aof_last_write_ok', { role: 'state' })).toBe(1);
    expect(await reading('easyconvert_redis_aof_last_bgrewrite_ok', { role: 'state' })).toBe(1);
  });

  it('reports 0 when aof_last_write_status or aof_last_bgrewrite_status is err, and omits AOF gauges when AOF is disabled', async () => {
    await sampleRedisHealth(
      client({
        info: async (section?: string) =>
          section === 'persistence'
            ? '# Persistence\r\naof_enabled:1\r\naof_last_write_status:err\r\naof_last_bgrewrite_status:ok\r\n'
            : MEMORY_INFO,
      })
    );
    expect(await reading('easyconvert_redis_aof_last_write_ok', { role: 'state' })).toBe(0);
    expect(await reading('easyconvert_redis_aof_last_bgrewrite_ok', { role: 'state' })).toBe(1);

    await sampleRedisHealth(
      client({
        info: async (section?: string) =>
          section === 'persistence'
            ? '# Persistence\r\naof_enabled:1\r\naof_last_write_status:ok\r\naof_last_bgrewrite_status:err\r\n'
            : MEMORY_INFO,
      })
    );
    expect(await reading('easyconvert_redis_aof_last_write_ok', { role: 'state' })).toBe(1);
    expect(await reading('easyconvert_redis_aof_last_bgrewrite_ok', { role: 'state' })).toBe(0);

    await sampleRedisHealth(
      client({
        info: async (section?: string) => (section === 'persistence' ? AOF_DISABLED_INFO : MEMORY_INFO),
      })
    );
    expect((await allSamples()).some((sample) => sample.metricName === 'easyconvert_redis_aof_last_write_ok')).toBe(false);
    expect((await allSamples()).some((sample) => sample.metricName === 'easyconvert_redis_aof_last_bgrewrite_ok')).toBe(false);
  });

  it('samples both state and queue roles independently and isolates failures by role', async () => {
    const queueMemory = '# Memory\r\nused_memory:52428800\r\nmaxmemory:536870912\r\n';
    await sampleRedisHealth({
      state: client(),
      queue: client({
        info: async (section?: string) => (section === 'persistence' ? AOF_DISABLED_INFO : queueMemory),
      }),
    });

    expect(await reading('easyconvert_redis_up', { role: 'state' })).toBe(1);
    expect(await reading('easyconvert_redis_used_memory_bytes', { role: 'state' })).toBe(134_217_728);
    expect(await reading('easyconvert_redis_maxmemory_bytes', { role: 'state' })).toBe(268_435_456);
    expect(await reading('easyconvert_redis_aof_last_write_ok', { role: 'state' })).toBe(1);

    expect(await reading('easyconvert_redis_up', { role: 'queue' })).toBe(1);
    expect(await reading('easyconvert_redis_used_memory_bytes', { role: 'queue' })).toBe(52_428_800);
    expect(await reading('easyconvert_redis_maxmemory_bytes', { role: 'queue' })).toBe(536_870_912);
    expect(
      (await allSamples()).some(
        (sample) => sample.metricName === 'easyconvert_redis_aof_last_write_ok' && sample.labels.role === 'queue'
      )
    ).toBe(false);

    // Queue failure drops only queue detail gauges while preserving healthy state gauges
    await sampleRedisHealth({
      state: client(),
      queue: client({ ping: async () => Promise.reject(new Error('queue redis down')) }),
    });
    expect(await reading('easyconvert_redis_up', { role: 'state' })).toBe(1);
    expect(await reading('easyconvert_redis_used_memory_bytes', { role: 'state' })).toBe(134_217_728);
    expect(await reading('easyconvert_redis_up', { role: 'queue' })).toBe(0);
    expect(
      (await allSamples()).some(
        (sample) => sample.metricName === 'easyconvert_redis_used_memory_bytes' && sample.labels.role === 'queue'
      )
    ).toBe(false);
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
    expect((await allSamples()).some((sample) => sample.metricName === 'easyconvert_redis_aof_last_write_ok')).toBe(false);

    await sampleRedisHealth(null);
    expect(await reading('easyconvert_redis_up')).toBe(0);

    const slow: RedisHealthClient = {
      ping: () => new Promise(() => undefined),
      info: async () => MEMORY_INFO,
    };
    await sampleRedisHealth(slow, 10);
    expect(await reading('easyconvert_redis_up')).toBe(0);
  });
});

describe('dual-role Redis URL resolution (REDIS_STATE_URL / REDIS_QUEUE_URL / REDIS_URL)', () => {
  it('falls back cleanly to REDIS_URL when role-specific URLs are unset', () => {
    const single = { REDIS_URL: 'redis://shared:6379' };
    expect(resolveRedisUrlForRole('state', single)).toBe('redis://shared:6379');
    expect(resolveRedisUrlForRole('queue', single)).toBe('redis://shared:6379');
    expect(hasConfiguredRedis(single)).toBe(true);
    expect(hasConfiguredRedisForRole('state', single)).toBe(true);
    expect(hasConfiguredRedisForRole('queue', single)).toBe(true);
    expect(hasDistinctRedisRoles(single)).toBe(false);
  });

  it('prefers role-specific URLs and detects distinct dual-role endpoints', () => {
    const dual = {
      REDIS_URL: 'redis://shared:6379',
      REDIS_STATE_URL: 'redis://state:6379',
      REDIS_QUEUE_URL: 'redis://queue:6379',
    };
    expect(resolveRedisUrlForRole('state', dual)).toBe('redis://state:6379');
    expect(resolveRedisUrlForRole('queue', dual)).toBe('redis://queue:6379');
    expect(hasDistinctRedisRoles(dual)).toBe(true);

    const queueOverrideOnly = {
      REDIS_URL: 'redis://state:6379',
      REDIS_QUEUE_URL: 'redis://queue:6379',
    };
    expect(resolveRedisUrlForRole('state', queueOverrideOnly)).toBe('redis://state:6379');
    expect(resolveRedisUrlForRole('queue', queueOverrideOnly)).toBe('redis://queue:6379');
    expect(hasDistinctRedisRoles(queueOverrideOnly)).toBe(true);

    const stateOnly = { REDIS_STATE_URL: 'redis://state:6379' };
    expect(hasConfiguredRedis(stateOnly)).toBe(true);
    expect(hasConfiguredRedisForRole('state', stateOnly)).toBe(true);
    expect(hasConfiguredRedisForRole('queue', stateOnly)).toBe(false);
    expect(hasDistinctRedisRoles(stateOnly)).toBe(false);
  });
});
