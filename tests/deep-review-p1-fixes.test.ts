import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUNDLE_MANIFEST } from '../scripts/build-bundles.mjs';
import { CHECK_GATES, parseConcurrency } from '../scripts/run-check.mjs';
import { resolvePythonGeneratorVenv } from '../scripts/lib/sdk-venv';
import { withImageThreads, withPipelineThreads, baseImageThreads, IMAGE_BASE_THREADS } from '../src/lib/conversions/image-threads';
import { CpuThreadBudget } from '../src/lib/workers/cpu-thread-budget';
import { LibreOfficePoolManager, type SandboxedProcessRunner } from '../src/worker/libreoffice-pool';
import { DistributedBullMQAdapter } from '../src/lib/queue/bullmq-engine';
import { SharedQueueRedisHub } from '../src/lib/queue/shared-redis-hub';
import { Queue, Worker } from '../src/lib/queue/bullmq-in-memory';
import { processNodeJob, type ConversionEnginePort } from '../src/lib/queue/node-processor';
import { RedisGraphScheduler } from '../src/lib/queue/graph/redis-scheduler';
import { sealGraph } from '../src/lib/queue/graph/node-jobs';
import {
  publishLiveWorkerEngines,
  registerLiveWorkerHeartbeat,
  resetLocalLiveWorkersForTests,
  unregisterLiveWorkerHeartbeat,
} from '../src/lib/queue/worker-presence';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { eraseUserToolJobs, saveToolJob } from '../src/lib/tools/tool-job-store';
import {
  MAX_REDIS_STAGED_TTL_SECONDS,
  RedisTusSessionStore,
  type TusSession,
} from '../src/lib/storage/tus-engine';
import {
  clampRedisStagedTtl,
  releaseRedisStagedBudget,
  reserveRedisStagedBudget,
} from '../src/lib/storage/tus-redis-staging';
import { s3Storage } from '../src/lib/storage/s3-storage';
import { storageProvider } from '../src/lib/storage/selected-storage';
import * as retentionService from '../src/lib/storage/retention-service';
import type { IStorageBackend, StoredObject } from '../src/lib/storage/types';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';
import { dispatchSyncRouteConversion } from '../src/lib/queue/wait-for-job';
import { conversionQueue, getQueueForResourceClass } from '../src/lib/queue/conversion-queue';
import { POST as bundlePost } from '../src/app/api/storage/bundle/route';
import { NextRequest } from 'next/server';
import * as apiGuard from '../src/lib/api-keys/guard';
import * as ownerAccess from '../src/lib/api-keys/owner-access';

const ROOT = path.resolve(__dirname, '..');

describe('deep-review P1 fixes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetLocalLiveWorkersForTests();
  });

  describe('DX-1 / DX-2 / DX-3: local check parity, ESLint hygiene, and worktree/SDK isolation', () => {
    it('wires npm run check to scripts/run-check.mjs including policy-decisions and lockfile gates', () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
        scripts: Record<string, string>;
      };
      expect(pkg.scripts.check).toBe('node scripts/run-check.mjs');
      const gateNames = CHECK_GATES.map((g: { name: string }) => g.name);
      expect(gateNames).toEqual(
        expect.arrayContaining([
          'guard:policy-decisions',
          'guard:lockfile',
          'ci:local-check',
          'typecheck',
          'lint',
          'guard:anti-cheat',
          'guard:code-smells',
        ])
      );
      expect(parseConcurrency(['--serial'])).toBe(1);
      expect(parseConcurrency(['--concurrency', '3'])).toBe(3);
      expect(parseConcurrency(['--concurrency=2'])).toBe(2);
    });

    it('ignores worktrees/dist/sdk/docs-site, omits max-lines, keeps max-lines-per-function as warning, and drops duplicate guard rules in eslint.config.mjs', async () => {
      const { ESLint } = require('eslint') as {
        ESLint: new (opts: { cwd: string }) => {
          isPathIgnored(filePath: string): Promise<boolean>;
          calculateConfigForFile(filePath: string): Promise<{ rules?: Record<string, unknown> }>;
        };
      };
      const eslint = new ESLint({ cwd: ROOT });
      for (const ignored of ['.worktrees/a/index.ts', 'dist/worker.js', 'sdk/typescript/src/client.ts', 'docs-site/index.js']) {
        expect(await eslint.isPathIgnored(path.join(ROOT, ignored))).toBe(true);
      }
      const srcConfig = await eslint.calculateConfigForFile(path.join(ROOT, 'src/lib/sitemap.ts'));
      const rules = srcConfig.rules ?? {};
      expect(rules['max-lines']).toBeUndefined();
      expect(rules['max-lines-per-function']).toEqual([1, { max: 250, skipBlankLines: true, skipComments: true }]);
      expect(rules['complexity']).toBeUndefined();
      expect(rules['no-nested-ternary']).toBeUndefined();
      expect(rules['max-depth']).toBeUndefined();
      expect(rules['max-params']).toBeUndefined();

      const vendorConfig = await eslint.calculateConfigForFile(path.join(ROOT, 'src/lib/conversions/vendor/clipper2/Engine.ts'));
      const vendorRules = vendorConfig.rules ?? {};
      expect(vendorRules['max-lines']).toBeUndefined();
      expect(vendorRules['max-lines-per-function']).toBeUndefined();
    });

    it('isolates the Python SDK generator venv directory by generator-requirements.txt SHA-256 prefix', () => {
      const info = resolvePythonGeneratorVenv(ROOT);
      expect(info.hashPrefix).toMatch(/^[0-9a-f]{8}$/);
      expect(info.venvDir).toBe(
        path.join(ROOT, 'node_modules', '.cache', `easyconvert-sdk-python-generator-${info.hashPrefix}`)
      );
      expect(info.pythonBin).toBe(path.join(info.venvDir, 'bin', 'python'));
      expect(info.legacyPythonBin).not.toBe(info.pythonBin);
    });

    it('passes bash scripts/worktree-setup.sh --check on a bootstrapped worktree and fails closed when dist/ bundles are missing', () => {
      const rootOutput = execFileSync('bash', [path.join(ROOT, 'scripts', 'worktree-setup.sh'), '--check', '--skip-bundles'], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      expect(rootOutput).toMatch(/node_modules/);

      const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-setup-check-'));
      try {
        execFileSync('git', ['init', '-q'], { cwd: tempRepo });
        fs.copyFileSync(path.join(ROOT, 'package-lock.json'), path.join(tempRepo, 'package-lock.json'));
        fs.mkdirSync(path.join(tempRepo, 'node_modules'));

        let missingErr: Error | undefined;
        try {
          execFileSync('bash', [path.join(ROOT, 'scripts', 'worktree-setup.sh'), '--check'], {
            cwd: tempRepo,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (err) {
          missingErr = err as Error;
        }
        expect(missingErr).toBeDefined();
        expect(String((missingErr as { stderr?: string }).stderr ?? missingErr?.message)).toMatch(/dist\/ worker bundles are missing/);

        const webBundles = Object.values(BUNDLE_MANIFEST)
          .filter((spec) => spec.groups.includes('web'))
          .map((spec) => spec.outfile);
        fs.mkdirSync(path.join(tempRepo, 'dist'));
        for (const bundle of webBundles) {
          fs.writeFileSync(path.join(tempRepo, bundle), '// bundle\n');
        }
        const bootstrappedOutput = execFileSync('bash', [path.join(ROOT, 'scripts', 'worktree-setup.sh'), '--check'], {
          cwd: tempRepo,
          encoding: 'utf8',
        });
        expect(bootstrappedOutput).toMatch(/node_modules/);
        expect(bootstrappedOutput).toContain(`dist/ bundles already present (${webBundles.length} verified)`);
      } finally {
        fs.rmSync(tempRepo, { recursive: true, force: true });
      }
    });
  });

  describe('QR-4: worker idle polling backoff and heartbeat pipelining', () => {
    it('backs off distributed idle polling (500ms -> 1000ms -> 1500ms) and wakes immediately on waiting event', async () => {
      vi.useFakeTimers();
      let popCalls = 0;
      const fakeQueue = Object.assign(new EventEmitter(), {
        name: 'fake-dist-q',
        isDistributed: true,
        _popNextWaiting: async () => {
          popCalls += 1;
          return undefined;
        },
      });

      const worker = new Worker(fakeQueue as never, async () => 'ok', { concurrency: 1 });
      try {
        // Initial poll fires immediately.
        await vi.advanceTimersByTimeAsync(0);
        expect(popCalls).toBe(1);

        // After 1st empty poll, first idle delay is 500ms.
        await vi.advanceTimersByTimeAsync(499);
        expect(popCalls).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(popCalls).toBe(2);

        // After 2nd empty poll, delay doubles to 1000ms.
        await vi.advanceTimersByTimeAsync(999);
        expect(popCalls).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(popCalls).toBe(3);

        // After 3rd empty poll, delay caps at 1500ms.
        await vi.advanceTimersByTimeAsync(1499);
        expect(popCalls).toBe(3);
        await vi.advanceTimersByTimeAsync(1);
        expect(popCalls).toBe(4);

        // Pub/Sub `waiting` wakes immediately without waiting 1500ms and resets backoff to 500ms.
        fakeQueue.emit('waiting');
        await vi.advanceTimersByTimeAsync(0);
        expect(popCalls).toBe(5);
        await vi.advanceTimersByTimeAsync(500);
        expect(popCalls).toBe(6);
      } finally {
        await worker.close();
      }
    });

    it('pipelines registerLiveWorkerHeartbeat, publishLiveWorkerEngines, and unregisterLiveWorkerHeartbeat', async () => {
      const batches: string[][] = [];
      const mockRedis = {
        zadd: vi.fn(),
        hset: vi.fn(),
        zrem: vi.fn(),
        hdel: vi.fn(),
        pipeline: vi.fn(() => {
          const ops: string[] = [];
          const pipe = {
            zadd: () => { ops.push('zadd'); return pipe; },
            zremrangebyscore: () => { ops.push('zremrangebyscore'); return pipe; },
            pexpire: () => { ops.push('pexpire'); return pipe; },
            del: () => { ops.push('del'); return pipe; },
            hset: () => { ops.push('hset'); return pipe; },
            hlen: () => { ops.push('hlen'); return pipe; },
            zrem: () => { ops.push('zrem'); return pipe; },
            hdel: () => { ops.push('hdel'); return pipe; },
            exec: async () => {
              batches.push([...ops]);
              return ops.map((op) => [null, op === 'hlen' ? 1 : 1]);
            },
          };
          return pipe;
        }),
      };
      vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(mockRedis as never);

      await registerLiveWorkerHeartbeat('w-pipe-1', 100_000);
      await publishLiveWorkerEngines([{ id: 'ffmpeg', installed: true, version: '7.1' }], 'w-pipe-1', 100_000);
      await unregisterLiveWorkerHeartbeat('w-pipe-1');

      expect(batches).toEqual([
        ['zadd', 'zremrangebyscore', 'pexpire', 'hset', 'pexpire', 'del'],
        ['hset', 'pexpire', 'hlen'],
        ['zrem', 'hdel', 'hdel'],
      ]);
      expect(mockRedis.zadd).not.toHaveBeenCalled();
      expect(mockRedis.hset).not.toHaveBeenCalled();
      expect(mockRedis.zrem).not.toHaveBeenCalled();
    });
  });

  describe('QR-5: RedisGraphScheduler pipelining and eraseUserToolJobs batching', () => {
    it('reads getGraphState in one pipeline RTT and avoids re-fetching graph/outbox during initGraph', async () => {
      const hashes = new Map<string, Record<string, string>>();
      const lists = new Map<string, string[]>();
      const pipelineCalls: string[][] = [];
      const directHgetall = vi.fn(async (k: string) => hashes.get(k) ?? {});
      const directLrange = vi.fn(async (k: string) => lists.get(k) ?? []);

      const mockRedis = {
        evalsha: vi.fn(async (_sha: string, _numKeys: number, ...args: unknown[]) => {
          // Handle INIT_GRAPH_LUA_SCRIPT (6 keys) and INDEX_USER_GRAPH_LUA_SCRIPT (1 key)
          if (_numKeys === 6) {
            const [graphKey, , , nodesKey, , outboxKey, gid, fieldsJson, nodesJson, createdAt] = args as string[];
            const fields = JSON.parse(fieldsJson) as Record<string, string>;
            const nodes = JSON.parse(nodesJson) as Array<{ id: string; op: string; inDegree: number }>;
            hashes.set(graphKey, {
              ...fields,
              graphId: gid,
              status: 'running',
              completedNodes: '0',
              failedNodes: '0',
              remainingNodes: String(nodes.length),
            });
            const nodeMap: Record<string, string> = {};
            const ready: string[] = [];
            for (const n of nodes) {
              nodeMap[n.id] = JSON.stringify({
                id: n.id,
                op: n.op,
                status: n.inDegree === 0 ? 'waiting' : 'pending',
                outputs: [],
                createdAt: Number(createdAt),
              });
              if (n.inDegree === 0) ready.push(n.id);
            }
            hashes.set(nodesKey, nodeMap);
            lists.set(outboxKey, ready);
            return JSON.stringify(ready);
          }
          return 1;
        }),
        eval: vi.fn(),
        hgetall: directHgetall,
        lrange: directLrange,
        lrem: vi.fn(async () => 1),
        hmget: vi.fn(async () => []),
        pipeline: vi.fn(() => {
          const ops: Array<{ op: string; key: string }> = [];
          const pipe = {
            hgetall: (key: string) => {
              ops.push({ op: 'hgetall', key });
              return pipe;
            },
            lrem: (key: string) => {
              ops.push({ op: 'lrem', key });
              return pipe;
            },
            exec: async () => {
              pipelineCalls.push(ops.map((o) => o.op));
              return ops.map((o) => [null, o.op === 'hgetall' ? (hashes.get(o.key) ?? {}) : 1]);
            },
          };
          return pipe;
        }),
      };

      const enqueued: string[] = [];
      const scheduler = new RedisGraphScheduler({
        redisClient: mockRedis as never,
        keyPrefix: 'test:',
        enqueueNode: async (_gid, nodeId) => {
          enqueued.push(nodeId);
        },
        cancelNode: async () => true,
      });

      const sealed = sealGraph('g_qr5_1', {
        nodes: {
          imp: { op: 'import.upload', storageKey: 'uploads/u1/a.csv' },
          conv: { op: 'convert', input: 'imp', targetFormat: 'json' },
        },
      });
      const initState = await scheduler.initGraph('g_qr5_1', sealed, {
        ownerUserId: 'u_qr5',
        originalFilename: 'a.csv',
        sourceFormat: 'csv',
        targetFormat: 'json',
      });

      expect(enqueued).toEqual(['imp']);
      expect(initState.status).toBe('running');
      expect(initState.nodes.imp.status).toBe('waiting');
      expect(initState.nodes.conv.status).toBe('pending');
      // Zero redundant lrange(outbox) or hgetall(graph) during initGraph!
      expect(directLrange).not.toHaveBeenCalled();
      expect(directHgetall).not.toHaveBeenCalled();

      // getGraphState batches hgetall(graph) + hgetall(nodes) into a single pipeline RTT.
      const fetched = await scheduler.getGraphState('g_qr5_1');
      expect(fetched?.graphId).toBe('g_qr5_1');
      expect(fetched?.nodes.conv.status).toBe('pending');
      expect(pipelineCalls).toContainEqual(['hgetall', 'hgetall']);
      expect(directHgetall).not.toHaveBeenCalled();
    });

    it('batches eraseUserToolJobs reads with mget and deletes in one multi-key del', async () => {
      const kv = new Map<string, string>();
      const sets = new Map<string, Set<string>>();
      const getCalls: string[] = [];
      const mgetCalls: string[][] = [];
      const delCalls: string[][] = [];

      const mockRedis = {
        set: vi.fn(async (k: string, v: string) => { kv.set(k, v); return 'OK'; }),
        get: vi.fn(async (k: string) => { getCalls.push(k); return kv.get(k) ?? null; }),
        mget: vi.fn(async (...keys: string[]) => { mgetCalls.push(keys); return keys.map((k) => kv.get(k) ?? null); }),
        del: vi.fn(async (...keys: string[]) => { delCalls.push(keys); keys.forEach((k) => { kv.delete(k); sets.delete(k); }); return keys.length; }),
        sadd: vi.fn(async (k: string, m: string) => { const s = sets.get(k) ?? new Set(); s.add(m); sets.set(k, s); return 1; }),
        smembers: vi.fn(async (k: string) => [...(sets.get(k) ?? [])]),
        expire: vi.fn(async () => 1),
      };
      vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(mockRedis as never);

      for (let i = 0; i < 6; i++) {
        await saveToolJob({
          id: `tj_batch_${i}`,
          tool: 'merge',
          userId: 'u_erase_batch',
          status: 'completed',
          progress: 100,
          createdAt: Date.now(),
          inputKeys: [`uploads/u_erase_batch/in_${i}.pdf`],
          result: { kind: 'file', file: { key: `results/tj_batch_${i}/out.pdf`, name: 'out.pdf', url: `/api/storage/file/results/tj_batch_${i}/out.pdf`, size: 10 } },
        });
      }

      const erased = await eraseUserToolJobs('u_erase_batch');
      expect(erased.jobIds).toHaveLength(6);
      expect(erased.storageKeys).toHaveLength(12);
      expect(getCalls).toHaveLength(0);
      expect(mgetCalls).toHaveLength(1);
      expect(mgetCalls[0]).toHaveLength(6);
      // 1 batch del for all 6 job keys + 1 del for the user index set
      expect(delCalls).toHaveLength(2);
      expect(delCalls[0]).toHaveLength(6);
    });
  });

  describe('QR-6: RedisTusSessionStore pipelining, scan skip option, and staging budget/TTL guards', () => {
    it('pipelines saveSession and deleteSession and honors skipLegacyOwnerScan', async () => {
      const strings = new Map<string, string>();
      const sets = new Map<string, Set<string>>();
      const zsets = new Map<string, Map<string, number>>();
      const pipeOps: string[][] = [];
      const scanSpy = vi.fn();

      const mockRedis = {
        get: vi.fn(async (k: string) => strings.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => { strings.set(k, v); return 'OK'; }),
        del: vi.fn(async (...keys: string[]) => keys.reduce((n, k) => n + (strings.delete(k) ? 1 : 0), 0)),
        sadd: vi.fn(),
        srem: vi.fn(),
        smembers: vi.fn(async (k: string) => [...(sets.get(k) ?? [])]),
        zadd: vi.fn(),
        zrem: vi.fn(),
        hdel: vi.fn(async () => 1),
        scan: scanSpy,
        pipeline: vi.fn(() => {
          const ops: string[] = [];
          const runners: Array<() => unknown> = [];
          const pipe = {
            set: (k: string, v: string) => { ops.push('set'); runners.push(() => { strings.set(k, v); return 'OK'; }); return pipe; },
            get: (k: string) => { ops.push('get'); runners.push(() => strings.get(k) ?? null); return pipe; },
            del: (...keys: string[]) => { ops.push('del'); runners.push(() => keys.reduce((n, k) => n + (strings.delete(k) ? 1 : 0), 0)); return pipe; },
            sadd: (k: string, m: string) => { ops.push('sadd'); runners.push(() => { const s = sets.get(k) ?? new Set(); s.add(m); sets.set(k, s); return 1; }); return pipe; },
            srem: (k: string, m: string) => { ops.push('srem'); runners.push(() => (sets.get(k)?.delete(m) ? 1 : 0)); return pipe; },
            expire: () => { ops.push('expire'); runners.push(() => 1); return pipe; },
            zadd: (k: string, score: number, m: string) => { ops.push('zadd'); runners.push(() => { const z = zsets.get(k) ?? new Map(); z.set(m, score); zsets.set(k, z); return 1; }); return pipe; },
            zrem: (k: string, m: string) => { ops.push('zrem'); runners.push(() => (zsets.get(k)?.delete(m) ? 1 : 0)); return pipe; },
            hdel: () => { ops.push('hdel'); runners.push(() => 1); return pipe; },
            exec: async () => {
              pipeOps.push([...ops]);
              return runners.map((fn) => [null, fn()]);
            },
          };
          return pipe;
        }),
      };

      const store = new RedisTusSessionStore(mockRedis as never, { skipLegacyOwnerScan: true });
      const now = Date.now();
      const session: TusSession = {
        id: 'tus_1700000000000_abcdef0123456789',
        key: 'uploads/u_tus/file.bin',
        filename: 'file.bin',
        mimeType: 'application/octet-stream',
        uploadLength: 1024,
        uploadOffset: 0,
        metadata: '',
        parsedMetadata: {},
        createdAt: now,
        expiresAt: now + 3_600_000,
        completed: false,
        ownerUserId: 'u_tus',
        remoteUploadId: 'mpu_123',
      };

      await store.saveSession(session);
      expect(pipeOps[0]).toEqual(['set', 'set', 'zadd', 'sadd', 'expire']);
      expect(mockRedis.set).not.toHaveBeenCalled();

      const owned = await store.idsOfOwner('u_tus');
      expect(owned).toEqual([session.id]);
      expect(scanSpy).not.toHaveBeenCalled();

      const deleted = await store.deleteSession(session.id);
      expect(deleted).toBe(true);
      expect(pipeOps.at(-1)).toEqual(['del', 'del', 'del', 'zrem', 'hdel', 'srem']);
    });

    it('clamps staging TTL to MAX_REDIS_STAGED_TTL_SECONDS and enforces global staged byte budget', async () => {
      expect(clampRedisStagedTtl(86_400)).toBe(MAX_REDIS_STAGED_TTL_SECONDS);
      expect(clampRedisStagedTtl(30)).toBe(60);

      const budget = new Map<string, string>();
      const fakeEvalRedis = {
        eval: vi.fn(async (_script: string, _n: number, _key: string, id: string, bytesStr: string, nowStr: string, expStr: string, maxStr: string) => {
          const bytes = Number(bytesStr);
          const now = Number(nowStr);
          const maxTotal = Number(maxStr);
          let total = 0;
          for (const [k, v] of budget.entries()) {
            const [b, exp] = v.split(':').map(Number);
            if (exp <= now) budget.delete(k);
            else if (k !== id) total += b;
          }
          if (total + bytes > maxTotal) {
            budget.delete(id);
            return 0;
          }
          budget.set(id, `${bytes}:${expStr}`);
          return 1;
        }),
        hdel: vi.fn(async (_key: string, id: string) => (budget.delete(id) ? 1 : 0)),
      };

      const cap = 10_000;
      expect(await reserveRedisStagedBudget(fakeEvalRedis as never, 'up_1', 6_000, 3600, cap)).toBe(true);
      expect(await reserveRedisStagedBudget(fakeEvalRedis as never, 'up_2', 5_000, 3600, cap)).toBe(false);
      await releaseRedisStagedBudget(fakeEvalRedis as never, 'up_1');
      expect(await reserveRedisStagedBudget(fakeEvalRedis as never, 'up_2', 5_000, 3600, cap)).toBe(true);
    });
  });

  describe('ENG-2: LibreOfficePoolManager skips redundant --help after probe and uses renameSync with EXDEV fallback', () => {
    const pools: LibreOfficePoolManager[] = [];
    const tmpDirs: string[] = [];

    afterEach(async () => {
      for (const p of pools.splice(0)) await p.shutdown();
      for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    });

    it('skips --help warm-up when profileTemplate exists and moves output via renameSync with EXDEV copy fallback', async () => {
      const recordedArgs: string[][] = [];
      const executor: SandboxedProcessRunner = async (_bin, args, opts) => {
        recordedArgs.push(args);
        if (args.some((a) => a.endsWith('probe.txt'))) {
          fs.writeFileSync(path.join(opts!.cwd!, 'probe.pdf'), '%PDF-1.7 probe');
        } else if (args.includes('--convert-to')) {
          fs.writeFileSync(path.join(opts!.cwd!, 'input.pdf'), '%PDF-1.7 converted');
        }
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0, durationMs: 1, sandboxed: true, sandboxType: 'host' };
      };

      const pool = new LibreOfficePoolManager({
        minWorkers: 0,
        maxWorkers: 2,
        sofficePath: '/usr/bin/soffice',
        enabled: true,
        executor,
        readinessProbe: true,
      });
      pools.push(pool);

      // Run 2 concurrent jobs -> readiness probe builds profileTemplate FIRST, then 2 workers spawn with 0 `--help` calls!
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-p1-out-'));
      tmpDirs.push(outDir);
      const outA = path.join(outDir, 'a.pdf');
      const outB = path.join(outDir, 'b.pdf');
      const renameSpy = vi.spyOn(fs, 'renameSync');

      await Promise.all([
        pool.convert({ inputBuffer: Buffer.from('doc A'), outputPath: outA }, 'docx', 'pdf', {}, 'a.docx'),
        pool.convert({ inputBuffer: Buffer.from('doc B'), outputPath: outB }, 'docx', 'pdf', {}, 'b.docx'),
      ]);

      const helpCalls = recordedArgs.filter((a) => a.includes('--help'));
      expect(helpCalls).toHaveLength(0);
      expect(fs.readFileSync(outA, 'utf8')).toBe('%PDF-1.7 converted');
      expect(fs.readFileSync(outB, 'utf8')).toBe('%PDF-1.7 converted');
      expect(renameSpy).toHaveBeenCalled();

      // Verify EXDEV fallback copies cleanly when renameSync fails across filesystems.
      const outC = path.join(outDir, 'c.pdf');
      const copySpy = vi.spyOn(fs, 'copyFileSync');
      renameSpy.mockImplementationOnce(() => {
        const err = new Error('EXDEV: cross-device link not permitted') as NodeJS.ErrnoException;
        err.code = 'EXDEV';
        throw err;
      });
      await pool.convert({ inputBuffer: Buffer.from('doc C'), outputPath: outC }, 'docx', 'pdf', {}, 'c.docx');
      expect(copySpy).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(outC, 'utf8')).toBe('%PDF-1.7 converted');
    });
  });

  describe('ENG-3: withImageThreads coordinates with CpuThreadBudget to prevent libvips oversubscription', () => {
    const before = sharp.concurrency();
    afterEach(() => {
      sharp.concurrency(before);
    });

    it('throttles libvips concurrency under concurrent image leases and external CpuThreadBudget contention', async () => {
      sharp.concurrency(IMAGE_BASE_THREADS);
      const workerBudget = new CpuThreadBudget(() => 3); // 2.1-vCPU worker => Math.ceil(2.1) = 3

      const releases: Array<() => void> = [];
      const hold = () =>
        withImageThreads(
          () => new Promise<void>((resolve) => { releases.push(resolve); }),
          undefined,
          workerBudget
        );

      // 1st uncontended job gets full requested threads (> 1 on multi-core hosts).
      const j1 = hold();
      const singleJobThreads = sharp.concurrency();
      expect(singleJobThreads).toBeGreaterThanOrEqual(1);

      // 2nd, 3rd, 4th concurrent jobs divide capacity=3 -> floor(3/2)=1, floor(3/3)=1, floor(3/4)=1.
      const j2 = hold();
      expect(sharp.concurrency()).toBe(1);
      const j3 = hold();
      expect(sharp.concurrency()).toBe(1);
      const j4 = hold();
      expect(sharp.concurrency()).toBe(1);

      // Release j2, j3, j4 -> back to single uncontended job, restores singleJobThreads.
      releases[1]();
      releases[2]();
      releases[3]();
      await Promise.all([j2, j3, j4]);
      expect(sharp.concurrency()).toBe(singleJobThreads);

      releases[0]();
      await j1;
      expect(sharp.concurrency()).toBe(baseImageThreads());

      // External FFmpeg/LibreOffice CpuThreadBudget lease also throttles concurrent withPipelineThreads.
      const externalLease = workerBudget.acquire(3);
      try {
        const duringContention = await withPipelineThreads(async () => sharp.concurrency(), workerBudget);
        expect(duringContention).toBe(1);
      } finally {
        externalLease.release();
      }
      expect(sharp.concurrency()).toBe(baseImageThreads());
    });
  });

  describe('ENG-5: processNodeJob skips redundant storage.stat() and transientSyncWait log/progress writes', () => {
    it('skips storage.stat() when stored.size is known and suppresses job.log/updateProgress for transientSyncWait jobs', async () => {
      const queue = new Queue<ConversionJobData, ConversionJobResult>('test-eng5-q');
      const inputKey = 'uploads/u_eng5/sample.csv';
      const inputBuf = Buffer.from('a,b\n1,2\n');
      const storedObj: StoredObject = {
        key: inputKey,
        filename: 'sample.csv',
        mimeType: 'text/csv',
        size: inputBuf.length,
        buffer: inputBuf,
        etag: '"eng5"',
        uploadedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      };
      const statSpy = vi.fn();
      const saveSpy = vi.fn(async (key: string, buffer: Buffer, mimeType: string, filename: string): Promise<StoredObject> => ({
        key,
        filename,
        mimeType,
        size: buffer.length,
        buffer,
        etag: '"out"',
        uploadedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      }));
      const fakeStorage = Object.assign(Object.create(Object.getPrototypeOf(s3Storage)), s3Storage, {
        getObject: async (k: string) => (k === inputKey ? storedObj : undefined),
        stat: statSpy,
        saveObject: saveSpy,
        deleteObject: async () => true,
      }) as IStorageBackend;
      const fakeEngine: ConversionEnginePort = {
        name: 'mock-eng5',
        async convert() {
          return {
            buffer: Buffer.from('[{"a":"1","b":"2"}]'),
            size: 19,
            mimeType: 'application/json',
            filename: 'sample.json',
            engineUsed: 'mock-eng5',
            executionTimeMs: 2,
          };
        },
      };

      const syncJob = await queue.add('convert', {
        jobId: 'job_eng5_sync',
        sourceFormat: 'csv',
        targetFormat: 'json',
        originalFilename: 'sample.csv',
        fileSize: inputBuf.length,
        storageKey: inputKey,
        options: {},
        transientSyncWait: true,
      });
      const logSpy = vi.spyOn(syncJob, 'log');
      const progressSpy = vi.spyOn(syncJob, 'updateProgress');

      const res = await processNodeJob(syncJob, fakeEngine, fakeStorage);
      expect(res.status).toBe('completed');
      expect(statSpy).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();
      expect(progressSpy).not.toHaveBeenCalled();

      // Non-transient async job still skips redundant stat() while emitting full logs & progress.
      const asyncJob = await queue.add('convert', {
        jobId: 'job_eng5_async',
        sourceFormat: 'csv',
        targetFormat: 'json',
        originalFilename: 'sample.csv',
        fileSize: inputBuf.length,
        storageKey: inputKey,
        options: {},
      });
      const asyncLogSpy = vi.spyOn(asyncJob, 'log');
      const asyncProgressSpy = vi.spyOn(asyncJob, 'updateProgress');
      const asyncRes = await processNodeJob(asyncJob, fakeEngine, fakeStorage);
      expect(asyncRes.status).toBe('completed');
      expect(statSpy).not.toHaveBeenCalled();
      expect(asyncLogSpy).toHaveBeenCalled();
      expect(asyncProgressSpy).toHaveBeenCalledWith(100);
    });
  });

  describe('LL-4: dispatchSyncRouteConversion returns stored.buffer directly without full-payload copy', () => {
    it('preserves exact Buffer reference identity across stored.release() without Buffer.from copy', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      await registerLiveWorkerHeartbeat('w-ll4-test', Date.now());

      const outputPayload = Buffer.from('ZERO_COPY_SYNC_OUTPUT_BYTES');
      let released = false;
      const resultKey = 'results/sync_ll4/out.json';

      const lightQueue = getQueueForResourceClass('light');
      const addSpy = vi.spyOn(lightQueue, 'add').mockImplementation(async (_name, data) => {
        const jobId = data.jobId;
        const job = {
          id: jobId,
          data,
          state: 'completed',
          returnvalue: {
            jobId,
            status: 'completed',
            resultKey,
            downloadUrl: `/api/storage/file/${encodeURIComponent(resultKey)}`,
            filename: 'out.json',
            mimeType: 'application/json',
            size: outputPayload.length,
            durationMs: 5,
            engineUsed: 'ts-engine',
          },
          getState: async () => 'completed',
        };
        queueMicrotask(() => {
          lightQueue.emit('completed', job, job.returnvalue);
        });
        return job as never;
      });
      vi.spyOn(lightQueue, 'getJobWaitSnapshot').mockImplementation(async () => ({
        state: 'completed',
        returnvalue: {
          jobId: 'sync_ll4',
          status: 'completed',
          resultKey,
          downloadUrl: `/api/storage/file/${encodeURIComponent(resultKey)}`,
          filename: 'out.json',
          mimeType: 'application/json',
          size: outputPayload.length,
          durationMs: 5,
          engineUsed: 'ts-engine',
        },
      }));
      vi.spyOn(lightQueue, 'remove').mockResolvedValue(true);
      vi.spyOn(storageProvider, 'saveObject').mockResolvedValue({
        key: 'staged/in.csv',
        filename: 'in.csv',
        mimeType: 'application/octet-stream',
        size: 7,
        buffer: Buffer.from('a,b\n1,2'),
        etag: '"in"',
        uploadedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      });
      vi.spyOn(storageProvider, 'deleteObject').mockResolvedValue(true);
      vi.spyOn(storageProvider, 'getObject').mockResolvedValue({
        key: resultKey,
        filename: 'out.json',
        mimeType: 'application/json',
        size: outputPayload.length,
        buffer: outputPayload,
        etag: '"out"',
        uploadedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        release: async () => {
          released = true;
        },
      });

      try {
        const result = await dispatchSyncRouteConversion({
          inputBuffer: Buffer.from('a,b\n1,2'),
          sourceFormat: 'csv',
          targetFormat: 'json',
          options: {},
          originalFilename: 'in.csv',
          userId: 'u_ll4',
          tier: 'free',
        });
        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(released).toBe(true);
        // Zero-copy check: returned buffer is the exact same Buffer instance, not a Buffer.from() clone!
        expect(result.buffer).toBe(outputPayload);
      } finally {
        vi.unstubAllEnvs();
        void conversionQueue;
      }
    });
  });

  describe('QR-5 (bundle route): batches resultAvailabilities in a single MGET call', () => {
    it('calls resultAvailabilities once instead of per-file resultAvailability calls', async () => {
      const userId = 'u_bundle_qr5';
      vi.spyOn(apiGuard, 'validateApiAccess').mockResolvedValue({
        authorized: true,
        user: { id: userId, email: 'qr5@test.local', name: 'QR5', tier: 'pro' } as never,
        tier: 'pro',
        isAnonymous: false,
      } as never);
      vi.spyOn(ownerAccess, 'resolveObjectOwnership').mockResolvedValue({ resolved: true, ownerUserId: userId });
      vi.spyOn(storageProvider, 'stat').mockResolvedValue({
        size: 10,
        etag: '"e"',
        mimeType: 'text/plain',
        filename: 'f.txt',
      });
      const batchSpy = vi.spyOn(retentionService, 'resultAvailabilities').mockResolvedValue([
        { state: 'deleted', reason: 'capacity' },
        { state: 'deleted', reason: 'capacity' },
        { state: 'deleted', reason: 'capacity' },
      ]);
      const singleSpy = vi.spyOn(retentionService, 'resultAvailability');

      const req = new NextRequest('http://localhost:3000/api/storage/bundle', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          files: [
            { key: 'conversions/u_bundle_qr5/a.txt', filename: 'a.txt' },
            { key: 'conversions/u_bundle_qr5/b.txt', filename: 'b.txt' },
            { key: 'conversions/u_bundle_qr5/c.txt', filename: 'c.txt' },
          ],
        }),
      });
      const res = await bundlePost(req);
      expect(res.status).toBe(410);
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(batchSpy).toHaveBeenCalledWith([
        'conversions/u_bundle_qr5/a.txt',
        'conversions/u_bundle_qr5/b.txt',
        'conversions/u_bundle_qr5/c.txt',
      ]);
      expect(singleSpy).not.toHaveBeenCalled();
    });
  });

  describe('QR-4 (SharedQueueRedisHub): multi-queue sharing, partial close, reconnect resubscribe, and clean shutdown', () => {
    it('deduplicates initial subscribe, keeps remaining channels live after partial release, resubscribes on reconnect, and shuts down cleanly', async () => {
      const subSubscriptions: string[][] = [];
      const subUnsubscriptions: string[][] = [];
      const createdSubs: Array<EventEmitter & { status: string; quit: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
      let cmdCreates = 0;

      const makeSub = () => {
        const sub = Object.assign(new EventEmitter(), {
          status: 'ready',
          subscribe: vi.fn(async (...chans: string[]) => {
            subSubscriptions.push(chans);
            return chans.length;
          }),
          unsubscribe: vi.fn(async (...chans: string[]) => {
            subUnsubscriptions.push(chans);
            return chans.length;
          }),
          quit: vi.fn(async () => 'OK'),
          disconnect: vi.fn(),
        });
        createdSubs.push(sub);
        return sub;
      };

      const cmd = Object.assign(new EventEmitter(), {
        status: 'ready',
        setMaxListeners: vi.fn(),
        connect: vi.fn(async () => undefined),
        duplicate: vi.fn(() => makeSub()),
        quit: vi.fn(async () => 'OK'),
        disconnect: vi.fn(),
      });

      const hub = new SharedQueueRedisHub(() => {
        cmdCreates += 1;
        return cmd as never;
      });

      const handles = Array.from({ length: 5 }, () => hub.acquire());
      expect(cmdCreates).toBe(1);
      expect(handles.every((h) => h.client === (cmd as never))).toBe(true);

      const received: Record<string, string[]> = {};
      const handlers = handles.map((h, idx) => {
        const ch = `q:${idx}:events`;
        received[ch] = [];
        const fn = (msg: string) => received[ch].push(msg);
        h.subscribe(ch, fn);
        return { ch, fn };
      });

      // Exactly 1 sub client created; first channel was NOT double-subscribed.
      expect(createdSubs).toHaveLength(1);
      expect(subSubscriptions).toEqual([
        ['q:0:events'],
        ['q:1:events'],
        ['q:2:events'],
        ['q:3:events'],
        ['q:4:events'],
      ]);

      // Close queue 0 -> unsubscribes q:0:events, keeps hub + queues 1..4 alive.
      handles[0].unsubscribe(handlers[0].ch, handlers[0].fn);
      await handles[0].release();
      expect(subUnsubscriptions).toEqual([['q:0:events']]);
      expect(cmd.quit).not.toHaveBeenCalled();

      // Messages routed to remaining channels, ignored for unsubscribed channel.
      createdSubs[0].emit('message', 'q:0:events', 'dropped');
      createdSubs[0].emit('message', 'q:3:events', 'live-msg');
      expect(received['q:0:events']).toEqual([]);
      expect(received['q:3:events']).toEqual(['live-msg']);

      // Simulate subClient reconnect (`ready` re-emitted) -> resubscribes only active channels 1..4.
      createdSubs[0].emit('ready');
      expect(subSubscriptions.at(-1)).toEqual(['q:1:events', 'q:2:events', 'q:3:events', 'q:4:events']);

      // Simulate subClient dying (`status = 'end'`) and command client re-emitting `ready` -> fresh subClient created & subscribed.
      createdSubs[0].status = 'end';
      cmd.emit('ready');
      expect(createdSubs).toHaveLength(2);
      expect(subSubscriptions.at(-1)).toEqual(['q:1:events', 'q:2:events', 'q:3:events', 'q:4:events']);

      // Release remaining 4 handles -> refCount hits 0, quits & disconnects both clients.
      for (let i = 1; i < handles.length; i++) {
        handles[i].unsubscribe(handlers[i].ch, handlers[i].fn);
        await handles[i].release();
      }
      expect(createdSubs[1].quit).toHaveBeenCalledTimes(1);
      expect(createdSubs[1].disconnect).toHaveBeenCalledWith(false);
      expect(cmd.quit).toHaveBeenCalledTimes(1);
      expect(cmd.disconnect).toHaveBeenCalledWith(false);
      // Hub keeps an error listener on cmd so post-release error emissions never throw unhandled error.
      expect(() => cmd.emit('error', new Error('late ECONNREFUSED'))).not.toThrow();
    });

    it('collapses 5 default DistributedBullMQAdapters onto 2 real TCP sockets against a local RESP server', async () => {
      const sockets = new Set<net.Socket>();
      let acceptedConnections = 0;
      const subscribedChannels = new Set<string>();
      const unsubscribedChannels: string[] = [];

      const server = net.createServer((socket) => {
        acceptedConnections += 1;
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        let buf = '';
        socket.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          while (buf.length > 0) {
            if (!buf.startsWith('*')) break;
            const lines = buf.split('\r\n');
            const argCount = Number(lines[0].slice(1));
            const neededLines = 1 + argCount * 2;
            if (lines.length < neededLines + 1) break;
            const args: string[] = [];
            for (let i = 0; i < argCount; i++) {
              args.push(lines[2 + i * 2]);
            }
            const consumed = lines.slice(0, neededLines).join('\r\n') + '\r\n';
            buf = buf.slice(consumed.length);
            const cmdName = (args[0] ?? '').toUpperCase();
            if (cmdName === 'INFO') {
              const info = '# Server\r\nredis_version:7.4.0\r\nloading:0\r\n';
              socket.write(`$${Buffer.byteLength(info)}\r\n${info}\r\n`);
            } else if (cmdName === 'SUBSCRIBE') {
              for (const ch of args.slice(1)) {
                subscribedChannels.add(ch);
                socket.write(`*3\r\n$9\r\nsubscribe\r\n$${Buffer.byteLength(ch)}\r\n${ch}\r\n:${subscribedChannels.size}\r\n`);
              }
            } else if (cmdName === 'UNSUBSCRIBE') {
              for (const ch of args.slice(1)) {
                subscribedChannels.delete(ch);
                unsubscribedChannels.push(ch);
                socket.write(`*3\r\n$11\r\nunsubscribe\r\n$${Buffer.byteLength(ch)}\r\n${ch}\r\n:${subscribedChannels.size}\r\n`);
              }
            } else if (cmdName === 'QUIT') {
              socket.write('+OK\r\n');
              socket.end();
            } else {
              socket.write('+OK\r\n');
            }
          }
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      vi.stubEnv('REDIS_URL', `redis://127.0.0.1:${port}`);

      const adapters = Array.from({ length: 5 }, (_, i) => new DistributedBullMQAdapter(`shared-q-${i}`));
      try {
        // Wait until all 5 queue event channels are subscribed on the shared sub socket.
        const deadline = Date.now() + 3_000;
        while (subscribedChannels.size < 5 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(subscribedChannels.size).toBe(5);
        // 5 queues share exactly 2 TCP connections (1 command + 1 subscriber), not 10!
        expect(acceptedConnections).toBe(2);

        // Close 1 adapter -> unsubscribes its channel without closing the shared hub.
        await adapters[0].close();
        const unsubDeadline = Date.now() + 2_000;
        while (unsubscribedChannels.length === 0 && Date.now() < unsubDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(unsubscribedChannels).toHaveLength(1);
        expect(adapters[1].isConnected).toBe(true);
      } finally {
        for (const adapter of adapters.slice(1)) {
          await adapter.close();
        }
        vi.unstubAllEnvs();
        for (const s of sockets) s.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('falls back safely in worker-presence when Redis is Cluster or pipeline lacks optional methods', async () => {
      const zadd = vi.fn(async () => 1);
      const zremrangebyscore = vi.fn(async () => 0);
      const pexpire = vi.fn(async () => 1);
      const del = vi.fn(async () => 1);
      const hset = vi.fn(async () => 1);
      const hlen = vi.fn(async () => 1);
      const zrem = vi.fn(async () => 1);
      const hdel = vi.fn(async () => 1);
      const clusterPipeline = vi.fn();

      const clusterRedis = {
        isCluster: true,
        zadd,
        zremrangebyscore,
        pexpire,
        del,
        hset,
        hlen,
        zrem,
        hdel,
        pipeline: clusterPipeline,
      };
      vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(clusterRedis as never);

      await registerLiveWorkerHeartbeat('w-cluster-1', 100_000);
      await publishLiveWorkerEngines([{ id: 'ffmpeg', installed: true, version: '7.1' }], 'w-cluster-1', 100_000);
      await unregisterLiveWorkerHeartbeat('w-cluster-1');

      expect(clusterPipeline).not.toHaveBeenCalled();
      expect(zadd).toHaveBeenCalledTimes(1);
      expect(hset).toHaveBeenCalledTimes(2);
      expect(zrem).toHaveBeenCalledTimes(1);
      expect(hdel).toHaveBeenCalledTimes(2);
    });
  });

  describe('QR-6 / ENG-3 / ENG-5 additional edge-case regressions', () => {
    it('releases TUS staging budget when Redis write fails and honors TUS_SKIP_LEGACY_OWNER_SCAN env', async () => {
      vi.stubEnv('TUS_SKIP_LEGACY_OWNER_SCAN', 'true');
      const hdelSpy = vi.fn(async () => 1);
      const scanSpy = vi.fn();
      const failingRedis = {
        eval: vi.fn(async () => 1),
        del: vi.fn(async () => 1),
        hdel: hdelSpy,
        rpush: vi.fn(async () => {
          throw new Error('READONLY Redis');
        }),
        smembers: vi.fn(async () => []),
        scan: scanSpy,
      };

      try {
        const store = new RedisTusSessionStore(failingRedis as never);
        await expect(store.replaceStagedTailBytes('tus_fail_1', Buffer.from('abc'), 3600)).rejects.toThrow('READONLY');
        expect(hdelSpy).toHaveBeenCalledWith('tus:stage:budget', 'tus_fail_1');

        const owned = await store.idsOfOwner('u_env_skip');
        expect(owned).toEqual([]);
        expect(scanSpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('respects external CpuThreadBudget claimedTokens in withImageThreads on multi-core hosts', async () => {
      const before = sharp.concurrency();
      sharp.concurrency(IMAGE_BASE_THREADS);
      try {
        const sixCoreBudget = new CpuThreadBudget(() => 6);
        // External FFmpeg job claims all 6 cores.
        const ffmpegLease = sixCoreBudget.acquire(6);
        try {
          const observed = await withImageThreads(async () => sharp.concurrency(), undefined, sixCoreBudget);
          // Available for image is max(1, 6 - 6) = 1 (must NOT oversubscribe to floor(6/2) = 3).
          expect(observed).toBe(1);
        } finally {
          ffmpegLease.release();
        }
      } finally {
        sharp.concurrency(before);
      }
    });

    it('suppresses all job.log and job.updateProgress calls for transientSyncWait multi-stage pipelines', async () => {
      const queue = new Queue<ConversionJobData, ConversionJobResult>('test-eng5-pipeline-q');
      const inputKey = 'uploads/u_eng5/p.csv';
      const inputBuf = Buffer.from('a,b\n1,2\n');
      const storedObj: StoredObject = {
        key: inputKey,
        filename: 'p.csv',
        mimeType: 'text/csv',
        size: inputBuf.length,
        buffer: inputBuf,
        etag: '"p"',
        uploadedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      };
      const fakeStorage = Object.assign(Object.create(Object.getPrototypeOf(s3Storage)), s3Storage, {
        getObject: async (k: string) => (k === inputKey ? storedObj : undefined),
        stat: vi.fn(),
        saveObject: async (key: string, buffer: Buffer, mimeType: string, filename: string): Promise<StoredObject> => ({
          key,
          filename,
          mimeType,
          size: buffer.length,
          buffer,
          etag: '"out"',
          uploadedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        }),
        deleteObject: async () => true,
      }) as IStorageBackend;
      const fakeEngine: ConversionEnginePort = {
        name: 'mock-pipe',
        async convert() {
          return {
            buffer: Buffer.from('[{"a":"1"}]'),
            size: 11,
            mimeType: 'application/json',
            filename: 'p.json',
            engineUsed: 'mock-pipe',
            executionTimeMs: 1,
          };
        },
      };

      const pipelineSyncJob = await queue.add('convert', {
        jobId: 'job_eng5_pipe_sync',
        sourceFormat: 'csv',
        targetFormat: 'json',
        originalFilename: 'p.csv',
        fileSize: inputBuf.length,
        storageKey: inputKey,
        options: {},
        transientSyncWait: true,
        tasks: [{ name: 'step-1', operation: 'convert', targetFormat: 'json' }],
      });
      const logSpy = vi.spyOn(pipelineSyncJob, 'log');
      const progressSpy = vi.spyOn(pipelineSyncJob, 'updateProgress');

      const res = await processNodeJob(pipelineSyncJob, fakeEngine, fakeStorage);
      expect(res.status).toBe('completed');
      expect(logSpy).not.toHaveBeenCalled();
      expect(progressSpy).not.toHaveBeenCalled();
    });
  });
});
