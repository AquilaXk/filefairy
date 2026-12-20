import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as submitLegacyJob } from '../src/app/api/queue/jobs/route';
import { POST as submitV1Job } from '../src/app/api/v1/jobs/route';
import {
  conversionQueue,
  processConversionJob,
  attachInputCleanupOnCompletion,
} from '../src/lib/queue/conversion-queue';
import { Queue, Worker } from '../src/lib/queue/bullmq-engine';
import { graphScheduler } from '../src/lib/queue/graph';
import { sealGraph } from '../src/lib/queue/graph/node-jobs';
import { storageProvider } from '../src/lib/storage';
import { FileRetentionLedger, getRetentionLedger, setRetentionLedger } from '../src/lib/storage/retention-ledger';
import { restoreIsolatedRetentionLedger } from './helpers/isolated-retention-ledger';
import { sweepRetention } from '../src/lib/storage/retention-service';
import { resolveRetentionPolicy } from '../src/lib/storage/result-retention';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { userStore } from '../src/lib/auth/user-store';
import { createSessionToken } from '../src/lib/auth/session';
import type { User } from '../src/lib/auth/types';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';

const BASE_URL = 'http://localhost:3000';
const ONE_HOUR_MS = 60 * 60 * 1000;
const CSV_INPUT = 'name,score\nAlice,100\nBob,95\n';
// CSV cells are untyped text, so the converted JSON rows keep them as strings.
const EXPECTED_JSON_ROWS = [
  { name: 'Alice', score: '100' },
  { name: 'Bob', score: '95' },
];
const NOT_FOUND_DETAIL = 'Storage object not found.';

const createdKeys: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of createdKeys.splice(0)) {
    storageProvider.deleteObject(key);
  }
});

function uniqueSuffix(): string {
  return `${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

async function createUser(label: string): Promise<User> {
  const email = `${label}_${uniqueSuffix()}@job-input-keys.test`;
  return userStore.sanitizeUser(await userStore.createUser({ email, name: label, tier: 'paid' }));
}

async function storeCsv(key: string): Promise<string> {
  await storageProvider.saveObject(key, Buffer.from(CSV_INPUT, 'utf-8'), 'text/csv', 'scores.csv', ONE_HOUR_MS);
  createdKeys.push(key);
  return key;
}

async function storedText(key: string): Promise<string | undefined> {
  return (await storageProvider.getObject(key))?.buffer.toString('utf-8');
}

function victimJobData(userId: string): ConversionJobData {
  return {
    jobId: '',
    originalFilename: 'scores.csv',
    sourceFormat: 'csv',
    targetFormat: 'json',
    fileSize: CSV_INPUT.length,
    options: {},
    inputBufferBase64: Buffer.from(CSV_INPUT, 'utf-8').toString('base64'),
    userId,
  };
}

function legacySubmit(storageKey: string): Promise<Response> {
  return submitLegacyJob(
    new NextRequest(`${BASE_URL}/api/queue/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'scores.csv', targetFormat: 'json', storageKey }),
    })
  );
}

function v1Submit(storageKey: string, authHeaders: Record<string, string>): Promise<Response> {
  return submitV1Job(
    new NextRequest(`${BASE_URL}/api/v1/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ originalFilename: 'scores.csv', targetFormat: 'json', storageKey }),
    })
  );
}

function sessionHeaders(user: User): Record<string, string> {
  return { Cookie: `easyconvert_session=${createSessionToken(user)}` };
}

async function writeKeyHeaders(user: User): Promise<Record<string, string>> {
  const key = await redisKeyStore.generateApiKey(user.id, `${user.name} write`, { scopes: ['convert:write'] });
  return { Authorization: `Bearer ${key.secretKey}` };
}

function waitForJobEvent(worker: EventEmitter, event: 'completed' | 'failed', jobId: string): Promise<unknown[]> {
  return new Promise((resolve) => {
    const listener = (...args: unknown[]) => {
      const job = args[0] as { id: string };
      if (job.id === jobId) {
        worker.off(event, listener);
        resolve(args);
      }
    };
    worker.on(event, listener);
  });
}

/** Runs queued jobs with the standard processor and input cleanup until `jobId` completes. */
async function completeQueuedJob(jobId: string): Promise<ConversionJobResult> {
  const worker = new Worker(conversionQueue, processConversionJob, { concurrency: 1 });
  attachInputCleanupOnCompletion(worker);
  const [, result] = (await waitForJobEvent(worker, 'completed', jobId)) as [unknown, ConversionJobResult];
  await worker.close();
  return result;
}

describe('job submission authorizes caller-supplied storage keys (#249)', () => {
  it('rejects anonymous legacy submissions of another user\'s outputs without enqueueing', async () => {
    const alice = await createUser('input_alice');
    const aliceJob = await conversionQueue.add('convert', victimJobData(alice.id));
    const conversionKey = await storeCsv(`conversions/${alice.id}/${uniqueSuffix()}_scores.csv`);
    const resultKey = await storeCsv(`results/${aliceJob.id}/scores.csv`);
    const countsBefore = await conversionQueue.getJobCounts();
    const addSpy = vi.spyOn(conversionQueue, 'add');

    for (const key of [conversionKey, resultKey]) {
      const res = await legacySubmit(key);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ success: false, error: NOT_FOUND_DETAIL });
      expect(await storedText(key)).toBe(CSV_INPUT);
    }
    expect(addSpy).toHaveBeenCalledTimes(0);
    expect(await conversionQueue.getJobCounts()).toEqual(countsBefore);
  });

  it('rejects another user\'s v1 submissions by API key and by session, rolling back the quota', async () => {
    const alice = await createUser('input_alice');
    const bob = await createUser('input_bob');
    const aliceJob = await conversionQueue.add('convert', victimJobData(alice.id));
    const conversionKey = await storeCsv(`conversions/${alice.id}/${uniqueSuffix()}_scores.csv`);
    const resultKey = await storeCsv(`results/${aliceJob.id}/scores.csv`);
    const bobKeyHeaders = await writeKeyHeaders(bob);
    const usedBefore = (await redisKeyStore.getQuotaUsage(bob.id)).usedToday;
    const countsBefore = await conversionQueue.getJobCounts();
    const addSpy = vi.spyOn(conversionQueue, 'add');

    for (const key of [conversionKey, resultKey]) {
      for (const authHeaders of [bobKeyHeaders, sessionHeaders(bob)]) {
        const res = await v1Submit(key, authHeaders);
        expect(res.status).toBe(404);
        expect(res.headers.get('content-type')).toBe('application/problem+json');
        const body = await res.json();
        expect(body.status).toBe(404);
        expect(body.title).toBe('Not Found');
        expect(body.detail).toBe(NOT_FOUND_DETAIL);
        expect(await storedText(key)).toBe(CSV_INPUT);
      }
    }
    expect(addSpy).toHaveBeenCalledTimes(0);
    expect(await conversionQueue.getJobCounts()).toEqual(countsBefore);
    expect((await redisKeyStore.getQuotaUsage(bob.id)).usedToday).toBe(usedBefore);
  });

  it('rejects a job result whose job cannot be read, even for a signed-in caller', async () => {
    const bob = await createUser('input_bob');
    const orphanKey = await storeCsv(`results/job_0_${crypto.randomBytes(16).toString('hex')}/scores.csv`);

    const res = await v1Submit(orphanKey, sessionHeaders(bob));
    expect(res.status).toBe(404);
    expect((await res.json()).detail).toBe(NOT_FOUND_DETAIL);
  });

  it('answers a nonexistent key with the same 404 body as a key the caller does not own', async () => {
    const alice = await createUser('input_alice');
    const bob = await createUser('input_bob');
    const bobKeyHeaders = await writeKeyHeaders(bob);
    const notOwnedKey = await storeCsv(`conversions/${alice.id}/${uniqueSuffix()}_scores.csv`);
    const missingKey = `uploads/${uniqueSuffix()}_never-stored.csv`;

    const notOwnedV1 = await v1Submit(notOwnedKey, bobKeyHeaders);
    const missingV1 = await v1Submit(missingKey, bobKeyHeaders);
    expect(missingV1.status).toBe(404);
    expect(await missingV1.json()).toEqual(await notOwnedV1.json());

    const notOwnedLegacy = await legacySubmit(notOwnedKey);
    const missingLegacy = await legacySubmit(missingKey);
    expect(missingLegacy.status).toBe(404);
    expect(await missingLegacy.json()).toEqual(await notOwnedLegacy.json());
  });

  it('authorizes every upload node of a graph, so another user\'s output can be neither held nor converted through a second node', async () => {
    const alice = await createUser('input_alice');
    const bob = await createUser('input_bob');
    const ownUpload = await storeCsv(`uploads/${uniqueSuffix()}_scores.csv`);
    const aliceKey = await storeCsv(`conversions/${alice.id}/${uniqueSuffix()}_scores.csv`);
    const countsBefore = await conversionQueue.getJobCounts();

    const res = await submitV1Job(
      new NextRequest(`${BASE_URL}/api/v1/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await writeKeyHeaders(bob)) },
        body: JSON.stringify({
          originalFilename: 'scores.csv',
          graph: {
            nodes: {
              first: { op: 'import.upload', storageKey: ownUpload },
              second: { op: 'import.upload', storageKey: aliceKey },
              tojson: { op: 'convert', input: 'first', targetFormat: 'json' },
              otherjson: { op: 'convert', input: 'second', targetFormat: 'json' },
              out: { op: 'export.internal', input: 'tojson' },
              otherout: { op: 'export.internal', input: 'otherjson' },
            },
          },
        }),
      })
    );

    expect(res.status).toBe(404);
    expect((await res.json()).detail).toBe(NOT_FOUND_DETAIL);
    expect(await getRetentionLedger().get(aliceKey)).toBeUndefined();
    expect(await getRetentionLedger().get(ownUpload)).toBeUndefined();
    expect(await conversionQueue.getJobCounts()).toEqual(countsBefore);
  });

  it('authorizes a graph key that only begins with "inline"', async () => {
    const bob = await createUser('input_inline');
    const lookalike = await storeCsv(`inline_${uniqueSuffix()}_scores.csv`);
    const countsBefore = await conversionQueue.getJobCounts();

    const res = await submitV1Job(
      new NextRequest(`${BASE_URL}/api/v1/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await writeKeyHeaders(bob)) },
        body: JSON.stringify({
          originalFilename: 'scores.csv',
          graph: {
            nodes: {
              first: { op: 'import.upload', storageKey: lookalike },
              tojson: { op: 'convert', input: 'first', targetFormat: 'json' },
              out: { op: 'export.internal', input: 'tojson' },
            },
          },
        }),
      })
    );

    expect(res.status).toBe(404);
    expect(await conversionQueue.getJobCounts()).toEqual(countsBefore);
  });

  it('accepts the owner chaining their own conversions/ and results/ outputs', async () => {
    const alice = await createUser('input_alice');
    const aliceJob = await conversionQueue.add('convert', victimJobData(alice.id));
    const aliceKeyHeaders = await writeKeyHeaders(alice);

    for (const key of [
      await storeCsv(`conversions/${alice.id}/${uniqueSuffix()}_scores.csv`),
      await storeCsv(`results/${aliceJob.id}/scores.csv`),
    ]) {
      const res = await v1Submit(key, aliceKeyHeaders);
      expect(res.status).toBe(202);
      const body = await res.json();
      const queued = await conversionQueue.getJob(body.jobId);
      expect(queued?.data.storageKey).toBe(key);
      expect(queued?.data.userId).toBe(alice.id);
    }
  });

  it('accepts uploads/ keys from any caller, including anonymous legacy callers', async () => {
    const bob = await createUser('input_bob');
    const uploadKey = await storeCsv(`uploads/${uniqueSuffix()}_scores.csv`);

    const legacyRes = await legacySubmit(uploadKey);
    expect(legacyRes.status).toBe(200);
    const legacyBody = await legacyRes.json();
    expect((await conversionQueue.getJob(legacyBody.jobId))?.data.storageKey).toBe(uploadKey);

    const v1Res = await v1Submit(uploadKey, await writeKeyHeaders(bob));
    expect(v1Res.status).toBe(202);
    const v1Body = await v1Res.json();
    expect((await conversionQueue.getJob(v1Body.jobId))?.data.storageKey).toBe(uploadKey);
  });

  it('restricts uploads/<userId>/... keys to their owning account', async () => {
    const alice = await createUser('input_upload_alice');
    const bob = await createUser('input_upload_bob');
    const aliceUploadKey = await storeCsv(`uploads/${alice.id}/${uniqueSuffix()}_scores.csv`);

    const bobRes = await v1Submit(aliceUploadKey, await writeKeyHeaders(bob));
    expect(bobRes.status).toBe(404);
    expect((await bobRes.json()).detail).toBe(NOT_FOUND_DETAIL);

    const anonLegacyRes = await legacySubmit(aliceUploadKey);
    expect(anonLegacyRes.status).toBe(404);
    expect(await anonLegacyRes.json()).toEqual({ success: false, error: NOT_FOUND_DETAIL });

    const aliceRes = await v1Submit(aliceUploadKey, await writeKeyHeaders(alice));
    expect(aliceRes.status).toBe(202);
    const aliceBody = await aliceRes.json();
    expect((await conversionQueue.getJob(aliceBody.jobId))?.data.storageKey).toBe(aliceUploadKey);
  });

  it('rejects traversal keys climbing out of uploads/ before touching storage stat', async () => {
    const alice = await createUser('input_traversal_alice');
    const secretKey = await storeCsv(`conversions/${alice.id}/${uniqueSuffix()}_scores.csv`);
    const statSpy = vi.spyOn(storageProvider, 'stat');
    const climbingKey = `uploads/../${secretKey}`;

    const res = await v1Submit(climbingKey, await writeKeyHeaders(alice));
    expect(res.status).toBe(404);
    expect((await res.json()).detail).toBe(NOT_FOUND_DETAIL);
    expect(statSpy).not.toHaveBeenCalled();
  });

  it('accepts intermediate/<ownedGraphId>/... for its owner in a follow-up job and rejects strangers', async () => {
    const alice = await createUser('input_inter_alice');
    const bob = await createUser('input_inter_bob');
    const graphId = `graph_${uniqueSuffix()}`;
    await graphScheduler.initGraph(
      graphId,
      sealGraph(graphId, {
        nodes: {
          upload: { op: 'import.upload', storageKey: 'uploads/src.csv' },
          conv: { op: 'convert', input: 'upload', targetFormat: 'json' },
        },
      }),
      { ownerUserId: alice.id }
    );
    const interKey = await storeCsv(`intermediate/${graphId}/conv/scores.csv`);

    const bobRes = await v1Submit(interKey, await writeKeyHeaders(bob));
    expect(bobRes.status).toBe(404);
    expect((await bobRes.json()).detail).toBe(NOT_FOUND_DETAIL);

    const aliceRes = await v1Submit(interKey, await writeKeyHeaders(alice));
    expect(aliceRes.status).toBe(202);
    const aliceBody = await aliceRes.json();
    expect((await conversionQueue.getJob(aliceBody.jobId))?.data.storageKey).toBe(interKey);
  });
});

describe('job input cleanup deletes only uploads (#249)', () => {
  it('keeps the owner\'s conversions/ object after a chained job completes', async () => {
    const alice = await createUser('input_alice');
    const key = await storeCsv(`conversions/${alice.id}/${uniqueSuffix()}_scores.csv`);

    const res = await v1Submit(key, await writeKeyHeaders(alice));
    expect(res.status).toBe(202);
    const { jobId } = await res.json();

    const result = await completeQueuedJob(jobId);
    expect(JSON.parse((await storedText(result.resultKey)) ?? 'null')).toEqual(EXPECTED_JSON_ROWS);
    expect(await storedText(key)).toBe(CSV_INPUT);
    createdKeys.push(result.resultKey);
  });

  it('keeps the owner\'s results/ object when the final attempt of a chained job fails', async () => {
    const alice = await createUser('input_alice');
    const producer = await conversionQueue.add('convert', victimJobData(alice.id));
    const key = await storeCsv(`results/${producer.id}/scores.csv`);
    const queue = new Queue<ConversionJobData, ConversionJobResult>(`input-cleanup-failure-${uniqueSuffix()}`);
    const worker = new Worker(queue, processConversionJob, { concurrency: 1 });
    attachInputCleanupOnCompletion(worker);

    const job = await queue.add(
      'convert',
      { ...victimJobData(alice.id), inputBufferBase64: undefined, storageKey: key, targetFormat: 'not-a-format' },
      { attempts: 1 }
    );
    await waitForJobEvent(worker, 'failed', job.id);

    expect(await storedText(key)).toBe(CSV_INPUT);
    await worker.close();
    await queue.close();
  });

  it('still deletes an anonymous uploads/ input after its job completes and the grace period has passed', async () => {
    const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-anonymous-input-'));
    setRetentionLedger(new FileRetentionLedger(ledgerDir));
    try {
      const uploadKey = await storeCsv(`uploads/${uniqueSuffix()}_scores.csv`);

      const res = await legacySubmit(uploadKey);
      expect(res.status).toBe(200);
      const { jobId } = await res.json();

      const result = await completeQueuedJob(jobId);
      expect(JSON.parse((await storedText(result.resultKey)) ?? 'null')).toEqual(EXPECTED_JSON_ROWS);
      createdKeys.push(result.resultKey);
      const afterGrace = Date.now() + resolveRetentionPolicy({}).deliveredGraceMs + 1000;
      await vi.waitFor(async () => {
        await sweepRetention(storageProvider, afterGrace);
        expect(storageProvider.getObject(uploadKey)).toBeUndefined();
      });
    } finally {
      restoreIsolatedRetentionLedger();
      fs.rmSync(ledgerDir, { recursive: true, force: true });
    }
  });
});
