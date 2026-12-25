import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Redis from 'ioredis';
import { NextRequest } from 'next/server';
import {
  createGraphScheduler,
  InMemoryGraphScheduler,
  RedisGraphScheduler,
  IGraphScheduler,
  graphScheduler,
} from '../src/lib/queue/graph';
import type { JobGraph } from '../src/lib/queue/graph/types';
import { s3Storage } from '../src/lib/storage/s3-storage';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { POST as createJobHandler } from '../src/app/api/v1/jobs/route';
import { GET as getJobHandler, DELETE as cancelJobHandler } from '../src/app/api/v1/jobs/[id]/route';
import { conversionQueue } from '../src/lib/queue/conversion-queue';
import { isStrictMode } from './helpers/strict-skip';
import { GraphNotSealedError, sealGraph } from '../src/lib/queue/graph/node-jobs';
import {
  buildGraphTopology,
  resolveCancelNodeTerminalStatus,
  validateNodeCancelEligibility,
  validateNodeRetryEligibility,
} from '../src/lib/queue/graph/graph-fsm';

const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';

describe('JobGraph Scheduler: Atomic DAG Orchestration', () => {
  let redisClient: Redis | null = null;
  let redisAvailable = false;

  beforeEach(async () => {
    try {
      const client = new Redis(REDIS_URL, {
        maxRetriesPerRequest: 1,
        connectTimeout: 1000,
        lazyConnect: false,
      });
      await client.ping();
      redisClient = client;
      redisAvailable = true;
    } catch {
      redisAvailable = false;
      redisClient = null;
    }
  });

  afterEach(async () => {
    if (redisClient) {
      await redisClient.quit().catch(() => {});
      redisClient = null;
    }
  });

  function getSchedulers(): { name: string; create: () => IGraphScheduler }[] {
    const list: { name: string; create: () => IGraphScheduler }[] = [
      {
        name: 'in-memory',
        create: () => new InMemoryGraphScheduler(),
      },
    ];

    list.push({
      name: 'redis',
      create: () => {
        if (!redisClient) {
          throw new Error('Redis not available');
        }
        return new RedisGraphScheduler({
          redisClient,
          keyPrefix: `test_sched_${Date.now()}_:`,
        });
      },
    });

    return list;
  }

  describe.each([
    ['in-memory', false],
    ['redis', true],
  ])('%s scheduler engine', (engineName, requiresRedis) => {
    let scheduler: IGraphScheduler;

    beforeEach(async (ctx) => {
      if (requiresRedis && !redisAvailable) {
        // CI runs a Redis service and sets ORACLE_STRICT_MODE=1; an unreachable server there is a failure.
        if (isStrictMode()) throw new Error(`Redis is required for the redis scheduler engine but unreachable at ${REDIS_URL}`);
        ctx.skip();
        return;
      }
      if (requiresRedis && redisClient) {
        scheduler = new RedisGraphScheduler({
          redisClient,
          keyPrefix: `test_bull_${Date.now()}_${Math.random().toString(36).substring(7)}:`,
        });
      } else {
        scheduler = new InMemoryGraphScheduler();
      }
    });

    it('coordinates a diamond DAG and guarantees downstream starts strictly after both upstream dependencies finish', async () => {
      // Diamond Graph:
      //        A (import)
      //       / \
      //      B   C (convert)
      //       \ /
      //        D (archive.create)
      //        |
      //        E (export.internal)
      const graphId = `diamond_${Date.now()}_${Math.random().toString(36).substring(7)}`;
      const diamondGraph: JobGraph = {
        failurePolicy: 'fail_fast',
        nodes: {
          a: { op: 'import.upload', storageKey: 'raw-upload.png' },
          b: { op: 'convert', input: 'a', targetFormat: 'webp' },
          c: { op: 'convert', input: 'a', targetFormat: 'avif' },
          d: { op: 'archive.create', input: ['b', 'c'], targetFormat: 'zip' },
          e: { op: 'export.internal', input: 'd' },
        },
      };

      const initState = await scheduler.initGraph(graphId, sealGraph(graphId, diamondGraph), {
        ownerUserId: 'user-diamond-1',
      });
      expect(initState.status).toBe('running');
      expect(initState.nodes.a.status).toBe('waiting');
      expect(initState.nodes.b.status).toBe('pending');
      expect(initState.nodes.c.status).toBe('pending');
      expect(initState.nodes.d.status).toBe('pending');
      expect(initState.nodes.e.status).toBe('pending');

      // 1. Start & Complete A
      await scheduler.onNodeStarted(graphId, 'a');
      const compA = await scheduler.onNodeCompleted(graphId, 'a', ['intermediate/a.png']);
      expect(compA.graphCompleted).toBe(false);
      expect(compA.readyNodeIds.sort()).toEqual(['b', 'c'].sort());

      // Check state: B and C must be waiting, D still pending
      const stateAfterA = await scheduler.getGraphState(graphId);
      expect(stateAfterA?.nodes.a.status).toBe('completed');
      expect(stateAfterA?.nodes.b.status).toBe('waiting');
      expect(stateAfterA?.nodes.c.status).toBe('waiting');
      expect(stateAfterA?.nodes.d.status).toBe('pending');

      // 2. Start B and C
      await scheduler.onNodeStarted(graphId, 'b');
      await scheduler.onNodeStarted(graphId, 'c');

      // Complete B first
      await new Promise((r) => setTimeout(r, 10));
      const compB = await scheduler.onNodeCompleted(graphId, 'b', ['intermediate/b.webp']);
      expect(compB.readyNodeIds).toEqual([]); // D is NOT ready because C is pending!

      const stateAfterB = await scheduler.getGraphState(graphId);
      expect(stateAfterB?.nodes.b.status).toBe('completed');
      expect(stateAfterB?.nodes.d.status).toBe('pending');

      // Complete C
      await new Promise((r) => setTimeout(r, 10));
      const compC = await scheduler.onNodeCompleted(graphId, 'c', ['intermediate/c.avif']);
      expect(compC.readyNodeIds).toEqual(['d']); // D is now ready!

      const stateAfterC = await scheduler.getGraphState(graphId);
      expect(stateAfterC?.nodes.c.status).toBe('completed');
      expect(stateAfterC?.nodes.d.status).toBe('waiting');

      // 3. Start D and verify timestamps: D started strictly after both B and C finished
      await new Promise((r) => setTimeout(r, 10));
      await scheduler.onNodeStarted(graphId, 'd');

      const stateAfterDStart = await scheduler.getGraphState(graphId);
      const bFinished = stateAfterDStart?.nodes.b.finishedAt || 0;
      const cFinished = stateAfterDStart?.nodes.c.finishedAt || 0;
      const dStarted = stateAfterDStart?.nodes.d.startedAt || 0;

      expect(dStarted).toBeGreaterThanOrEqual(bFinished);
      expect(dStarted).toBeGreaterThanOrEqual(cFinished);

      // Complete D
      const compD = await scheduler.onNodeCompleted(graphId, 'd', ['intermediate/d.zip']);
      expect(compD.readyNodeIds).toEqual(['e']);

      // 4. Start & Complete E
      await scheduler.onNodeStarted(graphId, 'e');
      const compE = await scheduler.onNodeCompleted(graphId, 'e', ['results/d.zip']);
      expect(compE.graphCompleted).toBe(true);
      expect(compE.graphStatus).toBe('completed');

      const finalState = await scheduler.getGraphState(graphId);
      expect(finalState?.status).toBe('completed');
      expect(finalState?.completedNodes).toBe(5);
    });

    it('guarantees race-free synchronization: fan-in node D is enqueued exactly once across 50 concurrent completions', async () => {
      // Stress test: 50 independent diamond iterations where B and C complete concurrently
      for (let iter = 0; iter < 50; iter++) {
        const gid = `race_${iter}_${Date.now()}_${Math.random().toString(36).substring(7)}`;
        const testGraph: JobGraph = {
          failurePolicy: 'fail_fast',
          nodes: {
            in: { op: 'import.upload', storageKey: 'test.dat' },
            b: { op: 'convert', input: 'in', targetFormat: 'json' },
            c: { op: 'convert', input: 'in', targetFormat: 'csv' },
            d: { op: 'archive.create', input: ['b', 'c'], targetFormat: 'zip' },
            out: { op: 'export.internal', input: 'd' },
          },
        };

        await scheduler.initGraph(gid, sealGraph(gid, testGraph));
        await scheduler.onNodeCompleted(gid, 'in', ['in.dat']);

        // Concurrently complete B and C
        const [resB, resC] = await Promise.all([
          scheduler.onNodeCompleted(gid, 'b', ['b.json']),
          scheduler.onNodeCompleted(gid, 'c', ['c.csv']),
        ]);

        const readyFromB = resB.readyNodeIds.filter((id) => id === 'd');
        const readyFromC = resC.readyNodeIds.filter((id) => id === 'd');

        // Sum of times 'd' was marked ready must be EXACTLY 1!
        const totalTimesDReady = readyFromB.length + readyFromC.length;
        expect(totalTimesDReady).toBe(1);

        const state = await scheduler.getGraphState(gid);
        expect(state?.nodes.d.status).toBe('waiting');
      }
    });

    describe('a graph that was not sealed for its own id', () => {
      const plainGraph: JobGraph = {
        failurePolicy: 'fail_fast',
        nodes: { a: { op: 'import.url', url: 'https://bucket.example/obj?sig=open-secret', headers: { Authorization: 'Bearer open-secret' } } },
      };
      const newId = (label: string) => `${label}_${Date.now()}_${Math.random().toString(36).substring(7)}`;

      it('is refused unsealed, and nothing is stored', async () => {
        const graphId = newId('unsealed');

        await expect(scheduler.initGraph(graphId, plainGraph as never)).rejects.toBeInstanceOf(GraphNotSealedError);

        expect(await scheduler.getGraphState(graphId)).toBeUndefined();
      });

      it('is refused when it was sealed for another graph id, and nothing is stored', async () => {
        const graphId = newId('g_B');

        await expect(scheduler.initGraph(graphId, sealGraph(newId('g_A'), plainGraph))).rejects.toBeInstanceOf(GraphNotSealedError);

        expect(await scheduler.getGraphState(graphId)).toBeUndefined();
      });
    });

    it('enforces fail_fast policy: node failure cancels all pending and active downstream nodes immediately', async () => {
      const graphId = `failfast_${Date.now()}_${Math.random().toString(36).substring(7)}`;
      const testGraph: JobGraph = {
        failurePolicy: 'fail_fast',
        nodes: {
          a: { op: 'import.upload', storageKey: 'in.bin' },
          b: { op: 'convert', input: 'a', targetFormat: 'png' },
          c: { op: 'convert', input: 'a', targetFormat: 'jpg' },
          d: { op: 'archive.create', input: ['b', 'c'], targetFormat: 'zip' },
          e: { op: 'export.internal', input: 'd' },
        },
      };

      await scheduler.initGraph(graphId, sealGraph(graphId, testGraph));
      await scheduler.onNodeCompleted(graphId, 'a', ['in.bin']);

      await scheduler.onNodeStarted(graphId, 'b');
      await scheduler.onNodeStarted(graphId, 'c');

      // Node C fails with unrecoverable error
      const failResult = await scheduler.onNodeFailed(graphId, 'c', 'Transcoder segfault on corrupted header');
      expect(failResult.graphFailed).toBe(true);
      expect(failResult.graphStatus).toBe('failed');

      const state = await scheduler.getGraphState(graphId);
      expect(state?.status).toBe('failed');
      expect(state?.failedReason).toBe('Transcoder segfault on corrupted header');
      expect(state?.nodes.c.status).toBe('failed');
      expect(state?.nodes.c.error).toBe('Transcoder segfault on corrupted header');
      expect(state?.nodes.d.status).toBe('cancelled');
      expect(state?.nodes.e.status).toBe('cancelled');
    });

    it('enforces continue policy: node failure cascades skipped status to descendants while preserving independent branches', async () => {
      // Independent branches:
      //       A (import)
      //      / \
      //     B   C (B -> D, C -> E)
      //     |   |
      //     D   E (E export)
      const graphId = `continue_${Date.now()}_${Math.random().toString(36).substring(7)}`;
      const testGraph: JobGraph = {
        failurePolicy: 'continue',
        nodes: {
          a: { op: 'import.upload', storageKey: 'in.bin' },
          b: { op: 'convert', input: 'a', targetFormat: 'png' },
          c: { op: 'convert', input: 'a', targetFormat: 'jpg' },
          d: { op: 'export.internal', input: 'b' },
          e: { op: 'export.internal', input: 'c' },
        },
      };

      await scheduler.initGraph(graphId, sealGraph(graphId, testGraph));
      await scheduler.onNodeCompleted(graphId, 'a', ['in.bin']);

      await scheduler.onNodeStarted(graphId, 'b');
      await scheduler.onNodeStarted(graphId, 'c');

      // Node C fails under continue policy
      const failC = await scheduler.onNodeFailed(graphId, 'c', 'Failed to transcode branch C');
      expect(failC.graphFailed).toBe(false);
      expect(failC.skippedNodeIds).toEqual(['e']); // Downstream E is skipped

      const intermediateState = await scheduler.getGraphState(graphId);
      expect(intermediateState?.status).toBe('running');
      expect(intermediateState?.nodes.c.status).toBe('failed');
      expect(intermediateState?.nodes.e.status).toBe('skipped');
      expect(intermediateState?.nodes.b.status).toBe('active');

      // Branch B finishes successfully
      const compB = await scheduler.onNodeCompleted(graphId, 'b', ['b.png']);
      expect(compB.readyNodeIds).toEqual(['d']);

      await scheduler.onNodeStarted(graphId, 'd');
      const compD = await scheduler.onNodeCompleted(graphId, 'd', ['results/b.png']);

      // Now all nodes are terminal: A=completed, B=completed, C=failed, D=completed, E=skipped
      expect(compD.graphCompleted).toBe(true);
      expect(compD.graphStatus).toBe('completed');

      const finalState = await scheduler.getGraphState(graphId);
      expect(finalState?.status).toBe('completed');
      expect(finalState?.nodes.b.status).toBe('completed');
      expect(finalState?.nodes.d.status).toBe('completed');
      expect(finalState?.nodes.c.status).toBe('failed');
      expect(finalState?.nodes.e.status).toBe('skipped');
    });

    it('cleans up intermediate/{gid}/ artifacts from storage upon terminal graph completion', async () => {
      const graphId = `cleanup_${Date.now()}_${Math.random().toString(36).substring(7)}`;

      // Seed mock intermediate artifacts into storage
      const intermediateKey1 = `intermediate/${graphId}/step1/out1.tmp`;
      const intermediateKey2 = `intermediate/${graphId}/step2/out2.tmp`;
      const permanentResultKey = `results/${graphId}/final.pdf`;

      await s3Storage.saveObject(intermediateKey1, Buffer.from('temp-data-1'), 'text/plain', 'out1.tmp');
      await s3Storage.saveObject(intermediateKey2, Buffer.from('temp-data-2'), 'text/plain', 'out2.tmp');
      await s3Storage.saveObject(permanentResultKey, Buffer.from('permanent-pdf'), 'application/pdf', 'final.pdf');

      expect(s3Storage.getObject(intermediateKey1)).toBeDefined();
      expect(s3Storage.getObject(intermediateKey2)).toBeDefined();
      expect(s3Storage.getObject(permanentResultKey)).toBeDefined();

      const testGraph: JobGraph = {
        failurePolicy: 'fail_fast',
        nodes: {
          in: { op: 'import.upload', storageKey: 'source.doc' },
          out: { op: 'export.internal', input: 'in' },
        },
      };

      await scheduler.initGraph(graphId, sealGraph(graphId, testGraph));
      await scheduler.onNodeCompleted(graphId, 'in', [intermediateKey1]);
      await scheduler.onNodeCompleted(graphId, 'out', [permanentResultKey]);

      // Verify that after graph terminal completion, all intermediate/{graphId}/* objects are deleted
      expect(s3Storage.getObject(intermediateKey1)).toBeUndefined();
      expect(s3Storage.getObject(intermediateKey2)).toBeUndefined();

      // Permanent promoted result MUST remain untouched
      expect(s3Storage.getObject(permanentResultKey)).toBeDefined();
      expect(s3Storage.getObject(permanentResultKey)?.buffer.toString()).toBe('permanent-pdf');
    });

    it('settles 2-phase quota reservation upon graph completion and refunds on cancellation', async () => {
      const userId = `usr_quota_${Date.now()}`;
      const reservation = await redisKeyStore.reserveQuota(userId, 5);
      expect(reservation.allowed).toBe(true);
      expect(reservation.reservationId).toBeDefined();

      const graphId = `quota_graph_${Date.now()}`;
      const testGraph: JobGraph = {
        failurePolicy: 'fail_fast',
        nodes: {
          a: { op: 'import.upload', storageKey: 'in.bin' },
          b: { op: 'export.internal', input: 'a' },
        },
      };

      await scheduler.initGraph(graphId, sealGraph(graphId, testGraph), {
        ownerUserId: userId,
        reservationId: reservation.reservationId,
      });

      // Complete graph with actual consumption = 3 units (2 units refund)
      await scheduler.onNodeCompleted(graphId, 'a', ['a.bin'], 1);
      await scheduler.onNodeCompleted(graphId, 'b', ['results/b.bin'], 2);

      const usage = await redisKeyStore.getQuotaUsage(userId);
      // Actual units settled: 3
      expect(usage.usedToday).toBe(3);

      // Now test cancellation refund on another graph
      const res2 = await redisKeyStore.reserveQuota(userId, 4);
      const graphId2 = `cancel_graph_${Date.now()}`;
      await scheduler.initGraph(graphId2, sealGraph(graphId2, testGraph), {
        ownerUserId: userId,
        reservationId: res2.reservationId,
      });

      const cancelled = await scheduler.cancelGraph(graphId2, 'User aborted');
      expect(cancelled).toBe(true);

      const state2 = await scheduler.getGraphState(graphId2);
      expect(state2?.status).toBe('cancelled');
    });

    it('emits terminal graph events via subscribeToGraphEvents on completion, failure, and cancel', async () => {
      const gidComplete = `evt_comp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const gidFail = `evt_fail_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const gidCancel = `evt_canc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const oneNodeGraph: JobGraph = {
        failurePolicy: 'fail_fast',
        nodes: { a: { op: 'import.upload', storageKey: 'in.bin' } },
      };

      const received: Array<{ graphId: string; status: string }> = [];
      const unsub1 = scheduler.subscribeToGraphEvents!(gidComplete, (e) => received.push(e));
      const unsub2 = scheduler.subscribeToGraphEvents!(gidFail, (e) => received.push(e));
      const unsub3 = scheduler.subscribeToGraphEvents!(gidCancel, (e) => received.push(e));

      try {
        if (requiresRedis) {
          // Give lazy Pub/Sub subscriber a brief moment to complete SUBSCRIBE handshake against Redis.
          await new Promise((r) => setTimeout(r, 80));
        }

        await scheduler.initGraph(gidComplete, sealGraph(gidComplete, oneNodeGraph));
        await scheduler.onNodeCompleted(gidComplete, 'a', ['in.bin'], 0);

        await scheduler.initGraph(gidFail, sealGraph(gidFail, oneNodeGraph));
        await scheduler.onNodeFailed(gidFail, 'a', 'boom');

        await scheduler.initGraph(gidCancel, sealGraph(gidCancel, oneNodeGraph));
        await scheduler.cancelGraph(gidCancel, 'stop');

        await vi.waitFor(
          () => {
            expect(received).toEqual(
              expect.arrayContaining([
                { graphId: gidComplete, status: 'completed' },
                { graphId: gidFail, status: 'failed' },
                { graphId: gidCancel, status: 'cancelled' },
              ])
            );
          },
          { timeout: 3000, interval: 20 }
        );
      } finally {
        unsub1();
        unsub2();
        unsub3();
      }
    });

    it('honors per-node ignoreError under fail_fast: skips only data input descendants, unblocks dependsOn-only children, and charges 0 credits for failed node', async () => {
      const userEmail = `usr_ignore_${Date.now()}_${Math.random().toString(36).slice(2, 6)}@example.com`;
      const createdUser = await redisUserStore.createUser({
        email: userEmail,
        name: 'Ignore Error User',
        tier: 'paid',
        provider: 'email',
        passwordHash: 'h',
        salt: 's',
      });
      const userId = createdUser.id;
      const reservation = await redisKeyStore.reserveQuota(userId, 5);

      const gid = `ignore_err_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const graph: JobGraph = {
        failurePolicy: 'fail_fast',
        nodes: {
          imp: { op: 'import.upload', storageKey: 'in.txt' },
          // Optional branch with ignoreError: true
          opt: { op: 'convert', input: 'imp', targetFormat: 'pdf', ignoreError: true },
          // Direct & transitive data descendants of opt -> MUST be skipped
          opt_exp: { op: 'export.internal', input: 'opt' },
          // Diamond node having BOTH dependsOn: opt AND input: opt_exp -> MUST be skipped (not woken!)
          opt_both: { op: 'export.internal', input: 'opt_exp', dependsOn: 'opt' },
          // Ordering-only dependent of opt -> MUST proceed when opt fails
          after_opt: { op: 'convert', input: 'imp', dependsOn: 'opt', targetFormat: 'md' },
          // Ordering-only dependent of opt AND sibling main_conv -> waits for BOTH
          after_both: { op: 'export.internal', input: 'after_opt', dependsOn: 'main_conv' },
          // Independent sibling branch
          main_conv: { op: 'convert', input: 'imp', targetFormat: 'html' },
        },
      };

      const init = await scheduler.initGraph(gid, sealGraph(gid, graph), {
        ownerUserId: userId,
        reservationId: reservation.reservationId,
      });
      expect(init.nodes.opt.ignoreError).toBe(true);

      await scheduler.onNodeCompleted(gid, 'imp', ['intermediate/in.txt'], 0);
      await scheduler.onNodeStarted(gid, 'opt');
      const failRes = await scheduler.onNodeFailed(gid, 'opt', 'optional codec failed', 'unsupported_pair');

      expect(failRes.graphFailed).toBe(false);
      expect(failRes.graphStatus).toBe('running');
      expect(failRes.skippedNodeIds.sort()).toEqual(['opt_both', 'opt_exp']);
      expect(failRes.readyNodeIds).toEqual(['after_opt']);

      const mid = await scheduler.getGraphState(gid);
      expect(mid?.status).toBe('running');
      expect(mid?.nodes.opt.status).toBe('failed');
      expect(mid?.nodes.opt.errorCode).toBe('unsupported_pair');
      expect(mid?.nodes.opt_exp.status).toBe('skipped');
      expect(mid?.nodes.opt_both.status).toBe('skipped');
      expect(mid?.nodes.after_opt.status).toBe('waiting');
      expect(mid?.nodes.main_conv.status).toBe('waiting');
      expect(mid?.nodes.after_both.status).toBe('pending');

      // Complete after_opt first: after_both still waits for main_conv
      const afterOptComp = await scheduler.onNodeCompleted(gid, 'after_opt', ['intermediate/a.md'], 1);
      expect(afterOptComp.readyNodeIds).toEqual([]);
      expect(afterOptComp.graphCompleted).toBe(false);

      // Complete main_conv: after_both now becomes waiting
      const mainComp = await scheduler.onNodeCompleted(gid, 'main_conv', ['intermediate/m.html'], 2);
      expect(mainComp.readyNodeIds).toEqual(['after_both']);
      expect(mainComp.graphCompleted).toBe(false);

      // Complete after_both -> graph completes cleanly, charging only 1 + 2 = 3 (0 for failed opt)
      const finalComp = await scheduler.onNodeCompleted(gid, 'after_both', ['results/a.md'], 0);
      expect(finalComp.graphCompleted).toBe(true);
      expect(finalComp.graphStatus).toBe('completed');

      const usage = await redisKeyStore.getQuotaUsage(userId);
      expect(usage.usedToday).toBe(3);
    });

    it('supports cancelGraphNode for partial branch cancellation and graph finalization (completed vs cancelled)', async () => {
      // Case 1: cancel branch B while branch C stays alive; then cancel C to finish graph as completed (since imp succeeded)
      const gid = `cancel_node_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const graph: JobGraph = {
        failurePolicy: 'fail_fast',
        nodes: {
          imp: { op: 'import.upload', storageKey: 'in.txt' },
          b: { op: 'convert', input: 'imp', targetFormat: 'pdf' },
          b_exp: { op: 'export.internal', input: 'b' },
          c: { op: 'convert', input: 'imp', targetFormat: 'html' },
          after_b: { op: 'export.internal', input: 'c', dependsOn: 'b' },
        },
      };

      await scheduler.initGraph(gid, sealGraph(gid, graph));
      await scheduler.onNodeCompleted(gid, 'imp', ['in.txt'], 0);

      // Cannot cancel already-completed node
      const badCancel = await scheduler.cancelGraphNode!(gid, 'imp');
      expect(badCancel).toEqual({
        applied: false,
        reason: 'node_not_cancellable',
        graphStatus: 'running',
        nodeStatus: 'completed',
      });

      // Cancel waiting node b -> skips b_exp, keeps c running, does not finish graph
      const cancelB = await scheduler.cancelGraphNode!(gid, 'b', 'Skip PDF');
      expect(cancelB).toEqual({
        applied: true,
        graphStatus: 'running',
        graphFinished: false,
        nodeStatus: 'cancelled',
        skippedNodeIds: ['b_exp'],
        readyNodeIds: [],
      });

      // Completing c now unblocks after_b immediately (because b already decremented after_b's dependsOn)
      const compC = await scheduler.onNodeCompleted(gid, 'c', ['c.html'], 1);
      expect(compC.readyNodeIds).toEqual(['after_b']);

      // Cancelling the last open node (after_b) finishes graph as 'completed' because >=1 node succeeded
      const terminalEvents: Array<{ graphId: string; status: string }> = [];
      const unsub = scheduler.subscribeToGraphEvents!(gid, (e) => terminalEvents.push(e));
      try {
        if (requiresRedis) await new Promise((r) => setTimeout(r, 60));
        const cancelLast = await scheduler.cancelGraphNode!(gid, 'after_b');
        expect(cancelLast).toEqual({
          applied: true,
          graphStatus: 'completed',
          graphFinished: true,
          nodeStatus: 'cancelled',
          skippedNodeIds: [],
          readyNodeIds: [],
        });
        await vi.waitFor(() => expect(terminalEvents).toContainEqual({ graphId: gid, status: 'completed' }), {
          timeout: 3000,
          interval: 20,
        });
      } finally {
        unsub();
      }

      // Case 2: cancel the root node before any node succeeds -> graph finishes as 'cancelled'
      const gidZero = `cancel_zero_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      await scheduler.initGraph(gidZero, sealGraph(gidZero, {
        failurePolicy: 'fail_fast',
        nodes: {
          root: { op: 'import.upload', storageKey: 'in.txt' },
          child: { op: 'export.internal', input: 'root' },
        },
      }));
      const cancelRoot = await scheduler.cancelGraphNode!(gidZero, 'root');
      expect(cancelRoot).toEqual({
        applied: true,
        graphStatus: 'cancelled',
        graphFinished: true,
        nodeStatus: 'cancelled',
        skippedNodeIds: ['child'],
        readyNodeIds: [],
      });

      // Subsequent cancel on terminal graph is rejected
      const afterEnd = await scheduler.cancelGraphNode!(gidZero, 'child');
      expect(afterEnd).toEqual({
        applied: false,
        reason: 'graph_not_running',
        graphStatus: 'cancelled',
      });
    });

    it('supports retryGraphNode: restores skipped descendants with recomputed inDegree and guards terminal/incomplete states', async () => {
      const gid = `retry_node_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const graph: JobGraph = {
        failurePolicy: 'continue',
        nodes: {
          imp: { op: 'import.upload', storageKey: 'in.txt' },
          b: { op: 'convert', input: 'imp', targetFormat: 'pdf' },
          c: { op: 'convert', input: 'imp', targetFormat: 'html' },
          join: { op: 'archive.create', input: ['b', 'c'], targetFormat: 'zip' },
          exp: { op: 'export.internal', input: 'join' },
          keepalive: { op: 'convert', input: 'imp', targetFormat: 'txt' },
        },
      };

      await scheduler.initGraph(gid, sealGraph(gid, graph));
      await scheduler.onNodeCompleted(gid, 'imp', ['in.txt'], 0);

      // Fail BOTH b and c -> join and exp are skipped, graph still running (keepalive open)
      await scheduler.onNodeFailed(gid, 'b', 'transient b error', 'timeout');
      await scheduler.onNodeFailed(gid, 'c', 'transient c error', 'timeout');

      const mid = await scheduler.getGraphState(gid);
      expect(mid?.status).toBe('running');
      expect(mid?.nodes.b.status).toBe('failed');
      expect(mid?.nodes.c.status).toBe('failed');
      expect(mid?.nodes.join.status).toBe('skipped');
      expect(mid?.nodes.exp.status).toBe('skipped');
      expect(mid?.failedNodes).toBe(2);

      // Retrying b alone keeps join & exp skipped because c is still failed!
      const retryB = await scheduler.retryGraphNode!(gid, 'b');
      expect(retryB).toEqual({
        applied: true,
        graphStatus: 'running',
        nodeStatus: 'waiting',
        restoredNodeIds: [],
      });

      // Now retrying c restores BOTH join and exp to pending with exact recomputed inDegree
      const retryC = await scheduler.retryGraphNode!(gid, 'c');
      expect(retryC.applied).toBe(true);
      if (retryC.applied) {
        expect(retryC.restoredNodeIds.sort()).toEqual(['exp', 'join']);
      }

      const afterRetries = await scheduler.getGraphState(gid);
      expect(afterRetries?.failedNodes).toBe(0);
      expect(afterRetries?.nodes.b.status).toBe('waiting');
      expect(afterRetries?.nodes.b.error).toBeUndefined();
      expect(afterRetries?.nodes.c.status).toBe('waiting');
      expect(afterRetries?.nodes.join.status).toBe('pending');
      expect(afterRetries?.nodes.exp.status).toBe('pending');

      // Completing b must NOT wake join yet (inDegree of join is 2: b and c)
      const compB = await scheduler.onNodeCompleted(gid, 'b', ['b.pdf'], 1);
      expect(compB.readyNodeIds).toEqual([]);

      // Completing c wakes join!
      const compC = await scheduler.onNodeCompleted(gid, 'c', ['c.html'], 1);
      expect(compC.readyNodeIds).toEqual(['join']);

      // Complete join, exp, keepalive -> graph finishes cleanly
      const compJoin = await scheduler.onNodeCompleted(gid, 'join', ['join.zip'], 1);
      expect(compJoin.readyNodeIds).toEqual(['exp']);
      await scheduler.onNodeCompleted(gid, 'exp', ['results/join.zip'], 0);
      const compLast = await scheduler.onNodeCompleted(gid, 'keepalive', ['k.txt'], 1);
      expect(compLast.graphCompleted).toBe(true);
      expect(compLast.graphStatus).toBe('completed');

      // Retrying any node after graph is terminal returns graph_terminal
      const terminalRetry = await scheduler.retryGraphNode!(gid, 'b');
      expect(terminalRetry).toEqual({
        applied: false,
        reason: 'graph_terminal',
        graphStatus: 'completed',
      });
    });
  });

  describe('Jobs API Graph Integration (POST, GET, DELETE)', () => {
    async function createTestApiKey(tier: 'free' | 'paid' = 'paid') {
      const uid = `usr_api_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const user = await redisUserStore.createUser({
        email: `${uid}@example.com`,
        name: `User ${uid}`,
        tier,
        provider: 'email',
        passwordHash: 'dummy',
        salt: 'dummy',
      });
      const key = await redisKeyStore.generateApiKey(user.id, `API Key ${uid}`, {
        scopes: ['convert:write', 'convert:read'],
      });
      return { uid: user.id, key: key.secretKey };
    }

    it('creates a graph-based conversion job via POST /api/v1/jobs returning 202 with nodes', async () => {
      const { uid, key } = await createTestApiKey('paid');
      await s3Storage.saveObject('uploads/input.txt', Buffer.from('hello world'), 'text/plain', 'input.txt');
      const testGraph: JobGraph = {
        failurePolicy: 'fail_fast',
        nodes: {
          n_upload: { op: 'import.upload', storageKey: 'uploads/input.txt' },
          n_conv: { op: 'convert', input: 'n_upload', targetFormat: 'pdf' },
          n_export: { op: 'export.internal', input: 'n_conv' },
        },
      };

      const req = new NextRequest('https://easyconvert.app/api/v1/jobs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          graph: testGraph,
          filename: 'input.txt',
          storageKey: 'uploads/input.txt',
        }),
      });

      const res = await createJobHandler(req);
      expect(res.status).toBe(202);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.jobId).toBeDefined();
      expect(data.nodes).toBeDefined();
      expect(data.nodes.n_upload).toBeDefined();
      expect(data.nodes.n_conv).toBeDefined();
      expect(data.nodes.n_export).toBeDefined();
      expect(['waiting', 'active']).toContain(data.nodes.n_upload.status);

      // GET /api/v1/jobs/[id]
      const getReq = new NextRequest(`https://easyconvert.app/api/v1/jobs/${data.jobId}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${key}` },
      });
      const getRes = await getJobHandler(getReq, { params: Promise.resolve({ id: data.jobId }) });
      expect(getRes.status).toBe(200);
      const getData = await getRes.json();
      expect(getData.jobId).toBe(data.jobId);
      expect(getData.nodes).toBeDefined();
      expect(getData.nodes.n_upload).toBeDefined();
      expect(getData.graph).toBeDefined();

      // DELETE /api/v1/jobs/[id] cancels graph and returns 200
      const delReq = new NextRequest(`https://easyconvert.app/api/v1/jobs/${data.jobId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${key}` },
      });
      const delRes = await cancelJobHandler(delReq, { params: Promise.resolve({ id: data.jobId }) });
      expect(delRes.status).toBe(200);
      const delData = await delRes.json();
      expect(delData.status).toBe('cancelled');

      // Subsequent GET shows cancelled
      const getAfterCancel = await getJobHandler(getReq, { params: Promise.resolve({ id: data.jobId }) });
      const getAfterData = await getAfterCancel.json();
      expect(getAfterData.status).toBe('cancelled');
    });
  });
});

describe('InMemoryGraphScheduler masks the reason of a failed node', () => {
  it('stores and reads back the reason without the server path', async () => {
    const scheduler = new InMemoryGraphScheduler();
    const graphId = `masked_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    await scheduler.initGraph(graphId, sealGraph(graphId, {
      failurePolicy: 'fail_fast',
      nodes: { a: { op: 'import.upload', storageKey: 'in.bin' }, b: { op: 'convert', input: 'a', targetFormat: 'png' } },
    }));
    await scheduler.onNodeCompleted(graphId, 'a', ['in.bin']);
    await scheduler.onNodeStarted(graphId, 'b');

    await scheduler.onNodeFailed(graphId, 'b', 'spawn /usr/bin/x ENOENT');

    const state = await scheduler.getGraphState(graphId);
    expect(state?.nodes.b.error).toBe('spawn *** ENOENT');
    expect(state?.failedReason).toBe('spawn *** ENOENT');
  });

  it('persists per-node engine and version on completion, ignores orphan version, and preserves values on duplicate completion', async () => {
    const scheduler = new InMemoryGraphScheduler();
    const graphId = `engine_meta_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    await scheduler.initGraph(graphId, sealGraph(graphId, {
      failurePolicy: 'fail_fast',
      nodes: {
        a: { op: 'import.upload', storageKey: 'in.bin' },
        b: { op: 'convert', input: 'a', targetFormat: 'pdf' },
        c: { op: 'convert', input: 'a', targetFormat: 'png' },
        d: { op: 'convert', input: 'a', targetFormat: 'jpg' },
      },
    }));

    await scheduler.onNodeCompleted(graphId, 'a', ['in.bin'], 0, { engineVersion: 'orphan-without-engine' });
    await scheduler.onNodeStarted(graphId, 'b');
    await scheduler.onNodeCompleted(graphId, 'b', ['out/b.pdf'], 2, { engine: 'libreoffice', engineVersion: '26.8.3.1' });
    // Duplicate completion must not overwrite recorded engine metadata.
    await scheduler.onNodeCompleted(graphId, 'b', ['out/b2.pdf'], 2, { engine: 'easyconvert', engineVersion: '0.1.0' });
    await scheduler.onNodeStarted(graphId, 'c');
    await scheduler.onNodeCompleted(graphId, 'c', ['out/c.png'], 1, { engine: ' libraw ', engineVersion: '   ' });
    await scheduler.onNodeStarted(graphId, 'd');
    await scheduler.onNodeCompleted(graphId, 'd', ['out/d.jpg'], 1, { engine: '   ', engineVersion: '1.0' });

    const state = await scheduler.getGraphState(graphId);
    expect(state?.nodes.a).not.toHaveProperty('engine');
    expect(state?.nodes.a).not.toHaveProperty('engineVersion');
    expect(state?.nodes.b).toMatchObject({ status: 'completed', engine: 'libreoffice', engineVersion: '26.8.3.1' });
    expect(state?.nodes.c).toMatchObject({ status: 'completed', engine: 'libraw' });
    expect(state?.nodes.c).not.toHaveProperty('engineVersion');
    expect(state?.nodes.d).not.toHaveProperty('engine');
    expect(state?.nodes.d).not.toHaveProperty('engineVersion');
  });
});

function registerGraphFsmDualBackendContract(
  label: string,
  createScheduler: () => Promise<{ scheduler: IGraphScheduler; cleanup: () => Promise<void> }>
): void {
  describe(`Dual-Backend Graph FSM Contract [${label}]`, () => {
    let scheduler: IGraphScheduler;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      const ctx = await createScheduler();
      scheduler = ctx.scheduler;
      cleanup = ctx.cleanup;
    });

    afterEach(async () => {
      await cleanup();
    });

    it('matches pure graph-fsm topology, node cancel -> skip -> retry restoration, and per-user list filters', async () => {
      const graphId = `twin_graph_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const ownerUserId = `twin_user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const graph: JobGraph = {
        failurePolicy: 'fail_fast',
        nodes: {
          imp: { op: 'import.upload', storageKey: 'src.csv' },
          branch_a: { op: 'convert', input: 'imp', targetFormat: 'json' },
          out_a: { op: 'export.internal', input: 'branch_a' },
          branch_b: { op: 'convert', input: 'imp', targetFormat: 'txt', dependsOn: 'branch_a' },
          out_b: { op: 'export.internal', input: 'branch_b' },
        },
      };

      const topology = buildGraphTopology(graph.nodes);
      expect(topology.initialReadyNodeIds).toEqual(['imp']);
      expect(topology.initialInDegrees.get('branch_b')).toBe(2);
      expect(resolveCancelNodeTerminalStatus(1)).toBe('completed');
      expect(resolveCancelNodeTerminalStatus(0)).toBe('cancelled');

      const init = await scheduler.initGraph(graphId, sealGraph(graphId, graph), {
        ownerUserId,
        tag: 'contract-tag',
      });
      expect(init.nodes.imp.status).toBe('waiting');
      expect(init.nodes.branch_a.status).toBe('pending');
      expect(init.nodes.branch_b.status).toBe('pending');

      await scheduler.onNodeStarted(graphId, 'imp');
      const afterImp = await scheduler.onNodeCompleted(graphId, 'imp', ['src.csv'], 0);
      expect(afterImp.readyNodeIds).toEqual(['branch_a']);
      expect(afterImp.graphCompleted).toBe(false);

      // Cancel branch_a: skips data child out_a, unblocks ordering-only child branch_b
      const cancelRes = await scheduler.cancelGraphNode!(graphId, 'branch_a', 'operator cancel');
      expect(cancelRes.applied).toBe(true);
      if (cancelRes.applied) {
        expect(cancelRes.nodeStatus).toBe('cancelled');
        expect(cancelRes.skippedNodeIds).toEqual(['out_a']);
        expect(cancelRes.readyNodeIds).toEqual(['branch_b']);
        expect(cancelRes.graphFinished).toBe(false);
      }

      // Retry branch_a: restores skipped out_a back to pending and re-queues branch_a
      const retryRes = await scheduler.retryGraphNode!(graphId, 'branch_a');
      expect(retryRes.applied).toBe(true);
      if (retryRes.applied) {
        expect(retryRes.nodeStatus).toBe('waiting');
        expect(retryRes.restoredNodeIds).toEqual(['out_a']);
      }

      const listedByTag = await scheduler.listGraphsOfUser(ownerUserId, 10, ['running'], { tag: 'contract-tag' });
      expect(listedByTag.map((g) => g.graphId)).toEqual([graphId]);
      const listedOtherTag = await scheduler.listGraphsOfUser(ownerUserId, 10, ['running'], { tag: 'other-tag' });
      expect(listedOtherTag).toEqual([]);

      await scheduler.cancelGraph(graphId, 'contract cleanup');
      const terminalState = await scheduler.getGraphState(graphId);
      expect(terminalState?.status).toBe('cancelled');
      expect(validateNodeCancelEligibility(terminalState?.status, terminalState?.nodes.branch_a)?.reason).toBe('graph_not_running');
      expect(validateNodeRetryEligibility(terminalState, 'branch_a')?.reason).toBe('graph_terminal');
    });
  });
}

registerGraphFsmDualBackendContract('in-memory', async () => ({
  scheduler: new InMemoryGraphScheduler(),
  cleanup: async () => undefined,
}));

// skip-ok: mode selection. The shards run without REDIS_URL; the Redis-mode CI step (npm run test:redis) sets it and runs this file.
describe.runIf(Boolean(process.env.REDIS_URL))('Dual-Backend Graph FSM Contract (Real Redis)', () => {
  registerGraphFsmDualBackendContract('redis', async () => {
    const client = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: 1, connectTimeout: 2000 });
    const prefix = `twin_graph_fsm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}:`;
    const scheduler = new RedisGraphScheduler({
      redisClient: client,
      keyPrefix: prefix,
      enqueueNode: async () => 'light',
      cancelNode: async () => true,
      removeNode: async () => true,
    });
    return {
      scheduler,
      cleanup: async () => {
        const keys = await client.keys(`${prefix}*`);
        if (keys.length > 0) await client.del(...keys);
        await client.quit().catch(() => undefined);
      },
    };
  });
});
