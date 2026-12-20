import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Redis from 'ioredis';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as openApiGet } from '../src/app/api/openapi.json/route';
import { GET as publicOpenApiGet } from '../src/app/api/v1/openapi.json/route';
import { docOperation } from '../src/components/api-docs/api-reference';
import { API_DOC_TOPIC_BY_SLUG } from '../src/components/api-docs/topics';
import {
  buildOpenApiDocument,
  buildOpenApiJson,
  buildPublicOpenApiDocument,
  buildPublicOpenApiJson,
} from '../src/lib/api/openapi';
import { DATA_URI_MAX_BYTES } from '../src/lib/api/file-size-limit';
import { executeSyncConversion } from '../src/lib/api/v1/convert-service';
import { buildJsonConversionResponse } from '../src/lib/api/v1/convert-response';
import { hashApiKeySecret } from '../src/lib/api-keys/key-store';
import { LAST_USED_WRITE_THROTTLE_MS, RedisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { AuthStoreUnavailableError } from '../src/lib/auth/store-unavailable';
import { RedisUserStore, redisUserStore } from '../src/lib/auth/redis-user-store';
import { createSessionToken, getSessionFromToken } from '../src/lib/auth/session';
import { DistributedBullMQAdapter, Job, Worker } from '../src/lib/queue/bullmq-engine';
import { resourceQueues } from '../src/lib/queue/conversion-queue';
import { processNodeJob } from '../src/lib/queue/node-processor';
import { serializeJobToHash } from '../src/lib/queue/stored-job';
import { dispatchSyncRouteConversion } from '../src/lib/queue/wait-for-job';
import * as workerPresence from '../src/lib/queue/worker-presence';
import { getFormatByExtension } from '../src/lib/registry';
import { getProcessRssMbAsync } from '../src/lib/security/process-sandbox';
import {
  descendantPidsAsync,
  getProcessTreeMemoryMbAsync,
  initialMemoryPollDelayMs,
  nextMemoryPollDelayMs,
} from '../src/lib/security/process-tree';
import {
  buildSitemapEntries,
  getSitemapChunkXml,
  getSitemapIndexXml,
  renderSitemapUrlSet,
  sitemapChunkEntries,
} from '../src/lib/sitemap';
import { globalSharedObjects, s3Storage, storageProvider } from '../src/lib/storage';
import { SharedObjectStore } from '../src/lib/storage/shared-store';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';

function countDocFields(fields: readonly { children: readonly { children: readonly unknown[] }[] }[]): number {
  let total = 0;
  for (const f of fields) {
    total += 1 + countDocFields(f.children as typeof fields);
  }
  return total;
}

describe('Deep Review P0 Fixes (LL-0..3, QR-1..3, ENG-1)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe('LL-0: SharedObjectStore bounded LRU + async storeBuffer + single-source s3Storage', () => {
    it('bounds both bufferCache bytes and metadata entry count while preserving disk reads', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ll0-store-'));
      try {
        const store = new SharedObjectStore({
          storageDir: tmpDir,
          maxCachedBytes: 32 * 1024,
          maxEntries: 2,
        });
        const payloadA = Buffer.alloc(20 * 1024, 0x41);
        const payloadB = Buffer.alloc(20 * 1024, 0x42);
        const payloadC = Buffer.alloc(20 * 1024, 0x43);
        const now = Date.now();
        const mkRecord = (key: string, size: number) => ({
          key,
          filename: `${key}.bin`,
          mimeType: 'application/octet-stream',
          size,
          etag: `"${key}"`,
          uploadedAt: now,
          expiresAt: now + 60_000,
        });

        await store.storeBuffer('k1', payloadA, mkRecord('k1', payloadA.length));
        await store.storeBuffer('k2', payloadB, mkRecord('k2', payloadB.length));
        await store.storeBuffer('k3', payloadC, mkRecord('k3', payloadC.length));

        expect(store.size).toBeLessThanOrEqual(2);
        expect(store.getCachedBufferBytes()).toBeLessThanOrEqual(32 * 1024);

        // Even though k1 was evicted from the in-memory LRU, it still reloads cleanly from disk.
        const reloaded = store.get('k1');
        expect(reloaded).toBeDefined();
        expect(reloaded?.filePath).toBeDefined();
        expect(reloaded?.buffer.equals(payloadA)).toBe(true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('s3Storage.saveObject persists off the event loop without fs.fsyncSync, returns fileBackedObject, and reflects disk deletion & sweep', async () => {
      const fsyncSpy = vi.spyOn(fs, 'fsyncSync');
      const key = `tests/ll0/${Date.now()}_${Math.random().toString(36).slice(2)}.txt`;
      const payload = Buffer.from('async-off-loop-payload');

      const stored = await s3Storage.saveObject(key, payload, 'text/plain', 'sample.txt', 5_000);
      try {
        expect(fsyncSpy).not.toHaveBeenCalled();
        expect(stored.filePath).toBeDefined();
        expect(stored.buffer.equals(payload)).toBe(true);

        // External process removes metadata from shared disk -> getObject must not return stale RAM copy.
        const metaPath = stored.filePath!.replace(/\.bin$/, '.meta.json');
        fs.rmSync(metaPath, { force: true });
        expect(s3Storage.getObject(key)).toBeUndefined();

        // Re-save with short TTL and verify sweepExpiredObjects evicts from both s3Storage and globalSharedObjects.
        const expKey = `${key}-exp`;
        await s3Storage.saveObject(expKey, payload, 'text/plain', 'exp.txt', 1_000);
        expect(globalSharedObjects.has(expKey)).toBe(true);
        const swept = s3Storage.sweepExpiredObjects(Date.now() + 10_000);
        expect(swept).toBeGreaterThanOrEqual(1);
        expect(globalSharedObjects.has(expKey)).toBe(false);
        expect(s3Storage.getObject(expKey)).toBeUndefined();
      } finally {
        s3Storage.deleteObject(key);
      }
    });

    it('storeBuffer keeps in-memory state consistent with disk under concurrent overwrites and deletes', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ll0-race-'));
      try {
        const store = new SharedObjectStore({ storageDir: tmpDir });
        const now = Date.now();
        const mkRecord = (etag: string, size: number) => ({
          key: 'shared/key',
          filename: 'k.bin',
          mimeType: 'application/octet-stream',
          size,
          etag,
          uploadedAt: now,
          expiresAt: now + 60_000,
        });

        const payloadA = Buffer.from('writer-A-bytes');
        const payloadB = Buffer.from('writer-B-newer-bytes');
        await Promise.all([
          store.storeBuffer('shared/key', payloadA, mkRecord('"A"', payloadA.length)),
          store.storeBuffer('shared/key', payloadB, mkRecord('"B"', payloadB.length)),
        ]);

        const inMem = store.get('shared/key');
        expect(inMem).toBeDefined();
        const onDiskBytes = fs.readFileSync(store.objectPath('shared/key'));
        // In-memory cached buffer and handle MUST match whatever won the atomic rename on disk.
        expect(inMem!.buffer.equals(onDiskBytes)).toBe(true);
        expect(inMem!.size).toBe(onDiskBytes.length);

        // Concurrent delete during/after save must not leave stale in-memory entry when disk meta is gone.
        store.delete('shared/key');
        expect(store.get('shared/key')).toBeUndefined();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('LL-1: Async process-tree memory accounting and adaptive polling cadence', () => {
    it('backs off up to 250ms while comfortably under limit and snaps to minimum delay at >= 75% pressure', () => {
      let delay = initialMemoryPollDelayMs('linux');
      expect(delay).toBe(100);
      delay = nextMemoryPollDelayMs(10, 100, delay, 'linux');
      expect(delay).toBe(150);
      delay = nextMemoryPollDelayMs(10, 100, delay, 'linux');
      expect(delay).toBe(200);
      delay = nextMemoryPollDelayMs(10, 100, delay, 'linux');
      expect(delay).toBe(250);
      delay = nextMemoryPollDelayMs(10, 100, delay, 'linux');
      expect(delay).toBe(250);
      // Crossing 75% immediately tightens to 50ms.
      expect(nextMemoryPollDelayMs(75, 100, delay, 'linux')).toBe(50);

      // Non-Linux cadence
      let macDelay = initialMemoryPollDelayMs('darwin');
      expect(macDelay).toBe(150);
      macDelay = nextMemoryPollDelayMs(10, 100, macDelay, 'darwin');
      expect(macDelay).toBe(200);
      expect(nextMemoryPollDelayMs(80, 100, macDelay, 'darwin')).toBe(100);
    });

    it('reads current process memory asynchronously, fails closed past maxPids, and returns null for absent PIDs', async () => {
      const ownMb = await getProcessTreeMemoryMbAsync(process.pid, getProcessRssMbAsync, 10_000);
      expect(ownMb).not.toBeNull();
      expect(ownMb!).toBeGreaterThan(0);

      const missing = await getProcessTreeMemoryMbAsync(2 ** 22 - 3, getProcessRssMbAsync, 1024);
      expect(missing).toBeNull();

      const overflow = await descendantPidsAsync(1, async (pid) => [pid * 2, pid * 2 + 1], 4);
      expect(overflow).toBeNull();
    });
  });

  describe('LL-2: Memoized OpenAPI + bounded docOperation + Server Component FieldList', () => {
    it('memoizes OpenAPI documents and JSON strings by (origin, limits) and invalidates when origin changes', async () => {
      vi.stubEnv('APP_ORIGIN', 'https://a.example.test');
      const doc1 = buildOpenApiDocument();
      const doc2 = buildOpenApiDocument();
      expect(doc1).toBe(doc2);
      expect(buildOpenApiJson()).toBe(JSON.stringify(doc1));

      const pub1 = buildPublicOpenApiDocument();
      const pub2 = buildPublicOpenApiDocument();
      expect(pub1).toBe(pub2);
      expect(buildPublicOpenApiJson()).toBe(JSON.stringify(pub1));

      const res = await openApiGet();
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(buildOpenApiJson());

      const pubRes = await publicOpenApiGet();
      expect(pubRes.status).toBe(200);
      expect(await pubRes.text()).toBe(buildPublicOpenApiJson());

      vi.stubEnv('APP_ORIGIN', 'https://b.example.test');
      const docB = buildOpenApiDocument();
      expect(docB).not.toBe(doc1);
      expect(docB.info.termsOfService).toContain('https://b.example.test');
    });

    it('keeps FieldList as a Server Component without use client and bounds /api-docs/jobs & presets field explosion', () => {
      const fieldListSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/api-docs/FieldList.tsx'),
        'utf-8'
      );
      expect(fieldListSource).not.toMatch(/['"]use client['"]/);
      expect(fieldListSource).not.toContain('useState');

      vi.stubEnv('APP_ORIGIN', 'https://docs.example.test');
      const jobsOps = API_DOC_TOPIC_BY_SLUG.jobs.operations;
      const firstOp = jobsOps[0]!;
      const op1 = docOperation(firstOp, 'https://docs.example.test');
      const op2 = docOperation(firstOp, 'https://docs.example.test');
      expect(op1).toBe(op2);

      const totalFields = (slug: 'jobs' | 'presets') =>
        API_DOC_TOPIC_BY_SLUG[slug].operations.reduce((sum, ref) => {
          const op = docOperation(ref, 'https://docs.example.test');
          const bodyFields = [
            ...op.requestBodies.flatMap((b) => b.fields),
            ...op.responses.flatMap((r) => r.bodies.flatMap((b) => b.fields)),
          ];
          return sum + op.parameters.length + countDocFields(bodyFields);
        }, 0);

      // Previously 1,711 fields on /api-docs/jobs and 2,612 on /api-docs/presets
      expect(totalFields('jobs')).toBeLessThan(600);
      expect(totalFields('presets')).toBeLessThan(600);
    });
  });

  describe('LL-3: Memoized sitemap index and lazy per-chunk XML generation', () => {
    it('memoizes index/chunks, matches full buildSitemapEntries output, and reacts to runtime flags', () => {
      vi.stubEnv('APP_ORIGIN', 'https://sm1.example.test');
      vi.stubEnv('CAPTURE_WEBSITE_ENABLED', 'true');

      const idx1 = getSitemapIndexXml();
      const idx2 = getSitemapIndexXml();
      expect(idx1).toBe(idx2);

      const chunk0 = getSitemapChunkXml(0);
      expect(chunk0).not.toBeNull();
      expect(getSitemapChunkXml(0)).toBe(chunk0);
      expect(getSitemapChunkXml(-1)).toBeNull();
      expect(getSitemapChunkXml(999_999)).toBeNull();

      const full = buildSitemapEntries();
      expect(chunk0).toBe(renderSitemapUrlSet(sitemapChunkEntries(full, 0)));

      // Runtime kill-switch toggle updates index/chunks immediately.
      vi.stubEnv('CAPTURE_WEBSITE_ENABLED', 'false');
      const fullDisabled = buildSitemapEntries();
      expect(fullDisabled.length).toBeLessThan(full.length);
      expect(getSitemapChunkXml(0)).toBe(renderSitemapUrlSet(sitemapChunkEntries(fullDisabled, 0)));
    });
  });

  describe('QR-1: serializeJobToHash writes isTransientSync flag', () => {
    it('records isTransientSync as 1 for transientSyncWait jobs and 0 otherwise', () => {
      const transientJob = new Job<ConversionJobData, ConversionJobResult>(
        'sync_1',
        'convert',
        {
          jobId: 'sync_1',
          originalFilename: 'a.csv',
          sourceFormat: 'csv',
          targetFormat: 'json',
          fileSize: 10,
          options: {},
          transientSyncWait: true,
        },
        {},
        new EventEmitter()
      );
      const normalJob = new Job<ConversionJobData, ConversionJobResult>(
        'job_1',
        'convert',
        {
          jobId: 'job_1',
          originalFilename: 'a.csv',
          sourceFormat: 'csv',
          targetFormat: 'json',
          fileSize: 10,
          options: {},
        },
        {},
        new EventEmitter()
      );

      expect(serializeJobToHash(transientJob).isTransientSync).toBe('1');
      expect(serializeJobToHash(normalJob).isTransientSync).toBe('0');
    });
  });

  describe('QR-2: Single-user standingCache invalidation, single-RTT session MGET, and 60s lastUsedAt throttle', () => {
    it('endReservation invalidates only the reservation owner standingCache entry, leaving other users cached', async () => {
      const store = new RedisKeyStore({ isolated: true });
      const standingSpy = vi
        .spyOn(
          (store as unknown as { ledger: () => { packageStanding: (uid: string) => Promise<{ balance: number; held: number }> } }).ledger(),
          'packageStanding'
        )
        .mockResolvedValue({ balance: 0, held: 0 });

      const userA = { id: 'usr_qr2_a', tier: 'free' as const };
      const userB = { id: 'usr_qr2_b', tier: 'free' as const };

      // Populate standingCache for both users.
      await store.withCreditTier(userA);
      await store.withCreditTier(userB);
      expect(standingSpy).toHaveBeenCalledTimes(2);

      // Reserve and commit a unit for userA.
      const res = await store.reserveQuota(userA.id, 1);
      expect(res.allowed).toBe(true);
      await store.commitQuota(res.reservationId!);

      // userB must STILL hit standingCache (0 extra packageStanding calls); userA must re-read (1 call).
      await store.withCreditTier(userB);
      expect(standingSpy).toHaveBeenCalledTimes(2);
      await store.withCreditTier(userA);
      expect(standingSpy).toHaveBeenCalledTimes(3);
    });

    it('readSessionContext fetches user, session_version, and revoked_jti in one MGET and fails closed on Redis error', async () => {
      const userRecord = {
        id: 'usr_mget_1',
        email: 'mget@example.test',
        name: 'Mget User',
        tier: 'free' as const,
        sessionVersion: 2,
        createdAt: 1000,
        updatedAt: 1000,
      };
      const mgetMock = vi.fn(async (...keys: string[]) => [
        JSON.stringify(userRecord),
        '2',
        keys.length === 3 ? null : undefined,
      ]);
      const getMock = vi.fn();
      const existsMock = vi.fn();
      const fakeRedis = {
        mget: mgetMock,
        get: getMock,
        exists: existsMock,
      } as unknown as Redis;

      const userStore = new RedisUserStore({ redisClient: fakeRedis, keyPrefix: 'test:{user}:' });
      const ctx = await userStore.readSessionContext(userRecord.id, 'jti-ok');
      expect(mgetMock).toHaveBeenCalledTimes(1);
      expect(mgetMock).toHaveBeenCalledWith(
        'test:{user}:usr_mget_1',
        'test:{user}:session_version:usr_mget_1',
        'test:{user}:revoked_jti:jti-ok'
      );
      expect(getMock).not.toHaveBeenCalled();
      expect(existsMock).not.toHaveBeenCalled();
      expect(ctx.revoked).toBe(false);
      expect(ctx.user?.id).toBe('usr_mget_1');
      expect(ctx.sessionVersion).toBe(2);

      // Missing/undefined 3rd MGET slot must NOT be treated as revoked
      mgetMock.mockResolvedValueOnce([JSON.stringify(userRecord), '2', undefined as unknown as null]);
      const undefSlotCtx = await userStore.readSessionContext(userRecord.id, 'jti-undef');
      expect(undefSlotCtx.revoked).toBe(false);

      // Revoked JTI returned via MGET
      mgetMock.mockResolvedValueOnce([JSON.stringify(userRecord), '2', '1']);
      const revokedCtx = await userStore.readSessionContext(userRecord.id, 'jti-revoked');
      expect(revokedCtx.revoked).toBe(true);

      // Redis failure -> fail-closed AuthStoreUnavailableError
      mgetMock.mockRejectedValueOnce(new Error('ECONNRESET'));
      await expect(userStore.readSessionContext(userRecord.id, 'jti-err')).rejects.toBeInstanceOf(
        AuthStoreUnavailableError
      );
    });

    it('getSessionFromToken delegates to redisUserStore.readSessionContext', async () => {
      const spy = vi.spyOn(redisUserStore, 'readSessionContext').mockResolvedValue({
        revoked: false,
        user: {
          id: 'usr_sess_ctx',
          email: 'ctx@example.test',
          name: 'Ctx',
          provider: 'email',
          tier: 'paid',
          sessionVersion: 1,
          createdAt: 1000,
          updatedAt: 1000,
        },
        sessionVersion: 1,
      });
      const token = createSessionToken({
        id: 'usr_sess_ctx',
        email: 'ctx@example.test',
        name: 'Ctx',
        provider: 'email',
        tier: 'paid',
        sessionVersion: 1,
        createdAt: 1000,
        updatedAt: 1000,
      });
      const user = await getSessionFromToken(token);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(user?.id).toBe('usr_sess_ctx');
    });

    it('throttles fire-and-forget Redis HSET lastUsedAt writes to once per 60s window per key', async () => {
      const secretKey = 'ec_live_throttle_test_key_0000000000000001';
      const keyId = 'key_throttle_1';
      const keyHash = hashApiKeySecret(secretKey);
      const storedKey = {
        id: keyId,
        userId: 'usr_throttle_1',
        name: 'Throttle Key',
        keyHash,
        keyPrefix: secretKey.slice(0, 12),
        scopes: ['convert:write'],
        status: 'active',
        createdAt: Date.now(),
      };
      const hsetMock = vi.fn(async () => 1);
      const fakeRedis = {
        hmget: vi.fn(async () => [keyId]),
        hgetall: vi.fn(async () => ({ data: JSON.stringify(storedKey), status: 'active' })),
        hset: hsetMock,
      } as unknown as Redis;

      const store = new RedisKeyStore({ redisClient: fakeRedis, keyPrefix: 'test:', isolated: true });
      vi.spyOn(redisUserStore, 'findById').mockResolvedValue({
        id: 'usr_throttle_1',
        email: 't@example.test',
        name: 'T',
        provider: 'email',
        tier: 'paid',
        createdAt: 1000,
        updatedAt: 1000,
      });

      const baseNow = 1_700_000_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);

      // 1st call writes lastUsedAt immediately.
      const v1 = await store.verifyApiKey(secretKey);
      expect(v1.valid).toBe(true);
      expect(hsetMock).toHaveBeenCalledTimes(1);

      // 2nd & 3rd calls within 60s skip HSET.
      nowSpy.mockReturnValue(baseNow + 10_000);
      await store.verifyApiKey(secretKey);
      nowSpy.mockReturnValue(baseNow + LAST_USED_WRITE_THROTTLE_MS - 1);
      await store.verifyApiKey(secretKey);
      expect(hsetMock).toHaveBeenCalledTimes(1);

      // Once 60s elapse, writes again.
      nowSpy.mockReturnValue(baseNow + LAST_USED_WRITE_THROTTLE_MS);
      await store.verifyApiKey(secretKey);
      expect(hsetMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('QR-3: Lightweight HMGET wait snapshot & non-overlapping inFlight poll guard', () => {
    it('getJobWaitSnapshot issues a single HMGET (never HGETALL or LRANGE) in Redis mode', async () => {
      const hmgetMock = vi.fn(async () => [
        'completed',
        JSON.stringify({ jobId: 'j1', status: 'completed', resultKey: 'results/j1/a.json', downloadUrl: '/x', filename: 'a.json', mimeType: 'application/json', size: 2, durationMs: 5 }),
        '',
        '',
        '',
        '',
      ]);
      const hgetallMock = vi.fn();
      const lrangeMock = vi.fn();
      const fakeRedis = {
        status: 'ready',
        on: vi.fn(),
        hmget: hmgetMock,
        hgetall: hgetallMock,
        lrange: lrangeMock,
        pipeline: vi.fn(),
        quit: vi.fn(async () => 'OK'),
        disconnect: vi.fn(),
      } as unknown as Redis;

      const queue = new DistributedBullMQAdapter<ConversionJobData, ConversionJobResult>('test-wait-snap', {
        redisClient: fakeRedis,
      });
      try {
        const snap = await queue.getJobWaitSnapshot('j1');
        expect(hmgetMock).toHaveBeenCalledTimes(1);
        expect(hmgetMock).toHaveBeenCalledWith(
          expect.stringContaining(':job:j1'),
          'state',
          'returnvalue',
          'failedReason',
          'failedCode',
          'failedStatus',
          'failedRefusalCode'
        );
        expect(hgetallMock).not.toHaveBeenCalled();
        expect(lrangeMock).not.toHaveBeenCalled();
        expect(snap?.state).toBe('completed');
        expect(snap?.returnvalue?.resultKey).toBe('results/j1/a.json');
      } finally {
        await queue.close();
      }
    });

    it('prevents overlapping in-flight poll calls when getJobWaitSnapshot is slow', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);

      let activePolls = 0;
      let maxConcurrentPolls = 0;
      let pollCount = 0;
      const resultKey = `results/sync_inflight_${Date.now()}/out.json`;
      await storageProvider.saveObject(resultKey, Buffer.from('[]'), 'application/json', 'out.json', 60_000);

      vi.spyOn(resourceQueues.light, 'getJobWaitSnapshot').mockImplementation(async (id) => {
        activePolls += 1;
        maxConcurrentPolls = Math.max(maxConcurrentPolls, activePolls);
        pollCount += 1;
        await new Promise((r) => setTimeout(r, 40));
        activePolls -= 1;
        if (pollCount >= 2) {
          return {
            state: 'completed',
            returnvalue: {
              jobId: id,
              status: 'completed',
              resultKey,
              downloadUrl: `/api/storage/file/${encodeURIComponent(resultKey)}`,
              filename: 'out.json',
              mimeType: 'application/json',
              size: 2,
              durationMs: 10,
            },
          };
        }
        return { state: 'active' };
      });

      const res = await dispatchSyncRouteConversion({
        inputBuffer: Buffer.from('a,b\n1,2\n'),
        sourceFormat: 'csv',
        targetFormat: 'json',
        options: {},
        originalFilename: 'data.csv',
        userId: 'usr_qr3_inflight',
        tier: 'paid',
      });
      expect(res.buffer.toString('utf-8')).toBe('[]');
      expect(maxConcurrentPolls).toBe(1);
    });
  });

  describe('ENG-1: Direct retained output eliminates queue-only DELETE + re-PUT round trip', () => {
    const openWorkers: Worker<ConversionJobData, ConversionJobResult>[] = [];

    afterEach(async () => {
      while (openWorkers.length > 0) {
        await openWorkers.pop()!.close();
      }
    });

    it('writes directly to conversions/<userId>/... in worker, skips web re-PUT, and skips web getObject for >DATA_URI_MAX_BYTES JSON responses', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);

      const largeOutput = Buffer.alloc(DATA_URI_MAX_BYTES + 1024, 0x78);
      const saveSpy = vi.spyOn(storageProvider, 'saveObject');
      const getSpy = vi.spyOn(storageProvider, 'getObject');

      const worker = new Worker<ConversionJobData, ConversionJobResult>(
        [resourceQueues.light],
        (job) =>
          processNodeJob(
            job,
            {
              name: 'mock-large-engine',
              convert: async () => ({
                buffer: largeOutput,
                mimeType: 'application/json',
                filename: 'big.json',
                size: largeOutput.length,
              }),
            },
            storageProvider
          ),
        { concurrency: 1 }
      );
      openWorkers.push(worker);

      const userId = `usr_eng1_${Date.now()}`;
      const csvBytes = Buffer.from('name,val\nAlice,1\n');
      const file = new File([csvBytes], 'report.csv', { type: 'text/csv' });
      const req = new NextRequest('http://localhost/api/v1/convert', {
        method: 'POST',
        headers: { Accept: 'application/json' },
      });
      const commitSpy = vi.fn(async () => true);

      const res = await executeSyncConversion(
        {
          req,
          user: {
            id: userId,
            email: 'eng1@example.test',
            name: 'Eng1',
            provider: 'email',
            tier: 'paid',
            createdAt: 1000,
            updatedAt: 1000,
          },
          file,
          validatedBuffer: csvBytes,
          sourceDef: getFormatByExtension('csv')!,
          targetDef: getFormatByExtension('json')!,
          options: {},
          rateLimitHeaders: {},
          instanceUri: '/api/v1/convert',
          startTime: Date.now(),
          reply: async (r) => r,
          trace: { requestId: 'req_eng1', keepPrivate: () => {} },
        },
        {
          reservationId: 'res_eng1',
          commit: commitSpy,
          release: vi.fn(async () => true),
        } as never,
        (_req, answer) => buildJsonConversionResponse(answer)
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        size: number;
        dataUri?: string;
        downloadUrl: string;
      };
      expect(body.success).toBe(true);
      expect(body.size).toBe(largeOutput.length);
      expect(body.dataUri).toBeUndefined();
      expect(commitSpy).toHaveBeenCalledTimes(1);

      // Exactly 2 saveObject calls total: 1 staged input + 1 final retained output (NO second web re-PUT!).
      const savedKeys = saveSpy.mock.calls.map((c) => c[0]);
      const conversionKeys = savedKeys.filter((k) => k.startsWith(`conversions/${userId}/`));
      expect(conversionKeys).toHaveLength(1);
      expect(savedKeys.filter((k) => k.startsWith('results/'))).toHaveLength(0);

      // Web did NOT read the >2 MiB output back into RAM (getObject was only called for the worker's staged input).
      const readConversionKeys = getSpy.mock.calls.map((c) => c[0]).filter((k) => k.startsWith(`conversions/${userId}/`));
      expect(readConversionKeys).toHaveLength(0);

      // And the retained object is genuinely present and intact in storage for download.
      const onDisk = await storageProvider.getObject(conversionKeys[0]);
      expect(onDisk?.size).toBe(largeOutput.length);
      await storageProvider.deleteObject(conversionKeys[0]);
    });

    it('erases the worker-written retained output if post-conversion commit fails (rollback guarantee)', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);

      let writtenKey: string | undefined;
      const worker = new Worker<ConversionJobData, ConversionJobResult>(
        [resourceQueues.light],
        async (job) => {
          const r = await processNodeJob(
            job,
            {
              name: 'mock-rollback-engine',
              convert: async () => ({
                buffer: Buffer.from('{"ok":true}'),
                mimeType: 'application/json',
                filename: 'ok.json',
                size: 11,
              }),
            },
            storageProvider
          );
          writtenKey = r.resultKey;
          return r;
        },
        { concurrency: 1 }
      );
      openWorkers.push(worker);

      const userId = `usr_eng1_rb_${Date.now()}`;
      const csvBytes = Buffer.from('a,b\n1,2\n');
      const file = new File([csvBytes], 'rb.csv', { type: 'text/csv' });
      const req = new NextRequest('http://localhost/api/v1/convert', {
        method: 'POST',
        headers: { Accept: 'application/json' },
      });

      await expect(
        executeSyncConversion(
          {
            req,
            user: {
              id: userId,
              email: 'rb@example.test',
              name: 'RB',
              provider: 'email',
              tier: 'paid',
              createdAt: 1000,
              updatedAt: 1000,
            },
            file,
            validatedBuffer: csvBytes,
            sourceDef: getFormatByExtension('csv')!,
            targetDef: getFormatByExtension('json')!,
            options: {},
            rateLimitHeaders: {},
            instanceUri: '/api/v1/convert',
            startTime: Date.now(),
            reply: async (r) => r,
            trace: { requestId: 'req_eng1_rb', keepPrivate: () => {} },
          },
          {
            reservationId: 'res_eng1_rb',
            commit: vi.fn(async () => {
              throw new Error('Simulated commit failure');
            }),
            release: vi.fn(async () => true),
          } as never,
          (_req, answer) => buildJsonConversionResponse(answer)
        )
      ).rejects.toThrow('Simulated commit failure');

      expect(writtenKey).toBeDefined();
      expect(writtenKey!.startsWith(`conversions/${userId}/`)).toBe(true);
      expect(await storageProvider.getObject(writtenKey!)).toBeUndefined();
    });

    it('rejects forged cross-user or traversal retainedOutputKeyPrefix in processNodeJob', async () => {
      const inputKey = `uploads/usr_attacker/forged_${Date.now()}.csv`;
      await storageProvider.saveObject(inputKey, Buffer.from('a,b\n1,2\n'), 'text/csv', 'f.csv', 60_000);
      try {
        const job = new Job<ConversionJobData, ConversionJobResult>(
          'sync_forged_1',
          'convert',
          {
            jobId: 'sync_forged_1',
            originalFilename: 'f.csv',
            sourceFormat: 'csv',
            targetFormat: 'json',
            fileSize: 8,
            storageKey: inputKey,
            options: {},
            userId: 'usr_attacker',
            transientSyncWait: true,
            retainedOutputKeyPrefix: 'conversions/usr_victim/123_',
          },
          {},
          new EventEmitter()
        );
        const result = await processNodeJob(
          job,
          {
            name: 'mock-forged-engine',
            convert: async () => ({
              buffer: Buffer.from('[]'),
              mimeType: 'application/json',
              filename: 'f.json',
              size: 2,
            }),
          },
          storageProvider
        );
        expect(result.resultKey).toBe('results/sync_forged_1/f.json');
        await storageProvider.deleteObject(result.resultKey);

        // Nested path under same owner must also be rejected (only <digits>_ stamp suffix is accepted).
        const nestedJob = new Job<ConversionJobData, ConversionJobResult>(
          'sync_forged_2',
          'convert',
          {
            jobId: 'sync_forged_2',
            originalFilename: 'f.csv',
            sourceFormat: 'csv',
            targetFormat: 'json',
            fileSize: 8,
            storageKey: inputKey,
            options: {},
            userId: 'usr_attacker',
            transientSyncWait: true,
            retainedOutputKeyPrefix: 'conversions/usr_attacker/nested/123_',
          },
          {},
          new EventEmitter()
        );
        const nestedResult = await processNodeJob(
          nestedJob,
          {
            name: 'mock-forged-engine',
            convert: async () => ({
              buffer: Buffer.from('[]'),
              mimeType: 'application/json',
              filename: 'f.json',
              size: 2,
            }),
          },
          storageProvider
        );
        expect(nestedResult.resultKey).toBe('results/sync_forged_2/f.json');
        await storageProvider.deleteObject(nestedResult.resultKey);
      } finally {
        await storageProvider.deleteObject(inputKey);
      }
    });

    it('aborts and erases direct retained output if AbortSignal fires during post-completion getObject read', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);

      const userId = `usr_eng1_abort_${Date.now()}`;
      const ac = new AbortController();
      let writtenKey: string | undefined;

      const worker = new Worker<ConversionJobData, ConversionJobResult>(
        [resourceQueues.light],
        async (job) => {
          const r = await processNodeJob(
            job,
            {
              name: 'mock-abort-race-engine',
              convert: async () => ({
                buffer: Buffer.from('{"small":true}'),
                mimeType: 'application/json',
                filename: 'small.json',
                size: 14,
              }),
            },
            storageProvider
          );
          writtenKey = r.resultKey;
          return r;
        },
        { concurrency: 1 }
      );
      openWorkers.push(worker);

      const origGetObject = storageProvider.getObject.bind(storageProvider);
      vi.spyOn(storageProvider, 'getObject').mockImplementation((key) => {
        if (key.startsWith(`conversions/${userId}/`)) {
          // Simulate client disconnect racing with web-tier getObject after worker completion.
          ac.abort(new Error('client disconnected during read'));
        }
        return origGetObject(key);
      });

      await expect(
        dispatchSyncRouteConversion({
          inputBuffer: Buffer.from('a,b\n1,2\n'),
          sourceFormat: 'csv',
          targetFormat: 'json',
          options: { signal: ac.signal },
          originalFilename: 'small.csv',
          userId,
          tier: 'paid',
          retainOutput: {
            baseName: 'small',
            defaultExtension: 'json',
            needBuffer: 'within-data-uri',
          },
        })
      ).rejects.toThrow('client disconnected during read');

      expect(writtenKey).toBeDefined();
      expect(writtenKey!.startsWith(`conversions/${userId}/`)).toBe(true);
      expect(await origGetObject(writtenKey!)).toBeUndefined();
    });
  });
});
