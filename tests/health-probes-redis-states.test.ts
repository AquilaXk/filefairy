import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';

const BINARY_ENV: Readonly<Record<string, string>> = {
  soffice: 'SOFFICE_PATH',
  ffmpeg: 'FFMPEG_PATH',
  ffprobe: 'FFPROBE_PATH',
  '7z': 'P7ZIP_PATH',
  pdftoppm: 'PDFTOPPM_PATH',
  pdftotext: 'PDFTOTEXT_PATH',
  tesseract: 'TESSERACT_PATH',
  dcraw_emu: 'DCRAW_EMU_PATH',
  'ebook-convert': 'EBOOK_CONVERT_PATH',
  pandoc: 'PANDOC_PATH',
};

class FakeRedisClient extends EventEmitter {
  status: string;
  connectCalls = 0;
  pingCalls = 0;
  disconnectCalls = 0;
  unrefCalls = 0;
  connector: { stream: { unref: () => void } };

  constructor(
    private readonly behavior: {
      initialStatus?: string;
      onConnect?: (client: FakeRedisClient) => Promise<void> | void;
      onPing?: (client: FakeRedisClient, callIndex: number) => Promise<string> | string;
    } = {}
  ) {
    super();
    this.status = behavior.initialStatus ?? 'wait';
    this.connector = {
      stream: {
        unref: () => {
          this.unrefCalls += 1;
        },
      },
    };
  }

  async connect(): Promise<void> {
    this.connectCalls += 1;
    if (this.behavior.onConnect) {
      await this.behavior.onConnect(this);
      return;
    }
    this.status = 'ready';
  }

  async ping(): Promise<string> {
    this.pingCalls += 1;
    if (this.behavior.onPing) {
      return await this.behavior.onPing(this, this.pingCalls);
    }
    return 'PONG';
  }

  disconnect(): void {
    this.disconnectCalls += 1;
    this.status = 'end';
  }
}

const queuedClients: FakeRedisClient[] = [];

vi.mock('../src/lib/redis/client-factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/redis/client-factory')>();
  return {
    ...actual,
    createConfiguredRedisClient: vi.fn(() => {
      const next = queuedClients.shift();
      if (!next) throw new Error('Unexpected extra Redis client creation');
      return next as unknown as Redis;
    }),
  };
});

import * as probes from '../src/lib/health/probes';

describe('health probes Redis state transitions, timeouts, and topologies (`src/lib/health/probes.ts`)', () => {
  let workDir: string;
  let binDir: string;
  let storageDir: string;

  beforeEach(() => {
    queuedClients.length = 0;
    probes.resetHealthCache();
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-health-states-'));
    binDir = path.join(workDir, 'bin');
    storageDir = path.join(workDir, 'storage');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(storageDir, { recursive: true });
    for (const [name, envVar] of Object.entries(BINARY_ENV)) {
      const target = path.join(binDir, name);
      fs.writeFileSync(target, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.chmodSync(target, 0o755);
      vi.stubEnv(envVar, target);
    }
    vi.stubEnv('EASYCONVERT_STORAGE_DIR', storageDir);
    vi.stubEnv('STORAGE_DRIVER', 'local');
    vi.stubEnv('REDIS_MODE', undefined);
    vi.stubEnv('REDIS_URL', undefined);
    vi.stubEnv('REDIS_HOST', undefined);
    vi.stubEnv('REDIS_PORT', undefined);
    vi.stubEnv('REDIS_SENTINELS', undefined);
    vi.stubEnv('REDIS_SENTINEL_NAME', undefined);
    vi.stubEnv('REDIS_CLUSTER_NODES', undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    probes.resetHealthCache();
    queuedClients.length = 0;
    vi.unstubAllEnvs();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('reuses a cached ready Redis client across probes, reconnects on failed ping or status drop, and disconnects when unconfigured', async () => {
    const first = new FakeRedisClient({
      initialStatus: 'wait',
      onPing: (_client, call) => {
        if (call === 2) throw new Error('ECONNRESET');
        return 'PONG';
      },
    });
    const second = new FakeRedisClient({ initialStatus: 'wait' });
    const third = new FakeRedisClient({ initialStatus: 'wait' });
    queuedClients.push(first, second, third);

    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:6379');

    // 1. Initial probe connects `first`, pings once, unrefs socket, and caches it.
    const report1 = await probes.getHealthReport();
    expect(report1.status).toBe('healthy');
    expect(report1.components.redis).toEqual({ status: 'ok', required: true });
    expect(first.connectCalls).toBe(1);
    expect(first.pingCalls).toBe(1);
    expect(first.unrefCalls).toBe(1);
    expect(first.disconnectCalls).toBe(0);

    // 2. Cached client throws on second ping -> disconnects `first` and transparently reconnects with `second`.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + probes.HEALTH_CACHE_TTL_MS + 10);
    const report2 = await probes.getHealthReport();
    expect(report2.status).toBe('healthy');
    expect(report2.components.redis).toEqual({ status: 'ok', required: true });
    expect(first.pingCalls).toBe(2);
    expect(first.disconnectCalls).toBe(1);
    expect(second.connectCalls).toBe(1);
    expect(second.pingCalls).toBe(1);

    // 3. Cached client drops from `ready` to `reconnecting` -> discarded and replaced by `third`.
    second.status = 'reconnecting';
    vi.setSystemTime(Date.now() + probes.HEALTH_CACHE_TTL_MS + 10);
    const report3 = await probes.getHealthReport();
    expect(report3.status).toBe('healthy');
    expect(second.disconnectCalls).toBe(1);
    expect(third.connectCalls).toBe(1);
    expect(third.pingCalls).toBe(1);

    // 4. Redis configuration removed -> cached `third` is disconnected and probe reports `not_configured`.
    vi.stubEnv('REDIS_URL', undefined);
    vi.setSystemTime(Date.now() + probes.HEALTH_CACHE_TTL_MS + 10);
    const report4 = await probes.getHealthReport();
    expect(report4.status).toBe('healthy');
    expect(report4.components.redis).toEqual({ status: 'not_configured', required: true });
    expect(third.disconnectCalls).toBe(1);
  });

  it('waits for connecting/reconnecting ready events and fails closed on error event, non-PONG reply, or reconnect wait timeout', async () => {
    const delayedReady = new FakeRedisClient({
      initialStatus: 'wait',
      onConnect: (client) => {
        client.status = 'connecting';
        setTimeout(() => {
          client.status = 'ready';
          client.emit('ready');
        }, 15);
      },
    });
    const reconnectError = new FakeRedisClient({ initialStatus: 'reconnecting' });
    const badPong = new FakeRedisClient({
      initialStatus: 'ready',
      onPing: () => 'NOPE',
    });
    const stuckReconnect = new FakeRedisClient({ initialStatus: 'reconnecting' });
    queuedClients.push(delayedReady, reconnectError, badPong, stuckReconnect);

    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:6379');

    const r1 = await probes.getHealthReport();
    expect(r1.status).toBe('healthy');
    expect(r1.components.redis).toEqual({ status: 'ok', required: true });
    expect(delayedReady.pingCalls).toBe(1);
    expect(delayedReady.listenerCount('ready')).toBe(0);

    probes.resetHealthCache();
    setTimeout(() => reconnectError.emit('error', new Error('sentinel failover failed')), 15);
    const r2 = await probes.getHealthReport();
    expect(r2.status).toBe('unhealthy');
    expect(r2.components.redis).toEqual({ status: 'failed', reason: 'unreachable', required: true });
    expect(reconnectError.disconnectCalls).toBe(1);

    probes.resetHealthCache();
    const r3 = await probes.getHealthReport();
    expect(r3.status).toBe('unhealthy');
    expect(r3.components.redis).toEqual({ status: 'failed', reason: 'unreachable', required: true });
    expect(badPong.disconnectCalls).toBe(1);

    // Stuck in `reconnecting` past HEALTH_PROBE_TIMEOUT_MS -> times out, cleans up wait listeners, disconnects.
    probes.resetHealthCache();
    const r4 = await probes.getHealthReport();
    expect(r4.status).toBe('unhealthy');
    expect(r4.components.redis.status).toBe('failed');
    expect(['timeout', 'unreachable']).toContain(r4.components.redis.reason);
    await vi.waitFor(() => {
      expect(stuckReconnect.disconnectCalls).toBe(1);
    }, { timeout: 1_000 });
    expect(stuckReconnect.listenerCount('ready')).toBe(0);
    // Only the permanent no-op error guard attached at probes.ts:177 remains after cleanup.
    expect(stuckReconnect.listenerCount('error')).toBe(1);
  }, 15_000);

  it('keys cached clients by sentinel and cluster topology settings and invalidates on topology changes', async () => {
    const sentinel1 = new FakeRedisClient({ initialStatus: 'wait' });
    const sentinel2 = new FakeRedisClient({ initialStatus: 'wait' });
    const cluster1 = new FakeRedisClient({ initialStatus: 'wait' });
    const cluster2 = new FakeRedisClient({ initialStatus: 'wait' });
    queuedClients.push(sentinel1, sentinel2, cluster1, cluster2);

    vi.useFakeTimers({ toFake: ['Date'] });

    // Sentinel topology 1 -> cached and reused when config is unchanged.
    vi.stubEnv('REDIS_MODE', 'sentinel');
    vi.stubEnv('REDIS_SENTINELS', '10.0.0.1:26379,10.0.0.2:26379');
    vi.stubEnv('REDIS_SENTINEL_NAME', 'mymaster');
    const s1 = await probes.getHealthReport();
    expect(s1.components.redis).toEqual({ status: 'ok', required: true });
    expect(sentinel1.pingCalls).toBe(1);

    vi.setSystemTime(Date.now() + probes.HEALTH_CACHE_TTL_MS + 10);
    const s1Reuse = await probes.getHealthReport();
    expect(s1Reuse.components.redis).toEqual({ status: 'ok', required: true });
    expect(sentinel1.pingCalls).toBe(2);
    expect(sentinel1.disconnectCalls).toBe(0);

    // Changing sentinel master name invalidates cached key and opens a fresh client.
    vi.stubEnv('REDIS_SENTINEL_NAME', 'other-master');
    vi.setSystemTime(Date.now() + probes.HEALTH_CACHE_TTL_MS + 10);
    const s2 = await probes.getHealthReport();
    expect(s2.components.redis).toEqual({ status: 'ok', required: true });
    expect(sentinel1.disconnectCalls).toBe(1);
    expect(sentinel2.pingCalls).toBe(1);

    // Switching to cluster topology invalidates sentinel client and keys by cluster seed nodes.
    vi.stubEnv('REDIS_MODE', 'cluster');
    vi.stubEnv('REDIS_CLUSTER_NODES', '10.0.1.1:6379,10.0.1.2:6379');
    vi.setSystemTime(Date.now() + probes.HEALTH_CACHE_TTL_MS + 10);
    const c1 = await probes.getHealthReport();
    expect(c1.components.redis).toEqual({ status: 'ok', required: true });
    expect(sentinel2.disconnectCalls).toBe(1);
    expect(cluster1.pingCalls).toBe(1);

    // Changing cluster nodes invalidates previous cluster client.
    vi.stubEnv('REDIS_CLUSTER_NODES', '10.0.1.1:6379,10.0.1.3:6379');
    vi.setSystemTime(Date.now() + probes.HEALTH_CACHE_TTL_MS + 10);
    const c2 = await probes.getHealthReport();
    expect(c2.components.redis).toEqual({ status: 'ok', required: true });
    expect(cluster1.disconnectCalls).toBe(1);
    expect(cluster2.pingCalls).toBe(1);
  });

  it('reports storage as misconfigured when STORAGE_DRIVER configuration throws during module load', async () => {
    vi.resetModules();
    vi.stubEnv('STORAGE_DRIVER', 'bogus-driver');
    const freshProbes = await import('../src/lib/health/probes');
    try {
      const report = await freshProbes.getHealthReport();
      expect(report.status).toBe('unhealthy');
      expect(report.components.storage).toEqual({
        status: 'failed',
        reason: 'misconfigured',
        required: true,
      });
    } finally {
      freshProbes.resetHealthCache();
    }
  }, 15_000);
});
