import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigurationError, parseConfig } from '../src/lib/config';
import {
  parseHostPortEndpoints,
  resolveRedisMode,
  createConfiguredRedisClient,
} from '../src/lib/redis/client-factory';
import { deleteKeysClusterSafe, scanClusterSafe } from '../src/lib/redis/cluster-ops';
import { readyGatedRedis } from '../src/lib/redis/when-ready';
import { resolveEngineChoice } from '../src/worker/engine-registry';
import { sealPasswordOption, openPasswordOption } from '../src/lib/queue/option-secrets';
import {
  resetLocalSweepLocksForTests,
  withRedisLeaderLock,
} from '../src/lib/redis/leader-lock';
import {
  hasLiveQueueWorker,
  isQueueOnlyWebMode,
  isWorkerRecycling,
  markWorkerRecycling,
  registerLiveWorkerHeartbeat,
  resetLocalLiveWorkersForTests,
  unregisterLiveWorkerHeartbeat,
  waitForRecyclingWorker,
} from '../src/lib/queue/worker-presence';
import {
  startConversionWorker,
  stopConversionWorker,
} from '../src/lib/queue/conversion-queue';
import { dispatchSyncRouteConversion } from '../src/lib/queue/wait-for-job';
import {
  TUS_REMOTE_PART_BYTES,
  TusEngine,
  setTusSessionStore,
  type TusSession,
  type TusSessionStore,
} from '../src/lib/storage/tus-engine';
import * as selectedStorage from '../src/lib/storage/selected-storage';
import { executeResumableCloudConversion, type ResumableTiming } from '../src/lib/edge/pipelines/resumable-cloud-pipeline';
import { POST as postToolJob } from '../src/app/api/tools/jobs/route';
import { GET as getToolJobRoute, DELETE as deleteToolJobRoute } from '../src/app/api/tools/jobs/[id]/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { typedFailureOf } from '../src/lib/types';

class SharedMemoryTusStore implements TusSessionStore {
  private readonly sessions = new Map<string, TusSession>();
  private readonly tails = new Map<string, Buffer>();

  async saveSession(session: TusSession): Promise<void> {
    this.sessions.set(session.id, structuredClone(session));
  }

  async getSession(id: string): Promise<TusSession | null> {
    const found = this.sessions.get(id);
    return found ? structuredClone(found) : null;
  }

  async deleteSession(id: string): Promise<boolean> {
    return this.sessions.delete(id);
  }

  async syncStagedBytes(id: string, binPath: string, _prev: number, newOffset: number): Promise<void> {
    const bytes = await fs.promises.readFile(binPath);
    this.tails.set(id, Buffer.from(bytes.subarray(0, newOffset)));
  }

  async replaceStagedTailBytes(id: string, tail: Buffer): Promise<void> {
    this.tails.set(id, Buffer.from(tail));
  }

  async hydrateStagedFile(id: string, binPath: string, expectedOffset: number): Promise<number> {
    const tail = this.tails.get(id);
    if (!tail || tail.length < expectedOffset) return tail?.length ?? 0;
    await fs.promises.mkdir(path.dirname(binPath), { recursive: true });
    const slice = tail.subarray(0, expectedOffset);
    await fs.promises.writeFile(binPath, slice);
    return slice.length;
  }

  async deleteStagedBytes(id: string): Promise<void> {
    this.tails.delete(id);
  }

  stagedByteCount(id: string): number {
    return this.tails.get(id)?.length ?? 0;
  }
}

describe('Scale-Out Web control plane, S3-native TUS, leader locks, and Redis HA config', () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    setTusSessionStore(null);
    resetLocalSweepLocksForTests();
    resetLocalLiveWorkersForTests();
    await stopConversionWorker();
  });

  it('validates Redis standalone, sentinel, and cluster configuration fail-closed', () => {
    expect(parseHostPortEndpoints('sentinel-a:26379, [::1]:26380', 'REDIS_SENTINELS')).toEqual([
      { host: 'sentinel-a', port: 26379 },
      { host: '::1', port: 26380 },
    ]);
    expect(() => parseHostPortEndpoints('bad-endpoint', 'REDIS_SENTINELS')).toThrow(/Invalid endpoint/);
    expect(resolveRedisMode({ REDIS_MODE: 'sentinel' })).toBe('sentinel');
    expect(resolveRedisMode({ REDIS_MODE: 'cluster' })).toBe('cluster');

    expect(() => parseConfig({ REDIS_MODE: 'sentinel', REDIS_SENTINELS: '127.0.0.1:26379' })).toThrow(
      ConfigurationError
    );
    expect(() => parseConfig({ REDIS_MODE: 'cluster' })).toThrow(ConfigurationError);
    expect(() => parseConfig({ REDIS_MODE: 'standalone', REDIS_CLUSTER_NODES: '127.0.0.1:6379' })).toThrow(
      ConfigurationError
    );

    const validSentinel = parseConfig({
      REDIS_MODE: 'sentinel',
      REDIS_SENTINELS: '10.0.0.1:26379,10.0.0.2:26379',
      REDIS_SENTINEL_NAME: 'mymaster',
      WEB_EXECUTION_MODE: 'queue-only',
    });
    expect(validSentinel.REDIS_MODE).toBe('sentinel');
    expect(validSentinel.WEB_EXECUTION_MODE).toBe('queue-only');
  });

  it('elects a single sweep leader during holdAfterSuccessMs and releases immediately on error', async () => {
    let executions = 0;
    const [r1, r2] = await Promise.all([
      withRedisLeaderLock('test-sweep', 5000, 5000, async () => {
        executions += 1;
        await new Promise((r) => setTimeout(r, 20));
      }),
      withRedisLeaderLock('test-sweep', 5000, 5000, async () => {
        executions += 1;
      }),
    ]);
    expect([r1, r2].sort()).toEqual([false, true]);
    expect(executions).toBe(1);

    // Still held during post-completion hold window.
    const skipped = await withRedisLeaderLock('test-sweep', 5000, 5000, async () => {
      executions += 1;
    });
    expect(skipped).toBe(false);
    expect(executions).toBe(1);

    // A failing leader releases its lock immediately so the next replica can retry.
    await expect(
      withRedisLeaderLock('failing-sweep', 5000, 5000, async () => {
        throw new Error('transient sweep error');
      })
    ).rejects.toThrow('transient sweep error');

    let recovered = false;
    const retried = await withRedisLeaderLock('failing-sweep', 5000, 5000, async () => {
      recovered = true;
    });
    expect(retried).toBe(true);
    expect(recovered).toBe(true);
  });

  it('enforces queue-only fail-closed 503 without a worker and executes through the queue once a worker is live', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    expect(isQueueOnlyWebMode()).toBe(true);
    expect(await hasLiveQueueWorker()).toBe(false);

    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );

    const noWorkerErr = await dispatchSyncRouteConversion({
      inputBuffer: png1x1,
      sourceFormat: 'png',
      targetFormat: 'bmp',
      options: {},
      originalFilename: 'pixel.png',
      userId: 'anon_scale_test',
      tier: 'free',
    }).catch((err: unknown) => err);
    expect((noWorkerErr as Error)?.name).toBe('QueueUnavailableError');
    expect(typedFailureOf(noWorkerErr)?.status).toBe(503);

    startConversionWorker({ concurrency: 2 });
    expect(await hasLiveQueueWorker()).toBe(true);

    const converted = await dispatchSyncRouteConversion({
      inputBuffer: png1x1,
      sourceFormat: 'png',
      targetFormat: 'bmp',
      options: {},
      originalFilename: 'pixel.png',
      userId: 'anon_scale_test',
      tier: 'free',
    });
    expect(converted.buffer.subarray(0, 2).toString('latin1')).toBe('BM');
    expect(converted.size).toBeGreaterThan(26);
  });

  it('dispatches /api/tools/jobs to the worker queue when a worker is live and supports DELETE cancellation', async () => {
    await registerLiveWorkerHeartbeat('test-worker-1');
    startConversionWorker({ concurrency: 2 });

    const form = new FormData();
    form.set('tool', 'archive-create');
    form.set('options', JSON.stringify({ format: 'zip' }));
    form.append('files', new File([Buffer.from('hello scale-out queue')], 'note.txt', { type: 'text/plain' }));

    const postReq = new NextRequest('http://localhost:3000/api/tools/jobs', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.77' },
      body: form,
    });
    const postRes = await postToolJob(postReq);
    expect(postRes.status).toBe(201);
    const created = (await postRes.json()) as { id: string; status: string };
    expect(created.status).toBe('queued');

    await vi.waitFor(async () => {
      const pollReq = new NextRequest(`http://localhost:3000/api/tools/jobs/${created.id}`, {
        method: 'GET',
        headers: { 'x-forwarded-for': '203.0.113.77' },
      });
      const pollRes = await getToolJobRoute(pollReq, { params: Promise.resolve({ id: created.id }) });
      const body = (await pollRes.json()) as { status: string; result?: { size: number } };
      expect(body.status).toBe('completed');
      expect(body.result?.size).toBeGreaterThan(20);
    }, { timeout: 10_000 });

    const delReq = new NextRequest(`http://localhost:3000/api/tools/jobs/${created.id}`, {
      method: 'DELETE',
      headers: { 'x-forwarded-for': '203.0.113.77' },
    });
    const delRes = await deleteToolJobRoute(delReq, { params: Promise.resolve({ id: created.id }) });
    expect(delRes.status).toBe(200);
    await unregisterLiveWorkerHeartbeat('test-worker-1');
  });

  it('streams >8 MiB remote TUS uploads directly as S3 multipart parts across two independent Web replicas', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-tus-repA-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-tus-repB-'));
    const sharedStore = new SharedMemoryTusStore();
    setTusSessionStore(sharedStore);

    const uploadedParts: Array<{ partNumber: number; size: number; bytes: Buffer }> = [];
    let completedPartsCount = 0;

    const fakeRemoteBackend = {
      ...selectedStorage.storageProvider,
      kind: 'remote' as const,
      providerName: 's3',
      initiateMultipartUpload: vi.fn(async (filename: string, _mime: string, _size: number) => ({
        uploadId: 'mp_remote_token_1',
        key: `uploads/user1/mp_${filename}`,
        partSize: TUS_REMOTE_PART_BYTES,
        totalParts: 3,
        expiresAt: Date.now() + 3600_000,
      })),
      uploadPart: vi.fn(async (_uploadId: string, partNumber: number, buf: Buffer) => {
        const copy = Buffer.from(buf);
        uploadedParts.push({ partNumber, size: copy.length, bytes: copy });
        return { partNumber, etag: `"etag-${partNumber}"`, size: copy.length };
      }),
      completeMultipartUpload: vi.fn(async (_uploadId: string, parts?: Array<{ partNumber: number }>) => {
        completedPartsCount = parts?.length ?? 0;
        return {
          location: '/api/storage/file/uploads%2Fuser1%2Fmp_doc.bin',
          key: 'uploads/user1/mp_doc.bin',
          size: uploadedParts.reduce((s, p) => s + p.size, 0),
          etag: '"final-etag"',
        };
      }),
      abortMultipartUpload: vi.fn(async () => true),
      stat: vi.fn(async () => ({
        size: 17 * 1024 * 1024,
        etag: '"final-etag"',
        mimeType: 'application/octet-stream',
        filename: 'large.bin',
      })),
    };

    vi.spyOn(selectedStorage, 'storageProvider', 'get').mockReturnValue(fakeRemoteBackend as never);

    try {
      const replicaA = new TusEngine({ tusDir: dirA });
      const replicaB = new TusEngine({ tusDir: dirB });

      const totalLength = 17 * 1024 * 1024; // 17 MiB = 2 * 8 MiB + 1 MiB
      const chunk1 = Buffer.alloc(9 * 1024 * 1024, 0x41); // 9 MiB -> flushes 8 MiB Part 1, keeps 1 MiB tail
      const chunk2 = Buffer.alloc(8 * 1024 * 1024, 0x42); // 8 MiB on Replica B -> flushes 8 MiB Part 2 + 1 MiB Part 3

      const metadata = `filename ${Buffer.from('large.bin').toString('base64')},filetype ${Buffer.from('application/octet-stream').toString('base64')}`;
      const session = await replicaA.createSession({
        uploadLength: totalLength,
        metadataHeader: metadata,
        ownerUserId: 'user1',
      });
      expect(session.remoteUploadId).toBe('mp_remote_token_1');

      const r1 = await replicaA.appendChunk(session.id, 0, Readable.from([chunk1]));
      expect(r1.isComplete).toBe(false);
      expect(r1.newOffset).toBe(9 * 1024 * 1024);
      // Part 1 (8 MiB) was flushed directly to S3; shared Redis tail holds ONLY the remaining 1 MiB!
      expect(uploadedParts.map((p) => ({ partNumber: p.partNumber, size: p.size }))).toEqual([
        { partNumber: 1, size: TUS_REMOTE_PART_BYTES },
      ]);
      expect(sharedStore.stagedByteCount(session.id)).toBe(1024 * 1024);

      // Replica B has zero local files initially, hydrates ONLY the 1 MiB tail, and completes the 17 MiB upload!
      const r2 = await replicaB.appendChunk(session.id, 9 * 1024 * 1024, Readable.from([chunk2]));
      expect(r2.isComplete).toBe(true);
      expect(r2.newOffset).toBe(totalLength);
      expect(completedPartsCount).toBe(3);
      expect(uploadedParts.map((p) => ({ partNumber: p.partNumber, size: p.size }))).toEqual([
        { partNumber: 1, size: 8 * 1024 * 1024 },
        { partNumber: 2, size: 8 * 1024 * 1024 },
        { partNumber: 3, size: 1 * 1024 * 1024 },
      ]);
      expect(sharedStore.stagedByteCount(session.id)).toBe(0);
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  it('uploads workbench parts directly via presigned PUT URLs and falls back to action=chunk when ETag CORS is absent', async () => {
    const fastTiming: ResumableTiming = {
      pollIntervalMs: 0,
      retryDelayMs: 0,
      maxWaitMs: 10_000,
      partInFlightWaitMs: 1_000,
    };

    const makeTwoPartFile = () => {
      const f = new File([new Uint8Array(16)], 'archive.bin', { type: 'application/octet-stream' });
      Object.defineProperty(f, 'size', { value: 10 * 1024 * 1024 });
      Object.defineProperty(f, 'slice', {
        value: (start: number, end: number) => new Blob([`slice:${start}:${end}`]),
      });
      return f;
    };

    // Case 1: Direct presigned PUT succeeds and exposes ETag -> zero action=chunk calls!
    const directCalls: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = init.method ?? 'GET';
      directCalls.push(`${method} ${url}`);
      if (url.includes('action=initiate')) {
        return new Response(
          JSON.stringify({
            success: true,
            uploadId: 'up_direct_1',
            key: 'uploads/u1/archive.bin',
            partSize: 5 * 1024 * 1024,
            totalParts: 2,
            presignedPartUrls: {
              '1': 'https://s3.example.test/bucket/uploads/u1/archive.bin?partNumber=1',
              '2': 'https://s3.example.test/bucket/uploads/u1/archive.bin?partNumber=2',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('https://s3.example.test/') && method === 'PUT') {
        const pn = new URL(url).searchParams.get('partNumber');
        return new Response(null, { status: 200, headers: { ETag: `"direct-etag-${pn}"` } });
      }
      if (url.includes('action=complete')) {
        const parsed = JSON.parse(String(init.body)) as { parts: Array<{ partNumber: number; etag: string }> };
        expect(parsed.parts).toEqual([
          { partNumber: 1, etag: '"direct-etag-1"' },
          { partNumber: 2, etag: '"direct-etag-2"' },
        ]);
        return new Response(JSON.stringify({ success: true, key: 'uploads/u1/archive.bin', size: 10 * 1024 * 1024 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/queue/jobs' && method === 'POST') {
        return new Response(JSON.stringify({ success: true, jobId: 'job_direct_1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/queue/jobs/job_direct_1' && method === 'GET') {
        return new Response(
          JSON.stringify({
            success: true,
            id: 'job_direct_1',
            state: 'completed',
            progress: 100,
            returnvalue: { downloadUrl: '/api/storage/file/results%2Fjob_direct_1%2Fout.zip', size: 12 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/storage/file/')) return new Response('converted-ok');
      throw new Error(`Unexpected call: ${method} ${url}`);
    });

    const directRes = await executeResumableCloudConversion(
      makeTwoPartFile(),
      'zip',
      {},
      { onProgress: () => undefined },
      fastTiming
    );
    expect(directRes.size).toBe(12);
    expect(directCalls.some((c) => c.includes('action=chunk'))).toBe(false);
    expect(directCalls.filter((c) => c.startsWith('PUT https://s3.example.test/'))).toHaveLength(2);

    // Case 2: Missing CORS ETag on Part 1 -> falls back to action=chunk for Part 1 AND disables direct PUT for Part 2!
    const fallbackCalls: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = init.method ?? 'GET';
      fallbackCalls.push(`${method} ${url}`);
      if (url.includes('action=initiate')) {
        return new Response(
          JSON.stringify({
            success: true,
            uploadId: 'up_fallback_1',
            key: 'uploads/u1/archive.bin',
            partSize: 5 * 1024 * 1024,
            totalParts: 2,
            presignedPartUrls: {
              '1': 'https://s3.example.test/bucket/uploads/u1/archive.bin?partNumber=1',
              '2': 'https://s3.example.test/bucket/uploads/u1/archive.bin?partNumber=2',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('https://s3.example.test/') && method === 'PUT') {
        // Bucket CORS omits Access-Control-Expose-Headers: ETag
        return new Response(null, { status: 200 });
      }
      if (url.includes('action=chunk')) {
        const pn = Number(new URL(url, 'http://localhost').searchParams.get('partNumber'));
        return new Response(JSON.stringify({ success: true, partNumber: pn, etag: `"chunk-etag-${pn}"`, size: 5 * 1024 * 1024 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('action=complete')) {
        return new Response(JSON.stringify({ success: true, key: 'uploads/u1/archive.bin', size: 10 * 1024 * 1024 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/queue/jobs' && method === 'POST') {
        return new Response(JSON.stringify({ success: true, jobId: 'job_fb_1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/queue/jobs/job_fb_1' && method === 'GET') {
        return new Response(
          JSON.stringify({
            success: true,
            id: 'job_fb_1',
            state: 'completed',
            progress: 100,
            returnvalue: { downloadUrl: '/api/storage/file/results%2Fjob_fb_1%2Fout.zip', size: 12 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('/api/storage/file/')) return new Response('converted-ok');
      throw new Error(`Unexpected call: ${method} ${url}`);
    });

    await executeResumableCloudConversion(
      makeTwoPartFile(),
      'zip',
      {},
      { onProgress: () => undefined },
      fastTiming
    );
    expect(fallbackCalls.filter((c) => c.startsWith('PUT https://s3.example.test/'))).toHaveLength(1);
    expect(fallbackCalls.filter((c) => c.includes('action=chunk'))).toHaveLength(2);
  });

  it('pre-signs part upload URLs at multipart initiation only for authenticated users on remote object storage', async () => {
    vi.resetModules();
    const actualStorage = await vi.importActual<typeof import('../src/lib/storage')>('../src/lib/storage');
    const { RemoteStorageBackend } = await import('../src/lib/storage/remote-storage-backend');
    const remoteBackend = new RemoteStorageBackend(
      {
        providerName: 's3',
        createMultipartUpload: vi.fn(async () => 's3_raw_upload_1'),
        abortMultipartUpload: vi.fn(async () => true),
        presignUploadPartUrl: vi.fn((key: string, uploadId: string, partNumber: number) => ({
          url: `https://s3.example.test/bucket/${key}?uploadId=${uploadId}&partNumber=${partNumber}`,
          expiresAt: Date.now() + 900_000,
          signature: `sig-${partNumber}`,
        })),
      } as never,
      { signingSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' }
    );
    vi.doMock('@/lib/storage', () => ({
      ...actualStorage,
      storageProvider: remoteBackend,
    }));

    const apiGuardMod = await import('../src/lib/api-keys/guard');
    const { POST: isolatedMultipartPost } = await import('../src/app/api/storage/multipart/route');

    // Authenticated user -> receives presignedPartUrls computed from real RemoteStorageBackend
    vi.spyOn(apiGuardMod, 'validateApiAccess').mockResolvedValueOnce({
      authorized: true,
      user: {
        id: 'usr_authenticated_1',
        email: 'scale@example.test',
        name: 'Scale User',
        tier: 'paid',
        provider: 'email',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    const authReq = new NextRequest('http://localhost:3000/api/storage/multipart?action=initiate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'file.bin', totalSize: 10 * 1024 * 1024, partSize: 5 * 1024 * 1024 }),
    });
    const authRes = await isolatedMultipartPost(authReq);
    expect(authRes.status).toBe(200);
    const authBody = (await authRes.json()) as {
      key: string;
      presignedPartUrls?: Record<string, string>;
    };
    expect(authBody.presignedPartUrls).toEqual({
      '1': `https://s3.example.test/bucket/${authBody.key}?uploadId=s3_raw_upload_1&partNumber=1`,
      '2': `https://s3.example.test/bucket/${authBody.key}?uploadId=s3_raw_upload_1&partNumber=2`,
    });

    // Anonymous caller -> receives NO presignedPartUrls (enforced through action=chunk)
    vi.stubEnv('TRUSTED_PROXIES', '10.0.0.0/8');
    vi.spyOn(apiGuardMod, 'validateApiAccess').mockRestore();
    const anonReq = new NextRequest('http://localhost:3000/api/storage/multipart?action=initiate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.88' },
      body: JSON.stringify({ filename: 'anon.bin', totalSize: 10 * 1024 * 1024, partSize: 5 * 1024 * 1024 }),
    });
    const anonBody = (await (await isolatedMultipartPost(anonReq)).json()) as {
      success: boolean;
      presignedPartUrls?: Record<string, string>;
    };
    expect(anonBody.success).toBe(true);
    expect(anonBody.presignedPartUrls).toBeUndefined();
    vi.doUnmock('@/lib/storage');
  });

  it('keeps ioredis.Cluster lazyConnect in wait state and scans/deletes across all cluster master shards safely', async () => {
    const clusterClient = createConfiguredRedisClient(
      { lazyConnect: true, enableOfflineQueue: false, retryStrategy: () => null },
      { REDIS_MODE: 'cluster', REDIS_CLUSTER_NODES: '127.0.0.1:7000,127.0.0.1:7001' }
    );
    expect((clusterClient as { status?: string }).status).toBe('wait');
    clusterClient.disconnect();

    const deletedSingleKeys: string[] = [];
    const fakeCluster = {
      isCluster: true,
      nodes: () => [
        { scan: vi.fn(async () => ['0', ['k:shard1:a', 'k:shard1:b']]) },
        { scan: vi.fn(async () => ['0', ['k:shard2:c']]) },
      ],
      del: vi.fn(async (...keys: string[]) => {
        if (keys.length > 1) throw new Error('CROSSSLOT Keys in request do not hash to the same slot');
        deletedSingleKeys.push(keys[0]);
        return 1;
      }),
    };

    const collected: string[] = [];
    const proxiedCluster = readyGatedRedis(
      Object.assign(fakeCluster, { status: 'ready', on: () => fakeCluster, off: () => fakeCluster }) as never
    );
    for await (const batch of scanClusterSafe(proxiedCluster, 'k:*', 100)) {
      collected.push(...batch);
    }
    expect(collected.sort()).toEqual(['k:shard1:a', 'k:shard1:b', 'k:shard2:c']);

    await deleteKeysClusterSafe(proxiedCluster as never, collected);
    expect(deletedSingleKeys.sort()).toEqual(['k:shard1:a', 'k:shard1:b', 'k:shard2:c']);

    // Queue-only Web mode skips local binary installation checks while still validating pair eligibility
    await expect(
      resolveEngineChoice('docx', 'pdf', { engine: 'libreoffice' }, { checkLocalInstall: false })
    ).resolves.toEqual({ engine: 'libreoffice' });
  });

  it('seals nested unlock.password in queued tool options and marks non-retryable tool failures as failed immediately', async () => {
    const rawOptions = {
      password: 'top-secret-pdf-pw',
      confirmEditRights: true,
      unlock: { password: 'top-secret-pdf-pw', confirmEditRights: true },
    };
    const sealed = sealPasswordOption(rawOptions, 'job_unlock_seal_1') as Record<string, unknown>;
    expect(JSON.stringify(sealed)).not.toContain('top-secret-pdf-pw');
    expect((sealed.unlock as Record<string, unknown>).password).toBeUndefined();
    expect(typeof (sealed.unlock as Record<string, unknown>).sealedPassword).toBe('string');

    const opened = openPasswordOption(sealed, 'job_unlock_seal_1') as typeof rawOptions;
    expect(opened.password).toBe('top-secret-pdf-pw');
    expect(opened.unlock.password).toBe('top-secret-pdf-pw');

    // Non-retryable 1st-attempt failure on queued tool job must transition to failed immediately (not strand in running)
    await registerLiveWorkerHeartbeat('test-worker-fail-1');
    startConversionWorker({ concurrency: 2 });

    const form = new FormData();
    form.set('tool', 'unlock');
    form.set('options', JSON.stringify({ password: 'wrong-password', confirmEditRights: true }));
    form.append('files', new File([Buffer.from('%PDF-1.4\n%broken-xref\n%%EOF\n')], 'corrupt.pdf', { type: 'application/pdf' }));

    const postRes = await postToolJob(
      new NextRequest('http://localhost:3000/api/tools/jobs', {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.99' },
        body: form,
      })
    );
    expect(postRes.status).toBe(201);
    const created = (await postRes.json()) as { id: string };

    await vi.waitFor(async () => {
      const pollRes = await getToolJobRoute(
        new NextRequest(`http://localhost:3000/api/tools/jobs/${created.id}`, {
          method: 'GET',
          headers: { 'x-forwarded-for': '203.0.113.99' },
        }),
        { params: Promise.resolve({ id: created.id }) }
      );
      const body = (await pollRes.json()) as { status: string; error?: string };
      expect(body.status).toBe('failed');
      expect(Boolean(body.error)).toBe(true);
    }, { timeout: 10_000 });

    await unregisterLiveWorkerHeartbeat('test-worker-fail-1');
  });

  it('prevents stale local TUS tail inflation on cross-replica bounce A -> B -> A and aborts expired remote S3 uploads', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-tus-bounceA-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-tus-bounceB-'));
    const sharedStore = new SharedMemoryTusStore();
    setTusSessionStore(sharedStore);

    const assembledChunks: Buffer[] = [];
    const abortedUploads: string[] = [];
    const fakeRemoteBackend = {
      ...selectedStorage.storageProvider,
      kind: 'remote' as const,
      providerName: 's3',
      initiateMultipartUpload: vi.fn(async (filename: string) => ({
        uploadId: `mp_bounce_${filename}`,
        key: `uploads/u1/${filename}`,
        partSize: TUS_REMOTE_PART_BYTES,
        totalParts: 2,
        expiresAt: Date.now() + 3600_000,
      })),
      uploadPart: vi.fn(async (_uploadId: string, partNumber: number, buf: Buffer) => {
        const copy = Buffer.from(buf);
        assembledChunks.push(copy);
        return { partNumber, etag: `"etag-${partNumber}"`, size: copy.length };
      }),
      completeMultipartUpload: vi.fn(async () => ({
        location: '/api/storage/file/uploads%2Fu1%2Fbounce.bin',
        key: 'uploads/u1/bounce.bin',
        size: assembledChunks.reduce((s, b) => s + b.length, 0),
        etag: '"done"',
      })),
      abortMultipartUpload: vi.fn(async (uploadId: string) => {
        abortedUploads.push(uploadId);
        return true;
      }),
      stat: vi.fn(async () => ({
        size: 12 * 1024 * 1024,
        etag: '"done"',
        mimeType: 'application/octet-stream',
        filename: 'bounce.bin',
      })),
    };
    vi.spyOn(selectedStorage, 'storageProvider', 'get').mockReturnValue(fakeRemoteBackend as never);

    try {
      const replicaA = new TusEngine({ tusDir: dirA });
      const replicaB = new TusEngine({ tusDir: dirB });
      const meta = `filename ${Buffer.from('bounce.bin').toString('base64')},filetype ${Buffer.from('application/octet-stream').toString('base64')}`;

      // 12 MiB total: A gets 5 MiB (0x11), B gets 5 MiB (0x22 -> flushes 8 MiB part, 2 MiB tail), then A gets HEAD + final 2 MiB (0x33)!
      const session = await replicaA.createSession({ uploadLength: 12 * 1024 * 1024, metadataHeader: meta, ownerUserId: 'u1' });
      await replicaA.appendChunk(session.id, 0, Readable.from([Buffer.alloc(5 * 1024 * 1024, 0x11)]));
      await replicaB.appendChunk(session.id, 5 * 1024 * 1024, Readable.from([Buffer.alloc(5 * 1024 * 1024, 0x22)]));

      // Replica A still has its old 5 MiB file on disk, yet HEAD on Replica A MUST report 10 MiB (not 8 + 5 = 13 MiB)!
      const headOnA = await replicaA.getSession(session.id);
      expect(headOnA?.uploadOffset).toBe(10 * 1024 * 1024);

      const finalOnA = await replicaA.appendChunk(session.id, 10 * 1024 * 1024, Readable.from([Buffer.alloc(2 * 1024 * 1024, 0x33)]));
      expect(finalOnA.isComplete).toBe(true);
      const fullBytes = Buffer.concat(assembledChunks);
      expect(fullBytes.length).toBe(12 * 1024 * 1024);
      expect(fullBytes[0]).toBe(0x11);
      expect(fullBytes[5 * 1024 * 1024]).toBe(0x22);
      expect(fullBytes[9 * 1024 * 1024]).toBe(0x22); // Would have been 0x11 if Replica A kept stale local tail!
      expect(fullBytes[10 * 1024 * 1024]).toBe(0x33);

      // Expired session termination must still abort remote S3 multipart upload via infoPath fallback!
      const expiringMeta = `filename ${Buffer.from('expiring.bin').toString('base64')},filetype ${Buffer.from('application/octet-stream').toString('base64')}`;
      const expiring = await replicaA.createSession({ uploadLength: 12 * 1024 * 1024, metadataHeader: expiringMeta, ownerUserId: 'u1' });
      await sharedStore.deleteSession(expiring.id);
      await replicaA.terminateSession(expiring.id);
      expect(abortedUploads).toContain('mp_bounce_expiring.bin');
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  it('returns 503 Retry-After problem+json without leaking Redis details when POST /api/tools/jobs hits QueueUnavailableError in hasLiveQueueWorker() or queue-only with no worker', async () => {
    type RedisClient = NonNullable<ReturnType<typeof redisKeyStore.getRedisClient>>;
    const prevRedis = redisKeyStore.getRedisClient();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    resetLocalLiveWorkersForTests();
    vi.stubEnv('EASYCONVERT_WORKER_ENABLED', 'false');

    const makeToolReq = () => {
      const form = new FormData();
      form.set('tool', 'archive-create');
      form.set('options', JSON.stringify({ format: 'zip' }));
      form.append('files', new File([Buffer.from('payload')], 'note.txt', { type: 'text/plain' }));
      return new NextRequest('http://localhost:3000/api/tools/jobs', {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.88' },
        body: form,
      });
    };

    try {
      const zcount = vi.fn().mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:6379'));
      const brokenRedis = {
        eval: vi.fn().mockResolvedValue([1, 100, 0]),
        zcount,
      } as unknown as RedisClient;
      redisKeyStore.setRedisClient(brokenRedis);

      const res = await postToolJob(makeToolReq());
      expect(zcount).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(res.headers.get('content-type')).toContain('application/problem+json');
      const body = await res.text();
      expect(body).not.toContain('127.0.0.1:6379');

      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      redisKeyStore.setRedisClient(null);
      const resQueueOnly = await postToolJob(makeToolReq());
      expect(resQueueOnly.status).toBe(503);
      expect(resQueueOnly.headers.get('retry-after')).toBe('5');
      expect(resQueueOnly.headers.get('content-type')).toContain('application/problem+json');
    } finally {
      redisKeyStore.setRedisClient(prevRedis);
      resetLocalLiveWorkersForTests();
      vi.unstubAllEnvs();
    }
  });

  it('bridges single-worker self-recycling without HTTP 503 while remaining immediately fail-closed when no recycle is active', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    resetLocalLiveWorkersForTests();

    try {
      // Without a recycle marker, waitForRecyclingWorker returns false immediately without scheduling any poll timer.
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      try {
        expect(await waitForRecyclingWorker({ maxWaitMs: 5_000, pollIntervalMs: 25 })).toBe(false);
        expect(setTimeoutSpy).not.toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
      }

      // If the replacement worker registers right as the recycle marker disappears (TOCTOU race), waitForRecyclingWorker re-checks checkLive and returns true.
      expect(
        await waitForRecyclingWorker({
          maxWaitMs: 5_000,
          pollIntervalMs: 25,
          checkLive: async () => true,
        })
      ).toBe(true);

      // During a planned self-recycle, dispatchSyncRouteConversion waits for the fresh worker heartbeat instead of throwing 503.
      await markWorkerRecycling(5_000, 'worker-old');
      expect(await isWorkerRecycling()).toBe(true);
      expect(await hasLiveQueueWorker()).toBe(false);

      const png1x1 = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64'
      );
      const restartTimer = setTimeout(() => {
        startConversionWorker({ concurrency: 1 });
      }, 60);

      try {
        const converted = await dispatchSyncRouteConversion({
          inputBuffer: png1x1,
          sourceFormat: 'png',
          targetFormat: 'bmp',
          options: {},
          originalFilename: 'pixel.png',
          userId: 'anon_recycle_test',
          tier: 'free',
        });
        expect(converted.buffer.subarray(0, 2).toString('latin1')).toBe('BM');
        expect(await isWorkerRecycling()).toBe(false);
      } finally {
        clearTimeout(restartTimer);
      }

      // When a recycle stalls past maxWaitMs or caller aborts, waitForRecyclingWorker fails closed promptly.
      await stopConversionWorker();
      resetLocalLiveWorkersForTests();
      await markWorkerRecycling(5_000, 'worker-stalled');
      expect(await waitForRecyclingWorker({ maxWaitMs: 60, pollIntervalMs: 15 })).toBe(false);

      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(new Error('client disconnected')), 25);
      try {
        await expect(
          waitForRecyclingWorker({ signal: controller.signal, maxWaitMs: 5_000, pollIntervalMs: 20 })
        ).rejects.toThrow('client disconnected');
      } finally {
        clearTimeout(abortTimer);
      }
    } finally {
      await stopConversionWorker();
      resetLocalLiveWorkersForTests();
      vi.unstubAllEnvs();
    }
  });
});
