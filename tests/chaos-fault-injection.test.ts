import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Redis from 'ioredis';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/conversions/dispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/conversions/dispatch')>();
  return { ...actual, dispatchConversion: vi.fn(actual.dispatchConversion) };
});

import { POST as convertRoute } from '../src/app/api/convert/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { anonymousUserId } from '../src/lib/auth/anonymous-identity';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { syncSlotsInUse } from '../src/lib/queue/concurrency-limit';
import { JobCancelledError, type Job } from '../src/lib/queue/bullmq-engine';
import { processNodeJob, type ConversionEnginePort } from '../src/lib/queue/node-processor';
import type { IStorageBackend, StoredObject } from '../src/lib/storage/types';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';

const CLIENT_IP = '198.51.100.77';

function csvConvertRequest(signal?: AbortSignal): NextRequest {
  const form = new FormData();
  form.append('file', new File(['a,b\n1,2\n'], 'chaos.csv', { type: 'text/csv' }));
  form.append('targetFormat', 'json');
  return new NextRequest('http://127.0.0.1/api/convert', {
    method: 'POST',
    headers: { 'x-forwarded-for': CLIENT_IP },
    body: form,
    signal,
  });
}

function makeFakeJob(
  id: string,
  data: ConversionJobData,
  signal?: AbortSignal
): Job<ConversionJobData, ConversionJobResult> {
  return {
    id,
    name: 'convert',
    data,
    opts: {},
    attemptsMade: 0,
    timestamp: Date.now(),
    signal,
    log: vi.fn(async () => undefined),
    updateProgress: vi.fn(async () => undefined),
  } as unknown as Job<ConversionJobData, ConversionJobResult>;
}

/** Builds a Redis stub whose commands reject with `err`, exercising real RedisKeyStore catch/fail-closed paths. */
function makeFaultingRedis(err: Error): Redis {
  const reject = vi.fn(async () => {
    throw err;
  });
  return {
    eval: reject,
    evalsha: reject,
    get: reject,
    mget: reject,
    set: reject,
    del: reject,
    hget: reject,
    hgetall: reject,
    hset: reject,
    pexpire: reject,
    expire: reject,
    incrby: reject,
    script: reject,
    pipeline: () => ({ exec: reject }),
    multi: () => ({ exec: reject }),
  } as unknown as Redis;
}

describe('Chaos & mid-flight fault injection across storage, Redis quota, and worker abort boundaries', () => {
  let savedRedis: ReturnType<typeof redisKeyStore.getRedisClient>;

  beforeEach(() => {
    savedRedis = redisKeyStore.getRedisClient();
    redisKeyStore.setRedisClient(null);
    redisKeyStore.resetStore();
    vi.stubEnv('PRICING_ENABLED', 'true');
    vi.stubEnv('TRUSTED_PROXIES', '127.0.0.1/32');
    vi.mocked(dispatchConversion).mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    redisKeyStore.setRedisClient(savedRedis);
  });

  it('fails closed with 503 when Redis hits ECONNRESET during quota reservation and dispatches zero work', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const connErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    redisKeyStore.setRedisClient(makeFaultingRedis(connErr));

    const res = await convertRoute(csvConvertRequest());
    expect(res.status).toBe(503);
    expect(dispatchConversion).not.toHaveBeenCalled();
    expect(syncSlotsInUse()).toBe(0);
  });

  it('releases concurrency slots and rolls back quota when client aborts mid-conversion', async () => {
    const ac = new AbortController();
    const rollbackSpy = vi.spyOn(redisKeyStore, 'rollbackQuota');
    const commitSpy = vi.spyOn(redisKeyStore, 'commitQuota');

    vi.mocked(dispatchConversion).mockImplementationOnce(
      (_input, _src, _tgt, opts) =>
        new Promise((_resolve, reject) => {
          const signal = (opts as { signal?: AbortSignal })?.signal;
          const onAbort = () => reject(signal?.reason ?? new Error('aborted'));
          if (signal?.aborted) {
            onAbort();
          } else {
            signal?.addEventListener('abort', onAbort, { once: true });
          }
          queueMicrotask(() => ac.abort(new Error('client disconnected')));
        })
    );

    const res = await convertRoute(csvConvertRequest(ac.signal));
    expect(res.status).toBe(499);
    expect(rollbackSpy).toHaveBeenCalledTimes(1);
    expect(commitSpy).not.toHaveBeenCalled();
    expect(syncSlotsInUse()).toBe(0);
    const usage = await redisKeyStore.getQuotaUsage(anonymousUserId(CLIENT_IP));
    expect(usage.usedToday).toBe(0);
  });

  it('handles mid-flight Redis READONLY outage during rollback after conversion failure without leaking sync slots', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const readOnlyErr = new Error('READONLY You can not write against a read only replica');

    vi.mocked(dispatchConversion).mockImplementationOnce(async () => {
      // Simulate Redis flipping read-only after quota was already reserved and while conversion fails.
      redisKeyStore.setRedisClient(makeFaultingRedis(readOnlyErr));
      throw new Error('synthetic engine failure');
    });

    const res = await convertRoute(csvConvertRequest());
    expect(res.status).toBe(500);
    expect(syncSlotsInUse()).toBe(0);
  });

  it('cleans up temporary engine output files when storage saveObjectFromFile throws ENOSPC mid-job', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-chaos-enospc-'));
    const outFile = path.join(scratch, 'result.json');
    fs.writeFileSync(outFile, '{"ok":true}', 'utf8');

    const enospc = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    const fakeStorage = {
      providerName: 'chaos-local',
      kind: 'local',
      getObject: vi.fn(async (): Promise<StoredObject> => ({
        key: 'uploads/chaos.csv',
        filename: 'chaos.csv',
        buffer: Buffer.from('a,b\n1,2\n', 'utf8'),
        size: 8,
        mimeType: 'text/csv',
        etag: 'etag-in',
        uploadedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      })),
      saveObject: vi.fn(async () => {
        throw enospc;
      }),
      saveObjectFromFile: vi.fn(async () => {
        throw enospc;
      }),
      deleteObject: vi.fn(async () => true),
      stat: vi.fn(async () => ({ size: 8, etag: 'etag-in', mimeType: 'text/csv', filename: 'chaos.csv' })),
    } as unknown as IStorageBackend;

    const fakeEngine: ConversionEnginePort = {
      name: 'chaos-engine',
      convert: vi.fn(async () => ({
        buffer: Buffer.alloc(0),
        filePath: outFile,
        size: 11,
        mimeType: 'application/json',
        filename: 'chaos.json',
        engineUsed: 'chaos-engine',
        executionTimeMs: 1,
      })),
    };

    try {
      await expect(
        processNodeJob(
          makeFakeJob('chaos-enospc-1', {
            jobId: 'chaos-enospc-1',
            userId: 'chaos-user',
            sourceFormat: 'csv',
            targetFormat: 'json',
            originalFilename: 'chaos.csv',
            fileSize: 8,
            storageKey: 'uploads/chaos.csv',
            options: {},
          }),
          fakeEngine,
          fakeStorage
        )
      ).rejects.toThrow(/ENOSPC/);
      // Temporary engine file must not leak on disk when persistence fails.
      expect(fs.existsSync(outFile)).toBe(false);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('aborts and deletes temporary output and stored result when worker AbortSignal fires during storage write', async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-chaos-abort-'));
    const outFile = path.join(scratch, 'aborted.json');
    fs.writeFileSync(outFile, '{"aborted":true}', 'utf8');

    const ac = new AbortController();
    const deletedKeys: string[] = [];
    const fakeStorage = {
      providerName: 'chaos-local',
      kind: 'local',
      getObject: vi.fn(async (): Promise<StoredObject> => ({
        key: 'uploads/abort.csv',
        filename: 'abort.csv',
        buffer: Buffer.from('a,b\n1,2\n', 'utf8'),
        size: 8,
        mimeType: 'text/csv',
        etag: 'etag-in',
        uploadedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      })),
      saveObjectFromFile: vi.fn(async (key: string): Promise<StoredObject> => {
        // Simulate cancellation racing with the storage write commit.
        ac.abort(new JobCancelledError('chaos-abort-1'));
        return {
          key,
          filename: 'aborted.json',
          buffer: Buffer.alloc(0),
          size: 16,
          mimeType: 'application/json',
          etag: 'etag-v1',
          uploadedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        };
      }),
      deleteObjectIfUnchanged: vi.fn(async (key: string) => {
        deletedKeys.push(key);
        return true;
      }),
      deleteObject: vi.fn(async (key: string) => {
        deletedKeys.push(key);
        return true;
      }),
      stat: vi.fn(async () => ({ size: 8, etag: 'etag-in', mimeType: 'text/csv', filename: 'abort.csv' })),
    } as unknown as IStorageBackend;

    const fakeEngine: ConversionEnginePort = {
      name: 'chaos-engine',
      convert: vi.fn(async () => ({
        buffer: Buffer.alloc(0),
        filePath: outFile,
        size: 16,
        mimeType: 'application/json',
        filename: 'aborted.json',
        engineUsed: 'chaos-engine',
        executionTimeMs: 1,
      })),
    };

    try {
      await expect(
        processNodeJob(
          makeFakeJob(
            'chaos-abort-1',
            {
              jobId: 'chaos-abort-1',
              userId: 'chaos-user',
              sourceFormat: 'csv',
              targetFormat: 'json',
              originalFilename: 'abort.csv',
              fileSize: 8,
              storageKey: 'uploads/abort.csv',
              options: {},
            },
            ac.signal
          ),
          fakeEngine,
          fakeStorage
        )
      ).rejects.toBeInstanceOf(JobCancelledError);
      expect(fs.existsSync(outFile)).toBe(false);
      expect(deletedKeys).toHaveLength(1);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
