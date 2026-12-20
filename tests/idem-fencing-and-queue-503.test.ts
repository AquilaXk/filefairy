import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as fetchUrlPost } from '../src/app/api/fetch-url/route';
import { POST as byosListPost } from '../src/app/api/storage/byos/list/route';
import { POST as byosImportPost } from '../src/app/api/storage/byos/import/route';
import { POST as multipartPost } from '../src/app/api/storage/multipart/route';
import { toolPost } from '../src/app/api/tools/handler';
import { POST as webConvertPost } from '../src/app/api/convert/route';
import { POST as v1ConvertPost } from '../src/app/api/v1/convert/route';
import { POST as batchConvertPost } from '../src/app/api/convert/batch/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { setIdempotencyStore, type IdempotencyStore } from '../src/lib/api/idempotency';
import * as batchZipMod from '../src/lib/api/batch-zip';
import * as syncDeadlineMod from '../src/lib/api/sync-deadline';
import { CLIENT_CLOSED_PROBLEM_TYPE } from '../src/lib/api/sync-deadline';
import { QUEUE_RETRY_AFTER_SECONDS, QUEUE_UNAVAILABLE_DETAIL } from '../src/lib/api/queue-error-response';
import { userStore } from '../src/lib/auth/user-store';
import { setSyncSlotRedisClient } from '../src/lib/queue/concurrency-limit';
import * as enqueueMod from '../src/lib/queue/enqueue';
import { storageProvider } from '../src/lib/storage';
import * as retentionMod from '../src/lib/storage/retention-service';
import * as streamerMod from '../src/lib/streaming/large-payload-streamer';

const BASE_URL = 'http://localhost:3000';
const CSV_PAYLOAD = 'name,score\nAlice,100\n';

function createNotReadyRedisStub(): Redis {
  return {
    status: 'connecting',
    eval: vi.fn(),
    zcard: vi.fn(),
    zrem: vi.fn(),
    zremrangebyscore: vi.fn(),
  } as unknown as Redis;
}

describe('QueueUnavailableError -> 503 mapping on sync concurrency routes', () => {
  let userId = '';
  let apiKeySecret = '';

  beforeEach(async () => {
    retentionMod.setDiskProbe(async () => 0);
    const user = await userStore.createUser({
      email: `queue-503-${Date.now()}-${crypto.randomBytes(6).toString('hex')}@easyconvert.local`,
      name: 'Queue 503 Tester',
      tier: 'free',
      emailVerified: true,
    });
    userId = user.id;
    const generated = await redisKeyStore.generateApiKey(userId, 'Queue 503 Key', {
      scopes: ['convert:write', 'convert:read'],
    });
    apiKeySecret = generated.secretKey;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    setSyncSlotRedisClient(null);
    retentionMod.setDiskProbe(undefined);
    vi.restoreAllMocks();
  });

  async function expectQueue503(res: Response, expectedInstance: string) {
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(QUEUE_RETRY_AFTER_SECONDS));
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    const body = (await res.json()) as { status: number; title: string; detail: string; instance: string };
    expect(body.status).toBe(503);
    expect(body.title).toBe('Service Unavailable');
    expect(body.detail).toBe(QUEUE_UNAVAILABLE_DETAIL);
    expect(body.instance).toBe(expectedInstance);
  }

  it('maps QueueUnavailableError to 503 with Retry-After on POST /api/fetch-url', async () => {
    setSyncSlotRedisClient(createNotReadyRedisStub());
    const req = new NextRequest(`${BASE_URL}/api/fetch-url`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeySecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: 'https://example.com/file.csv' }),
    });
    const res = await fetchUrlPost(req);
    await expectQueue503(res, '/api/fetch-url');
  });

  it('maps QueueUnavailableError to 503 with Retry-After on POST /api/storage/byos/list', async () => {
    setSyncSlotRedisClient(createNotReadyRedisStub());
    const req = new NextRequest(`${BASE_URL}/api/storage/byos/list`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeySecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ credentialId: 'cred_test_123', prefix: 'docs/' }),
    });
    const res = await byosListPost(req);
    await expectQueue503(res, '/api/storage/byos/list');
  });

  it('maps QueueUnavailableError to 503 with Retry-After on POST /api/storage/byos/import', async () => {
    setSyncSlotRedisClient(createNotReadyRedisStub());
    const req = new NextRequest(`${BASE_URL}/api/storage/byos/import`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeySecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ credentialId: 'cred_test_123', key: 'docs/report.csv' }),
    });
    const res = await byosImportPost(req);
    await expectQueue503(res, '/api/storage/byos/import');
  });

  it('maps QueueUnavailableError to 503 with Retry-After on tools/handler and rolls back reserved quota', async () => {
    setSyncSlotRedisClient(createNotReadyRedisStub());
    const quotaBefore = await redisKeyStore.getQuotaUsage(userId);
    const handler = toolPost('merge');
    const form = new FormData();
    form.append('files', new File([Buffer.from('%PDF-1.4\n%%EOF\n')], 'a.pdf', { type: 'application/pdf' }));
    const req = new NextRequest(`${BASE_URL}/api/tools/merge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKeySecret}` },
      body: form,
    });
    const res = await handler(req);
    await expectQueue503(res, '/api/tools/merge');
    const quotaAfter = await redisKeyStore.getQuotaUsage(userId);
    expect(quotaAfter.remaining).toBe(quotaBefore.remaining);
  });

  it('maps QueueUnavailableError from mayEnqueue to 503 with Retry-After on POST /api/storage/multipart?action=initiate', async () => {
    setSyncSlotRedisClient(createNotReadyRedisStub());
    const req = new NextRequest(`${BASE_URL}/api/storage/multipart?action=initiate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeySecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        filename: 'report.csv',
        mimeType: 'text/csv',
        totalSize: 1024,
      }),
    });
    const res = await multipartPost(req);
    await expectQueue503(res, '/api/storage/multipart');
  });
});

describe('Final lockLostSignal fencing before unit.commit and saveRetainedResult', () => {
  let userId = '';
  let apiKeySecret = '';

  function createLockLossStore(): { store: IdempotencyStore; extendLock: ReturnType<typeof vi.fn> } {
    const extendLock = vi.fn(async () => false);
    const store: IdempotencyStore = {
      acquire: async () => ({ status: 'acquired' }),
      complete: async () => true,
      extendLock,
      releaseLock: async () => true,
      keepLock: async () => true,
      getRecord: async () => null,
    };
    return { store, extendLock };
  }

  beforeEach(async () => {
    retentionMod.setDiskProbe(async () => 0);
    const user = await userStore.createUser({
      email: `lock-fence-${Date.now()}-${crypto.randomBytes(6).toString('hex')}@easyconvert.local`,
      name: 'Lock Fence Tester',
      tier: 'paid',
      emailVerified: true,
    });
    userId = user.id;
    const generated = await redisKeyStore.generateApiKey(userId, 'Lock Fence Key', {
      scopes: ['convert:write', 'convert:read'],
    });
    apiKeySecret = generated.secretKey;
  });

  afterEach(() => {
    vi.useRealTimers();
    setIdempotencyStore(null);
    retentionMod.setDiskProbe(undefined);
    vi.restoreAllMocks();
  });

  it('POST /api/convert aborts with 499 and skips unit.commit when lockLostSignal fires right after runUnderDeadline', async () => {
    vi.useFakeTimers();
    const { store, extendLock } = createLockLossStore();
    setIdempotencyStore(store);

    const quotaBefore = await redisKeyStore.getQuotaUsage(userId);
    const commitSpy = vi.spyOn(redisKeyStore, 'commitQuota');

    const origRunUnderDeadline = syncDeadlineMod.runUnderDeadline;
    vi.spyOn(syncDeadlineMod, 'runUnderDeadline').mockImplementationOnce(async (request, timeoutMs, run) => {
      const result = await origRunUnderDeadline(request, timeoutMs, run);
      // Trigger the real idempotency heartbeat right after conversion finishes, before unit.commit.
      await vi.advanceTimersByTimeAsync(21_000);
      return result;
    });

    const form = new FormData();
    form.append('file', new File([CSV_PAYLOAD], 'data.csv', { type: 'text/csv' }));
    form.append('targetFormat', 'json');
    const req = new NextRequest(`${BASE_URL}/api/convert`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeySecret}`,
        'Idempotency-Key': `fence-web-${crypto.randomUUID()}`,
      },
      body: form,
    });

    const res = await webConvertPost(req);
    expect(extendLock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(499);
    const problem = (await res.json()) as { type: string };
    expect(problem.type).toBe(CLIENT_CLOSED_PROBLEM_TYPE);
    expect(commitSpy).not.toHaveBeenCalled();
    expect((await redisKeyStore.getQuotaUsage(userId)).remaining).toBe(quotaBefore.remaining);
  });

  it('POST /api/v1/convert aborts with 499 and skips saveRetainedResult and unit.commit when lockLostSignal fires right after runUnderDeadline', async () => {
    vi.useFakeTimers();
    const { store, extendLock } = createLockLossStore();
    setIdempotencyStore(store);

    const quotaBefore = await redisKeyStore.getQuotaUsage(userId);
    const saveSpy = vi.spyOn(retentionMod, 'saveRetainedResult');
    const commitSpy = vi.spyOn(redisKeyStore, 'commitQuota');

    const origRunUnderDeadline = syncDeadlineMod.runUnderDeadline;
    vi.spyOn(syncDeadlineMod, 'runUnderDeadline').mockImplementationOnce(async (request, timeoutMs, run) => {
      const result = await origRunUnderDeadline(request, timeoutMs, run);
      await vi.advanceTimersByTimeAsync(21_000);
      return result;
    });

    const form = new FormData();
    form.append('file', new File([CSV_PAYLOAD], 'scores.csv', { type: 'text/csv' }));
    form.append('targetFormat', 'json');
    const req = new NextRequest(`${BASE_URL}/api/v1/convert`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeySecret}`,
        'Idempotency-Key': `fence-v1-pre-save-${crypto.randomUUID()}`,
      },
      body: form,
    });

    const res = await v1ConvertPost(req);
    expect(extendLock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(499);
    const problem = (await res.json()) as { type: string };
    expect(problem.type).toBe(CLIENT_CLOSED_PROBLEM_TYPE);
    expect(saveSpy).not.toHaveBeenCalled();
    expect(commitSpy).not.toHaveBeenCalled();
    expect((await redisKeyStore.getQuotaUsage(userId)).remaining).toBe(quotaBefore.remaining);
  });

  it('POST /api/v1/convert aborts with 499, erases retained object, and skips unit.commit when lockLostSignal fires during saveRetainedResult', async () => {
    vi.useFakeTimers();
    const { store, extendLock } = createLockLossStore();
    setIdempotencyStore(store);

    const quotaBefore = await redisKeyStore.getQuotaUsage(userId);
    const commitSpy = vi.spyOn(redisKeyStore, 'commitQuota');
    let savedKey = '';

    const origSave = retentionMod.saveRetainedResult;
    vi.spyOn(retentionMod, 'saveRetainedResult').mockImplementationOnce(async (storage, key, buffer, mime, filename) => {
      savedKey = key;
      await origSave(storage, key, buffer, mime, filename);
      // Lock is lost while storing the retained result, before recordUserFile / unit.commit.
      await vi.advanceTimersByTimeAsync(21_000);
    });

    const form = new FormData();
    form.append('file', new File([CSV_PAYLOAD], 'scores.csv', { type: 'text/csv' }));
    form.append('targetFormat', 'json');
    const req = new NextRequest(`${BASE_URL}/api/v1/convert`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeySecret}`,
        'Idempotency-Key': `fence-v1-post-save-${crypto.randomUUID()}`,
      },
      body: form,
    });

    const res = await v1ConvertPost(req);
    expect(extendLock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(499);
    const problem = (await res.json()) as { type: string };
    expect(problem.type).toBe(CLIENT_CLOSED_PROBLEM_TYPE);
    expect(commitSpy).not.toHaveBeenCalled();
    expect((await redisKeyStore.getQuotaUsage(userId)).remaining).toBe(quotaBefore.remaining);
    expect(savedKey).toBeTruthy();
    expect(await storageProvider.stat(savedKey)).toBeNull();
    // Orphaned userFile history record must also be deleted so no dangling downloadUrl remains.
    expect(await redisKeyStore.listUserFiles(userId)).toHaveLength(0);
  });

  it('POST /api/v1/convert aborts with 499, erases retained object, and skips unit.commit when lockLostSignal fires during recordUserFile', async () => {
    vi.useFakeTimers();
    const { store, extendLock } = createLockLossStore();
    setIdempotencyStore(store);

    const quotaBefore = await redisKeyStore.getQuotaUsage(userId);
    const commitSpy = vi.spyOn(redisKeyStore, 'commitQuota');
    let savedKey = '';

    const origRecordUserFile = redisKeyStore.recordUserFile.bind(redisKeyStore);
    vi.spyOn(redisKeyStore, 'recordUserFile').mockImplementationOnce(async (input) => {
      savedKey = input.storageKey ?? '';
      const record = await origRecordUserFile(input);
      // Lock is lost right before unit.commit.
      await vi.advanceTimersByTimeAsync(21_000);
      return record;
    });

    const form = new FormData();
    form.append('file', new File([CSV_PAYLOAD], 'scores.csv', { type: 'text/csv' }));
    form.append('targetFormat', 'json');
    const req = new NextRequest(`${BASE_URL}/api/v1/convert`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeySecret}`,
        'Idempotency-Key': `fence-v1-pre-commit-${crypto.randomUUID()}`,
      },
      body: form,
    });

    const res = await v1ConvertPost(req);
    expect(extendLock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(499);
    const problem = (await res.json()) as { type: string };
    expect(problem.type).toBe(CLIENT_CLOSED_PROBLEM_TYPE);
    expect(commitSpy).not.toHaveBeenCalled();
    expect((await redisKeyStore.getQuotaUsage(userId)).remaining).toBe(quotaBefore.remaining);
    expect(savedKey).toBeTruthy();
    expect(await storageProvider.stat(savedKey)).toBeNull();
    // Orphaned userFile history record must also be deleted so no dangling downloadUrl remains.
    expect(await redisKeyStore.listUserFiles(userId)).toHaveLength(0);
  });

  it('POST /api/v1/convert (Prefer: respond-async) aborts with 499, erases uploaded input, and skips handOffConversionJob when lockLostSignal fires', async () => {
    vi.useFakeTimers();
    const { store, extendLock } = createLockLossStore();
    setIdempotencyStore(store);

    const quotaBefore = await redisKeyStore.getQuotaUsage(userId);
    const handOffSpy = vi.spyOn(enqueueMod, 'handOffConversionJob');
    let uploadedKey = '';

    const origPipe = streamerMod.pipeStreamToStorageMultipart;
    vi.spyOn(streamerMod, 'pipeStreamToStorageMultipart').mockImplementationOnce(async (stream, options) => {
      const result = await origPipe(stream, options);
      uploadedKey = result.storageKey;
      // Lock is lost right after streaming upload completes, before handOffConversionJob.
      await vi.advanceTimersByTimeAsync(21_000);
      return result;
    });

    const form = new FormData();
    form.append('file', new File([CSV_PAYLOAD], 'async-scores.csv', { type: 'text/csv' }));
    form.append('targetFormat', 'json');
    const req = new NextRequest(`${BASE_URL}/api/v1/convert`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeySecret}`,
        Prefer: 'respond-async',
        'Idempotency-Key': `fence-v1-async-${crypto.randomUUID()}`,
      },
      body: form,
    });

    const res = await v1ConvertPost(req);
    expect(extendLock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(499);
    const problem = (await res.json()) as { type: string };
    expect(problem.type).toBe(CLIENT_CLOSED_PROBLEM_TYPE);
    expect(handOffSpy).not.toHaveBeenCalled();
    expect((await redisKeyStore.getQuotaUsage(userId)).remaining).toBe(quotaBefore.remaining);
    expect(uploadedKey).toBeTruthy();
    expect(await storageProvider.stat(uploadedKey)).toBeNull();
  });

  it('POST /api/convert/batch aborts with 499 and skips buildBatchZipArchive and unit.commit when lockLostSignal fires right after runUnderDeadline', async () => {
    vi.useFakeTimers();
    const { store, extendLock } = createLockLossStore();
    setIdempotencyStore(store);

    const quotaBefore = await redisKeyStore.getQuotaUsage(userId);
    const commitSpy = vi.spyOn(redisKeyStore, 'commitQuota');
    const settleSpy = vi.spyOn(redisKeyStore, 'settleQuota');
    const buildZipSpy = vi.spyOn(batchZipMod, 'buildBatchZipArchive');

    const origRunUnderDeadline = syncDeadlineMod.runUnderDeadline;
    vi.spyOn(syncDeadlineMod, 'runUnderDeadline').mockImplementationOnce(async (request, timeoutMs, run) => {
      const result = await origRunUnderDeadline(request, timeoutMs, run);
      await vi.advanceTimersByTimeAsync(21_000);
      return result;
    });

    const form = new FormData();
    form.append('files', new File([CSV_PAYLOAD], 'a.csv', { type: 'text/csv' }));
    form.append('targetFormats', JSON.stringify({ default: 'json' }));
    const req = new NextRequest(`${BASE_URL}/api/convert/batch`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeySecret}`,
        'Idempotency-Key': `fence-batch-pre-zip-${crypto.randomUUID()}`,
      },
      body: form,
    });

    const res = await batchConvertPost(req);
    expect(extendLock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(499);
    const problem = (await res.json()) as { type: string };
    expect(problem.type).toBe(CLIENT_CLOSED_PROBLEM_TYPE);
    expect(buildZipSpy).not.toHaveBeenCalled();
    expect(commitSpy).not.toHaveBeenCalled();
    expect(settleSpy).not.toHaveBeenCalled();
    expect((await redisKeyStore.getQuotaUsage(userId)).remaining).toBe(quotaBefore.remaining);
  });

  it('POST /api/convert/batch aborts with 499 and skips unit.commit when lockLostSignal fires during archive build', async () => {
    vi.useFakeTimers();
    const { store, extendLock } = createLockLossStore();
    setIdempotencyStore(store);

    const quotaBefore = await redisKeyStore.getQuotaUsage(userId);
    const commitSpy = vi.spyOn(redisKeyStore, 'commitQuota');
    const settleSpy = vi.spyOn(redisKeyStore, 'settleQuota');

    const origBuildZip = batchZipMod.buildBatchZipArchive;
    vi.spyOn(batchZipMod, 'buildBatchZipArchive').mockImplementationOnce(async (...args) => {
      const built = await origBuildZip(...args);
      // Lock is lost while zipping batch output, right before unit.commit / unit.settle.
      await vi.advanceTimersByTimeAsync(21_000);
      return built;
    });

    const form = new FormData();
    form.append('files', new File([CSV_PAYLOAD], 'a.csv', { type: 'text/csv' }));
    form.append('files', new File(['x,y\n1,2\n'], 'b.csv', { type: 'text/csv' }));
    form.append('targetFormats', JSON.stringify({ default: 'json' }));
    const req = new NextRequest(`${BASE_URL}/api/convert/batch`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKeySecret}`,
        'Idempotency-Key': `fence-batch-${crypto.randomUUID()}`,
      },
      body: form,
    });

    const res = await batchConvertPost(req);
    expect(extendLock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(499);
    const problem = (await res.json()) as { type: string };
    expect(problem.type).toBe(CLIENT_CLOSED_PROBLEM_TYPE);
    expect(commitSpy).not.toHaveBeenCalled();
    expect(settleSpy).not.toHaveBeenCalled();
    expect((await redisKeyStore.getQuotaUsage(userId)).remaining).toBe(quotaBefore.remaining);
  });
});
