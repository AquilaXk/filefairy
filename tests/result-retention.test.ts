import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Redis from 'ioredis';
import { readyGatedRedis } from '../src/lib/redis/when-ready';
import { Readable } from 'node:stream';
import { NextRequest } from 'next/server';
import { GET as downloadRoute } from '../src/app/api/storage/file/[...key]/route';
import { GET as filesRoute } from '../src/app/api/account/files/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { GET as jobRoute } from '../src/app/api/v1/jobs/[id]/route';
import { storageProvider } from '../src/lib/storage';
import {
  FileRetentionLedger,
  RedisRetentionLedger,
  getRetentionLedger,
  setRetentionLedger,
  type RetentionLedger,
} from '../src/lib/storage/retention-ledger';
import { restoreIsolatedRetentionLedger } from './helpers/isolated-retention-ledger';
import {
  bindRetentionStorage,
  deleteResult,
  holdResultForJob,
  releaseResultHold,
  recordServed,
  registerResult,
  resultAvailability,
  saveRetainedResult,
  startRetentionSweep,
  STORAGE_CALL_TIMEOUT_MS,
  stopRetentionSweep,
  sweepRetention,
} from '../src/lib/storage/retention-service';
import { mayUseStorageKeyAsJobInput } from '../src/lib/api-keys/owner-access';
import { defineCompletionRecordContract, keepReceipt } from './helpers/completion-record-contract';
import { isCapacityCandidate } from '../src/lib/storage/result-capacity';
import { globalSharedObjects, SharedObjectStore } from '../src/lib/storage/shared-store';
import {
  GONE_RECORD_MS,
  JOB_INPUT_HOLD_MAX_MS,
  addInterval,
  coversWholeObject,
  holdRecord,
  newAccountUploadRecord,
  newRecord,
  newUploadRecord,
  recordServedRange,
  resolveRetentionPolicy,
  MAX_RECEIVED_RANGES,
} from '../src/lib/storage/result-retention';
import { conversionQueue, processConversionJob } from '../src/lib/queue/conversion-queue';
import { Queue } from '../src/lib/queue/bullmq-engine';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';
import { userStore } from '../src/lib/auth/user-store';
import { createSessionToken } from '../src/lib/auth/session';
import type { User } from '../src/lib/auth/types';

const BASE_URL = 'http://localhost:3000';
const SECOND_MS = 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const POLICY = resolveRetentionPolicy({});
const MIME_TYPE = 'application/octet-stream';
// Ten ASCII digits: every byte value equals its offset, so a range reads as a literal.
const TEN_BYTES = Buffer.from('0123456789', 'ascii');
// Several chunks of 64 KiB, so a download can stop between chunks.
const LARGE_BYTES = crypto.randomBytes(512 * 1024);
const SLOW_CHUNK_BYTES = 64 * 1024;
const SLOW_CHUNK_DELAY_MS = 50;

/** `bytes` in chunks that arrive one by one, like a body streamed from an object store. */
function slowSource(bytes: Buffer): Readable {
  async function* chunks() {
    for (let offset = 0; offset < bytes.length; offset += SLOW_CHUNK_BYTES) {
      await new Promise((resolve) => setTimeout(resolve, SLOW_CHUNK_DELAY_MS));
      yield bytes.subarray(offset, offset + SLOW_CHUNK_BYTES);
    }
  }
  return Readable.from(chunks());
}

/** A ledger whose store cannot be reached: Redis down, or the ledger directory unreadable. */
function unreachableLedger(): RetentionLedger {
  const unreachable = async (): Promise<never> => {
    throw new Error('retention ledger unreachable');
  };
  return { get: unreachable, update: unreachable, forget: unreachable, collectDue: unreachable, liveRecords: unreachable };
}

describe('the retention policy', () => {
  it('keeps an unfetched result for an hour and a delivered one for ten minutes', () => {
    expect(POLICY).toEqual({ undeliveredTtlMs: ONE_HOUR_MS, deliveredGraceMs: 10 * 60 * SECOND_MS });
  });

  it('reads both times from the environment in seconds', () => {
    expect(resolveRetentionPolicy({ RESULT_UNDELIVERED_TTL_SECONDS: '900', RESULT_DELIVERED_GRACE_SECONDS: '30' })).toEqual({
      undeliveredTtlMs: 900 * SECOND_MS,
      deliveredGraceMs: 30 * SECOND_MS,
    });
  });

  it('treats a blank value as unset', () => {
    expect(resolveRetentionPolicy({ RESULT_UNDELIVERED_TTL_SECONDS: ' ', RESULT_DELIVERED_GRACE_SECONDS: '' })).toEqual(POLICY);
  });

  it.each([
    ['RESULT_UNDELIVERED_TTL_SECONDS', 'soon'],
    ['RESULT_UNDELIVERED_TTL_SECONDS', '59'],
    ['RESULT_UNDELIVERED_TTL_SECONDS', '86401'],
    ['RESULT_DELIVERED_GRACE_SECONDS', '0'],
    ['RESULT_DELIVERED_GRACE_SECONDS', '3601'],
    ['RESULT_DELIVERED_GRACE_SECONDS', '-5'],
  ])('refuses %s=%s instead of falling back to the default', (name, value) => {
    expect(() => resolveRetentionPolicy({ [name]: value })).toThrow(new RegExp(`^${name} `));
  });
});

describe('byte ranges that were sent', () => {
  it('joins ranges that overlap or touch, in any order of arrival', () => {
    const tail = addInterval([], 5, 9)!;
    expect(addInterval(tail, 0, 4)).toEqual([[0, 9]]);
    expect(addInterval(tail, 0, 2)).toEqual([
      [0, 2],
      [5, 9],
    ]);
    expect(addInterval(addInterval(tail, 0, 2)!, 3, 4)).toEqual([[0, 9]]);
  });

  it('recognises a whole object only from one range that starts at zero and reaches the last byte', () => {
    expect(coversWholeObject([[0, 9]], 10)).toBe(true);
    expect(coversWholeObject([[0, 8]], 10)).toBe(false);
    expect(coversWholeObject([[1, 9]], 10)).toBe(false);
    expect(coversWholeObject([], 0)).toBe(true);
  });

  it('stops remembering after too many separate pieces, so such a file is never counted as delivered', () => {
    let pieces = [] as ReturnType<typeof addInterval>;
    for (let i = 0; i < MAX_RECEIVED_RANGES; i++) pieces = addInterval(pieces!, i * 10, i * 10 + 4);
    expect(pieces).toHaveLength(MAX_RECEIVED_RANGES);
    expect(addInterval(pieces!, MAX_RECEIVED_RANGES * 10, MAX_RECEIVED_RANGES * 10 + 4)).toBeUndefined();
  });
});

describe('the record of one result', () => {
  const NOW = 1_000_000;

  it('is deleted after the undelivered time when nothing was sent', () => {
    expect(newRecord('results/j/a.pdf', NOW, POLICY).deleteAt).toBe(NOW + ONE_HOUR_MS);
  });

  it('is delivered when two ranges together cover the file, and then goes after the grace period', () => {
    const fresh = newRecord('results/j/a.pdf', NOW, POLICY);
    const head = recordServedRange(fresh, { first: 0, last: 4, size: 10 }, NOW + 1, POLICY);
    expect(head.deliveredAt).toBeUndefined();
    expect(head.deleteAt).toBe(NOW + ONE_HOUR_MS);
    const done = recordServedRange(head, { first: 5, last: 9, size: 10 }, NOW + 2, POLICY);
    expect(done.deliveredAt).toBe(NOW + 2);
    expect(done.deleteAt).toBe(NOW + 2 + POLICY.deliveredGraceMs);
  });

  it('does not move the deletion time again on a later delivery', () => {
    const fresh = newRecord('results/j/a.pdf', NOW, POLICY);
    const first = recordServedRange(fresh, { first: 0, last: 9, size: 10 }, NOW + 1, POLICY);
    const second = recordServedRange(first, { first: 0, last: 9, size: 10 }, NOW + 5 * SECOND_MS, POLICY);
    expect(second.deleteAt).toBe(first.deleteAt);
  });

  it('never holds an upload for more than a day after it was first read, however late another job reads it', () => {
    const first = holdRecord(newUploadRecord('uploads/a.csv', NOW), 'job-a', NOW);
    const second = holdRecord(first as NonNullable<typeof first>, 'job-b', NOW + JOB_INPUT_HOLD_MAX_MS - SECOND_MS);
    expect(second?.holds).toEqual({ 'job-a': NOW + JOB_INPUT_HOLD_MAX_MS, 'job-b': NOW + JOB_INPUT_HOLD_MAX_MS });
  });

  it('holds a result for a day from the moment a job takes it', () => {
    const held = holdRecord(newRecord('results/j/a.pdf', NOW, POLICY), 'job-a', NOW + 30 * SECOND_MS);
    expect(held?.holds).toEqual({ 'job-a': NOW + 30 * SECOND_MS + JOB_INPUT_HOLD_MAX_MS });
  });

  it('treats an account upload as an upload by the kind it was created with, though its key looks like a result', () => {
    const accountUpload = newAccountUploadRecord('conversions/u1/a.csv', NOW);
    expect(holdRecord(accountUpload, 'job-a', NOW + SECOND_MS)?.holds).toEqual({ 'job-a': NOW + JOB_INPUT_HOLD_MAX_MS });
    expect(isCapacityCandidate({ ...accountUpload, deliveredAt: NOW }, NOW + ONE_HOUR_MS, POLICY)).toBe(false);
    expect(isCapacityCandidate({ ...newRecord('conversions/u1/b.pdf', NOW, POLICY), deliveredAt: NOW }, NOW + ONE_HOUR_MS, POLICY)).toBe(true);
  });

  it('reads a record written before records had a kind by its key', () => {
    const written = (key: string) => ({ key, createdAt: NOW, deleteAt: NOW + ONE_HOUR_MS, received: [] });
    expect(holdRecord(written('uploads/a.csv'), 'job-a', NOW + SECOND_MS)?.holds).toEqual({ 'job-a': NOW + JOB_INPUT_HOLD_MAX_MS });
    expect(holdRecord(written('results/j/a.pdf'), 'job-a', NOW + SECOND_MS)?.holds).toEqual({ 'job-a': NOW + SECOND_MS + JOB_INPUT_HOLD_MAX_MS });
    expect(isCapacityCandidate({ ...written('results/j/a.pdf'), deliveredAt: NOW }, NOW + ONE_HOUR_MS, POLICY)).toBe(true);
  });

  it('reads an account upload marked the way an earlier build wrote it, though its key looks like a result', () => {
    const marked = { ...newRecord('conversions/u1/a.csv', NOW, POLICY), kind: undefined, accountUpload: true };
    expect(holdRecord(marked, 'job-a', NOW + SECOND_MS)?.holds).toEqual({ 'job-a': NOW + JOB_INPUT_HOLD_MAX_MS });
    expect(isCapacityCandidate({ ...marked, deliveredAt: NOW }, NOW + ONE_HOUR_MS, POLICY)).toBe(false);
  });

  it('never keeps a result longer than the undelivered time because of the grace period', () => {
    const nearlyDue = { ...newRecord('results/j/a.pdf', NOW, POLICY), deleteAt: NOW + 5 * SECOND_MS };
    expect(recordServedRange(nearlyDue, { first: 0, last: 9, size: 10 }, NOW + 1, POLICY).deleteAt).toBe(NOW + 5 * SECOND_MS);
  });
});

describe('delete on delivery through the download route and the sweep', () => {
  let ledgerDir: string;
  const storedKeys: string[] = [];

  beforeEach(() => {
    ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-retention-'));
    setRetentionLedger(new FileRetentionLedger(ledgerDir));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreIsolatedRetentionLedger();
    fs.rmSync(ledgerDir, { recursive: true, force: true });
    for (const key of storedKeys.splice(0)) storageProvider.deleteObject(key);
  });

  async function createUser(label: string): Promise<User> {
    const email = `${label}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}@retention.test`;
    return userStore.sanitizeUser(await userStore.createUser({ email, name: label, tier: 'paid' }));
  }

  function asUser(user: User): Record<string, string> {
    return { Cookie: `easyconvert_session=${createSessionToken(user)}` };
  }

  async function storeResult(user: User, body: Buffer = TEN_BYTES): Promise<string> {
    const key = `conversions/${user.id}/${Date.now()}_${crypto.randomBytes(4).toString('hex')}_result.bin`;
    await storageProvider.saveObject(key, body, MIME_TYPE, 'result.bin', POLICY.undeliveredTtlMs);
    await registerResult(key);
    storedKeys.push(key);
    return key;
  }

  function download(key: string, headers: Record<string, string>): Promise<Response> {
    const encodedKey = encodeURIComponent(key);
    const req = new NextRequest(`${BASE_URL}/api/storage/file/${encodedKey}`, { headers });
    return downloadRoute(req, { params: Promise.resolve({ key: [encodedKey] }) });
  }

  async function bodyBytes(res: Response): Promise<Buffer> {
    return Buffer.from(await res.arrayBuffer());
  }

  const ledger = () => new FileRetentionLedger(ledgerDir);

  it('serves a second click inside the grace period and answers 410 after it, also before the sweep ran', async () => {
    const user = await createUser('second-click');
    const key = await storeResult(user);
    const headers = asUser(user);

    const first = await download(key, headers);
    expect(first.status).toBe(200);
    expect(await bodyBytes(first)).toEqual(TEN_BYTES);
    expect((await ledger().get(key))?.deliveredAt).toBeTypeOf('number');

    const second = await download(key, headers);
    expect(second.status).toBe(200);
    expect(await bodyBytes(second)).toEqual(TEN_BYTES);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + POLICY.deliveredGraceMs + SECOND_MS);
    const late = await download(key, headers);
    expect(late.status).toBe(410);
    expect(await late.json()).toMatchObject({ success: false });
    expect(storageProvider.getObject(key)).toBeUndefined();
  });

  it('keeps answering 410 to the owner and 404 to anyone else once the sweep deleted the object', async () => {
    const owner = await createUser('swept-owner');
    const stranger = await createUser('swept-stranger');
    const key = await storeResult(owner);
    await bodyBytes(await download(key, asUser(owner)));

    const afterGrace = Date.now() + POLICY.deliveredGraceMs + SECOND_MS;
    expect(await sweepRetention(storageProvider, afterGrace)).toBe(1);
    expect(storageProvider.getObject(key)).toBeUndefined();

    expect((await download(key, asUser(owner))).status).toBe(410);
    expect((await download(key, asUser(stranger))).status).toBe(404);
    expect((await download(key, {})).status).toBe(404);
    expect(await resultAvailability(key, afterGrace)).toMatchObject({ state: 'deleted', reason: 'delivered' });
  });

  it('does not count a download that stopped early as a delivery', async () => {
    const user = await createUser('dropped');
    const key = await storeResult(user, LARGE_BYTES);
    const headers = asUser(user);

    const dropped = await download(key, headers);
    expect(dropped.status).toBe(200);
    const reader = dropped.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    await reader.cancel();

    expect((await ledger().get(key))?.deliveredAt).toBeUndefined();
    expect(await sweepRetention(storageProvider, Date.now() + POLICY.deliveredGraceMs + SECOND_MS)).toBe(0);
    const retry = await download(key, headers);
    expect(retry.status).toBe(200);
    expect(await bodyBytes(retry)).toEqual(LARGE_BYTES);
  });

  it('does not count a download whose client left while the next chunk was still on its way', async () => {
    const user = await createUser('pending-cancel');
    const key = await storeResult(user, LARGE_BYTES);
    vi.spyOn(storageProvider, 'openReadStream').mockImplementation(() => slowSource(LARGE_BYTES) as never);

    const res = await download(key, asUser(user));
    const reader = res.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    const pending = reader.read();
    await new Promise((resolve) => setTimeout(resolve, SLOW_CHUNK_DELAY_MS / 2));
    await reader.cancel(new Error('client went away'));
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 3 * SLOW_CHUNK_DELAY_MS));

    expect((await ledger().get(key))?.deliveredAt).toBeUndefined();
  });

  it('adds what a cancelled download sent to a resumed download of the rest', async () => {
    const user = await createUser('resumed');
    const key = await storeResult(user, LARGE_BYTES);
    const headers = asUser(user);

    const cut = await download(key, headers);
    const reader = cut.body!.getReader();
    let received = 0;
    for (let i = 0; i < 2; i++) received += (await reader.read()).value!.byteLength;
    await reader.cancel();
    expect((await ledger().get(key))?.deliveredAt).toBeUndefined();

    const rest = await download(key, { ...headers, Range: `bytes=${received}-` });
    expect(rest.status).toBe(206);
    expect(Buffer.concat([LARGE_BYTES.subarray(0, received), await bodyBytes(rest)])).toEqual(LARGE_BYTES);
    expect((await ledger().get(key))?.deliveredAt).toBeTypeOf('number');
  });

  it('tells a buffering proxy not to buffer a file, so the end of the body is the end of the delivery', async () => {
    const user = await createUser('proxy');
    const key = await storeResult(user);
    const res = await download(key, asUser(user));
    expect(res.headers.get('X-Accel-Buffering')).toBe('no');
    await bodyBytes(res);
  });

  it('removes a stored result again when its record cannot be written, so no object is left that no sweep finds', async () => {
    const user = await createUser('unregistered');
    const key = `conversions/${user.id}/${Date.now()}_unregistered.bin`;
    storedKeys.push(key);
    setRetentionLedger(unreachableLedger());

    await expect(saveRetainedResult(storageProvider, key, TEN_BYTES, MIME_TYPE, 'r.bin')).rejects.toThrow('unreachable');
    expect(storageProvider.getObject(key)).toBeUndefined();
  });

  it('removes a job result again when the worker cannot write its record', async () => {
    setRetentionLedger(unreachableLedger());
    const upload = `uploads/unregistered-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.csv`;
    await storageProvider.saveObject(upload, Buffer.from('name,score\nAlice,100\n'), 'text/csv', 'scores.csv');
    storedKeys.push(upload);
    const saved: string[] = [];
    const save = storageProvider.saveObject.bind(storageProvider);
    vi.spyOn(storageProvider, 'saveObject').mockImplementation((key, ...rest) => (saved.push(key), save(key, ...rest)));
    const queue = new Queue<ConversionJobData, ConversionJobResult>('retention-unregistered');
    const data = { jobId: '', originalFilename: 'scores.csv', sourceFormat: 'csv', targetFormat: 'json', fileSize: 22, options: {}, storageKey: upload };
    const job = await queue.add('convert', data as ConversionJobData);

    await expect(processConversionJob(job)).rejects.toThrow('unreachable');
    const resultKeys = saved.filter((key) => key.startsWith(`results/${job.id}/`));
    expect(resultKeys).toHaveLength(1);
    expect(storageProvider.getObject(resultKeys[0])).toBeUndefined();
    await queue.close();
  });

  it('serves a result from storage when its record cannot be read, and leaves the retention state out', async () => {
    const user = await createUser('ledger-down');
    const key = await storeResult(user);
    const downloadUrl = `/api/storage/file/${encodeURIComponent(key)}`;
    await redisKeyStore.recordUserFile({ userId: user.id, fileName: 'result.bin', fromFormat: 'csv', toFormat: 'json', size: 10, downloadUrl, storageKey: key });
    setRetentionLedger(unreachableLedger());
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await download(key, asUser(user));
    expect(res.status).toBe(200);
    expect(await bodyBytes(res)).toEqual(TEN_BYTES);
    expect(await resultAvailability(key)).toBeUndefined();
    const files = await filesRoute(new NextRequest(`${BASE_URL}/api/account/files`, { headers: asUser(user) }));
    expect(files.status).toBe(200);
    expect((await files.json()).files.map((file: { downloadUrl: string }) => file.downloadUrl)).toContain(downloadUrl);
  });

  it('serves a file the retention rule does not cover without reading the ledger', async () => {
    const key = `uploads/retention-unread-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.bin`;
    await storageProvider.saveObject(key, TEN_BYTES, MIME_TYPE, 'in.bin', POLICY.undeliveredTtlMs);
    storedKeys.push(key);
    const get = vi.fn(async () => {
      throw new Error('retention ledger unreachable');
    });
    setRetentionLedger({ ...unreachableLedger(), get });

    const res = await download(key, {});
    expect(res.status).toBe(200);
    expect(await bodyBytes(res)).toEqual(TEN_BYTES);
    expect(get).not.toHaveBeenCalled();
  });

  it('answers 410 for a result whose time has passed even when deleting it right then fails', async () => {
    const user = await createUser('lazy-delete-fails');
    const key = await storeResult(user);
    await bodyBytes(await download(key, asUser(user)));
    vi.spyOn(storageProvider, 'deleteObject').mockImplementation(() => {
      throw new Error('storage unreachable');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + POLICY.deliveredGraceMs + SECOND_MS);
    expect((await download(key, asUser(user))).status).toBe(410);
  });

  it('counts ranges that together cover the file as a delivery, and a tail alone as none', async () => {
    const user = await createUser('ranges');
    const headers = asUser(user);
    const tailOnly = await storeResult(user);
    const tail = await download(tailOnly, { ...headers, Range: 'bytes=5-' });
    expect(tail.status).toBe(206);
    expect(await bodyBytes(tail)).toEqual(TEN_BYTES.subarray(5));
    expect((await ledger().get(tailOnly))?.deliveredAt).toBeUndefined();

    const resumed = await storeResult(user);
    const head = await download(resumed, { ...headers, Range: 'bytes=0-4' });
    expect(await bodyBytes(head)).toEqual(TEN_BYTES.subarray(0, 5));
    expect((await ledger().get(resumed))?.deliveredAt).toBeUndefined();
    const rest = await download(resumed, { ...headers, Range: 'bytes=5-' });
    expect(await bodyBytes(rest)).toEqual(TEN_BYTES.subarray(5));
    expect((await ledger().get(resumed))?.deliveredAt).toBeTypeOf('number');
  });

  it('deletes a result nobody downloaded after the undelivered time and answers 410 to its owner', async () => {
    const owner = await createUser('unfetched-owner');
    const stranger = await createUser('unfetched-stranger');
    const key = await storeResult(owner);

    expect(await sweepRetention(storageProvider, Date.now() + POLICY.undeliveredTtlMs - SECOND_MS)).toBe(0);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + POLICY.undeliveredTtlMs + SECOND_MS);

    expect((await download(key, asUser(owner))).status).toBe(410);
    expect((await download(key, asUser(stranger))).status).toBe(404);
    expect(await resultAvailability(key)).toMatchObject({ state: 'deleted', reason: 'expired' });
  });

  it('cleans a result whose time passed while the server was down at the next sweep', async () => {
    const user = await createUser('restart');
    const key = await storeResult(user);
    const past = Date.now() - SECOND_MS;
    await ledger().update(key, (current) => current && { ...current, deliveredAt: past - SECOND_MS, deleteAt: past });

    setRetentionLedger(new FileRetentionLedger(ledgerDir));
    expect(await sweepRetention(storageProvider)).toBe(1);
    expect(storageProvider.getObject(key)).toBeUndefined();
  });

  it('leaves an upload alone: it has no owner and is deleted with its job', async () => {
    const key = `uploads/retention-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.bin`;
    await storageProvider.saveObject(key, TEN_BYTES, MIME_TYPE, 'in.bin', POLICY.undeliveredTtlMs);
    storedKeys.push(key);
    await registerResult(key);
    expect(await ledger().get(key)).toBeUndefined();

    expect(await bodyBytes(await download(key, {}))).toEqual(TEN_BYTES);
    expect(await ledger().get(key)).toBeUndefined();
  });

  it('tells in the job record that the file is gone', async () => {
    const user = await createUser('job-record');
    const resultKey = await storeResult(user);
    const job = {
      id: `retention-job-${crypto.randomBytes(4).toString('hex')}`,
      state: 'completed',
      data: { userId: user.id, sourceFormat: 'csv', targetFormat: 'json' },
      returnvalue: { jobId: 'x', status: 'completed', resultKey, downloadUrl: '', filename: 'result.bin', mimeType: MIME_TYPE, size: 10, durationMs: 1 },
      timestamp: Date.now(),
    };
    vi.spyOn(conversionQueue, 'getJob').mockResolvedValue(job as never);
    const read = async () => {
      const req = new NextRequest(`${BASE_URL}/api/v1/jobs/${job.id}`, { headers: asUser(user) });
      return (await jobRoute(req, { params: Promise.resolve({ id: job.id }) })).json();
    };

    expect((await read()).retention).toMatchObject({ state: 'available' });
    await bodyBytes(await download(resultKey, asUser(user)));
    expect((await read()).retention).toMatchObject({ state: 'available', deliveredAt: expect.any(Number) });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + POLICY.deliveredGraceMs + SECOND_MS);
    expect((await read()).retention).toMatchObject({ state: 'deleted', reason: 'delivered' });
  });

  it('lists a file of the account until the retention rule deletes it, counting down to that time', async () => {
    const user = await createUser('account-files');
    const key = await storeResult(user);
    const downloadUrl = `/api/storage/file/${encodeURIComponent(key)}`;
    await redisKeyStore.recordUserFile({ userId: user.id, fileName: 'result.bin', fromFormat: 'csv', toFormat: 'json', size: 10, downloadUrl, storageKey: key });
    const list = async () => {
      const res = await filesRoute(new NextRequest(`${BASE_URL}/api/account/files`, { headers: asUser(user) }));
      return (await res.json()).files as Array<{ downloadUrl: string; remainingSeconds: number }>;
    };

    expect((await list())[0].remainingSeconds).toBeGreaterThan(POLICY.deliveredGraceMs / SECOND_MS);
    await bodyBytes(await download(key, asUser(user)));
    const afterDelivery = (await list())[0];
    expect(afterDelivery.downloadUrl).toBe(downloadUrl);
    expect(afterDelivery.remainingSeconds).toBeLessThanOrEqual(POLICY.deliveredGraceMs / SECOND_MS);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + POLICY.deliveredGraceMs + SECOND_MS);
    expect(await list()).toEqual([]);
  });
});

describe('the file ledger shared by the web server and the workers', () => {
  let ledgerDir: string;
  const deleted: string[] = [];
  const storage = { deleteObject: async (key: string) => (deleted.push(key), true) };

  beforeEach(() => {
    ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-ledger-'));
    setRetentionLedger(new FileRetentionLedger(ledgerDir));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    deleted.length = 0;
    restoreIsolatedRetentionLedger();
    fs.rmSync(ledgerDir, { recursive: true, force: true });
  });

  const newKey = () => `conversions/ledger-user/${Date.now()}_${crypto.randomBytes(4).toString('hex')}.bin`;

  it('keeps every range when two processes record pieces of one file at the same moment', async () => {
    const key = newKey();
    await registerResult(key);
    const processes = [new FileRetentionLedger(ledgerDir), new FileRetentionLedger(ledgerDir)];
    const now = Date.now();
    await Promise.all(
      Array.from({ length: 10 }, (_, offset) =>
        processes[offset % 2].update(key, (current) => current && recordServedRange(current, { first: offset, last: offset, size: 10 }, now, POLICY))
      )
    );
    expect((await processes[0].get(key))?.received).toEqual([[0, 9]]);
    expect((await processes[1].get(key))?.deliveredAt).toBe(now);
  });

  it('moves a result whose deletion failed behind the others instead of retrying it first on every sweep', async () => {
    const poison = newKey();
    const fresh = newKey();
    await registerResult(poison);
    await registerResult(fresh);
    const failing = {
      deleteObject: async (key: string) => {
        if (key === poison) throw new Error('object store refused');
        return storage.deleteObject(key);
      },
    };
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const due = Date.now() + POLICY.undeliveredTtlMs + SECOND_MS;

    expect(await sweepRetention(failing, due)).toBe(1);
    expect(deleted).toEqual([fresh]);
    expect(await sweepRetention(failing, due + SECOND_MS)).toBe(0);
    expect(deleted).toEqual([fresh]);
    expect(await resultAvailability(poison, due)).toMatchObject({ state: 'deleted' });
  });

  it('reopens the record again when the first attempts to reopen it fail after a failed delete, so no object is left that no sweep finds', async () => {
    const key = newKey();
    await registerResult(key);
    const ledger = new FileRetentionLedger(ledgerDir);
    setRetentionLedger(ledger);
    const realUpdate = ledger.update.bind(ledger);
    let calls = 0;
    vi.spyOn(ledger, 'update').mockImplementation((target, change) => {
      calls++;
      return calls === 2 || calls === 3 ? Promise.reject(new Error('ledger busy')) : realUpdate(target, change);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const refusing = { deleteObject: async () => Promise.reject(new Error('object store refused')) };
    const due = Date.now() + POLICY.undeliveredTtlMs + SECOND_MS;

    await expect(deleteResult(refusing, key, due)).rejects.toThrow('object store refused');

    expect(calls).toBe(4);
    const record = await new FileRetentionLedger(ledgerDir).get(key);
    expect(record?.goneAt).toBeUndefined();
    expect(record?.retryAt).toBeGreaterThan(due);
  });

  it('reports a record it cannot reopen after three attempts, and still rethrows the failed delete', async () => {
    const key = newKey();
    await registerResult(key);
    const ledger = new FileRetentionLedger(ledgerDir);
    setRetentionLedger(ledger);
    const realUpdate = ledger.update.bind(ledger);
    let calls = 0;
    vi.spyOn(ledger, 'update').mockImplementation((target, change) => {
      calls++;
      return calls === 1 ? realUpdate(target, change) : Promise.reject(new Error('ledger down'));
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const refusing = { deleteObject: async () => Promise.reject(new Error('object store refused')) };

    await expect(deleteResult(refusing, key, Date.now() + POLICY.undeliveredTtlMs + SECOND_MS)).rejects.toThrow('object store refused');

    expect(calls).toBe(4);
    expect(warn.mock.calls.some((args) => args.map(String).join(' ').includes(key) && args.map(String).join(' ').includes('ledger down'))).toBe(true);
  });

  it('warns with the key when the object of a delivered result or an upload is already gone, and not when a result simply expired', async () => {
    const delivered = newKey();
    const expired = newKey();
    const upload = `uploads/${Date.now()}_${crypto.randomBytes(4).toString('hex')}_missing.csv`;
    await registerResult(delivered);
    await recordServed(delivered, { first: 0, last: 9, size: 10 });
    await registerResult(expired);
    expect(await holdResultForJob(upload, 'job-missing')).toBe(true);
    await releaseResultHold(upload, 'job-missing');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const absent = { deleteObject: async () => false };
    const warned = () => warn.mock.calls.map((args) => args.map(String).join(' '));

    expect(await sweepRetention(absent, Date.now() + POLICY.undeliveredTtlMs + SECOND_MS)).toBe(3);

    expect(warned().some((line) => line.includes(delivered))).toBe(true);
    expect(warned().some((line) => line.includes(upload))).toBe(true);
    expect(warned().some((line) => line.includes(expired))).toBe(false);
  });

  it('forgets the record of a deleted upload at once, and keeps the gone record of a deleted result for a day', async () => {
    const upload = `uploads/${Date.now()}_${crypto.randomBytes(4).toString('hex')}_forgotten.csv`;
    const result = newKey();
    await registerResult(result);
    expect(await holdResultForJob(upload, 'job-forget')).toBe(true);
    await releaseResultHold(upload, 'job-forget');

    expect(await sweepRetention(storage, Date.now() + POLICY.undeliveredTtlMs + SECOND_MS)).toBe(2);

    expect(await new FileRetentionLedger(ledgerDir).get(upload)).toBeUndefined();
    expect((await new FileRetentionLedger(ledgerDir).get(result))?.goneAt).toBeTypeOf('number');
  });

  it('keeps reporting the deletion time of the result itself while a job holds it, because the end of the job cancels the hold', async () => {
    const key = newKey();
    await registerResult(key);
    const now = Date.now();
    const own = (await new FileRetentionLedger(ledgerDir).get(key))?.deleteAt;
    expect(await holdResultForJob(key, 'job-keeps', now)).toBe(true);

    expect(await resultAvailability(key, now)).toMatchObject({ state: 'available', deleteAt: own });
  });

  it('gives up on a deletion that never finishes, so that the sweep goes on with the other results and tries this one again', async () => {
    const hung = newKey();
    const other = newKey();
    await registerResult(hung);
    await registerResult(other);
    const removed: string[] = [];
    const store = {
      deleteObject: (key: string): Promise<boolean> => (key === hung ? new Promise<boolean>(() => undefined) : Promise.resolve((removed.push(key), true))),
    };
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settled = false;
    const sweep = sweepRetention(store, Date.now() + POLICY.undeliveredTtlMs + SECOND_MS).finally(() => {
      settled = true;
    });
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(STORAGE_CALL_TIMEOUT_MS);
    }
    vi.useRealTimers();

    expect(await sweep).toBe(1);
    expect(removed).toEqual([other]);
    expect((await new FileRetentionLedger(ledgerDir).get(hung))?.goneAt).toBeUndefined();
  });

  it('removes the leftovers of a write that stopped half-way once they are an hour old', async () => {
    await registerResult(newKey());
    const directory = path.join(ledgerDir, '.retention');
    const stale = path.join(directory, 'record.json.0123456789ab.tmp');
    const recent = path.join(directory, 'record.json.ba9876543210.tmp');
    fs.writeFileSync(stale, '{');
    fs.writeFileSync(recent, '{');
    const twoHoursAgo = new Date(Date.now() - 2 * ONE_HOUR_MS);
    fs.utimesSync(stale, twoHoursAgo, twoHoursAgo);

    await sweepRetention(storage);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
  });

  it('does not remove the lock of the next writer after its own lock was broken as stale', async () => {
    const key = newKey();
    await registerResult(key);
    const lockFile = path.join(ledgerDir, '.retention', `${crypto.createHash('sha256').update(key).digest('hex')}.json.lock`);
    const writers = [new FileRetentionLedger(ledgerDir), new FileRetentionLedger(ledgerDir)];
    const realWriteFile = fs.promises.writeFile.bind(fs.promises);
    let signalSecondWriting!: () => void;
    const secondWriting = new Promise<void>((resolve) => {
      signalSecondWriting = resolve;
    });
    let firstDone!: Promise<unknown>;
    let secondDone: Promise<unknown> | undefined;
    let lockKeptForSecond: boolean | undefined;
    let recordWrites = 0;
    vi.spyOn(fs.promises, 'writeFile').mockImplementation((async (file: string, data: string, options: unknown) => {
      if (!String(file).endsWith('.tmp')) return realWriteFile(file, data, options as BufferEncoding);
      recordWrites++;
      if (recordWrites === 1) {
        const longAgo = new Date(Date.now() - 2 * 60 * SECOND_MS);
        fs.utimesSync(lockFile, longAgo, longAgo);
        secondDone = writers[1].update(key, (current) => current && { ...current, size: 2 });
        await secondWriting;
      } else {
        signalSecondWriting();
        await firstDone;
        lockKeptForSecond = fs.existsSync(lockFile);
      }
      return realWriteFile(file, data, options as BufferEncoding);
    }) as unknown as typeof fs.promises.writeFile);

    firstDone = writers[0].update(key, (current) => current && { ...current, size: 1 });
    await firstDone;
    await secondDone;

    expect(lockKeptForSecond).toBe(true);
    expect((await writers[0].get(key))?.size).toBe(2);
  });

  it('lists every live record for an early deletion, not only the first files of the directory', async () => {
    const keys = Array.from({ length: 12 }, () => newKey());
    for (const key of keys) await registerResult(key);
    const live = await new FileRetentionLedger(ledgerDir).liveRecords();
    expect(live.map((record) => record.key).sort()).toEqual([...keys].sort());
  });

  async function storeOwnResult(label: string): Promise<{ owner: User; key: string }> {
    const owner = await userStore.sanitizeUser(
      await userStore.createUser({ email: `${label}_${Date.now()}@retention.test`, name: label, tier: 'paid' })
    );
    const key = `conversions/${owner.id}/${Date.now()}_${label}.bin`;
    await storageProvider.saveObject(key, TEN_BYTES, MIME_TYPE, `${label}.bin`);
    await registerResult(key);
    await recordServed(key, { first: 0, last: 9, size: 10 });
    return { owner, key };
  }

  it('keeps a result that a job reads as its input until that job ends, also past the undelivered time', async () => {
    const { owner, key } = await storeOwnResult('chain');
    expect(await holdResultForJob(key, 'job-1')).toBe(true);
    expect(await holdResultForJob(key, 'job-2')).toBe(true);

    const afterUndelivered = Date.now() + POLICY.undeliveredTtlMs + SECOND_MS;
    expect(await sweepRetention(storageProvider, afterUndelivered)).toBe(0);
    await releaseResultHold(key, 'job-1');
    expect(await sweepRetention(storageProvider, afterUndelivered)).toBe(0);
    expect(await mayUseStorageKeyAsJobInput(key, owner.id)).toBe(true);

    await releaseResultHold(key, 'job-2');
    expect(await sweepRetention(storageProvider, afterUndelivered)).toBe(1);
    expect(storageProvider.getObject(key)).toBeUndefined();
    expect(await holdResultForJob(key, 'job-3')).toBe(false);
    expect(await mayUseStorageKeyAsJobInput(key, owner.id)).toBe(false);
  });

  describe('the lifetime the object was stored with', () => {
    const MINUTE_MS = 60 * SECOND_MS;

    beforeEach(() => bindRetentionStorage(storageProvider));
    afterEach(() => {
      bindRetentionStorage(undefined);
      vi.useRealTimers();
    });

    /** The storage's own removal of what expired, at `at`; a read after it sees what is left. */
    function storageCleansAt(at: number): void {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(at);
      storageProvider.sweepExpiredObjects?.();
    }

    async function storeForOneHour(): Promise<{ key: string; storedAt: number }> {
      const key = newKey();
      const storedAt = Date.now();
      await saveRetainedResult(storageProvider, key, TEN_BYTES, MIME_TYPE, 'held.bin');
      return { key, storedAt };
    }

    it('does not remove the object of a result under a job that holds it past the undelivered time', async () => {
      const { key, storedAt } = await storeForOneHour();
      expect(await holdResultForJob(key, 'job-long', storedAt + 50 * MINUTE_MS)).toBe(true);

      storageCleansAt(storedAt + ONE_HOUR_MS + MINUTE_MS);

      expect(storageProvider.getObject(key)).toBeDefined();
      await releaseResultHold(key, 'job-long');
      expect(await sweepRetention(storageProvider, storedAt + ONE_HOUR_MS + MINUTE_MS)).toBe(1);
      expect(storageProvider.getObject(key)).toBeUndefined();
    });

    it('says so when the lifetime of a held object could not be extended, and leaves no temporary file behind', async () => {
      const { key, storedAt } = await storeForOneHour();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const realWrite = fs.writeFileSync;
      vi.spyOn(fs, 'writeFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        // The record is written through a descriptor of its temporary file.
        if (typeof target === 'number') throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        return (realWrite as (...args: unknown[]) => void)(target, ...rest);
      }) as typeof fs.writeFileSync);
      const storageDir = globalSharedObjects.getStorageDir();

      expect(await holdResultForJob(key, 'job-full', storedAt + 50 * MINUTE_MS)).toBe(true);

      vi.restoreAllMocks();
      expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toMatch(/Could not extend the lifetime of/);
      expect(fs.readdirSync(storageDir).filter((name) => name.includes('.tmp.'))).toEqual([]);
      await releaseResultHold(key, 'job-full');
    });

    it('removes the temporary files an interrupted extension left, once they are stale, and no others', async () => {
      const storageDir = globalSharedObjects.getStorageDir();
      fs.mkdirSync(storageDir, { recursive: true });
      const stale = path.join(storageDir, `${crypto.randomBytes(8).toString('hex')}.meta.json.tmp.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`);
      const fresh = path.join(storageDir, `${crypto.randomBytes(8).toString('hex')}.meta.json.tmp.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`);
      fs.writeFileSync(stale, '{}');
      fs.writeFileSync(fresh, '{}');
      const old = new Date(Date.now() - 61 * MINUTE_MS);
      fs.utimesSync(stale, old, old);

      await globalSharedObjects.sweepStaleTempFiles();

      expect(fs.existsSync(stale)).toBe(false);
      expect(fs.existsSync(fresh)).toBe(true);
      fs.rmSync(fresh);
    });

    it('says once that a hold cannot extend anything when no storage is bound', async () => {
      bindRetentionStorage(undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { key } = await storeForOneHour();

      await holdResultForJob(key, 'job-a');
      await holdResultForJob(key, 'job-b');

      expect(warn.mock.calls.filter((call) => /No bound storage can extend/.test(String(call[0])))).toHaveLength(1);
      vi.restoreAllMocks();
    });

    it('shares the bound storage across separate module chunks via globalThis Symbol.for without missing-storage warnings', async () => {
      const { key, storedAt } = await storeForOneHour();
      const extendExpiry = vi.fn(async (targetKey: string, until: number) => {
        return storageProvider.extendExpiry ? storageProvider.extendExpiry(targetKey, until) : true;
      });
      const boundStorage = { extendExpiry };
      bindRetentionStorage(boundStorage);
      expect((globalThis as Record<symbol, unknown>)[Symbol.for('easyconvert.retention.heldStorage')]).toBe(boundStorage);

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const sharedLedger = getRetentionLedger();
      vi.resetModules();
      const separateLedger = await import('../src/lib/storage/retention-ledger');
      separateLedger.setRetentionLedger(sharedLedger);
      const separateChunk = await import('../src/lib/storage/retention-service');
      try {
        expect(await separateChunk.holdResultForJob(key, 'job-cross-chunk', storedAt + 50 * MINUTE_MS)).toBe(true);
        expect(extendExpiry).toHaveBeenCalledWith(key, expect.any(Number));
        expect(warn.mock.calls.filter((call) => /No bound storage can extend/.test(String(call[0])))).toHaveLength(0);
      } finally {
        await separateChunk.releaseResultHold(key, 'job-cross-chunk');
        separateChunk.bindRetentionStorage(undefined);
        separateLedger.setRetentionLedger(undefined);
        bindRetentionStorage(undefined);
        vi.restoreAllMocks();
      }
    });

    it('removes the object of a result that no job holds when its lifetime ends', async () => {
      const { key, storedAt } = await storeForOneHour();
      storageCleansAt(storedAt + ONE_HOUR_MS + MINUTE_MS);
      expect(storageProvider.getObject(key)).toBeUndefined();
    });

    it('does not remove an upload under a job that read it near the end of its day', async () => {
      const upload = `uploads/${Date.now()}_${crypto.randomBytes(4).toString('hex')}_late.bin`;
      const storedAt = Date.now();
      await storageProvider.saveObject(upload, TEN_BYTES, MIME_TYPE, 'late.bin');
      expect(await holdResultForJob(upload, 'job-late', storedAt + JOB_INPUT_HOLD_MAX_MS - 5 * MINUTE_MS)).toBe(true);

      storageCleansAt(storedAt + JOB_INPUT_HOLD_MAX_MS + MINUTE_MS);

      expect(storageProvider.getObject(upload)).toBeDefined();
      vi.useRealTimers();
      await releaseResultHold(upload, 'job-late');
      storageProvider.deleteObject(upload);
    });

    it('does not remove a file in the process that saved it when another process extended its lifetime on the shared disk', async () => {
      const key = newKey();
      const storedAt = Date.now();
      await storageProvider.saveObjectFromStream(key, Readable.from([TEN_BYTES]), { filename: 'shared.bin', mimeType: MIME_TYPE }, ONE_HOUR_MS);
      await registerResult(key);
      expect(new SharedObjectStore().extendExpiry(key, storedAt + 2 * ONE_HOUR_MS)).toBe(true);

      storageCleansAt(storedAt + ONE_HOUR_MS + MINUTE_MS);

      expect((await storageProvider.getObject(key))?.buffer.toString('ascii')).toBe('0123456789');
    });
  });

  it('ends the hold of a job that never reported back once the longest hold has passed', async () => {
    const { key } = await storeOwnResult('lost');
    expect(await holdResultForJob(key, 'job-lost')).toBe(true);
    expect(await sweepRetention(storageProvider, Date.now() + JOB_INPUT_HOLD_MAX_MS - SECOND_MS)).toBe(0);
    expect(await sweepRetention(storageProvider, Date.now() + JOB_INPUT_HOLD_MAX_MS + SECOND_MS)).toBe(1);
  });
});

describe('the receipt of an upload completion in the file ledger', () => {
  let ledgerDir: string;

  beforeEach(() => {
    ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-receipt-ledger-'));
    setRetentionLedger(new FileRetentionLedger(ledgerDir));
  });

  afterEach(() => {
    restoreIsolatedRetentionLedger();
    fs.rmSync(ledgerDir, { recursive: true, force: true });
  });

  defineCompletionRecordContract(() => new FileRetentionLedger(ledgerDir));

  it('is forgotten once the gone window has passed and not a moment before', async () => {
    const ledger = new FileRetentionLedger(ledgerDir);
    const record = await keepReceipt(ledger, `upload-id-${crypto.randomBytes(6).toString('hex')}`);

    await ledger.collectDue(record.goneAt! + GONE_RECORD_MS - 1, 1000);
    expect(await ledger.get(record.key)).toBeDefined();

    await ledger.collectDue(record.goneAt! + GONE_RECORD_MS, 1000);
    expect(await ledger.get(record.key)).toBeUndefined();
  });
});

describe('the sweep timer', () => {
  const SWEEP_INTERVAL_MS = 60_000;
  const SLOW_SWEEP_MS = 50_000;
  let ledgerDir: string;

  beforeEach(() => {
    ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-sweep-timer-'));
    setRetentionLedger(new FileRetentionLedger(ledgerDir));
  });

  afterEach(() => {
    stopRetentionSweep();
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreIsolatedRetentionLedger();
    fs.rmSync(ledgerDir, { recursive: true, force: true });
  });

  const SETTLE_HANG_GUARD_MS = 10_000;

  async function dueKey(): Promise<string> {
    const key = `conversions/sweep-timer/${Date.now()}_${crypto.randomBytes(4).toString('hex')}.bin`;
    await registerResult(key);
    await new FileRetentionLedger(ledgerDir).update(key, (current) => current && { ...current, deleteAt: 1 });
    return key;
  }

  /**
   * Lets the file system work that the fake timers do not wait for finish; true when `done` holds. It waits on the real clock
   * (`performance` is not faked) up to a hang guard, not for a number of turns, which a loaded runner can use up before the work ends.
   */
  async function settles(done: () => boolean): Promise<boolean> {
    const deadline = performance.now() + SETTLE_HANG_GUARD_MS;
    while (!done() && performance.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
    return done();
  }

  it('starts no second sweep while a slow one runs, warns once, and sweeps again when it has ended', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const baseLedger = new FileRetentionLedger(ledgerDir);
    let holdFirstSweep = true;
    setRetentionLedger({
      get: (key) => baseLedger.get(key),
      update: async (key, change) => {
        if (key === 'hold') {
          await gate;
          change({ key, createdAt: 0, deleteAt: 0, goneAt: 1, received: [] });
          return undefined;
        }
        return baseLedger.update(key, change);
      },
      forget: (key) => baseLedger.forget(key),
      collectDue: async (now, limit) => {
        const due = await baseLedger.collectDue(now, limit);
        if (!holdFirstSweep) return due;
        holdFirstSweep = false;
        return [...due, 'hold'];
      },
      liveRecords: () => baseLedger.liveRecords(),
    });
    const deletions: string[] = [];
    const storage = { deleteObject: async (key: string) => (deletions.push(key), true) };
    const first = await dueKey();

    startRetentionSweep(storage);
    expect(await settles(() => deletions.length === 1)).toBe(true);
    await vi.advanceTimersByTimeAsync(SLOW_SWEEP_MS);
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS * 2);

    expect(deletions).toEqual([first]);
    expect(warn.mock.calls.filter((args) => String(args[0]).includes('the next one starts when it ends'))).toHaveLength(1);

    release();
    const second = await dueKey();
    for (let tick = 0; tick < 5 && !deletions.includes(second); tick++) {
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
      await settles(() => deletions.includes(second));
    }
    expect(deletions).toEqual([first, second]);
  });

  it('defers the start-up sweep quietly while a Redis ledger is still connecting and runs once ready', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const zrangebyscore = vi.fn<() => Promise<string[]>>(async () => {
      throw new Error("Stream isn't writeable and enableOfflineQueue options is false");
    });
    const zremrangebyscore = vi.fn(async () => 0);
    const get = vi.fn(async () => null);
    const evalCmd = vi.fn(async () => 1);
    const mockRedis = Object.assign(new EventEmitter(), {
      status: 'connecting',
      zrangebyscore,
      zremrangebyscore,
      get,
      eval: evalCmd,
    });
    setRetentionLedger(new RedisRetentionLedger(mockRedis as unknown as Redis));

    const deletions: string[] = [];
    const storage = { deleteObject: async (key: string) => (deletions.push(key), true) };
    startRetentionSweep(storage);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // No Redis command or startup enableOfflineQueue warning while connecting.
    expect(zrangebyscore).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();

    // Once Redis becomes ready, the deferred startup sweep runs immediately.
    const due = 'conversions/startup-ready/due.bin';
    zrangebyscore.mockResolvedValueOnce([due]);
    mockRedis.status = 'ready';
    mockRedis.emit('ready');

    await vi.waitFor(() => {
      expect(deletions).toEqual([due]);
    });
    expect(zrangebyscore).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('still logs real unexpected Redis errors once the Redis ledger is ready', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const mockRedis = Object.assign(new EventEmitter(), {
      status: 'ready',
      zremrangebyscore: vi.fn(async () => 0),
      zrangebyscore: vi.fn(async () => {
        throw new Error('READONLY You can not write against a read only replica.');
      }),
    });
    setRetentionLedger(new RedisRetentionLedger(mockRedis as unknown as Redis));

    const storage = { deleteObject: async () => true };
    startRetentionSweep(storage);

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(
        '[Retention] Sweep failed:',
        expect.objectContaining({ message: expect.stringContaining('READONLY') })
      );
    });
  });
});

/** A port on this host that nothing listens on. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('the Redis ledger while Redis cannot be reached', () => {
  const PARALLEL_CALLS = 50;

  // The wait for the connection and the hold after it are the shared gate's, timed in tests/redis-when-ready.test.ts.
  it('fails every call through the shared ready gate, with one listener for all of them', async () => {
    const redis = readyGatedRedis(new Redis(`redis://127.0.0.1:${await closedPort()}`, { maxRetriesPerRequest: 2, enableOfflineQueue: false }));
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.name);
    process.on('warning', onWarning);
    const ledger = new RedisRetentionLedger(redis);
    const reads = () => Promise.allSettled(Array.from({ length: PARALLEL_CALLS }, (_, i) => ledger.get(`conversions/outage/f${i}`)));
    try {
      const pending = reads();
      const readyListeners = redis.listenerCount('ready');
      const first = await pending;
      const second = await reads();
      await new Promise((resolve) => setImmediate(resolve));

      expect([...first, ...second].every((result) => result.status === 'rejected')).toBe(true);
      expect(readyListeners).toBeLessThanOrEqual(2);
      expect(warnings).not.toContain('MaxListenersExceededWarning');
    } finally {
      process.off('warning', onWarning);
      redis.disconnect();
    }
  }, 30_000);
});

describe('the ledger of a test file', () => {
  it('is put back after a test replaced it, and never becomes the shared default', async () => {
    const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-isolation-'));
    setRetentionLedger(new FileRetentionLedger(ledgerDir));
    fs.rmSync(ledgerDir, { recursive: true, force: true });
    restoreIsolatedRetentionLedger();
    const key = `conversions/isolation/${crypto.randomBytes(6).toString('hex')}.bin`;

    await registerResult(key);

    expect(await new FileRetentionLedger().get(key)).toBeUndefined();
  });
});
