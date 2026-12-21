import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createWorkerSandboxDir,
  cleanupWorkerSandboxDir,
  sanitizeWorkerEnvironment,
  withWorkerSandbox,
  runInWorkerSandbox,
} from '../src/worker/sandbox';
import {
  RedisUserStore,
  CREATE_USER_LUA_SCRIPT,
  UPDATE_USER_LUA_SCRIPT,
  RECORD_CONVERSION_LUA_SCRIPT,
} from '../src/lib/auth/redis-user-store';
import { RedisKeyStore } from '../src/lib/api-keys/redis-key-store';
import {
  DEDUCT_QUOTA_LUA_SCRIPT,
  RESERVE_QUOTA_LUA_SCRIPT,
  SETTLE_TO_QUOTA_LUA_SCRIPT,
} from '../src/lib/api-keys/quota-lua-scripts';
import { RESERVATION_LEASE } from '../src/lib/api-keys/reservation-ledger';
import { userStore } from '../src/lib/auth/user-store';
import { FREE_DAILY_CREDITS } from '../src/lib/plan-limits';

describe('Phase 6: Distributed Auth & Worker Sandbox Hardening', () => {
  // ==========================================================================
  // 1. Worker Sandbox Isolation & Ephemeral 0o700 Directory
  // ==========================================================================
  describe('1. Worker Sandbox Isolation & Ephemeral 0o700 Directory', () => {
    let createdSandboxDirs: string[] = [];

    afterEach(() => {
      for (const dir of createdSandboxDirs) {
        cleanupWorkerSandboxDir(dir);
      }
      createdSandboxDirs = [];
    });

    it('creates dedicated ephemeral sandbox directory with 0o700 permission mask', () => {
      const sandboxDir = createWorkerSandboxDir('test_sandbox_');
      createdSandboxDirs.push(sandboxDir);

      expect(fs.existsSync(sandboxDir)).toBe(true);
      expect(path.isAbsolute(sandboxDir)).toBe(true);

      const stat = fs.statSync(sandboxDir);
      expect(stat.isDirectory()).toBe(true);

      // On POSIX platforms, verify 0o700 (user rwx only, group/others none)
      if (process.platform !== 'win32') {
        const mode = stat.mode & 0o777;
        expect(mode).toBe(0o700);
      }
    });

    it('cleans up sandbox directory idempotently and tolerates non-existent paths', () => {
      const sandboxDir = createWorkerSandboxDir('test_cleanup_');
      expect(fs.existsSync(sandboxDir)).toBe(true);

      cleanupWorkerSandboxDir(sandboxDir);
      expect(fs.existsSync(sandboxDir)).toBe(false);

      // Second invocation should not throw
      expect(() => cleanupWorkerSandboxDir(sandboxDir)).not.toThrow();
      expect(() => cleanupWorkerSandboxDir('/non/existent/path/12345')).not.toThrow();
    });

    it('sanitizes and purges sensitive tokens and credentials from worker environment', () => {
      const dirtyEnv = {
        AWS_SECRET_ACCESS_KEY: 'super-secret-aws-key',
        REDIS_URL: 'redis://:password@10.0.0.1:6379',
        DATABASE_URL: 'postgres://admin:secret@db:5432/main',
        GITHUB_TOKEN: 'dummy-github-token-value',
        STRIPE_SECRET_KEY: 'dummy-payment-secret-value',
        USER_ID: 'user-normal-123',
        CUSTOM_OPTION: 'safe-value',
      };

      const sandboxDir = createWorkerSandboxDir('test_env_');
      createdSandboxDirs.push(sandboxDir);

      const sanitized = sanitizeWorkerEnvironment(dirtyEnv, sandboxDir, true);

      expect(sanitized.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(sanitized.REDIS_URL).toBeUndefined();
      expect(sanitized.DATABASE_URL).toBeUndefined();
      expect(sanitized.GITHUB_TOKEN).toBeUndefined();
      expect(sanitized.STRIPE_SECRET_KEY).toBeUndefined();

      expect(sanitized.USER_ID).toBe('user-normal-123');
      expect(sanitized.CUSTOM_OPTION).toBe('safe-value');
      expect(sanitized.TMPDIR).toBe(sandboxDir);
      expect(sanitized.HOME).toBe(sandboxDir);
      expect(sanitized.HTTP_PROXY).toBe('http://127.0.0.1:0');
    });

    it('withWorkerSandbox executes work inside ephemeral directory and guarantees teardown cleanup', async () => {
      let observedSandboxDir = '';
      let testFilePath = '';

      await withWorkerSandbox(async (ctx) => {
        observedSandboxDir = ctx.sandboxDir;
        expect(fs.existsSync(observedSandboxDir)).toBe(true);

        testFilePath = path.join(ctx.sandboxDir, 'intermediate_buffer.bin');
        fs.writeFileSync(testFilePath, Buffer.from('sandboxed-data-payload'));
        expect(fs.existsSync(testFilePath)).toBe(true);

        return 'success';
      });

      // After withWorkerSandbox completes, both directory and files must be deleted
      expect(observedSandboxDir.length).toBeGreaterThan(0);
      expect(fs.existsSync(observedSandboxDir)).toBe(false);
      expect(fs.existsSync(testFilePath)).toBe(false);
    });

    it('withWorkerSandbox cleans up ephemeral directory even when callback throws an error', async () => {
      let leakedDir = '';

      await expect(
        withWorkerSandbox(async (ctx) => {
          leakedDir = ctx.sandboxDir;
          fs.writeFileSync(path.join(ctx.sandboxDir, 'crash.log'), 'error data');
          throw new Error('Forced simulation crash inside worker sandbox');
        })
      ).rejects.toThrow('Forced simulation crash inside worker sandbox');

      expect(leakedDir.length).toBeGreaterThan(0);
      expect(fs.existsSync(leakedDir)).toBe(false);
    });

    it('runInWorkerSandbox runs command with ephemeral 0o700 isolation and cleans up', async () => {
      const echoPath = fs.existsSync('/bin/echo') ? '/bin/echo' : '/usr/bin/echo';
      const result = await runInWorkerSandbox(echoPath, ['sandbox-ok']);

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString('utf-8').trim()).toBe('sandbox-ok');
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('runInWorkerSandbox injects ephemeral sandboxDir into process environment (TMPDIR, HOME)', async () => {
      const envBin = process.platform === 'win32' ? 'cmd.exe' : '/usr/bin/env';
      const result = await runInWorkerSandbox(envBin, []);

      expect(result.exitCode).toBe(0);
      const out = result.stdout.toString('utf-8');
      const lines = out.split('\n');
      const tmpdirLine = lines.find((l) => l.startsWith('TMPDIR='));
      const homeLine = lines.find((l) => l.startsWith('HOME='));

      expect(tmpdirLine).toBeDefined();
      expect(homeLine).toBeDefined();

      const tmpdirVal = tmpdirLine!.split('=')[1].trim();
      const homeVal = homeLine!.split('=')[1].trim();

      expect(tmpdirVal).toContain('easyconvert_worker_sandbox_');
      expect(homeVal).toContain('easyconvert_worker_sandbox_');
      expect(tmpdirVal).toBe(homeVal);

      // Ephemeral directory must be already cleaned up after execution completes
      expect(fs.existsSync(tmpdirVal)).toBe(false);
    });

    it('withWorkerSandbox guarantees cleanup even when ENOSPC disk-full error occurs', async () => {
      let trappedDir = '';
      await expect(
        withWorkerSandbox(async (ctx) => {
          trappedDir = ctx.sandboxDir;
          const enospcError = new Error('ENOSPC: no space left on device, write');
          (enospcError as any).code = 'ENOSPC';
          throw enospcError;
        })
      ).rejects.toThrow(/ENOSPC/);

      expect(trappedDir.length).toBeGreaterThan(0);
      expect(fs.existsSync(trappedDir)).toBe(false);
    });
  });

  // ==========================================================================
  // 2. Distributed Redis User Store
  // ==========================================================================
  describe('2. Distributed Redis User Store', () => {
    let store: RedisUserStore;

    beforeEach(() => {
      store = new RedisUserStore({ keyPrefix: 'test:user:' });
      store.resetStore();
    });

    afterEach(() => {
      store.resetStore();
    });

    it('exposes well-formed atomic Lua script definitions', () => {
      expect(CREATE_USER_LUA_SCRIPT).toContain("redis.call('EXISTS'");
      expect(CREATE_USER_LUA_SCRIPT).toContain("redis.call('SET'");
      expect(UPDATE_USER_LUA_SCRIPT).toContain("redis.call('GET'");
      expect(RECORD_CONVERSION_LUA_SCRIPT).toContain("redis.call('GET'");
      expect(store.getKeyPrefix()).toBe('test:{user}:');

      // Empty braces without inner chars must normalize to enforce {user} slot tag
      const emptyBraceStore = new RedisUserStore({ keyPrefix: 'myapp{}:user:' });
      expect(emptyBraceStore.getKeyPrefix()).toBe('myapp{}:{user}:');

      // Custom valid hash tag must be preserved
      const customTagStore = new RedisUserStore({ keyPrefix: '{tenant123}:user:' });
      expect(customTagStore.getKeyPrefix()).toBe('{tenant123}:user:');
    });

    it('verifies connectivity and health ping', async () => {
      const ping = await store.ping();
      expect(ping.ok).toBe(true);
      expect(ping.latencyMs).toBeGreaterThanOrEqual(0);
    });

    it('creates, retrieves, and updates users in distributed in-memory fallback mode', async () => {
      store.setDistributed(true);
      expect(store.isDistributed()).toBe(true);

      const user = await store.createUser({
        email: 'Enterprise.Worker@Example.COM',
        name: 'Enterprise Worker',
        tier: 'paid',
      });

      expect(user.id).toBeDefined();
      expect(user.email).toBe('enterprise.worker@example.com'); // normalized
      expect(user.tier).toBe('paid');

      // Find by ID and email
      const foundById = await store.findById(user.id);
      expect(foundById?.name).toBe('Enterprise Worker');

      const foundByEmail = await store.findByEmail('enterprise.worker@example.com');
      expect(foundByEmail?.id).toBe(user.id);

      // Record conversion
      await store.recordConversion(user.id);
      const afterConversion = await store.findById(user.id);
      expect(afterConversion?.conversionsCount).toBe(1);

      // Update tier
      await store.updateTier(user.id, 'paid');
      const updated = await store.findById(user.id);
      expect(updated?.tier).toBe('paid');
    });

    it('fails closed when attempting to create a user with invalid or duplicate email', async () => {
      store.setDistributed(true);

      // Invalid email
      await expect(
        store.createUser({ email: 'not-an-email', name: 'Invalid User' })
      ).rejects.toThrow(/Invalid email format/);

      // Empty name
      await expect(
        store.createUser({ email: 'valid@example.com', name: '   ' })
      ).rejects.toThrow(/Invalid name/);

      // Duplicate email
      await store.createUser({ email: 'dupe@example.com', name: 'First User' });
      await expect(
        store.createUser({ email: 'DUPE@example.com', name: 'Second User' })
      ).rejects.toThrow(/already exists/);
    });

    it('executes atomic CREATE_USER_LUA_SCRIPT via redis.eval when redisClient is configured', async () => {
      const evalCalls: any[] = [];
      const mockRedis = {
        eval: async (script: string, numKeys: number, ...args: any[]) => {
          evalCalls.push({ script, numKeys, args });
          return 1;
        },
        get: async () => null,
        set: async () => 'OK',
        ping: async () => 'PONG',
      } as any;

      const redisStore = new RedisUserStore({ redisClient: mockRedis, keyPrefix: 'cluster:user:' });
      const user = await redisStore.createUser({
        email: 'cluster-user@example.com',
        name: 'Cluster User',
      });

      expect(evalCalls.length).toBe(1);
      expect(evalCalls[0].script).toBe(CREATE_USER_LUA_SCRIPT);
      expect(evalCalls[0].numKeys).toBe(2);
      expect(evalCalls[0].args[0]).toBe('cluster:{user}:emailIndex:cluster-user@example.com');
      expect(evalCalls[0].args[1]).toBe(`cluster:{user}:${user.id}`);
      expect(evalCalls[0].args[2]).toBe(user.id);
      // Guarantee both multi-key eval arguments hash to identical Redis Cluster slot
      expect(evalCalls[0].args[0]).toContain('{user}');
      expect(evalCalls[0].args[1]).toContain('{user}');
    });

    it('executes atomic UPDATE_USER_LUA_SCRIPT and RECORD_CONVERSION_LUA_SCRIPT via redis.eval', async () => {
      const evalCalls: any[] = [];
      const mockUser = {
        id: 'usr_test_123',
        email: 'atomic@example.com',
        name: 'Initial Name',
        conversionsCount: 3,
        tier: 'free',
        provider: 'email',
        createdAt: 1000,
        updatedAt: 1000,
      };

      const mockRedis = {
        eval: async (script: string, numKeys: number, ...args: any[]) => {
          evalCalls.push({ script, numKeys, args });
          if (script === UPDATE_USER_LUA_SCRIPT) {
            const updates = JSON.parse(args[numKeys]);
            const updated = { ...mockUser, ...updates, updatedAt: Number(args[numKeys + 1]) };
            return JSON.stringify(updated);
          }
          if (script === RECORD_CONVERSION_LUA_SCRIPT) {
            const updated = { ...mockUser, conversionsCount: mockUser.conversionsCount + 1, updatedAt: Number(args[0]) };
            return JSON.stringify(updated);
          }
          return null;
        },
        get: async () => JSON.stringify(mockUser),
        set: async () => 'OK',
        ping: async () => 'PONG',
      } as any;

      const redisStore = new RedisUserStore({ redisClient: mockRedis, keyPrefix: 'cluster:user:' });

      const updated = await redisStore.updateUser('usr_test_123', { name: 'Updated Name' });
      expect(updated).not.toBeNull();
      expect(updated?.name).toBe('Updated Name');
      expect(evalCalls.some((c) => c.script === UPDATE_USER_LUA_SCRIPT)).toBe(true);

      await redisStore.recordConversion('usr_test_123');
      expect(evalCalls.some((c) => c.script === RECORD_CONVERSION_LUA_SCRIPT)).toBe(true);
    });
  });


  // ==========================================================================
  // 3. Distributed Redis Key Store & Quota Management
  // ==========================================================================
  describe('3. Distributed Redis Key Store & Quota Management', () => {
    let keyStore: RedisKeyStore;
    let testUserId: string;

    beforeEach(async () => {
      keyStore = new RedisKeyStore('test:keystore:');
      userStore.resetStore();

      const user = await userStore.createUser({
        email: 'quota-tester@example.com',
        name: 'Quota Tester',
        tier: 'free',
      });
      testUserId = user.id;
    });

    afterEach(() => {
      userStore.resetStore();
    });

    it('exposes well-formed atomic Lua scripts for quota operations', () => {
      expect(RESERVE_QUOTA_LUA_SCRIPT).toContain("redis.call('INCRBY'");
      expect(SETTLE_TO_QUOTA_LUA_SCRIPT).toContain("redis.call('HDEL'");
      expect(SETTLE_TO_QUOTA_LUA_SCRIPT).toContain("redis.call('INCRBY'");
      expect(DEDUCT_QUOTA_LUA_SCRIPT).toContain("redis.call('INCRBY'");
      expect(keyStore.getPrefix()).toBe('test:keystore:');
    });

    it('deducts quota directly and enforces tier boundaries', async () => {
      const deduction1 = await keyStore.deductQuota(testUserId, 4);
      expect(deduction1.allowed).toBe(true);
      expect(deduction1.remaining).toBe(FREE_DAILY_CREDITS - 4);

      const deduction2 = await keyStore.deductQuota(testUserId, FREE_DAILY_CREDITS - 4);
      expect(deduction2.allowed).toBe(true);
      expect(deduction2.remaining).toBe(0);

      // Exceeds quota
      const deductionExceeded = await keyStore.deductQuota(testUserId, 1);
      expect(deductionExceeded.allowed).toBe(false);
      expect(deductionExceeded.remaining).toBe(0);
    });

    it('fails closed on invalid quota parameters (negative, NaN, empty userId)', async () => {
      const invalidUnits = await keyStore.deductQuota(testUserId, -5);
      expect(invalidUnits.allowed).toBe(false);
      expect(invalidUnits.remaining).toBe(0);

      const nanUnits = await keyStore.deductQuota(testUserId, NaN);
      expect(nanUnits.allowed).toBe(false);
      expect(nanUnits.remaining).toBe(0);

      const emptyUser = await keyStore.deductQuota('', 1);
      expect(emptyUser.allowed).toBe(false);
      expect(emptyUser.remaining).toBe(0);
    });

    it('executes 2-phase quota transactions (reserve -> commit)', async () => {
      expect((await keyStore.getQuotaUsage(testUserId)).usedToday).toBe(0);

      // Phase 1: Reserve 5 units
      const res = await keyStore.reserveQuota(testUserId, 5);
      expect(res.allowed).toBe(true);
      expect(res.reservationId).toBeDefined();
      expect(res.remaining).toBe(FREE_DAILY_CREDITS - 5);
      expect((await keyStore.getQuotaUsage(testUserId)).usedToday).toBe(5);

      // Phase 2a: Commit reservation; the units stay charged and a rollback after it gives nothing back
      const committed = await keyStore.commitQuota(res.reservationId!);
      expect(committed).toBe(true);
      expect(await keyStore.rollbackQuota(res.reservationId!)).toBe(false);
      expect((await keyStore.getQuotaUsage(testUserId)).usedToday).toBe(5);

      // Trying to commit twice returns false
      expect(await keyStore.commitQuota(res.reservationId!)).toBe(false);
    });

    it('executes 2-phase quota transactions (reserve -> rollback/refund)', async () => {
      // Reserve 8 units
      const res = await keyStore.reserveQuota(testUserId, 8);
      expect(res.allowed).toBe(true);
      expect(res.remaining).toBe(FREE_DAILY_CREDITS - 8);

      // Rollback reservation
      const rolledBack = await keyStore.rollbackQuota(res.reservationId!);
      expect(rolledBack).toBe(true);
      expect(await keyStore.rollbackQuota(res.reservationId!)).toBe(false);

      // Remaining should be restored to the whole day
      const probe = await keyStore.reserveQuota(testUserId, 0);
      expect(probe.remaining).toBe(FREE_DAILY_CREDITS);
    });

    describe('a reservation whose lease ends after its UTC day', () => {
      const LAST_SECOND_OF_DAY = Date.parse('2026-11-01T23:59:59.000Z');
      const NEXT_DAY = LAST_SECOND_OF_DAY + RESERVATION_LEASE.provisionalMs + 1000;

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'], now: LAST_SECOND_OF_DAY });
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      /** The units charged to the day the reservations were made on, read on that day. */
      async function usedOnTheDayItWasMade(): Promise<number> {
        const now = Date.now();
        vi.setSystemTime(LAST_SECOND_OF_DAY + 500);
        const used = (await keyStore.getQuotaUsage(testUserId)).usedToday;
        vi.setSystemTime(now);
        return used;
      }

      it('cleans up and refunds reservations whose lease ended to that day automatically', async () => {
        const res = await keyStore.reserveQuota(testUserId, FREE_DAILY_CREDITS);
        expect(res.allowed).toBe(true);
        vi.setSystemTime(NEXT_DAY);

        expect(keyStore.cleanExpiredReservations()).toBe(1);
        expect(await usedOnTheDayItWasMade()).toBe(0);
        expect((await keyStore.getQuotaUsage(testUserId)).remaining).toBe(FREE_DAILY_CREDITS);
      });

      it('refunds an expired reservation to the day it was made on, never to the day it expired on', async () => {
        const res = await keyStore.reserveQuota(testUserId, 5);
        expect(res.allowed).toBe(true);
        vi.setSystemTime(NEXT_DAY);
        expect((await keyStore.reserveQuota(testUserId, 3)).allowed).toBe(true);

        expect(await keyStore.rollbackQuota(res.reservationId!)).toBe(false);
        expect((await keyStore.getQuotaUsage(testUserId)).usedToday).toBe(3);
        expect(await usedOnTheDayItWasMade()).toBe(0);
      });

      it('is cleaned by the next reserveQuota without a manual clean', async () => {
        const fullRes = await keyStore.reserveQuota(testUserId, FREE_DAILY_CREDITS);
        expect(fullRes.allowed).toBe(true);
        expect((await keyStore.reserveQuota(testUserId, 1)).allowed).toBe(false);
        vi.setSystemTime(NEXT_DAY);

        const afterExpiry = await keyStore.reserveQuota(testUserId, 5);
        expect(afterExpiry.allowed).toBe(true);
        expect(afterExpiry.remaining).toBe(FREE_DAILY_CREDITS - 5);
        expect(await usedOnTheDayItWasMade()).toBe(0);
      });
    });

    it('unifies keyStore and redisKeyStore state and eliminates decoupled disk overwrites', async () => {
      const { keyStore: defaultKeyStore, KeyStore } = await import('../src/lib/api-keys/key-store');
      // Reserve 4 units via redisKeyStore
      const res = await keyStore.reserveQuota(testUserId, 4);
      expect(res.allowed).toBe(true);

      // Verify that defaultKeyStore immediately sees the reservation
      const defaultUsage = await defaultKeyStore.getQuotaUsage(testUserId);
      expect(defaultUsage.usedToday).toBe(4);
      expect(defaultUsage.remaining).toBe(FREE_DAILY_CREDITS - 4);

      // Record additional 2 units via defaultKeyStore
      await defaultKeyStore.recordUsage(testUserId, 2);

      // redisKeyStore must immediately reflect the combined 6 units
      const redisUsage = await keyStore.getQuotaUsage(testUserId);
      expect(redisUsage.usedToday).toBe(6);
      expect(redisUsage.remaining).toBe(FREE_DAILY_CREDITS - 6);

      // A fresh instance loaded from disk must also reflect 6, not clobbered
      const diskStore = new KeyStore();
      const diskUsage = await diskStore.getQuotaUsage(testUserId);
      expect(diskUsage.usedToday).toBe(6);
    });

    it('executes atomic RESERVE_QUOTA_LUA_SCRIPT, SETTLE_TO_QUOTA_LUA_SCRIPT and DEDUCT_QUOTA_LUA_SCRIPT via redis.eval', async () => {
      const evalCalls: any[] = [];
      const mockRedis = {
        eval: async (script: string, numKeys: number, ...args: any[]) => {
          evalCalls.push({ script, numKeys, args });
          if (script === RESERVE_QUOTA_LUA_SCRIPT) return [1, FREE_DAILY_CREDITS - 4 - 5];
          if (script === SETTLE_TO_QUOTA_LUA_SCRIPT) return [1, 0];
          if (script === DEDUCT_QUOTA_LUA_SCRIPT) return [1, FREE_DAILY_CREDITS - 4];
          return 1;
        },
      } as any;

      const redisStore = new RedisKeyStore({ redisClient: mockRedis, keyPrefix: 'cluster:quota:' });

      // Deduct
      const deducted = await redisStore.deductQuota(testUserId, 4);
      expect(deducted.allowed).toBe(true);
      expect(deducted.remaining).toBe(FREE_DAILY_CREDITS - 4);
      expect(evalCalls.some((c) => c.script === DEDUCT_QUOTA_LUA_SCRIPT)).toBe(true);

      // Reserve
      const reserved = await redisStore.reserveQuota(testUserId, 5);
      expect(reserved.allowed).toBe(true);
      expect(reserved.remaining).toBe(FREE_DAILY_CREDITS - 4 - 5);
      expect(evalCalls.some((c) => c.script === RESERVE_QUOTA_LUA_SCRIPT)).toBe(true);

      // Commit
      const committed = await redisStore.commitQuota(reserved.reservationId!);
      expect(committed).toBe(true);
      expect(evalCalls.some((c) => c.script === SETTLE_TO_QUOTA_LUA_SCRIPT)).toBe(true);
    });

    it('recovers userId and dateKey from reservationId on cross-server replica rollback without local memory', async () => {
      const evalCalls: any[] = [];
      const mockRedis = {
        eval: async (script: string, numKeys: number, ...args: any[]) => {
          evalCalls.push({ script, numKeys, args });
          if (script === RESERVE_QUOTA_LUA_SCRIPT) return [1, FREE_DAILY_CREDITS - 5];
          if (script === SETTLE_TO_QUOTA_LUA_SCRIPT) return [1, -5];
          return 1;
        },
      } as any;

      // Server A reserves
      const serverA = new RedisKeyStore({ redisClient: mockRedis, keyPrefix: 'cluster:quota:' });
      const reserved = await serverA.reserveQuota(testUserId, 5);
      expect(reserved.allowed).toBe(true);
      const resId = reserved.reservationId!;

      // Server B (isolated replica instance, no shared local memory) rolls back
      const serverB = new RedisKeyStore({ redisClient: mockRedis, keyPrefix: 'cluster:quota:', isolated: true });

      const rolledBack = await serverB.rollbackQuota(resId);
      expect(rolledBack).toBe(true);

      // Verify that SETTLE_TO_QUOTA_LUA_SCRIPT was called with testUserId, NOT 'unknown'
      const rollbackCall = evalCalls.find((c) => c.script === SETTLE_TO_QUOTA_LUA_SCRIPT);
      expect(rollbackCall).toBeDefined();
      expect(rollbackCall.args[0]).toContain(`cluster:quota:usage:{${testUserId}}:`);
      expect(rollbackCall.args[1]).toContain(`cluster:quota:leases:{${testUserId}}:`);
      expect(rollbackCall.args[0]).not.toContain('unknown');
    });
  });

});
