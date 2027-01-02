import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FetchJsonError,
  PollTimeoutError,
  fetchJson,
  fetchJsonSafe,
  isAbortError,
  pollUntil,
  sanitizeUrlPath,
  sleepAbortable,
  type FetchJsonFailureLog,
  type FetchJsonLogger,
} from '../src/lib/http/fetch-json';
import { fetchClientJson } from '../src/lib/client-fetch';

describe('fetch-json and pollUntil helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('sanitizeUrlPath', () => {
    it('strips userinfo, query parameters, and fragments from absolute and relative URLs', () => {
      expect(sanitizeUrlPath('https://alice:topsecret@api.example.test/v1/jobs/42?token=abc&sig=xyz#frag')).toBe(
        'https://api.example.test/v1/jobs/42'
      );
      expect(sanitizeUrlPath('/api/v1/jobs/42?apiKey=secret-val#section')).toBe('/api/v1/jobs/42');
      expect(sanitizeUrlPath('   ')).toBe('/');
    });
  });

  describe('fetchJson', () => {
    it('sends JSON payloads with default Content-Type and validates typed responses via parse', async () => {
      const seenInits: RequestInit[] = [];
      const transport: typeof fetch = vi.fn(async (_input, init) => {
        if (init) seenInits.push(init);
        return new Response(JSON.stringify({ id: 'job_1', count: 3 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const result = await fetchJson<{ id: string; count: number }>('/api/v1/jobs', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idem-1' },
        json: { action: 'create' },
        fetchImpl: transport,
        parse: (raw) => {
          if (
            typeof raw !== 'object' ||
            raw === null ||
            typeof (raw as { id?: unknown }).id !== 'string' ||
            typeof (raw as { count?: unknown }).count !== 'number'
          ) {
            throw new Error('bad payload');
          }
          return raw as { id: string; count: number };
        },
      });

      expect(result).toEqual({ id: 'job_1', count: 3 });
      expect(seenInits).toHaveLength(1);
      expect(seenInits[0]?.body).toBe(JSON.stringify({ action: 'create' }));
      expect(seenInits[0]?.headers).toEqual({
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-1',
      });
    });

    it('supports allowEmptyBody for HTTP 204 responses and rejects unexpected empty bodies', async () => {
      const emptyTransport: typeof fetch = vi.fn(async () => new Response(null, { status: 204 }));
      const empty = await fetchJson<null>('/api/v1/presets/p1', {
        method: 'DELETE',
        allowEmptyBody: true,
        fetchImpl: emptyTransport,
      });
      expect(empty).toBeNull();

      await expect(
        fetchJson('/api/v1/presets/p1', {
          method: 'GET',
          fetchImpl: vi.fn(async () => new Response('', { status: 200 })),
        })
      ).rejects.toMatchObject({
        name: 'FetchJsonError',
        kind: 'invalid_json',
        status: 200,
        urlPath: '/api/v1/presets/p1',
      });
    });

    it('throws FetchJsonError on non-2xx HTTP status and redacts secrets/query strings from logs and snippets', async () => {
      const leakedBearer = `Bearer ${'a'.repeat(40)}`;
      const leakedQuery = 'super-secret-query-token-12345';
      const loggedWarnings: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
      const logger: FetchJsonLogger = {
        warn: (first: unknown, second?: unknown) => {
          loggedWarnings.push({
            msg: typeof first === 'string' ? first : String(second ?? ''),
            fields: typeof second === 'object' && second !== null ? (second as Record<string, unknown>) : undefined,
          });
        },
        error: vi.fn(),
      };
      const onErrorEvents: FetchJsonFailureLog[] = [];

      const transport: typeof fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: 'upstream_failed',
            detail: `Rejected ${leakedBearer} while reading /app/secrets/key.pem`,
          }),
          { status: 502 }
        )
      );

      let caught: unknown;
      try {
        await fetchJson(`https://user:pw@api.example.test/v1/convert?token=${leakedQuery}`, {
          fetchImpl: transport,
          logger,
          logContext: 'Convert API failed',
          onError: (info) => onErrorEvents.push(info),
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(FetchJsonError);
      const err = caught as FetchJsonError;
      expect(err.kind).toBe('http');
      expect(err.status).toBe(502);
      expect(err.urlPath).toBe('https://api.example.test/v1/convert');
      expect(err.message).not.toContain(leakedQuery);
      expect(err.message).not.toContain('pw');
      expect(err.bodySnippet).not.toContain('a'.repeat(20));
      expect(err.bodySnippet).not.toContain('/app/secrets/key.pem');
      expect(err.payload).toMatchObject({ error: 'upstream_failed' });

      expect(loggedWarnings).toHaveLength(1);
      const serializedLog = JSON.stringify(loggedWarnings[0]);
      expect(serializedLog).not.toContain(leakedQuery);
      expect(serializedLog).not.toContain('pw');
      expect(serializedLog).not.toContain('a'.repeat(20));
      expect(serializedLog).not.toContain('/app/secrets/key.pem');

      expect(onErrorEvents).toHaveLength(1);
      expect(onErrorEvents[0]?.urlPath).toBe('https://api.example.test/v1/convert');
    });

    it('throws FetchJsonError(invalid_json) on malformed JSON and FetchJsonError(validation) on parse failure', async () => {
      await expect(
        fetchJson('/api/v1/broken', {
          fetchImpl: vi.fn(async () => new Response('<html>502 bad gateway</html>', { status: 200 })),
        })
      ).rejects.toMatchObject({
        name: 'FetchJsonError',
        kind: 'invalid_json',
        status: 200,
        bodySnippet: '<html>502 bad gateway</html>',
      });

      await expect(
        fetchJson('/api/v1/shape', {
          fetchImpl: vi.fn(async () => new Response(JSON.stringify({ wrong: true }), { status: 200 })),
          parse: () => {
            throw new Error('missing required field');
          },
        })
      ).rejects.toMatchObject({
        name: 'FetchJsonError',
        kind: 'validation',
        status: 200,
        payload: { wrong: true },
      });
    });

    it('throws FetchJsonError(timeout) when timeoutMs elapses and cleans up timers', async () => {
      vi.useFakeTimers();
      const logger: FetchJsonLogger = { warn: vi.fn(), error: vi.fn() };
      const transport: typeof fetch = vi.fn(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')),
              { once: true }
            );
          })
      );

      const pending = fetchJson('/api/v1/slow?token=secret-timeout-token', {
        timeoutMs: 250,
        fetchImpl: transport,
        logger,
      });
      const expectation = expect(pending).rejects.toMatchObject({
        name: 'FetchJsonError',
        kind: 'timeout',
        status: 0,
        urlPath: '/api/v1/slow',
      });
      await vi.advanceTimersByTimeAsync(250);
      await expectation;
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it('rethrows caller AbortError without logging a failure', async () => {
      const controller = new AbortController();
      const logger: FetchJsonLogger = { warn: vi.fn(), error: vi.fn() };
      const onError = vi.fn();
      const transport: typeof fetch = vi.fn(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Caller aborted', 'AbortError')),
              { once: true }
            );
          })
      );

      const pending = fetchJson('/api/v1/jobs', {
        signal: controller.signal,
        timeoutMs: 5000,
        fetchImpl: transport,
        logger,
        onError,
      });
      controller.abort();

      let caught: unknown;
      try {
        await pending;
      } catch (err) {
        caught = err;
      }
      expect(isAbortError(caught)).toBe(true);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    });

    it('wraps network errors with redacted details and routes fetchClientJson failures to browser warn', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const transport: typeof fetch = vi.fn(async () => {
        throw new TypeError('connect ECONNREFUSED /var/run/internal.sock');
      });

      await expect(
        fetchClientJson('/api/v1/ping?secret=hide-me', {
          fetchImpl: transport,
          logContext: 'Ping failed',
        })
      ).rejects.toMatchObject({
        name: 'FetchJsonError',
        kind: 'network',
        status: 0,
        urlPath: '/api/v1/ping',
      });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const warnMessage = String(warnSpy.mock.calls[0]?.[0] ?? '');
      expect(warnMessage).not.toContain('hide-me');
      expect(warnMessage).not.toContain('/var/run/internal.sock');
    });
  });

  describe('fetchJsonSafe', () => {
    it('returns { ok, status, data } without throwing on non-2xx or invalid JSON and supports parse', async () => {
      const okRes = await fetchJsonSafe<{ count: number }>('/api/v1/items', {
        fetchImpl: vi.fn(async () => new Response(JSON.stringify({ count: 7 }), { status: 200 })),
        parse: (raw) =>
          typeof raw === 'object' && raw !== null && typeof (raw as { count?: unknown }).count === 'number'
            ? (raw as { count: number })
            : null,
      });
      expect(okRes).toEqual({ ok: true, status: 200, data: { count: 7 } });

      const badRes = await fetchJsonSafe('/api/v1/items', {
        fetchImpl: vi.fn(async () => new Response('not-json', { status: 503 })),
      });
      expect(badRes).toEqual({ ok: false, status: 503, data: null });
    });
  });

  describe('sleepAbortable and pollUntil', () => {
    it('resolves sleepAbortable false immediately when aborted before or during wait', async () => {
      vi.useFakeTimers();
      const preAborted = new AbortController();
      preAborted.abort();
      expect(await sleepAbortable(1000, preAborted.signal)).toBe(false);

      const midController = new AbortController();
      const waiting = sleepAbortable(5000, midController.signal);
      midController.abort();
      expect(await waiting).toBe(false);

      const completing = sleepAbortable(50);
      await vi.advanceTimersByTimeAsync(50);
      expect(await completing).toBe(true);
    });

    it('polls sequentially with exponential backoff capped at maxIntervalMs and resolves once done', async () => {
      const recordedDelays: number[] = [];
      let inFlight = 0;
      let maxInFlight = 0;

      const value = await pollUntil<string>(
        async (attempt) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Promise.resolve();
          inFlight -= 1;
          if (attempt >= 4) return { done: true, value: 'ready' };
          return { done: false };
        },
        {
          initialDelayMs: 100,
          intervalMs: 300,
          backoffFactor: 2,
          maxAttempts: 10,
          sleep: async (ms) => {
            recordedDelays.push(ms);
            return true;
          },
        }
      );

      expect(value).toBe('ready');
      expect(maxInFlight).toBe(1);
      expect(recordedDelays).toEqual([100, 200, 300]);
    });

    it('throws PollTimeoutError on maxAttempts and on deadline exhaustion', async () => {
      await expect(
        pollUntil(
          async () => ({ done: false }),
          {
            maxAttempts: 3,
            intervalMs: 10,
            sleep: async () => true,
          }
        )
      ).rejects.toMatchObject({
        name: 'PollTimeoutError',
        attempts: 3,
        reason: 'max_attempts',
      });

      let clock = 1000;
      await expect(
        pollUntil(
          async () => {
            clock += 40;
            return { done: false };
          },
          {
            maxWaitMs: 100,
            intervalMs: 25,
            now: () => clock,
            sleep: async (ms) => {
              clock += ms;
              return true;
            },
          }
        )
      ).rejects.toMatchObject({
        name: 'PollTimeoutError',
        reason: 'deadline',
      });
    });

    it('terminates immediately on AbortSignal and invokes custom onAbort when provided', async () => {
      const controller = new AbortController();
      let calls = 0;

      const promise = pollUntil(
        async () => {
          calls += 1;
          controller.abort();
          return { done: false };
        },
        {
          signal: controller.signal,
          maxAttempts: 5,
          onAbort: () => new Error('custom-poll-cancelled'),
        }
      );

      await expect(promise).rejects.toThrow('custom-poll-cancelled');
      expect(calls).toBe(1);
      expect(new PollTimeoutError('expired', 2, 'max_attempts').attempts).toBe(2);
    });
  });
});
