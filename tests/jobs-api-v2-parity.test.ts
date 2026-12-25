import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { JobGraph } from '@/lib/queue/graph/types';
import { POST as createJobHandler, GET as listJobsHandler } from '@/app/api/v1/jobs/route';
import { GET as getJobHandler, DELETE as deleteJobHandler } from '@/app/api/v1/jobs/[id]/route';
import { GET as waitJobHandler } from '@/app/api/v1/jobs/[id]/wait/route';
import { POST as cancelNodeHandler } from '@/app/api/v1/jobs/[id]/nodes/[nodeId]/cancel/route';
import { POST as retryNodeHandler } from '@/app/api/v1/jobs/[id]/nodes/[nodeId]/retry/route';
import { GET as storageDownloadHandler } from '@/app/api/storage/file/[...key]/route';
import { conversionQueue } from '@/lib/queue/conversion-queue';
import { graphScheduler } from '@/lib/queue/graph';
import { processGraphNodeJob } from '@/lib/queue/graph/node-executor';
import { sealGraph } from '@/lib/queue/graph/node-jobs';
import { namedTasksToJobGraph } from '@/lib/jobs/named-tasks';
import { namedTaskReports } from '@/lib/jobs/named-task-report';
import { validateJobGraph } from '@/lib/jobs/graph';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import type { ApiKeyScope } from '@/lib/api-keys/types';
import { storageProvider } from '@/lib/storage';
import {
  holdResultForJob,
  releaseResultHold,
  resultAvailability,
  saveRetainedResult,
  setDiskProbe,
} from '@/lib/storage/retention-service';
import { extractZipArchive } from '@/lib/conversions/archive';
import { inlineContentDisposition, isSafeInlineMimeType } from '@/lib/api/content-disposition';

async function createTestUserWithKey(opts: {
  userId?: string;
  scopes?: ApiKeyScope[];
  tier?: 'free' | 'paid';
} = {}) {
  const userId = opts.userId || `user_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const user = await redisUserStore.createUser({
    email: `${userId}@example.com`,
    name: `Test User ${userId}`,
    tier: opts.tier || 'paid',
    provider: 'email',
    passwordHash: 'dummy_hash',
    salt: 'dummy_salt',
  });
  const key = await redisKeyStore.generateApiKey(user.id, `Key for ${user.id}`, {
    scopes: opts.scopes || ['convert:write', 'convert:read'],
  });
  return { user, key };
}

function jsonPost(url: string, body: Record<string, unknown>, secretKey: string): NextRequest {
  return new NextRequest(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${secretKey}`,
    },
    body: JSON.stringify(body),
  });
}

describe('Jobs API v2 parity', () => {
  beforeEach(() => {
    redisKeyStore.resetStore();
    redisUserStore.resetStore();
  });

  afterEach(async () => {
    await graphScheduler.deleteGraph('graph_del_terminal').catch(() => false);
    await graphScheduler.deleteGraph('graph_depends_on_order').catch(() => false);
    await graphScheduler.deleteGraph('graph_v2_features').catch(() => false);
  });

  it('stores job tag, filters GET /api/v1/jobs by tag, and paginates with opaque cursor without duplicates', async () => {
    const { user, key } = await createTestUserWithKey({
      userId: 'user_v2_list',
      tier: 'paid',
      scopes: ['convert:read', 'convert:write'],
    });

    // Invalid tag with control character must be rejected with 400
    const badTagRes = await createJobHandler(
      jsonPost(
        'https://easyconvert.app/api/v1/jobs',
        {
          filename: 'a.txt',
          targetFormat: 'md',
          inputBufferBase64: Buffer.from('hello').toString('base64'),
          tag: 'bad\r\ntag',
        },
        key.secretKey
      )
    );
    expect(badTagRes.status).toBe(400);

    // Create 3 jobs tagged "batch-a" and 1 job tagged "batch-b" with controlled timestamps
    const createdIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await createJobHandler(
        jsonPost(
          'https://easyconvert.app/api/v1/jobs',
          {
            filename: `doc_${i}.txt`,
            targetFormat: 'md',
            inputBufferBase64: Buffer.from(`doc ${i}`).toString('base64'),
            tag: 'batch-a',
          },
          key.secretKey
        )
      );
      expect(res.status).toBe(202);
      const body = await res.json();
      expect(body.tag).toBe('batch-a');
      createdIds.push(body.jobId);
      const job = await conversionQueue.getJob(body.jobId);
      expect(job).toBeDefined();
      job!.timestamp = 1_700_000_000_000 + i * 1000;
    }

    const otherRes = await createJobHandler(
      jsonPost(
        'https://easyconvert.app/api/v1/jobs',
        {
          filename: 'other.txt',
          targetFormat: 'md',
          inputBufferBase64: Buffer.from('other').toString('base64'),
          tag: 'batch-b',
        },
        key.secretKey
      )
    );
    expect(otherRes.status).toBe(202);
    const otherBody = await otherRes.json();

    // GET /api/v1/jobs/{id} echoes tag
    const detailRes = await getJobHandler(
      new NextRequest(`https://easyconvert.app/api/v1/jobs/${createdIds[0]}`, {
        headers: { Authorization: `Bearer ${key.secretKey}` },
      }),
      { params: Promise.resolve({ id: createdIds[0] }) }
    );
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.tag).toBe('batch-a');

    // Filter by tag=batch-a with page size 2 -> page 1 returns 2 items + nextCursor, page 2 returns 1 item + null cursor
    const page1Res = await listJobsHandler(
      new NextRequest('https://easyconvert.app/api/v1/jobs?tag=batch-a&limit=2', {
        headers: { Authorization: `Bearer ${key.secretKey}` },
      })
    );
    expect(page1Res.status).toBe(200);
    const page1 = await page1Res.json();
    expect(page1.total).toBe(2);
    expect(typeof page1.nextCursor).toBe('string');
    expect(page1.jobs.map((j: any) => j.jobId)).toEqual([createdIds[2], createdIds[1]]);
    expect(page1.jobs.every((j: any) => j.tag === 'batch-a')).toBe(true);

    const page2Res = await listJobsHandler(
      new NextRequest(
        `https://easyconvert.app/api/v1/jobs?tag=batch-a&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: { Authorization: `Bearer ${key.secretKey}` } }
      )
    );
    expect(page2Res.status).toBe(200);
    const page2 = await page2Res.json();
    expect(page2.total).toBe(1);
    expect(page2.nextCursor).toBeNull();
    expect(page2.jobs.map((j: any) => j.jobId)).toEqual([createdIds[0]]);
    expect(page2.jobs.map((j: any) => j.jobId)).not.toContain(otherBody.jobId);

    // Malformed cursor returns 400
    const badCursorRes = await listJobsHandler(
      new NextRequest('https://easyconvert.app/api/v1/jobs?cursor=not-valid-base64-json!!!', {
        headers: { Authorization: `Bearer ${key.secretKey}` },
      })
    );
    expect(badCursorRes.status).toBe(400);
    expect(user.id).toBeTruthy();
  }, 15_000);

  it('supports GET /api/v1/jobs/{id}/wait for immediate terminal, delayed transition, timeout, AbortSignal, and tenant isolation', async () => {
    const { user: owner, key: ownerKey } = await createTestUserWithKey({
      userId: 'user_wait_owner',
      tier: 'paid',
      scopes: ['convert:read', 'convert:write'],
    });
    const { key: foreignKey } = await createTestUserWithKey({
      userId: 'user_wait_foreign',
      tier: 'paid',
      scopes: ['convert:read', 'convert:write'],
    });

    const job = await conversionQueue.add('convert', {
      jobId: 'job_wait_1',
      userId: owner.id,
      originalFilename: 'a.txt',
      sourceFormat: 'txt',
      targetFormat: 'md',
      fileSize: 12,
      options: {},
      tag: 'wait-test',
    });

    // Foreign caller receives 404
    const foreignRes = await waitJobHandler(
      new NextRequest(`https://easyconvert.app/api/v1/jobs/${job.id}/wait?timeout=1`, {
        headers: { Authorization: `Bearer ${foreignKey.secretKey}` },
      }),
      { params: Promise.resolve({ id: job.id }) }
    );
    expect(foreignRes.status).toBe(404);

    // Invalid timeout (>90) returns 400
    const badTimeoutRes = await waitJobHandler(
      new NextRequest(`https://easyconvert.app/api/v1/jobs/${job.id}/wait?timeout=999`, {
        headers: { Authorization: `Bearer ${ownerKey.secretKey}` },
      }),
      { params: Promise.resolve({ id: job.id }) }
    );
    expect(badTimeoutRes.status).toBe(400);

    // Bounded timeout returns 202 with timedOut: true while still waiting, without 150 ms status polling
    const getJobSpy = vi.spyOn(conversionQueue, 'getJob');
    try {
      const timeoutRes = await waitJobHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${job.id}/wait?timeout=0.08`, {
          headers: { Authorization: `Bearer ${ownerKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: job.id }) }
      );
      expect(timeoutRes.status).toBe(202);
      const timeoutBody = await timeoutRes.json();
      expect(timeoutBody.timedOut).toBe(true);
      expect(timeoutBody.status).toBe('waiting');
      expect(getJobSpy.mock.calls.filter(([id]) => id === job.id).length).toBeLessThanOrEqual(2);
    } finally {
      getJobSpy.mockRestore();
    }

    // AbortSignal cancels wait immediately with 499
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const abortRes = await waitJobHandler(
      new NextRequest(`https://easyconvert.app/api/v1/jobs/${job.id}/wait?timeout=5`, {
        headers: { Authorization: `Bearer ${ownerKey.secretKey}` },
        signal: controller.signal,
      }),
      { params: Promise.resolve({ id: job.id }) }
    );
    expect(abortRes.status).toBe(499);

    // Transition to completed mid-wait wakes the waiter and returns 200 with terminal state
    setTimeout(() => {
      job.state = 'completed';
      job.progress = 100;
      job.finishedOn = Date.now();
      conversionQueue.emit(`telemetry:${job.id}`, {
        event: 'completed',
        data: { jobId: job.id, progress: 100, state: 'completed' },
      });
    }, 40);
    const doneRes = await waitJobHandler(
      new NextRequest(`https://easyconvert.app/api/v1/jobs/${job.id}/wait?timeout=5`, {
        headers: { Authorization: `Bearer ${ownerKey.secretKey}` },
      }),
      { params: Promise.resolve({ id: job.id }) }
    );
    expect(doneRes.status).toBe(200);
    const doneBody = await doneRes.json();
    expect(doneBody.status).toBe('completed');
    expect(doneBody.tag).toBe('wait-test');
  });

  it('caps GET /api/v1/jobs/{id}/wait at 90 seconds below the edge timeout', async () => {
    const { user, key } = await createTestUserWithKey({
      userId: 'user_wait_cap',
      tier: 'paid',
      scopes: ['convert:read', 'convert:write'],
    });
    const job = await conversionQueue.add('convert', {
      jobId: 'job_wait_cap',
      userId: user.id,
      originalFilename: 'cap.txt',
      sourceFormat: 'txt',
      targetFormat: 'md',
      fileSize: 12,
      options: {},
    });
    const headers = { Authorization: `Bearer ${key.secretKey}` };

    const overCap = await waitJobHandler(
      new NextRequest(`https://easyconvert.app/api/v1/jobs/${job.id}/wait?timeout=90.0001`, { headers }),
      { params: Promise.resolve({ id: job.id }) }
    );
    expect(overCap.status).toBe(400);
    expect((await overCap.json()).detail).toContain('between 0.05 and 90 seconds');

    const oldCap = await waitJobHandler(
      new NextRequest(`https://easyconvert.app/api/v1/jobs/${job.id}/wait?timeout=120`, { headers }),
      { params: Promise.resolve({ id: job.id }) }
    );
    expect(oldCap.status).toBe(400);

    job.state = 'completed';
    job.progress = 100;
    job.finishedOn = Date.now();
    const atCap = await waitJobHandler(
      new NextRequest(`https://easyconvert.app/api/v1/jobs/${job.id}/wait?timeout=90`, { headers }),
      { params: Promise.resolve({ id: job.id }) }
    );
    expect(atCap.status).toBe(200);
    expect((await atCap.json()).status).toBe('completed');
  });

  it('wakes GET /api/v1/jobs/{id}/wait on terminal telemetry and falls back to a coarse 5 s poll when telemetry is missed', async () => {
    const { user, key } = await createTestUserWithKey({
      userId: 'user_wait_wakeup',
      tier: 'paid',
      scopes: ['convert:read', 'convert:write'],
    });
    const job = await conversionQueue.add('convert', {
      jobId: 'job_wait_wakeup',
      userId: user.id,
      originalFilename: 'wake.txt',
      sourceFormat: 'txt',
      targetFormat: 'md',
      fileSize: 12,
      options: {},
    });
    const fallbackJob = await conversionQueue.add('convert', {
      jobId: 'job_wait_fallback',
      userId: user.id,
      originalFilename: 'fallback.txt',
      sourceFormat: 'txt',
      targetFormat: 'md',
      fileSize: 12,
      options: {},
    });
    const headers = { Authorization: `Bearer ${key.secretKey}` };
    const baselineListeners = {
      completed: conversionQueue.listenerCount('completed'),
      failed: conversionQueue.listenerCount('failed'),
      cancelled: conversionQueue.listenerCount('cancelled'),
      progress: conversionQueue.listenerCount('progress'),
    };
    const settle = async (predicate: () => boolean): Promise<void> => {
      for (let step = 0; step < 50 && !predicate(); step++) {
        await vi.advanceTimersByTimeAsync(0);
      }
    };

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const readSpy = vi.spyOn(conversionQueue, 'getJob');
      let woke = false;
      const wakePromise = waitJobHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${job.id}/wait?timeout=5`, { headers }),
        { params: Promise.resolve({ id: job.id }) }
      ).then((res) => {
        woke = true;
        return res;
      });
      await settle(() => readSpy.mock.calls.length >= 1 && conversionQueue.listenerCount(`telemetry:${job.id}`) === 1);
      expect(readSpy.mock.calls.filter(([id]) => id === job.id)).toHaveLength(1);
      expect(woke).toBe(false);

      job.state = 'completed';
      job.progress = 100;
      job.finishedOn = Date.now();
      conversionQueue.emit(`telemetry:${job.id}`, {
        event: 'completed',
        data: { jobId: job.id, progress: 100, state: 'completed' },
      });
      await settle(() => woke);
      expect(woke).toBe(true);
      const wakeRes = await wakePromise;
      expect(wakeRes.status).toBe(200);
      expect((await wakeRes.json()).status).toBe('completed');
      expect(readSpy).toHaveBeenCalledTimes(2);
      expect(conversionQueue.listenerCount(`telemetry:${job.id}`)).toBe(0);
      expect(conversionQueue.listenerCount('completed')).toBe(baselineListeners.completed);
      expect(conversionQueue.listenerCount('failed')).toBe(baselineListeners.failed);
      expect(conversionQueue.listenerCount('cancelled')).toBe(baselineListeners.cancelled);
      expect(conversionQueue.listenerCount('progress')).toBe(baselineListeners.progress);
      readSpy.mockRestore();

      const fallbackSpy = vi.spyOn(conversionQueue, 'getJob');
      let fellBack = false;
      const fallbackPromise = waitJobHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${fallbackJob.id}/wait?timeout=10`, { headers }),
        { params: Promise.resolve({ id: fallbackJob.id }) }
      ).then((res) => {
        fellBack = true;
        return res;
      });
      await settle(
        () =>
          fallbackSpy.mock.calls.length >= 1 &&
          conversionQueue.listenerCount(`telemetry:${fallbackJob.id}`) === 1
      );
      expect(fallbackSpy).toHaveBeenCalledTimes(1);
      fallbackJob.state = 'completed';
      fallbackJob.progress = 100;
      fallbackJob.finishedOn = Date.now();

      await vi.advanceTimersByTimeAsync(4_999);
      expect(fellBack).toBe(false);
      expect(fallbackSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      await settle(() => fellBack);
      expect(fellBack).toBe(true);
      const fallbackRes = await fallbackPromise;
      expect(fallbackRes.status).toBe(200);
      expect((await fallbackRes.json()).status).toBe('completed');
      expect(fallbackSpy).toHaveBeenCalledTimes(2);
      expect(conversionQueue.listenerCount(`telemetry:${fallbackJob.id}`)).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  }, 15_000);

  it('wakes GET /api/v1/jobs/{id}/wait instantaneously for DAG graphs via graph events without waiting for fallback poll', async () => {
    const { user, key } = await createTestUserWithKey({
      userId: 'user_wait_graph_instant',
      tier: 'paid',
      scopes: ['convert:read', 'convert:write'],
    });
    const graphId = `graph_wait_instant_${Date.now()}`;
    const graph: JobGraph = {
      failurePolicy: 'fail_fast',
      nodes: {
        imp: { op: 'import.upload', storageKey: 'uploads/instant.txt' },
        exp: { op: 'export.internal', input: 'imp' },
      },
    };
    await graphScheduler.initGraph(graphId, sealGraph(graphId, graph), { ownerUserId: user.id });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let resolved = false;
      const waitPromise = waitJobHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/wait?timeout=30`, {
          headers: { Authorization: `Bearer ${key.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId }) }
      ).then((res) => {
        resolved = true;
        return res;
      });

      // Let initial status read settle and subscribe
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(resolved).toBe(false);

      // Complete both graph nodes -> instant Pub/Sub wakeup with 0ms fake timer advance!
      await graphScheduler.onNodeCompleted(graphId, 'imp', ['intermediate/a.txt'], 0);
      await graphScheduler.onNodeCompleted(graphId, 'exp', ['results/a.txt'], 0);

      for (let i = 0; i < 40 && !resolved; i++) await Promise.resolve();
      expect(resolved).toBe(true);

      const res = await waitPromise;
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('completed');
    } finally {
      vi.useRealTimers();
      await graphScheduler.deleteGraph(graphId).catch(() => false);
    }
  });

  it('supports DELETE /api/v1/jobs/{id} for terminal failed/cancelled/completed jobs and terminal graphs with strict ownership checks', async () => {
    const { user: owner, key: ownerKey } = await createTestUserWithKey({
      userId: 'user_del_owner',
      tier: 'paid',
      scopes: ['convert:read', 'convert:write'],
    });
    const { key: foreignKey } = await createTestUserWithKey({
      userId: 'user_del_foreign',
      tier: 'paid',
      scopes: ['convert:read', 'convert:write'],
    });

    for (const terminalState of ['completed', 'failed', 'cancelled'] as const) {
      const job = await conversionQueue.add('convert', {
        jobId: `job_del_${terminalState}`,
        userId: owner.id,
        originalFilename: 'x.txt',
        sourceFormat: 'txt',
        targetFormat: 'md',
        fileSize: 5,
        options: {},
      });
      job.state = terminalState;

      // Foreign user cannot delete (404), job remains intact
      const foreignDel = await deleteJobHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${job.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${foreignKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: job.id }) }
      );
      expect(foreignDel.status).toBe(404);
      expect(await conversionQueue.getJob(job.id)).toBeDefined();

      // Owner deletes terminal job -> 200 deleted: true, subsequent GET returns 404
      const ownerDel = await deleteJobHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${job.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${ownerKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: job.id }) }
      );
      expect(ownerDel.status).toBe(200);
      const delBody = await ownerDel.json();
      expect(delBody.deleted).toBe(true);
      expect(delBody.cancelled).toBe(false);
      expect(delBody.status).toBe('deleted');

      const afterGet = await getJobHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${job.id}`, {
          headers: { Authorization: `Bearer ${ownerKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: job.id }) }
      );
      expect(afterGet.status).toBe(404);
    }

    // Terminal graph job cleanup: deletes live retained graph outputs immediately while preserving user uploads and held results.
    const graphId = 'graph_del_terminal';
    const userUploadKey = `uploads/${owner.id}/keep-input.txt`;
    const graphIntermediateKey = `intermediate/${graphId}/conv/0/test.md`;
    const graphResultKey = `results/${graphId}/out/0/test.md`;
    const heldResultKey = `results/${graphId}/out/1/held.md`;
    await storageProvider.saveObject(userUploadKey, Buffer.from('user-input'), 'text/plain', 'keep-input.txt');
    await storageProvider.saveObject(graphIntermediateKey, Buffer.from('# mid'), 'text/markdown', 'test.md');
    await saveRetainedResult(storageProvider, graphResultKey, Buffer.from('# final'), 'text/markdown', 'test.md');
    await saveRetainedResult(storageProvider, heldResultKey, Buffer.from('# held'), 'text/markdown', 'held.md');
    expect(await holdResultForJob(heldResultKey, 'other_active_job')).toBe(true);

    const rawGraph = {
      failurePolicy: 'fail_fast' as const,
      nodes: {
        src: { id: 'src', op: 'import.upload' as const, storageKey: userUploadKey },
        conv: { id: 'conv', op: 'convert' as const, input: 'src', targetFormat: 'md' },
        out: { id: 'out', op: 'export.internal' as const, input: 'conv' },
      },
    };
    await graphScheduler.initGraph(graphId, sealGraph(graphId, rawGraph), {
      ownerUserId: owner.id,
      originalFilename: 'keep-input.txt',
      sourceFormat: 'txt',
      targetFormat: 'md',
    });
    await graphScheduler.onNodeCompleted(graphId, 'src', [userUploadKey], 0);
    await graphScheduler.onNodeCompleted(graphId, 'conv', [graphIntermediateKey], 1);
    await graphScheduler.onNodeCompleted(graphId, 'out', [graphResultKey, heldResultKey], 2);
    expect((await graphScheduler.getGraphState(graphId))?.status).toBe('completed');

    const delGraphRes = await deleteJobHandler(
      new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerKey.secretKey}` },
      }),
      { params: Promise.resolve({ id: graphId }) }
    );
    expect(delGraphRes.status).toBe(200);
    const delGraphBody = await delGraphRes.json();
    expect(delGraphBody.deleted).toBe(true);
    expect(await graphScheduler.getGraphState(graphId)).toBeUndefined();

    // Non-expired graph outputs are removed immediately and forgotten from retention; uploads and held artifacts stay intact.
    expect(await storageProvider.getObject(graphIntermediateKey)).toBeUndefined();
    expect(await storageProvider.getObject(graphResultKey)).toBeUndefined();
    expect(await resultAvailability(graphResultKey)).toBeUndefined();
    expect((await storageProvider.getObject(userUploadKey))?.buffer.toString('utf-8')).toBe('user-input');
    expect((await storageProvider.getObject(heldResultKey))?.buffer.toString('utf-8')).toBe('# held');
    await releaseResultHold(heldResultKey, 'other_active_job');
    await storageProvider.deleteObject(userUploadKey);
    await storageProvider.deleteObject(heldResultKey);
  });

  it('validates depends_on cycle detection and enforces ordering without artifact forwarding', async () => {
    // 1. Cycle through depends_on must be rejected
    const cyclicTranslation = namedTasksToJobGraph({
      a: { operation: 'import/upload', storage_key: 'uploads/a.txt', depends_on: 'b' },
      b: { operation: 'convert', input: 'a', output_format: 'md' },
    });
    expect(cyclicTranslation.ok).toBe(true);
    if (!cyclicTranslation.ok) return;
    const cyclicValidation = validateJobGraph(cyclicTranslation.graph);
    expect(cyclicValidation.valid).toBe(false);
    expect(cyclicValidation.errors.some((e) => e.code === 'CYCLE_DETECTED')).toBe(true);

    // 2. Self cycle via depends_on must be rejected
    const selfCyclic = namedTasksToJobGraph({
      a: { operation: 'import/upload', storage_key: 'uploads/a.txt', depends_on: 'a' },
      b: { operation: 'convert', input: 'a', output_format: 'md' },
    });
    expect(selfCyclic.ok).toBe(true);
    if (!selfCyclic.ok) return;
    const selfValidation = validateJobGraph(selfCyclic.graph);
    expect(selfValidation.valid).toBe(false);
    expect(selfValidation.errors.some((e) => e.code === 'SELF_CYCLE_DETECTED')).toBe(true);

    // 3. Valid depends_on enforces execution order: node "second" waits for "first" without receiving first's artifact
    const orderedTranslation = namedTasksToJobGraph({
      first_in: { operation: 'import/upload', storage_key: 'uploads/first.txt' },
      first_conv: { operation: 'convert', input: 'first_in', output_format: 'md' },
      second_in: { operation: 'import/upload', storage_key: 'uploads/second.txt', depends_on: 'first_conv' },
      second_conv: { operation: 'convert', input: 'second_in', output_format: 'md' },
      out: { operation: 'export/url', input: ['first_conv', 'second_conv'] },
    });
    expect(orderedTranslation.ok).toBe(true);
    if (!orderedTranslation.ok) return;
    const orderedValidation = validateJobGraph(orderedTranslation.graph);
    expect(orderedValidation.valid).toBe(true);

    const graphId = 'graph_depends_on_order';
    const sealed = sealGraph(graphId, orderedTranslation.graph as any);
    await graphScheduler.initGraph(graphId, sealed, {
      ownerUserId: 'user_dep',
      originalFilename: 'first.txt',
      sourceFormat: 'txt',
      targetFormat: 'md',
    });

    // Only first_in is initially ready; second_in is still pending because it depends_on first_conv
    const s0 = (await graphScheduler.getGraphState(graphId))!;
    expect(s0.nodes.first_in.status).toBe('waiting');
    expect(s0.nodes.second_in.status).toBe('pending');

    await graphScheduler.onNodeCompleted(graphId, 'first_in', ['uploads/first.txt'], 0);
    const s1 = (await graphScheduler.getGraphState(graphId))!;
    expect(s1.nodes.first_conv.status).toBe('waiting');
    expect(s1.nodes.second_in.status).toBe('pending');

    await graphScheduler.onNodeCompleted(graphId, 'first_conv', ['intermediate/first.md'], 1);
    const s2 = (await graphScheduler.getGraphState(graphId))!;
    expect(s2.nodes.second_in.status).toBe('waiting');
  });

  it('sanitizes task filename against path traversal, applies input_format override, and supports export/url inline & archive_multiple_files', async () => {
    const { user, key } = await createTestUserWithKey({
      userId: 'user_v2_exec',
      tier: 'paid',
      scopes: ['convert:read', 'convert:write', 'storage:download'],
    });

    // Store an ambiguous-extension CSV payload ("raw_upload" without .csv extension)
    const rawKey = `uploads/${user.id}/raw_upload`;
    await storageProvider.saveObject(
      rawKey,
      Buffer.from('name,age\nAlice,30\nBob,25\n', 'utf8'),
      'application/octet-stream',
      'raw_upload'
    );

    const translation = namedTasksToJobGraph({
      in_raw: { operation: 'import/upload', storage_key: rawKey, input_format: 'csv' },
      conv_json: {
        operation: 'convert',
        input: 'in_raw',
        output_format: 'json',
        input_format: 'csv',
        filename: '../../etc/../../safe-report.json',
      },
      conv_pdf: {
        operation: 'convert',
        input: 'in_raw',
        output_format: 'pdf',
        input_format: 'csv',
        filename: 'summary.pdf',
      },
      exp_zip: {
        operation: 'export/url',
        input: ['conv_json', 'conv_pdf'],
        archive_multiple_files: true,
        filename: '../nested/bundle-out.zip',
      },
      exp_inline: {
        operation: 'export/url',
        input: 'conv_pdf',
        inline: true,
      },
    });
    expect(translation.ok).toBe(true);
    if (!translation.ok) return;

    const validation = validateJobGraph(translation.graph);
    expect(validation.valid).toBe(true);

    const graphId = 'graph_v2_features';
    const sealed = sealGraph(graphId, translation.graph as any);
    await graphScheduler.initGraph(graphId, sealed, {
      ownerUserId: user.id,
      originalFilename: 'raw_upload',
      sourceFormat: 'csv',
      targetFormat: 'json',
      namedTasks: true,
    });

    const runNode = async (nodeId: string, inputs: string[]) => {
      const node = sealed.nodes[nodeId];
      const fakeJob = {
        id: `${graphId}:${nodeId}`,
        data: {
          jobId: `${graphId}:${nodeId}`,
          userId: user.id,
          graphId,
          graphNodeId: nodeId,
          graphNode: node,
          inputArtifacts: inputs,
          originalFilename: 'raw_upload',
          sourceFormat: 'csv',
          targetFormat: 'json',
          fileSize: 25,
          options: {},
        },
        signal: new AbortController().signal,
        opts: { attempts: 1 },
        attemptsMade: 1,
        log: async () => undefined,
        updateProgress: async () => undefined,
      } as any;
      return processGraphNodeJob(fakeJob, undefined, storageProvider);
    };

    const inRes = await runNode('in_raw', []);
    const jsonRes = await runNode('conv_json', [inRes.resultKey]);
    expect(jsonRes.filename).toBe('safe-report.json');
    expect(jsonRes.resultKey).not.toContain('..');
    const jsonStored = await storageProvider.getObject(jsonRes.resultKey);
    expect(jsonStored).toBeDefined();
    expect(JSON.parse(jsonStored!.buffer.toString('utf8'))).toEqual([
      { name: 'Alice', age: '30' },
      { name: 'Bob', age: '25' },
    ]);

    const pdfRes = await runNode('conv_pdf', [inRes.resultKey]);
    expect(pdfRes.filename).toBe('summary.pdf');

    // archive_multiple_files bundles both outputs into one ZIP under sanitized filename
    const zipExport = await runNode('exp_zip', [jsonRes.resultKey, pdfRes.resultKey]);
    expect(zipExport.filename).toBe('bundle-out.zip');
    expect(zipExport.mimeType).toBe('application/zip');
    const zipStored = await storageProvider.getObject(zipExport.resultKey);
    expect(zipStored).toBeDefined();
    const extracted = await extractZipArchive(zipStored!.buffer);
    expect(extracted.map((e) => e.filename).sort()).toEqual(['safe-report.json', 'summary.pdf']);

    // inline: true appends ?inline=1 to kept download URLs in namedTaskReports
    const inlineExport = await runNode('exp_inline', [pdfRes.resultKey]);
    const finalState = await graphScheduler.getGraphState(graphId);
    expect(finalState).toBeDefined();
    const reports = namedTaskReports(finalState!);
    expect(reports.exp_inline.result?.files[0]?.downloadUrl).toMatch(/\?inline=1$/);

    // Download route honors ?inline=1 for safe application/pdf, and refuses inline for active text/html
    const inlineDownloadRes = await storageDownloadHandler(
      new NextRequest(`https://easyconvert.app/api/storage/file/${encodeURIComponent(inlineExport.resultKey)}?inline=1`, {
        headers: { Authorization: `Bearer ${key.secretKey}` },
      }),
      { params: Promise.resolve({ key: inlineExport.resultKey.split('/') }) }
    );
    expect(inlineDownloadRes.status).toBe(200);
    expect(inlineDownloadRes.headers.get('content-disposition')).toBe(inlineContentDisposition('summary.pdf'));
    expect(inlineDownloadRes.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(inlineDownloadRes.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'self'");
    expect(inlineDownloadRes.headers.get('x-content-type-options')).toBe('nosniff');

    // Security check: active MIME types are NEVER inlined even when ?inline=1 is requested
    const htmlKey = `conversions/${user.id}/xss.html`;
    await storageProvider.saveObject(htmlKey, Buffer.from('<script>alert(1)</script>', 'utf8'), 'text/html', 'xss.html');
    const htmlDownloadRes = await storageDownloadHandler(
      new NextRequest(`https://easyconvert.app/api/storage/file/${encodeURIComponent(htmlKey)}?inline=1`, {
        headers: { Authorization: `Bearer ${key.secretKey}` },
      }),
      { params: Promise.resolve({ key: htmlKey.split('/') }) }
    );
    expect(htmlDownloadRes.status).toBe(200);
    expect(htmlDownloadRes.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(htmlDownloadRes.headers.get('x-frame-options')).toBe('DENY');
    expect(htmlDownloadRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

    expect(isSafeInlineMimeType('application/pdf')).toBe(true);
    expect(isSafeInlineMimeType('image/png')).toBe(true);
    expect(isSafeInlineMimeType('text/plain')).toBe(true);
    expect(isSafeInlineMimeType('text/html')).toBe(false);
    expect(isSafeInlineMimeType('image/svg+xml')).toBe(false);
    expect(isSafeInlineMimeType('application/javascript')).toBe(false);
  });

  it('applies sanitized task-level filename to metadata and pdf.protect nodes', async () => {
    const { user } = await createTestUserWithKey({ userId: 'node-filenames' });
    const pdfDoc = await (await import('pdf-lib')).PDFDocument.create();
    pdfDoc.addPage([200, 200]);
    const pdfBytes = Buffer.from(await pdfDoc.save());
    const graphId = `g_fn_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const rawKey = `uploads/${user.id}/${graphId}/src.pdf`;
    await storageProvider.saveObject(rawKey, pdfBytes, 'application/pdf', 'src.pdf');

    const graph: JobGraph = {
      nodes: {
        imp: { op: 'import.upload', storageKey: rawKey },
        meta: { op: 'metadata', input: 'imp', filename: '../../custom-meta.json' },
        prot: {
          op: 'pdf.protect',
          input: 'imp',
          filename: '../locked-report.pdf',
          options: { protect: { userPassword: 'pw123' } },
        },
      },
      failurePolicy: 'fail_fast',
    };
    const sealed = sealGraph(graphId, graph as never);
    await graphScheduler.initGraph(graphId, sealed, { ownerUserId: user.id });

    const runNode = (nodeId: string, inputs: string[]) =>
      processGraphNodeJob(
        {
          id: `${graphId}:${nodeId}`,
          name: 'graph-node',
          data: {
            jobId: `${graphId}:${nodeId}`,
            userId: user.id,
            graphId,
            graphNodeId: nodeId,
            graphNode: sealed.nodes[nodeId],
            inputArtifacts: inputs,
            originalFilename: 'src.pdf',
            sourceFormat: 'pdf',
            targetFormat: 'pdf',
            fileSize: pdfBytes.length,
            options: {},
          },
          signal: new AbortController().signal,
          opts: { attempts: 1 },
          attemptsMade: 1,
          log: async () => undefined,
          updateProgress: async () => undefined,
        } as any,
        undefined,
        storageProvider
      );

    const impRes = await runNode('imp', []);
    const metaRes = await runNode('meta', [impRes.resultKey]);
    expect(metaRes.filename).toBe('custom-meta.json');
    expect(metaRes.resultKey).not.toContain('..');

    const protRes = await runNode('prot', [impRes.resultKey]);
    expect(protRes.filename).toBe('locked-report.pdf');
    expect(protRes.resultKey).not.toContain('..');
  });

  it('exposes waiting_reason/waiting_on on GET /api/v1/jobs/{id} and enforces per-node /cancel and /retry contracts', async () => {
    const { user: owner, key: writeKey } = await createTestUserWithKey({
      userId: 'user_node_ctrl_owner',
      tier: 'paid',
      scopes: ['convert:read', 'convert:write'],
    });
    const readOnlyKey = await redisKeyStore.generateApiKey(owner.id, 'Read only', {
      scopes: ['convert:read'],
    });
    const sandboxKey = await redisKeyStore.generateApiKey(owner.id, 'Sandbox key', {
      scopes: ['convert:read', 'convert:write'],
      sandbox: true,
    });
    const { key: foreignKey } = await createTestUserWithKey({
      userId: 'user_node_ctrl_foreign',
      tier: 'paid',
      scopes: ['convert:read', 'convert:write'],
    });

    const graphId = `g_ctrl_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const upKey = `intermediate/${graphId}/imp/0/doc.txt`;
    await storageProvider.saveObject(upKey, Buffer.from('hello'), 'text/plain', 'doc.txt');

    const graph: JobGraph = {
      failurePolicy: 'continue',
      nodes: {
        imp: { op: 'import.upload', storageKey: upKey },
        branch_a: { op: 'convert', input: 'imp', targetFormat: 'pdf' },
        branch_a_exp: { op: 'export.internal', input: 'branch_a' },
        branch_b: { op: 'convert', input: 'imp', targetFormat: 'html' },
        branch_b_exp: { op: 'export.internal', input: 'branch_b' },
      },
    };
    await graphScheduler.initGraph(graphId, sealGraph(graphId, graph), {
      ownerUserId: owner.id,
      namedTasks: true,
    });

    try {
      // 1. GET /api/v1/jobs/{id} derives waiting_reason & waiting_on on both `nodes` and `tasks`
      const statusRes = await getJobHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}`, {
          headers: { Authorization: `Bearer ${readOnlyKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId }) }
      );
      expect(statusRes.status).toBe(200);
      const statusBody = await statusRes.json();
      expect(statusBody.nodes.imp.waiting_reason).toBe('queue');
      expect(statusBody.nodes.imp.waiting_on).toBeUndefined();
      expect(statusBody.nodes.branch_a.waiting_reason).toBe('dependencies');
      expect(statusBody.nodes.branch_a.waiting_on).toEqual(['imp']);
      expect(statusBody.tasks.imp.waiting_reason).toBe('queue');
      expect(statusBody.tasks.branch_a.waiting_reason).toBe('dependencies');
      expect(statusBody.tasks.branch_a.waiting_on).toEqual(['imp']);

      // Complete imp so branch_a and branch_b are waiting
      await graphScheduler.onNodeCompleted(graphId, 'imp', [upKey], 0);

      // 2. Existing DELETE /api/v1/jobs/{graphId}:{nodeId} 409 contract stays intact
      const delNodeJobRes = await deleteJobHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}:branch_a`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${writeKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: `${graphId}:branch_a` }) }
      );
      expect(delNodeJobRes.status).toBe(409);

      // 3. Scope enforcement (403 on read-only key) & tenant isolation (404 for foreign tenant)
      const cancelForbidden = await cancelNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_a/cancel`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${readOnlyKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'branch_a' }) }
      );
      expect(cancelForbidden.status).toBe(403);

      const cancelForeign = await cancelNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_a/cancel`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${foreignKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'branch_a' }) }
      );
      expect(cancelForeign.status).toBe(404);

      const cancelMissingNode = await cancelNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/no_such_node/cancel`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${writeKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'no_such_node' }) }
      );
      expect(cancelMissingNode.status).toBe(404);

      const cancelSandboxMismatch = await cancelNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_a/cancel`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${sandboxKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'branch_a' }) }
      );
      expect(cancelSandboxMismatch.status).toBe(409);
      expect((await cancelSandboxMismatch.json()).code).toBe('sandbox_mode_mismatch');

      // 4. Cancel branch_a -> 200, skips branch_a_exp, keeps branch_b running
      const cancelOk = await cancelNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_a/cancel`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${writeKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'branch_a' }) }
      );
      expect(cancelOk.status).toBe(200);
      const cancelBody = await cancelOk.json();
      expect(cancelBody).toMatchObject({
        success: true,
        jobId: graphId,
        nodeId: 'branch_a',
        status: 'cancelled',
        graphStatus: 'running',
        graphFinished: false,
        skippedNodes: ['branch_a_exp'],
      });

      // Repeating cancel on already-cancelled node -> 409
      const cancelAgain = await cancelNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_a/cancel`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${writeKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'branch_a' }) }
      );
      expect(cancelAgain.status).toBe(409);

      // 5. Retry controls: read-only -> 403, foreign -> 404, sandbox mismatch -> 409, disk full -> 503
      const retryForbidden = await retryNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_a/retry`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${readOnlyKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'branch_a' }) }
      );
      expect(retryForbidden.status).toBe(403);

      const retryForeign = await retryNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_a/retry`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${foreignKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'branch_a' }) }
      );
      expect(retryForeign.status).toBe(404);

      const retrySandboxMismatch = await retryNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_a/retry`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${sandboxKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'branch_a' }) }
      );
      expect(retrySandboxMismatch.status).toBe(409);
      expect((await retrySandboxMismatch.json()).code).toBe('sandbox_mode_mismatch');

      setDiskProbe(async () => 99);
      try {
        const retryDiskFull = await retryNodeHandler(
          new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_a/retry`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${writeKey.secretKey}` },
          }),
          { params: Promise.resolve({ id: graphId, nodeId: 'branch_a' }) }
        );
        expect(retryDiskFull.status).toBe(503);
      } finally {
        setDiskProbe(undefined);
      }

      // 6. Retry branch_a with valid upstream output -> 202 Accepted, restores branch_a_exp & re-enqueues fresh queue job
      const retryOk = await retryNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_a/retry`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${writeKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'branch_a' }) }
      );
      expect(retryOk.status).toBe(202);
      expect(retryOk.headers.get('location')).toBe(`/api/v1/jobs/${graphId}`);
      const retryBody = await retryOk.json();
      expect(retryBody).toMatchObject({
        success: true,
        jobId: graphId,
        nodeId: 'branch_a',
        status: 'waiting',
        graphStatus: 'running',
        restoredNodes: ['branch_a_exp'],
        statusUrl: `/api/v1/jobs/${graphId}`,
      });

      // Verify the old cancelled queue job was replaced with a fresh waiting job!
      const requeuedJob = await conversionQueue.getJob(`${graphId}:branch_a`);
      expect(requeuedJob).toBeDefined();
      expect(requeuedJob?.state).toBe('waiting');

      // 7. Fail branch_b and delete upstream object -> retry returns 410 Gone
      await graphScheduler.onNodeFailed(graphId, 'branch_b', 'transient fail');
      await storageProvider.deleteObject(upKey);
      const retryGone = await retryNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_b/retry`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${writeKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'branch_b' }) }
      );
      expect(retryGone.status).toBe(410);
      expect((await retryGone.json()).code).toBe('input_unavailable');

      // 8. Finish graph (cancel remaining branch_a) -> retry on terminal graph returns 409 graph_terminal + retryUrl
      const cancelFinish = await cancelNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_a/cancel`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${writeKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'branch_a' }) }
      );
      expect(cancelFinish.status).toBe(200);
      expect((await cancelFinish.json()).graphStatus).toBe('completed');

      const retryTerminal = await retryNodeHandler(
        new NextRequest(`https://easyconvert.app/api/v1/jobs/${graphId}/nodes/branch_b/retry`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${writeKey.secretKey}` },
        }),
        { params: Promise.resolve({ id: graphId, nodeId: 'branch_b' }) }
      );
      expect(retryTerminal.status).toBe(409);
      const terminalBody = await retryTerminal.json();
      expect(terminalBody.code).toBe('graph_terminal');
      expect(terminalBody.retryUrl).toBe(`/api/v1/jobs/${graphId}/retry`);
    } finally {
      await graphScheduler.deleteGraph(graphId).catch(() => false);
      await Promise.resolve(storageProvider.deleteObject(upKey)).catch(() => false);
    }
  });
});
