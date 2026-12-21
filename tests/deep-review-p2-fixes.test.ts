import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAntiCheatGuard } from '../scripts/guard-anti-cheat';
import { GET as formatsGet } from '../src/app/api/formats/route';
import { POST as bundlePost } from '../src/app/api/storage/bundle/route';
import * as guardMod from '../src/lib/api-keys/guard';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { assembleAnimation, type FrameSource, type RawFrame } from '../src/lib/conversions/image-animation';
import { createFormatter } from '../src/lib/i18n/translator';
import { TERMS_VERSION } from '../src/lib/legal/documents';
import type { IQueueEngine, Job } from '../src/lib/queue/bullmq-engine';
import { subscribeToJobTelemetry, type JobTelemetryEvent } from '../src/lib/queue/job-telemetry';
import {
  getLiveWorkerEngines,
  hasLiveQueueWorker,
  markWorkerRecycling,
  publishLiveWorkerEngines,
  resetLocalLiveWorkersForTests,
  unregisterLiveWorkerHeartbeat,
} from '../src/lib/queue/worker-presence';
import { getFormatsByCategory } from '../src/lib/registry';
import { storageProvider } from '../src/lib/storage';
import { QueueUnavailableError } from '../src/lib/types';
import * as engineRegistryMod from '../src/worker/engine-registry';
import {
  resetWorkerLifecycleState,
  startHeartbeat,
  startWorkerEngineVersionProbe,
  stopHeartbeat,
} from '../src/worker/index';

const ROOT = path.resolve(__dirname, '..');
const tempDirs: string[] = [];
const createdStorageKeys: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  stopHeartbeat();
  resetWorkerLifecycleState();
  resetLocalLiveWorkersForTests();
  redisKeyStore.resetStore();
  for (const key of createdStorageKeys.splice(0)) {
    await Promise.resolve(storageProvider.deleteObject(key)).catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('DX-5: ci-local-check.sh epoch seconds fallback', () => {
  it('returns Unix epoch seconds via date +%s when perl is unavailable', () => {
    const scriptPath = path.join(ROOT, 'scripts', 'ci-local-check.sh');
    const scriptText = fs.readFileSync(scriptPath, 'utf-8');
    expect(scriptText).toContain('date +%s');
    expect(scriptText).not.toContain('date +%S');

    // Run syntax check and exercise the fallback branch with perl hidden from PATH.
    execFileSync('/bin/bash', ['-n', scriptPath], { encoding: 'utf-8' });
    const fnMatch = /^now_seconds\(\)\s*\{[\s\S]*?^\}/m.exec(scriptText);
    expect(fnMatch).not.toBeNull();
    const binDir = makeTempDir('ci-local-no-perl-');
    const dateBin = fs.existsSync('/bin/date') ? '/bin/date' : '/usr/bin/date';
    fs.symlinkSync(dateBin, path.join(binDir, 'date'));
    const out = execFileSync('/bin/bash', ['-c', `${fnMatch![0]}\nnow_seconds`], {
      encoding: 'utf-8',
      env: { PATH: binDir, NODE_ENV: 'test' },
    }).trim();
    const epochSeconds = Number(out);
    expect(Number.isInteger(epochSeconds)).toBe(true);
    expect(epochSeconds).toBeGreaterThan(1_700_000_000);
  });
});

describe('DX-4: guard-anti-cheat incremental disk cache and G2c dependency invalidation', () => {
  it('reuses cached per-file gate verdicts and invalidates when a test file or its G2c helper changes', () => {
    const dir = makeTempDir('guard-p2-cache-');
    const testsDir = path.join(dir, 'tests');
    const helpersDir = path.join(testsDir, 'helpers');
    fs.mkdirSync(helpersDir, { recursive: true });

    const helperFile = path.join(helpersDir, 'custom-skip.ts');
    const testFile = path.join(testsDir, 'sample.test.ts');
    const cacheFile = path.join(dir, 'anti-cheat-cache.json');

    fs.writeFileSync(
      helperFile,
      `export const SHOULD_SKIP = process.env.ORACLE_STRICT_MODE !== '1' && process.env.NO_TOOL === '1';\n`,
      'utf-8'
    );
    fs.writeFileSync(
      testFile,
      [
        `import { describe, expect, it } from 'vitest';`,
        `import { SHOULD_SKIP } from './helpers/custom-skip';`,
        `describe('cached sample', () => {`,
        `  it.skipIf(SHOULD_SKIP)('passes with strict-aware skip', () => {`,
        `    expect(2 + 2).toBe(4);`,
        `  });`,
        `});`,
      ].join('\n'),
      'utf-8'
    );

    const first = runAntiCheatGuard({ targetDir: dir, strict: true, cachePath: cacheFile });
    expect(first.success).toBe(true);
    expect(first.violations).toEqual([]);
    expect(fs.existsSync(cacheFile)).toBe(true);

    const firstCacheMtime = fs.statSync(cacheFile).mtimeMs;
    const second = runAntiCheatGuard({ targetDir: dir, strict: true, cachePath: cacheFile });
    expect(second.success).toBe(true);
    expect(second.violations).toEqual([]);
    // Unchanged tree should not rewrite the cache file or index the cache file itself under G8 (.json).
    expect(fs.statSync(cacheFile).mtimeMs).toBe(firstCacheMtime);
    const cachePayload = JSON.parse(fs.readFileSync(cacheFile, 'utf-8')) as { entries: Record<string, unknown> };
    expect(Object.keys(cachePayload.entries).some((k) => k.endsWith('anti-cheat-cache.json'))).toBe(false);
    const third = runAntiCheatGuard({ targetDir: dir, strict: true, cachePath: cacheFile });
    expect(third.success).toBe(true);
    expect(fs.statSync(cacheFile).mtimeMs).toBe(firstCacheMtime);

    // Scanning the same tree via a symlinked targetDir must still exclude the canonical cacheFile.
    const symlinkTarget = path.join(os.tmpdir(), `guard-cache-symlink-${process.pid}-${Date.now()}`);
    fs.symlinkSync(fs.realpathSync(dir), symlinkTarget);
    try {
      const viaSymlink = runAntiCheatGuard({
        targetDir: symlinkTarget,
        strict: true,
        cachePath: fs.realpathSync(cacheFile),
      });
      expect(viaSymlink.success).toBe(true);
      const symlinkPayload = JSON.parse(fs.readFileSync(cacheFile, 'utf-8')) as { entries: Record<string, unknown> };
      expect(Object.keys(symlinkPayload.entries).some((k) => k.endsWith('anti-cheat-cache.json'))).toBe(false);
    } finally {
      fs.rmSync(symlinkTarget, { force: true });
    }

    // Mutate only the imported helper so it no longer fails under ORACLE_STRICT_MODE=1;
    // sample.test.ts itself is untouched, yet its G2c cache entry must invalidate.
    fs.writeFileSync(helperFile, `export const SHOULD_SKIP = process.env.NO_TOOL === '1';\n`, 'utf-8');
    const afterHelperChange = runAntiCheatGuard({ targetDir: dir, strict: true, cachePath: cacheFile });
    expect(afterHelperChange.success).toBe(false);
    expect(afterHelperChange.violations.map((v) => v.rule)).toContain('G2c-SKIP-SILENT-UNDER-STRICT');

    // Mutate the test file directly to add a G6 violation and verify immediate invalidation.
    fs.writeFileSync(
      helperFile,
      `export const SHOULD_SKIP = process.env.ORACLE_STRICT_MODE !== '1' && process.env.NO_TOOL === '1';\n`,
      'utf-8'
    );
    fs.writeFileSync(
      testFile,
      [
        `import fs from 'fs';`,
        `import { describe, expect, it } from 'vitest';`,
        `describe('node prefix violation', () => {`,
        `  it('reads path', () => {`,
        `    expect(typeof fs.readFileSync).toBe('function');`,
        `  });`,
        `});`,
      ].join('\n'),
      'utf-8'
    );
    const afterDirectEdit = runAntiCheatGuard({ targetDir: dir, strict: true, cachePath: cacheFile });
    expect(afterDirectEdit.success).toBe(false);
    expect(afterDirectEdit.violations.map((v) => v.rule)).toContain('G6-NODE-PREFIX');
  });
});

describe('LL-5: O(1) job telemetry router and bounded Intl formatter cache', () => {
  it('multiplexes 50 concurrent job subscriptions onto 1 listener per queue event and detaches cleanly', () => {
    const queue = new EventEmitter() as EventEmitter & IQueueEngine<unknown, unknown>;
    const received = new Map<string, JobTelemetryEvent[]>();
    const unsubs: Array<() => void> = [];

    for (let i = 0; i < 50; i += 1) {
      const id = `job_${i}`;
      received.set(id, []);
      unsubs.push(
        subscribeToJobTelemetry(queue, id, (event) => {
          received.get(id)!.push(event);
        })
      );
    }

    // Multiple subscribers on the same jobId share the same global + per-job listeners.
    const twinEvents: JobTelemetryEvent[] = [];
    const unsubTwin = subscribeToJobTelemetry(queue, 'job_7', (event) => {
      twinEvents.push(event);
      // Unsubscribe synchronously during dispatch to verify sibling safety.
      unsubTwin();
    });

    expect(queue.listenerCount('progress')).toBe(1);
    expect(queue.listenerCount('completed')).toBe(1);
    expect(queue.listenerCount('failed')).toBe(1);
    expect(queue.listenerCount('cancelled')).toBe(1);
    expect(queue.listenerCount('telemetry:job_7')).toBe(1);

    const job7 = { id: 'job_7', state: 'active' } as unknown as Job<unknown, unknown>;
    queue.emit('progress', job7, 42);
    queue.emit('completed', job7, { ok: true });
    queue.emit('telemetry:job_12', { event: 'log', data: { message: 'hello' } });

    expect(received.get('job_7')).toEqual([
      { event: 'progress', data: { jobId: 'job_7', progress: 42, state: 'active' } },
      { event: 'completed', data: { jobId: 'job_7', progress: 100, state: 'completed', result: { ok: true } } },
    ]);
    expect(twinEvents).toEqual([
      { event: 'progress', data: { jobId: 'job_7', progress: 42, state: 'active' } },
    ]);
    expect(received.get('job_12')).toEqual([{ event: 'log', data: { message: 'hello' } }]);
    expect(received.get('job_0')).toEqual([]);

    // Idempotent double-unsubscribe must not corrupt remaining listeners.
    unsubTwin();
    for (const unsub of unsubs) unsub();
    for (const unsub of unsubs) unsub();

    expect(queue.listenerCount('progress')).toBe(0);
    expect(queue.listenerCount('completed')).toBe(0);
    expect(queue.listenerCount('failed')).toBe(0);
    expect(queue.listenerCount('cancelled')).toBe(0);
    expect(queue.listenerCount('telemetry:job_7')).toBe(0);
  });

  it('caches Intl formatter instances with key-order-independent keys and bounds cache size', () => {
    const OrigNumberFormat = Intl.NumberFormat;
    const OrigDateTimeFormat = Intl.DateTimeFormat;
    const OrigRelativeTimeFormat = Intl.RelativeTimeFormat;
    const OrigListFormat = Intl.ListFormat;
    let numberCalls = 0;
    let dateCalls = 0;
    let relCalls = 0;
    let listCalls = 0;

    const setIntlProp = <K extends 'NumberFormat' | 'DateTimeFormat' | 'RelativeTimeFormat' | 'ListFormat'>(
      key: K,
      value: (typeof Intl)[K]
    ) => {
      Object.defineProperty(Intl, key, { value, configurable: true, writable: true });
    };

    setIntlProp(
      'NumberFormat',
      new Proxy(OrigNumberFormat, {
        construct(target, args, newTarget) {
          numberCalls += 1;
          return Reflect.construct(target, args, newTarget);
        },
      })
    );
    setIntlProp(
      'DateTimeFormat',
      new Proxy(OrigDateTimeFormat, {
        construct(target, args, newTarget) {
          dateCalls += 1;
          return Reflect.construct(target, args, newTarget);
        },
      })
    );
    setIntlProp(
      'RelativeTimeFormat',
      new Proxy(OrigRelativeTimeFormat, {
        construct(target, args, newTarget) {
          relCalls += 1;
          return Reflect.construct(target, args, newTarget);
        },
      })
    );
    setIntlProp(
      'ListFormat',
      new Proxy(OrigListFormat, {
        construct(target, args, newTarget) {
          listCalls += 1;
          return Reflect.construct(target, args, newTarget);
        },
      })
    );

    try {
      const fmt = createFormatter({ locale: 'en-US', timeZone: 'UTC', now: new Date('2026-01-10T00:00:00Z') });

      const uniqueCurrency = 'CHF';
      expect(fmt.number(1234.5, { style: 'currency', currency: uniqueCurrency, maximumFractionDigits: 1 })).toBe(
        fmt.number(1234.5, { maximumFractionDigits: 1, currency: uniqueCurrency, style: 'currency' })
      );
      expect(numberCalls).toBe(1);

      const dateA = fmt.dateTime(new Date('2026-01-10T12:34:00Z'), { year: 'numeric', month: '2-digit', day: '2-digit' });
      const dateB = fmt.dateTime(new Date('2026-01-10T12:34:00Z'), { day: '2-digit', month: '2-digit', year: 'numeric' });
      expect(dateA).toBe('01/10/2026');
      expect(dateB).toBe('01/10/2026');
      expect(dateCalls).toBe(1);

      const relA = fmt.relativeTime(new Date('2026-01-12T00:00:00Z'), { style: 'short', numeric: 'always' });
      const relB = fmt.relativeTime(new Date('2026-01-13T00:00:00Z'), { numeric: 'always', style: 'short' });
      expect(relA).toContain('2');
      expect(relB).toContain('3');
      expect(relCalls).toBe(1);

      const listA = fmt.list(['png', 'jpg'], { style: 'short', type: 'conjunction' });
      const listB = fmt.list(['svg', 'webp'], { type: 'conjunction', style: 'short' });
      expect(listA).toBe('png & jpg');
      expect(listB).toBe('svg & webp');
      expect(listCalls).toBe(1);

      // Fill > 256 unique NumberFormat entries so LRU eviction triggers, then re-query the first key.
      numberCalls = 0;
      const firstKeyCalls = 260;
      for (let i = 0; i < firstKeyCalls; i += 1) {
        fmt.number(i, { minimumIntegerDigits: (i % 21) + 1, minimumFractionDigits: Math.floor(i / 21), maximumFractionDigits: 20 });
      }
      expect(numberCalls).toBeGreaterThanOrEqual(256);
      const beforeRequery = numberCalls;
      fmt.number(0, { minimumIntegerDigits: 1, minimumFractionDigits: 0, maximumFractionDigits: 20 });
      expect(numberCalls).toBe(beforeRequery + 1);
    } finally {
      setIntlProp('NumberFormat', OrigNumberFormat);
      setIntlProp('DateTimeFormat', OrigDateTimeFormat);
      setIntlProp('RelativeTimeFormat', OrigRelativeTimeFormat);
      setIntlProp('ListFormat', OrigListFormat);
    }
  });
});

describe('QR-7 & QR-8: worker-presence TTL caches and single-pass bundle auth', () => {
  it('caches getLiveWorkerEngines for 5s, clones returned maps, avoids caching null, and invalidates on publish', async () => {
    resetLocalLiveWorkersForTests();
    const now = 1_800_000_000_000;
    let hashState: Record<string, string> = {};
    const hgetallSpy = vi.fn(async () => ({ ...hashState }));
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue({
      hgetall: hgetallSpy,
      hset: async (_key: string, field: string, value: string) => {
        hashState[field] = value;
        return 1;
      },
      pexpire: async () => 1,
      hlen: async () => Object.keys(hashState).length,
      hdel: async () => 0,
    } as unknown as ReturnType<typeof redisKeyStore.getRedisClient>);

    // Empty fleet returns null and must NOT be cached.
    expect(await getLiveWorkerEngines(now)).toBeNull();
    expect(await getLiveWorkerEngines(now + 100)).toBeNull();
    expect(hgetallSpy).toHaveBeenCalledTimes(2);

    hashState = {
      'worker-1:100': JSON.stringify({
        updatedAt: now,
        engines: [{ id: 'libreoffice', installed: true, version: '26.8.3.1' }],
      }),
    };
    const first = await getLiveWorkerEngines(now + 200);
    expect(first?.get('libreoffice')?.version).toBe('26.8.3.1');
    expect(hgetallSpy).toHaveBeenCalledTimes(3);

    // Mutate returned map; subsequent cached read must stay intact and avoid Redis.
    first!.get('libreoffice')!.version = 'tampered';
    const second = await getLiveWorkerEngines(now + 1_000);
    expect(second?.get('libreoffice')?.version).toBe('26.8.3.1');
    expect(hgetallSpy).toHaveBeenCalledTimes(3);

    // After 5s TTL expires, Redis is queried again.
    const refreshed = await getLiveWorkerEngines(now + 5_300);
    expect(refreshed?.get('libreoffice')?.version).toBe('26.8.3.1');
    expect(hgetallSpy).toHaveBeenCalledTimes(4);

    // publishLiveWorkerEngines invalidates the cache immediately.
    await publishLiveWorkerEngines([{ id: 'ffmpeg', installed: true, version: '7.1.1' }], 'worker-2:200', now + 5_400);
    const afterPublish = await getLiveWorkerEngines(now + 5_450);
    expect(afterPublish?.get('ffmpeg')?.version).toBe('7.1.1');
    expect(hgetallSpy).toHaveBeenCalledTimes(5);

    // Verify GET /api/formats?category=image filters accurately on HEAD.
    const res = await formatsGet(new NextRequest('http://localhost:3000/api/formats?category=image'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { count: number; formats: Array<{ id: string; category: string }> };
    const expectedImages = getFormatsByCategory('image');
    expect(body.count).toBe(expectedImages.length);
    expect(body.formats.every((f) => f.category === 'image')).toBe(true);
  });

  it('caches positive hasLiveQueueWorker for 2.5s while keeping zero/error results fail-closed and uncached', async () => {
    resetLocalLiveWorkersForTests();
    vi.stubEnv('EASYCONVERT_WORKER_ENABLED', 'false');
    const now = 1_800_000_000_000;
    let countResult: number | Error = 0;
    const zcountSpy = vi.fn(async () => {
      if (countResult instanceof Error) throw countResult;
      return countResult;
    });
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue({
      zcount: zcountSpy,
      set: async () => 'OK',
      zrem: async () => 1,
      hdel: async () => 1,
    } as unknown as ReturnType<typeof redisKeyStore.getRedisClient>);

    // Negative (0) is never cached.
    expect(await hasLiveQueueWorker(now)).toBe(false);
    expect(await hasLiveQueueWorker(now + 100)).toBe(false);
    expect(zcountSpy).toHaveBeenCalledTimes(2);

    // Positive (1) is cached for 2.5s.
    countResult = 1;
    expect(await hasLiveQueueWorker(now + 200)).toBe(true);
    expect(await hasLiveQueueWorker(now + 1_500)).toBe(true);
    expect(zcountSpy).toHaveBeenCalledTimes(3);

    // Expired TTL (>2.5s) re-queries Redis.
    expect(await hasLiveQueueWorker(now + 2_800)).toBe(true);
    expect(zcountSpy).toHaveBeenCalledTimes(4);

    // markWorkerRecycling invalidates positive cache immediately.
    await markWorkerRecycling(10_000, 'worker-1:100', now + 2_900);
    expect(await hasLiveQueueWorker(now + 2_950)).toBe(true);
    expect(zcountSpy).toHaveBeenCalledTimes(5);

    // unregisterLiveWorkerHeartbeat invalidates positive cache immediately.
    await unregisterLiveWorkerHeartbeat('worker-1:100');
    countResult = new Error('ECONNREFUSED');
    await expect(hasLiveQueueWorker(now + 3_000)).rejects.toBeInstanceOf(QueueUnavailableError);
    expect(zcountSpy).toHaveBeenCalledTimes(6);
  });

  it('authenticates anonymous /api/storage/bundle requests with a single validateApiAccess call', async () => {
    const spy = vi.spyOn(guardMod, 'validateApiAccess');
    const anonReq = new NextRequest('http://localhost/api/storage/bundle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files: [{ key: 'missing/anon.txt', name: 'anon.txt' }] }),
    });
    const anonRes = await bundlePost(anonReq);
    expect(anonRes.status).toBe(404);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(anonReq, { requiredUnits: 0, allowAnonymous: true });

    // Authenticated API key request also calls validateApiAccess exactly once.
    spy.mockClear();
    const suffix = crypto.randomBytes(4).toString('hex');
    const user = await redisUserStore.createUser({
      email: `p2_bundle_${suffix}@example.test`,
      name: 'Bundle User',
      tier: 'paid',
      emailVerified: true,
      acceptedTermsVersion: TERMS_VERSION,
    });
    const { secretKey } = await redisKeyStore.generateApiKey(user.id, `k_${suffix}`, {
      scopes: ['storage:download'],
    });
    const key = `conversions/${user.id}/sample_${suffix}.txt`;
    createdStorageKeys.push(key);
    await storageProvider.saveObject(key, Buffer.from('hello bundle'), 'text/plain', 'sample.txt');

    const authReq = new NextRequest('http://localhost/api/storage/bundle?prepare=1', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${secretKey}`,
      },
      body: JSON.stringify({ files: [{ key, name: 'sample.txt' }] }),
    });
    const authRes = await bundlePost(authReq);
    expect(authRes.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(authReq, { requiredUnits: 0, requiredScope: 'storage:download' });
  });
});

describe('ENG-6: parallel GIF frame encoding and cached worker heartbeat engine inventory', () => {
  it('encodes multi-frame GIF in parallel while pulling frames strictly in order from a reused buffer', async () => {
    const width = 12;
    const height = 10;
    const colours: Array<[number, number, number, number]> = [
      [255, 0, 0, 255],
      [0, 255, 0, 255],
      [0, 0, 255, 255],
      [255, 255, 0, 255],
      [0, 255, 255, 255],
      [255, 0, 255, 128],
    ];
    // Simulate ApngCompositor: ONE shared RGBA buffer overwritten on every frame(index) call.
    const sharedCanvas = Buffer.alloc(width * height * 4);
    const pulledOrder: number[] = [];
    const source: FrameSource = {
      width,
      height,
      frameCount: colours.length,
      timing: { delaysMs: colours.map(() => 100), loop: 0 },
      async frame(index: number): Promise<RawFrame> {
        pulledOrder.push(index);
        const [r, g, b, a] = colours[index];
        for (let offset = 0; offset < sharedCanvas.length; offset += 4) {
          sharedCanvas[offset] = r;
          sharedCanvas[offset + 1] = g;
          sharedCanvas[offset + 2] = b;
          sharedCanvas[offset + 3] = a;
        }
        return { data: sharedCanvas, width, height };
      },
    };

    const gif = await assembleAnimation(source, 'gif', { quality: 80, colours: 256, dither: 0 });
    expect(pulledOrder).toEqual([0, 1, 2, 3, 4, 5]);
    const meta = await sharp(gif, { animated: true }).metadata();
    expect(meta.format).toBe('gif');
    expect(meta.pages).toBe(colours.length);
    expect(meta.width).toBe(width);
    expect(meta.pageHeight).toBe(height);

    // Verify each frame kept its own distinct colour (no cross-frame overwrite from sharedCanvas).
    for (let i = 0; i < colours.length - 1; i += 1) {
      const { data } = await sharp(gif, { page: i }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const [er, eg, eb] = colours[i];
      expect(Math.abs(data[0] - er)).toBeLessThanOrEqual(4);
      expect(Math.abs(data[1] - eg)).toBeLessThanOrEqual(4);
      expect(Math.abs(data[2] - eb)).toBeLessThanOrEqual(4);
    }

    // Also exercise the custom quantizer path (non-power-of-two colour count = 12).
    pulledOrder.length = 0;
    const quantizedGif = await assembleAnimation(source, 'gif', { quality: 80, colours: 12, dither: 0 });
    expect(pulledOrder).toEqual([0, 1, 2, 3, 4, 5]);
    const qMeta = await sharp(quantizedGif, { animated: true }).metadata();
    expect(qMeta.pages).toBe(colours.length);
  });

  it('republishes cached startup engine inventory on heartbeat ticks without re-running describeEngines', async () => {
    vi.useFakeTimers();
    const hsetSpy = vi.fn(async () => 1);
    const zaddSpy = vi.fn(async () => 1);
    vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue({
      hset: hsetSpy,
      pexpire: async () => 1,
      hlen: async () => 1,
      zadd: zaddSpy,
      zremrangebyscore: async () => 0,
      del: async () => 1,
      zrem: async () => 1,
      hdel: async () => 1,
    } as unknown as ReturnType<typeof redisKeyStore.getRedisClient>);

    const describeSpy = vi.spyOn(engineRegistryMod, 'describeEngines');

    await startWorkerEngineVersionProbe({
      checkInstalled: (id) => id === 'easyconvert' || id === 'libreoffice',
      probeVersion: async (id) => (id === 'libreoffice' ? '26.8.3.1' : '0.1.0'),
      logger: { info: () => {}, warn: () => {} },
    });
    expect(hsetSpy).toHaveBeenCalledTimes(1);
    expect(describeSpy).toHaveBeenCalledTimes(0);

    const tmpHb = path.join(makeTempDir('worker-hb-p2-'), 'hb.json');
    startHeartbeat(10_000, tmpHb, { publishEnginesImmediately: true });
    await vi.advanceTimersByTimeAsync(25_000);
    stopHeartbeat(tmpHb);

    // Startup + immediate + 2 interval ticks published to Redis using the cached startup inventory.
    expect(hsetSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(describeSpy).toHaveBeenCalledTimes(0);
  });
});
