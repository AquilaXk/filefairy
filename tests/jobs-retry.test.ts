import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it } from 'vitest';
import { POST as retryJob } from '../src/app/api/v1/jobs/[id]/retry/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { userStore } from '../src/lib/auth/user-store';
import { storeUploadedBuffer } from '../src/lib/api/completed-upload';
import { enqueueConversionJob } from '../src/lib/queue/enqueue';
import { conversionQueue } from '../src/lib/queue/conversion-queue';
import { storageProvider } from '../src/lib/storage';
import type { ConversionJobData } from '../src/lib/types';

const BASE_URL = 'http://localhost:3000';

interface TestUser {
  id: string;
  apiKey: string;
}

const createdJobs: string[] = [];
const createdInputs: string[] = [];

async function makeUser(label: string): Promise<TestUser> {
  const user = await userStore.createUser({
    name: `Retry ${label}`,
    email: `retry_${label}_${Date.now()}_${Math.random().toString(36).slice(2)}@example.test`,
    tier: 'paid',
    emailVerified: true,
  });
  const key = await redisKeyStore.generateApiKey(user.id, 'Retry Key', { scopes: ['convert:read', 'convert:write'] });
  return { id: user.id, apiKey: key.secretKey };
}

async function storedInput(userId: string): Promise<string> {
  const buffer = Buffer.from('name,score\nAlice,100\nBob,95\n');
  const key = await storeUploadedBuffer(
    storageProvider,
    buffer,
    { name: 'scores.csv', type: 'text/csv', size: buffer.length },
    userId
  );
  createdInputs.push(key);
  return key;
}

async function addJob(
  data: Partial<ConversionJobData> & Pick<ConversionJobData, 'jobId' | 'userId' | 'storageKey'>
): Promise<ConversionJobData> {
  const full: ConversionJobData = {
    originalFilename: 'scores.csv',
    sourceFormat: 'csv',
    targetFormat: 'json',
    fileSize: 32,
    options: {},
    ...data,
  };
  await enqueueConversionJob(conversionQueue, 'convert', full, { jobId: full.jobId }, { tier: 'paid', inputBytes: full.fileSize });
  createdJobs.push(full.jobId);
  return full;
}

async function markFailed(jobId: string): Promise<void> {
  const job = await conversionQueue.getJob(jobId);
  expect(job).toBeDefined();
  job!.state = 'failed';
  job!.failedReason = 'engine failed';
  job!.finishedOn = Date.now();
}

function retryRequest(jobId: string, apiKey?: string): NextRequest {
  return new NextRequest(`${BASE_URL}/api/v1/jobs/${jobId}/retry`, {
    method: 'POST',
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
  });
}

async function callRetry(jobId: string, apiKey?: string): Promise<Response> {
  return retryJob(retryRequest(jobId, apiKey), { params: Promise.resolve({ id: jobId }) });
}

afterEach(async () => {
  for (const jobId of createdJobs.splice(0)) await conversionQueue.remove(jobId).catch(() => false);
  for (const key of createdInputs.splice(0)) await Promise.resolve(storageProvider.deleteObject(key)).catch(() => false);
});

describe('POST /api/v1/jobs/{id}/retry', () => {
  it('requeues a failed job with its stored input, options and tag without an upload', async () => {
    const user = await makeUser('ok');
    const storageKey = await storedInput(user.id);
    const jobId = `retry_src_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await addJob({
      jobId,
      userId: user.id,
      storageKey,
      options: { delimiter: ';', hasHeaders: true },
      tag: 'nightly',
    });
    await markFailed(jobId);

    const res = await callRetry(jobId, user.apiKey);
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body).toMatchObject({
      success: true,
      status: 'waiting',
      retriedFrom: jobId,
      tag: 'nightly',
      sourceFormat: 'csv',
      targetFormat: 'json',
      originalFilename: 'scores.csv',
    });
    expect(typeof body.jobId).toBe('string');
    expect(body.jobId).not.toBe(jobId);
    expect(body.statusUrl).toBe(`/api/v1/jobs/${body.jobId}`);
    expect(res.headers.get('location')).toBe(body.statusUrl);
    expect(res.headers.get('ratelimit-limit')).toBeTruthy();

    const retried = await conversionQueue.getJob(body.jobId);
    expect(retried).toBeDefined();
    expect(retried!.data).toMatchObject({
      userId: user.id,
      storageKey,
      sourceFormat: 'csv',
      targetFormat: 'json',
      originalFilename: 'scores.csv',
      tag: 'nightly',
      options: { delimiter: ';', hasHeaders: true },
    });
    expect(retried!.state).toBe('waiting');
    createdJobs.push(body.jobId);

    const original = await conversionQueue.getJob(jobId);
    expect(original?.state).toBe('failed');
  });

  it('refuses a job that is not failed and leaves the queue unchanged', async () => {
    const user = await makeUser('state');
    const storageKey = await storedInput(user.id);
    const jobId = `retry_state_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await addJob({ jobId, userId: user.id, storageKey });

    const res = await callRetry(jobId, user.apiKey);
    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    const body = await res.json();
    expect(body.status).toBe(409);
    expect(body.state).toBe('waiting');
    expect(body.detail).toContain('not "failed"');

    const job = await conversionQueue.getJob(jobId);
    await markFailed(jobId);
    job!.state = 'completed';
    const completedRes = await callRetry(jobId, user.apiKey);
    expect(completedRes.status).toBe(409);
    expect((await completedRes.json()).state).toBe('completed');
  });

  it('requires authentication and hides foreign jobs with 404', async () => {
    const owner = await makeUser('owner');
    const stranger = await makeUser('stranger');
    const storageKey = await storedInput(owner.id);
    const jobId = `retry_owner_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await addJob({ jobId, userId: owner.id, storageKey });
    await markFailed(jobId);

    const unauth = await callRetry(jobId);
    expect(unauth.status).toBe(401);

    const foreign = await callRetry(jobId, stranger.apiKey);
    expect(foreign.status).toBe(404);

    const missing = await callRetry('job_does_not_exist', owner.apiKey);
    expect(missing.status).toBe(404);
  });

  it('answers 410 when the stored input is gone and 409 for graph node jobs', async () => {
    const user = await makeUser('gone');
    const storageKey = await storedInput(user.id);
    const jobId = `retry_gone_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await addJob({ jobId, userId: user.id, storageKey });
    await markFailed(jobId);
    await storageProvider.deleteObject(storageKey);

    const gone = await callRetry(jobId, user.apiKey);
    expect(gone.status).toBe(410);
    const goneBody = await gone.json();
    expect(goneBody.status).toBe(410);
    expect(goneBody.code).toBe('input_unavailable');

    const nodeJobId = `retry_node_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await addJob({ jobId: nodeJobId, userId: user.id, storageKey, graphId: 'graph_1', graphNodeId: 'convert-1' });
    await markFailed(nodeJobId);
    const node = await callRetry(nodeJobId, user.apiKey);
    expect(node.status).toBe(409);
    expect((await node.json()).graphId).toBe('graph_1');
  });
});
