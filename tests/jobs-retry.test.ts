import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { POST as retryJob } from '../src/app/api/v1/jobs/[id]/retry/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { sandboxHashStore } from '../src/lib/api-keys/sandbox-hashes';
import { userStore } from '../src/lib/auth/user-store';
import { storeUploadedBuffer } from '../src/lib/api/completed-upload';
import { enqueueConversionJob } from '../src/lib/queue/enqueue';
import { conversionQueue } from '../src/lib/queue/conversion-queue';
import { graphScheduler } from '../src/lib/queue/graph';
import { sealGraph } from '../src/lib/queue/graph/node-jobs';
import { storageProvider } from '../src/lib/storage';
import { setDiskProbe } from '../src/lib/storage/retention-service';
import type { ConversionJobData } from '../src/lib/types';

const BASE_URL = 'http://localhost:3000';

interface TestUser {
  id: string;
  apiKey: string;
  sandboxApiKey: string;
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
  const sandboxKey = await redisKeyStore.generateApiKey(user.id, 'Retry Sandbox Key', {
    scopes: ['convert:read', 'convert:write'],
    sandbox: true,
  });
  return { id: user.id, apiKey: key.secretKey, sandboxApiKey: sandboxKey.secretKey };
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

function retryRequest(jobId: string, apiKey?: string, body?: unknown): NextRequest {
  const headers: Record<string, string> = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return new NextRequest(`${BASE_URL}/api/v1/jobs/${jobId}/retry`, {
    method: 'POST',
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function callRetry(jobId: string, apiKey?: string, body?: unknown): Promise<Response> {
  return retryJob(retryRequest(jobId, apiKey, body), { params: Promise.resolve({ id: jobId }) });
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setDiskProbe(undefined);
  sandboxHashStore.clearInMemoryForTest();
  for (const jobId of createdJobs.splice(0)) await conversionQueue.remove(jobId).catch(() => false);
  for (const key of createdInputs.splice(0)) await Promise.resolve(storageProvider.deleteObject(key)).catch(() => false);
});

describe('POST /api/v1/jobs/{id}/retry', () => {
  it('requeues a failed job with its stored input, options and tag without an upload', async () => {
    vi.stubEnv('PRICING_ENABLED', 'true');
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

  it('refuses sandbox retries immediately at HTTP layer for unregistered files and allows registered hashes without charging credits', async () => {
    vi.stubEnv('PRICING_ENABLED', 'true');
    const user = await makeUser('sandbox_check');
    const storageKey = await storedInput(user.id);
    const jobId = `retry_sbx_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await addJob({ jobId, userId: user.id, storageKey, sandbox: true });
    await markFailed(jobId);

    const refused = await callRetry(jobId, user.sandboxApiKey);
    expect(refused.status).toBe(403);
    expect(refused.headers.get('x-filefairy-sandbox')).toBe('true');
    const refusedBody = await refused.json();
    expect(refusedBody.code).toBe('sandbox_file_not_allowed');

    const stored = await storageProvider.getObject(storageKey);
    expect(stored).toBeDefined();
    const sha256 = crypto.createHash('sha256').update(stored!.buffer).digest('hex');
    await sandboxHashStore.registerHash(user.id, sha256, 'scores.csv');

    const quotaBefore = await redisKeyStore.getQuotaUsage(user.id);
    const allowed = await callRetry(jobId, user.sandboxApiKey);
    expect(allowed.status).toBe(202);
    expect(allowed.headers.get('x-filefairy-sandbox')).toBe('true');
    const allowedBody = await allowed.json();
    createdJobs.push(allowedBody.jobId);
    const retried = await conversionQueue.getJob(allowedBody.jobId);
    expect(retried?.data.sandbox).toBe(true);
    const quotaAfter = await redisKeyStore.getQuotaUsage(user.id);
    expect(quotaAfter.usedToday).toBe(quotaBefore.usedToday);
  });

  it('refuses cross-mode sandbox<->live retries with 409 without charging credits', async () => {
    vi.stubEnv('PRICING_ENABLED', 'true');
    const user = await makeUser('cross_mode');
    const storageKey = await storedInput(user.id);

    const sbxJobId = `retry_sbx_live_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await addJob({ jobId: sbxJobId, userId: user.id, storageKey, sandbox: true });
    await markFailed(sbxJobId);

    const quotaBefore = await redisKeyStore.getQuotaUsage(user.id);
    const liveOnSbx = await callRetry(sbxJobId, user.apiKey);
    expect(liveOnSbx.status).toBe(409);
    expect((await liveOnSbx.json()).code).toBe('sandbox_mode_mismatch');
    const quotaAfter = await redisKeyStore.getQuotaUsage(user.id);
    expect(quotaAfter.usedToday).toBe(quotaBefore.usedToday);

    const liveJobId = `retry_live_sbx_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await addJob({ jobId: liveJobId, userId: user.id, storageKey, sandbox: false });
    await markFailed(liveJobId);
    const sbxOnLive = await callRetry(liveJobId, user.sandboxApiKey);
    expect(sbxOnLive.status).toBe(409);
    expect((await sbxOnLive.json()).code).toBe('sandbox_mode_mismatch');

    const graphId = `retry_graph_sbx_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await graphScheduler.initGraph(
      graphId,
      sealGraph(graphId, {
        nodes: {
          imp: { op: 'import.upload', storageKey },
          conv: { op: 'convert', input: 'imp', targetFormat: 'json' },
        },
      }),
      { ownerUserId: user.id, sandbox: true, sourceStorageKey: storageKey, sourceFormat: 'csv', targetFormat: 'json' }
    );
    await graphScheduler.onNodeFailed(graphId, 'imp', 'simulated sandbox failure');

    const liveOnSbxGraph = await callRetry(graphId, user.apiKey);
    expect(liveOnSbxGraph.status).toBe(409);
    expect((await liveOnSbxGraph.json()).code).toBe('sandbox_mode_mismatch');
    expect((await redisKeyStore.getQuotaUsage(user.id)).usedToday).toBe(quotaBefore.usedToday);

    // Sandbox key retrying a sandbox graph whose stored input hash is not registered gets an immediate 403
    const sbxUnregisteredGraph = await callRetry(graphId, user.sandboxApiKey);
    expect(sbxUnregisteredGraph.status).toBe(403);
    expect(sbxUnregisteredGraph.headers.get('x-filefairy-sandbox')).toBe('true');
    expect((await sbxUnregisteredGraph.json()).code).toBe('sandbox_file_not_allowed');
  });

  it('returns 503 Storage Full via admittingNewFiles when the disk is above refuse threshold', async () => {
    const user = await makeUser('disk_full');
    const storageKey = await storedInput(user.id);
    const jobId = `retry_disk_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await addJob({ jobId, userId: user.id, storageKey });
    await markFailed(jobId);

    setDiskProbe(async () => 99);
    const res = await callRetry(jobId, user.apiKey);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBeTruthy();
    const body = await res.json();
    expect(body.title).toBe('Storage Full');
  });

  it('requeues failed task-driven hls and dash packaging single jobs instead of returning 409', async () => {
    const user = await makeUser('packaging');
    const mp4Buf = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
    const storageKey = await storeUploadedBuffer(
      storageProvider,
      mp4Buf,
      { name: 'clip.mp4', type: 'video/mp4', size: mp4Buf.length },
      user.id
    );
    createdInputs.push(storageKey);

    for (const targetFormat of ['hls', 'dash'] as const) {
      const jobId = `retry_pkg_${targetFormat}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      await addJob({
        jobId,
        userId: user.id,
        storageKey,
        originalFilename: 'clip.mp4',
        sourceFormat: 'mp4',
        targetFormat,
        fileSize: mp4Buf.length,
        options: { packaging: { format: targetFormat } },
      });
      await markFailed(jobId);

      const res = await callRetry(jobId, user.apiKey);
      expect(res.status).toBe(202);
      const body = await res.json();
      expect(body.targetFormat).toBe(targetFormat);
      expect(body.retriedFrom).toBe(jobId);
      createdJobs.push(body.jobId);
    }
  });

  it('handles wiped webhookSecret on failed graph retries by omitting with warning or accepting retry body override', async () => {
    const user = await makeUser('graph_webhook');
    const storageKey = await storedInput(user.id);
    const graphId = `retry_graph_wh_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await graphScheduler.initGraph(
      graphId,
      sealGraph(graphId, {
        nodes: {
          imp: { op: 'import.upload', storageKey },
          conv: { op: 'convert', input: 'imp', targetFormat: 'json' },
        },
      }),
      {
        ownerUserId: user.id,
        sourceStorageKey: storageKey,
        sourceFormat: 'csv',
        targetFormat: 'json',
        webhookUrl: 'https://hooks.example.com/events',
        webhookSecret: 'original-secret',
      }
    );
    // Real terminal graph failure wipes stored webhookSecret during finishGraph -> forget
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    await graphScheduler.onNodeFailed(graphId, 'imp', 'simulated failure');
    const failedState = await graphScheduler.getGraphState(graphId);
    expect(failedState?.status).toBe('failed');
    expect(failedState?.webhookSecret).toBeUndefined();

    const omittedRes = await callRetry(graphId, user.apiKey);
    expect(omittedRes.status).toBe(202);
    const omittedBody = await omittedRes.json();
    expect(omittedBody.warnings).toEqual([expect.stringMatching(/webhook secret/i)]);
    const retriedOmitted = await graphScheduler.getGraphState(omittedBody.jobId);
    expect(retriedOmitted?.webhookUrl).toBeUndefined();
    expect(retriedOmitted?.webhookSecret).toBeUndefined();

    const restoredRes = await callRetry(graphId, user.apiKey, { webhookSecret: 'fresh-retry-secret' });
    expect(restoredRes.status).toBe(202);
    const restoredBody = await restoredRes.json();
    expect(restoredBody.warnings).toBeUndefined();
    const retriedRestored = await graphScheduler.getGraphState(restoredBody.jobId);
    expect(retriedRestored?.webhookUrl).toBe('https://hooks.example.com/events');
    expect(retriedRestored?.webhookSecret).toBe('fresh-retry-secret');

    const invalidBody = await callRetry(graphId, user.apiKey, { webhookSecret: '' });
    expect(invalidBody.status).toBe(400);
  });
});
