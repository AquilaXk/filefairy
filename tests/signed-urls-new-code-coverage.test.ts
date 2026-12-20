// Covers the SonarCloud new-code lines that kept new_coverage at 76.6%
// (gate: 80%) for the v0.10.80 baseline: signed-url Redis singleflight
// lock paths, the already-aborted execution signal, signed-URL HTTP cache
// helpers, the run-route HEAD/404 paths, and the signed-URL / sandbox-hash
// store fail-closed paths. Each test drives a real branch of the shipped
// code; none of them asserts only that a function exists.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  GET as runSignedUrl,
  HEAD as headSignedUrl,
} from '../src/app/api/v1/signed-urls/[id]/run/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { AuthStoreUnavailableError } from '../src/lib/auth/store-unavailable';
import {
  runSignedGraphSynchronously,
  runSignedUrlSingleflight,
  resetSignedUrlSingleflightForTests,
  signedUrlCacheStorageKey,
  signedUrlOwnerCachePrefix,
  strongEtagFromBuffer,
} from '../src/lib/signed-urls/execute';
import {
  computeSignedCacheControl,
  matchesIfNoneMatch,
} from '../src/lib/signed-urls/http-cache';
import {
  SignedUrlStore,
  SignedUrlStoreError,
  signedUrlStore,
} from '../src/lib/signed-urls/store';
import { SandboxHashStore } from '../src/lib/api-keys/sandbox-hashes';
import { storageProvider } from '../src/lib/storage';
import { JobTimeoutError, QueueUnavailableError, RequestAbortedError } from '../src/lib/types';

const ORIGIN = 'https://easyconvert.app';
const CACHED_STAT = {
  size: 6,
  etag: '"cached-etag"',
  mimeType: 'text/plain',
  filename: 'out.txt',
};

function uniqueCacheKey(label: string): string {
  return `${label}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

describe('Signed URL new-code coverage (SonarCloud gate, v0.10.80 baseline)', () => {
  beforeEach(() => {
    resetSignedUrlSingleflightForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSignedUrlSingleflightForTests();
  });

  describe('signed URL HTTP cache helpers', () => {
    it('returns no-store when the signature already expired, so a zero TTL never becomes max-age=0', () => {
      expect(
        computeSignedCacheControl({
          cacheable: true,
          maxCacheTtlSeconds: 600,
          expSeconds: Math.floor(Date.now() / 1000) - 10,
          nowMs: Date.now(),
        })
      ).toBe('private, no-store');
      expect(computeSignedCacheControl({ cacheable: false, maxCacheTtlSeconds: 600 })).toBe(
        'private, no-store'
      );
      expect(computeSignedCacheControl({ cacheable: true, maxCacheTtlSeconds: 0 })).toBe(
        'private, no-store'
      );
    });

    it('clamps max-age to the remaining signature lifetime', () => {
      const nowMs = Date.now();
      expect(
        computeSignedCacheControl({
          cacheable: true,
          maxCacheTtlSeconds: 600,
          expSeconds: Math.floor(nowMs / 1000) + 30,
          nowMs,
        })
      ).toBe('private, max-age=30');
      expect(computeSignedCacheControl({ cacheable: true, maxCacheTtlSeconds: 600 })).toBe(
        'private, max-age=600'
      );
    });

    it('walks quoted If-None-Match tags character by character and reports no match', () => {
      expect(matchesIfNoneMatch('"abc"', '"abc"')).toBe(true);
      expect(matchesIfNoneMatch('"other"', '"abc"')).toBe(false);
      // The escaped quote inside the tag exercises the backslash skip and
      // the plain-character advance of the tag scanner, then still misses.
      expect(matchesIfNoneMatch('"a\\"b"', '"abc"')).toBe(false);
      // A second tag after spaces and a comma exercises the post-tag
      // whitespace skip and the comma advance, then matches.
      expect(matchesIfNoneMatch('"abc" , "xyz"', '"xyz"')).toBe(true);
      expect(matchesIfNoneMatch(null, '"abc"')).toBe(false);
      expect(matchesIfNoneMatch('*', '"abc"')).toBe(true);
    });
  });

  describe('signed URL cache key and etag helpers', () => {
    it('derives a stable, owner-scoped cache key and a 32-hex strong etag', () => {
      const owner = 'user_cov_1';
      expect(signedUrlOwnerCachePrefix(owner)).toBe('signed-url-cache/user_cov_1/');
      const key = signedUrlCacheStorageKey(owner, `su_${'d'.repeat(32)}`, 'k1');
      expect(signedUrlCacheStorageKey(owner, `su_${'d'.repeat(32)}`, 'k1')).toBe(key);
      expect(
        signedUrlCacheStorageKey('user_cov_2', `su_${'d'.repeat(32)}`, 'k1')
      ).not.toBe(key);
      expect(strongEtagFromBuffer(Buffer.from('hello'))).toMatch(/^"[0-9a-f]{32}"$/);
      expect(strongEtagFromBuffer(Buffer.from('hello'))).toBe(
        strongEtagFromBuffer(Buffer.from('hello'))
      );
      expect(strongEtagFromBuffer(Buffer.from('hello'))).not.toBe(
        strongEtagFromBuffer(Buffer.from('world'))
      );
    });
  });

  describe('Redis singleflight for signed URL cache keys', () => {
    function mockRedis(overrides: Record<string, unknown> = {}) {
      return {
        status: 'ready',
        set: async () => 'OK',
        eval: async () => 1,
        get: async () => null,
        ...overrides,
      };
    }

    function mockRedisClient(redis: unknown) {
      return vi.spyOn(redisKeyStore, 'getRedisClient').mockReturnValue(redis as never);
    }

    it('reports a follower HIT when another replica cached the output after the lock was taken', async () => {
      const cacheKey = uniqueCacheKey('after_lock');
      const storageKey = signedUrlCacheStorageKey('user_cov_1', `su_${'a'.repeat(32)}`, cacheKey);
      let statCalls = 0;
      vi.spyOn(storageProvider, 'stat').mockImplementation(() => {
        statCalls += 1;
        return statCalls >= 2 ? CACHED_STAT : null;
      });
      const clientSpy = mockRedisClient(mockRedis());
      let leaderCalls = 0;
      try {
        const outcome = await runSignedUrlSingleflight({
          ownerUserId: 'user_cov_1',
          baseId: `su_${'a'.repeat(32)}`,
          cacheKey,
          cacheStorageKey: storageKey,
          runLeader: async () => {
            leaderCalls += 1;
            throw new Error('leader must not run when the cache filled after the lock');
          },
        });
        expect(outcome.role).toBe('follower');
        expect(outcome.result.storageKey).toBe(storageKey);
        expect(outcome.result.etag).toBe('"cached-etag"');
        expect(leaderCalls).toBe(0);
        expect(statCalls).toBe(2);
      } finally {
        clientSpy.mockRestore();
      }
    });

    it('runs the leader through the Redis lock when the cache stays empty', async () => {
      const cacheKey = uniqueCacheKey('leader');
      const storageKey = signedUrlCacheStorageKey('user_cov_1', `su_${'b'.repeat(32)}`, cacheKey);
      vi.spyOn(storageProvider, 'stat').mockReturnValue(null);
      const setSpy = vi.fn(async () => 'OK');
      const evalSpy = vi.fn(async () => 1);
      const clientSpy = mockRedisClient(mockRedis({ set: setSpy, eval: evalSpy }));
      try {
        const outcome = await runSignedUrlSingleflight({
          ownerUserId: 'user_cov_1',
          baseId: `su_${'b'.repeat(32)}`,
          cacheKey,
          cacheStorageKey: storageKey,
          runLeader: async () => ({
            etag: '"leader"',
            size: 3,
            mimeType: 'text/plain',
            filename: 'leader.txt',
          }),
        });
        expect(outcome.role).toBe('leader');
        expect(outcome.result.etag).toBe('"leader"');
        expect(setSpy).toHaveBeenCalled();
        // The lock is released in the finally block of the leader path.
        expect(evalSpy).toHaveBeenCalled();
      } finally {
        clientSpy.mockRestore();
      }
    });

    it('waits for the lock holder and then reports the cache that appeared in the meantime', async () => {
      const cacheKey = uniqueCacheKey('poll');
      const storageKey = signedUrlCacheStorageKey('user_cov_1', `su_${'c'.repeat(32)}`, cacheKey);
      let statCalls = 0;
      vi.spyOn(storageProvider, 'stat').mockImplementation(() => {
        statCalls += 1;
        return statCalls >= 2 ? CACHED_STAT : null;
      });
      const clientSpy = mockRedisClient(mockRedis({ set: async () => null }));
      try {
        const outcome = await runSignedUrlSingleflight({
          ownerUserId: 'user_cov_1',
          baseId: `su_${'c'.repeat(32)}`,
          cacheKey,
          cacheStorageKey: storageKey,
          runLeader: async () => {
            throw new Error('leader must not run when the poll finds the cache');
          },
        });
        expect(outcome.role).toBe('follower');
        expect(outcome.result.etag).toBe('"cached-etag"');
        expect(statCalls).toBe(2);
      } finally {
        clientSpy.mockRestore();
      }
    });

    it('refuses a fresh call whose signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      await expect(
        runSignedUrlSingleflight({
          ownerUserId: 'user_cov_1',
          baseId: `su_${'e'.repeat(32)}`,
          cacheKey: uniqueCacheKey('aborted'),
          cacheStorageKey: signedUrlCacheStorageKey(
            'user_cov_1',
            `su_${'e'.repeat(32)}`,
            'aborted'
          ),
          signal: controller.signal,
          runLeader: async () => ({
            etag: '"x"',
            size: 1,
            mimeType: 'text/plain',
            filename: 'x.txt',
          }),
        })
      ).rejects.toThrow(RequestAbortedError);
    });

    it('lets the surviving caller finish when a follower aborts while the leader runs', async () => {
      const cacheKey = uniqueCacheKey('survivor');
      const storageKey = signedUrlCacheStorageKey('user_cov_1', `su_${'f'.repeat(32)}`, cacheKey);
      const leaderResult = {
        etag: '"survivor"',
        size: 8,
        mimeType: 'text/plain',
        filename: 'survivor.txt',
      };
      const leaderPromise = runSignedUrlSingleflight({
        ownerUserId: 'user_cov_1',
        baseId: `su_${'f'.repeat(32)}`,
        cacheKey,
        cacheStorageKey: storageKey,
        runLeader: async () => {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return leaderResult;
        },
      });
      // Give the leader time to register its singleflight entry.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const followerController = new AbortController();
      followerController.abort();
      await expect(
        runSignedUrlSingleflight({
          ownerUserId: 'user_cov_1',
          baseId: `su_${'f'.repeat(32)}`,
          cacheKey,
          cacheStorageKey: storageKey,
          signal: followerController.signal,
          runLeader: async () => leaderResult,
        })
      ).rejects.toThrow(RequestAbortedError);
      const leader = await leaderPromise;
      expect(leader.role).toBe('leader');
      expect(leader.result.etag).toBe('"survivor"');
    });

    it('fails closed with QueueUnavailableError when Redis is configured or non-ready instead of running uncoordinated leader', async () => {
      const cacheKey = uniqueCacheKey('redis_not_ready');
      const storageKey = signedUrlCacheStorageKey('user_cov_1', `su_${'d'.repeat(32)}`, cacheKey);
      vi.spyOn(storageProvider, 'stat').mockReturnValue(null);
      const clientSpy = mockRedisClient(mockRedis({ status: 'connecting' }));
      let leaderCalls = 0;
      try {
        await expect(
          runSignedUrlSingleflight({
            ownerUserId: 'user_cov_1',
            baseId: `su_${'d'.repeat(32)}`,
            cacheKey,
            cacheStorageKey: storageKey,
            runLeader: async () => {
              leaderCalls += 1;
              return { etag: '"x"', size: 1, mimeType: 'text/plain', filename: 'x.txt' };
            },
          })
        ).rejects.toBeInstanceOf(QueueUnavailableError);
        expect(leaderCalls).toBe(0);
      } finally {
        clientSpy.mockRestore();
      }
    });

    it('aborts leader execution when singleflight lock renewal reports lock loss', async () => {
      vi.useFakeTimers();
      const cacheKey = uniqueCacheKey('lock_lost');
      const storageKey = signedUrlCacheStorageKey('user_cov_1', `su_${'9'.repeat(32)}`, cacheKey);
      vi.spyOn(storageProvider, 'stat').mockReturnValue(null);
      const evalSpy = vi.fn(async () => 0);
      const clientSpy = mockRedisClient(mockRedis({ eval: evalSpy }));
      let sawAbort = false;
      try {
        const runPromise = runSignedUrlSingleflight({
          ownerUserId: 'user_cov_1',
          baseId: `su_${'9'.repeat(32)}`,
          cacheKey,
          cacheStorageKey: storageKey,
          runLeader: async (leaderSignal) =>
            await new Promise((_, reject) => {
              leaderSignal.addEventListener(
                'abort',
                () => {
                  sawAbort = true;
                  // Even if a downstream helper maps any signal abort to RequestAbortedError (499),
                  // singleflight lock loss must still surface as QueueUnavailableError (503).
                  reject(new RequestAbortedError());
                },
                { once: true }
              );
            }),
        });
        const settled = runPromise.catch((err: unknown) => err);
        await vi.advanceTimersByTimeAsync(11_000);
        const error = await settled;
        expect(sawAbort).toBe(true);
        expect(error).toBeInstanceOf(QueueUnavailableError);
        expect(evalSpy).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        clientSpy.mockRestore();
      }
    });
  });

  describe('already-aborted signed URL execution', () => {
    it('fails fast with RequestAbortedError instead of starting a graph', async () => {
      const controller = new AbortController();
      controller.abort();
      await expect(
        runSignedGraphSynchronously({
          ownerUserId: 'user_cov_1',
          normalizedNodes: {},
          topologicalOrder: ['n1'],
          signal: controller.signal,
        })
      ).rejects.toThrow(RequestAbortedError);
    });

    it('turns a TimeoutError abort reason into a JobTimeoutError', async () => {
      const controller = new AbortController();
      const reason = new Error('timed out');
      reason.name = 'TimeoutError';
      controller.abort(reason);
      await expect(
        runSignedGraphSynchronously({
          ownerUserId: 'user_cov_1',
          normalizedNodes: {},
          topologicalOrder: ['n1'],
          signal: controller.signal,
        })
      ).rejects.toThrow(JobTimeoutError);
    });
  });

  describe('signed URL run route HEAD and missing-base paths', () => {
    const missingId = `su_${'0'.repeat(32)}`;

    it('answers a HEAD request for a missing base with a 404 and no body', async () => {
      const res = await headSignedUrl(
        new NextRequest(`${ORIGIN}/api/v1/signed-urls/${missingId}/run?job=e30&s=x`, {
          method: 'HEAD',
        }),
        { params: Promise.resolve({ id: missingId }) }
      );
      expect(res.status).toBe(404);
      expect(res.body).toBeNull();
    });

    it('answers a HEAD request with 503 when the signed URL store itself fails', async () => {
      vi.spyOn(signedUrlStore, 'getWithSecret').mockRejectedValue(
        new SignedUrlStoreError('store down')
      );
      const res = await headSignedUrl(
        new NextRequest(`${ORIGIN}/api/v1/signed-urls/${missingId}/run?job=e30&s=x`, {
          method: 'HEAD',
        }),
        { params: Promise.resolve({ id: missingId }) }
      );
      expect(res.status).toBe(503);
      expect(res.body).toBeNull();
    });

    it('answers 404 when the base exists but its owner account is gone', async () => {
      const baseId = `su_${'1'.repeat(32)}`;
      vi.spyOn(signedUrlStore, 'getWithSecret').mockResolvedValue({
        base: {
          id: baseId,
          userId: 'user_no_such_owner',
          name: 'Missing owner',
          maxCacheTtlSeconds: 60,
          createdAt: Date.now(),
        },
        signingSecret: 'secret-123',
      } as never);
      const res = await runSignedUrl(
        new NextRequest(`${ORIGIN}/api/v1/signed-urls/${baseId}/run?job=e30&s=x`, {
          method: 'GET',
        }),
        { params: Promise.resolve({ id: baseId }) }
      );
      expect(res.status).toBe(404);
    });
  });

  describe('signed URL and sandbox-hash stores fail closed', () => {
    it('stores a constructor Redis client and clears its in-memory records for tests', async () => {
      const store = new SignedUrlStore({ smembers: async () => [] } as never);
      store.clearInMemoryForTest();
      expect(await store.listIdsByUser('user_cov_1')).toEqual([]);
      store.setRedisClient(null);
      expect(await store.listIdsByUser('user_cov_1')).toEqual([]);
    });

    it('refuses listIdsByUser instead of answering from memory when Redis fails', async () => {
      const store = new SignedUrlStore({
        smembers: async () => {
          throw new Error('redis down');
        },
      } as never);
      await expect(store.listIdsByUser('user_cov_1')).rejects.toThrow(SignedUrlStoreError);
    });

    it('refuses deleteAllForUser instead of answering from memory when Redis delete fails', async () => {
      const store = new SignedUrlStore({
        smembers: async () => [`su_${'2'.repeat(32)}`],
        del: async () => {
          throw new Error('del failed');
        },
      } as never);
      await expect(store.deleteAllForUser('user_cov_1')).rejects.toThrow(SignedUrlStoreError);
    });

    it('refuses sandbox-hash deletion when its Redis client fails', async () => {
      const store = new SandboxHashStore({ isolated: true });
      store.setRedisClient({
        del: async () => {
          throw new Error('redis down');
        },
      } as never);
      await expect(store.deleteAllForUser('user_cov_1')).rejects.toThrow(
        AuthStoreUnavailableError
      );
      store.setRedisClient({
        del: async () => {
          throw new AuthStoreUnavailableError('store unavailable');
        },
      } as never);
      await expect(store.deleteAllForUser('user_cov_1')).rejects.toThrow(
        AuthStoreUnavailableError
      );
      store.setRedisClient(undefined);
      await expect(store.deleteAllForUser('user_cov_1')).resolves.toBeUndefined();
    });
  });
});
