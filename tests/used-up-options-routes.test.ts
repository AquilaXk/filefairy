import fs from 'node:fs';
import type Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { POST as convertRoute } from '../src/app/api/convert/route';
import { POST as v1ConvertRoute } from '../src/app/api/v1/convert/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { userStore } from '../src/lib/auth/user-store';
import { anonymousUserId } from '../src/lib/auth/anonymous-identity';
import { RATE_LIMITED_PROBLEM_TYPE } from '../src/lib/api/problem-details';
import { QUOTA_EXCEEDED_PROBLEM_TYPE } from '../src/lib/refusal-codes';
import { SMALL_REQUEST_BODY_MAX_BYTES } from '../src/lib/api/request-body-limit';
import { malformedOptionsRefusal } from '../src/lib/api/used-up-options-check';
import { syncSlotsInUse } from '../src/lib/queue/concurrency-limit';
import { ANONYMOUS_DAILY_CREDITS, FREE_DAILY_CREDITS } from '../src/lib/plan-limits';
import { expectNoHang } from './helpers/timing';

/**
 * A request whose options are not JSON is a client error and needs no credit (policy entry 477): a caller whose credits for the day
 * are used up gets 400 `invalid_options`, not 429, when the body is small and declares its length. Everything else keeps the 429
 * in front of the body, and the burst limit and the concurrency slot are untouched.
 */

const CSV = 'name,score\nAlice,100\n';
const NOT_JSON = 'not-json';
/** /api/v1/convert takes no anonymous caller, so only the web route is asked as a visitor. */
const ROUTES = [
  { name: '/api/convert', url: 'http://localhost/api/convert', post: convertRoute, anonymous: true },
  { name: '/api/v1/convert', url: 'http://localhost/api/v1/convert', post: v1ConvertRoute, anonymous: false },
] as const;

let nextClient = 1;

async function serializedForm(options?: string): Promise<{ contentType: string; bytes: Uint8Array<ArrayBuffer> }> {
  const form = new FormData();
  form.append('file', new File([CSV], 'scores.csv', { type: 'text/csv' }));
  form.append('targetFormat', 'json');
  if (options !== undefined) form.append('options', options);
  const response = new Response(form);
  return { contentType: response.headers.get('content-type') as string, bytes: new Uint8Array(await response.arrayBuffer()) };
}

/** A request whose body declares its length, as a client library sends a form; `declaredLength` overrides it to name a larger body. */
async function declaredRequest(url: string, headers: Record<string, string>, options?: string, declaredLength?: number): Promise<NextRequest> {
  const { contentType, bytes } = await serializedForm(options);
  return new NextRequest(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': contentType, 'content-length': String(declaredLength ?? bytes.byteLength) },
    body: bytes,
  });
}

/** A request whose body arrives in chunks without a declared length; `reads()` counts the pulls of its stream, and a pull fails. */
async function chunkedRequest(url: string, headers: Record<string, string>, options: string): Promise<{ req: NextRequest; reads: () => number }> {
  const { contentType } = await serializedForm(options);
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls++;
        controller.error(new Error('Unexpected request body read'));
      },
    },
    { highWaterMark: 0 }
  );
  return { req: new NextRequest(url, { method: 'POST', headers: { ...headers, 'content-type': contentType }, body: stream, duplex: 'half' }), reads: () => pulls };
}

async function spend(userId: string, credits: number): Promise<void> {
  for (let i = 0; i < credits; i++) {
    const unit = await redisKeyStore.reserveQuota(userId, 1);
    await redisKeyStore.commitQuota(unit.reservationId as string);
  }
}

interface Caller {
  userId: string;
  headers: Record<string, string>;
}

function anonymousVisitor(): Caller {
  const ip = `203.0.113.${nextClient++}`;
  return { userId: anonymousUserId(ip), headers: { 'x-forwarded-for': ip } };
}

async function signedInKey(): Promise<Caller> {
  const user = userStore.sanitizeUser(await userStore.createUser({ emailVerified: true, email: `used-up-${Date.now()}-${nextClient++}@quota.test`, name: 'Used Up', tier: 'free' }));
  const { secretKey } = await redisKeyStore.generateApiKey(user.id, 'used up key', { scopes: ['convert:write'] });
  return { userId: user.id, headers: { authorization: `Bearer ${secretKey}` } };
}

const remaining = async (caller: Caller): Promise<number> => (await redisKeyStore.getQuotaUsage(caller.userId)).remaining;

let redisClients: { keys: Redis | null; users: Redis | null };

beforeEach(() => {
  redisClients = { keys: redisKeyStore.getRedisClient(), users: redisUserStore.getRedisClient() };
  redisKeyStore.setRedisClient(null);
  redisUserStore.setRedisClient(null);
  vi.stubEnv('PRICING_ENABLED', 'true');
  vi.stubEnv('TRUSTED_PROXIES', '10.0.0.0/8');
  vi.stubEnv('ANONYMOUS_DAILY_LIMIT', String(ANONYMOUS_DAILY_CREDITS));
  redisKeyStore.resetStore();
});

afterEach(() => {
  vi.unstubAllEnvs();
  redisKeyStore.setRedisClient(redisClients.keys);
  redisUserStore.setRedisClient(redisClients.users);
});

describe.each(ROUTES)('$name for a caller whose credits are used up', ({ url, post, anonymous }) => {
  const callers = [
    { who: 'an anonymous visitor', credits: ANONYMOUS_DAILY_CREDITS, make: async () => anonymousVisitor(), applies: anonymous },
    { who: 'a signed-in account with an API key', credits: FREE_DAILY_CREDITS, make: signedInKey, applies: true },
  ].filter((caller) => caller.applies);

  describe.each(callers)('$who', ({ credits, make }) => {
    it('answers options that are not JSON with 400 invalid_options, and counts and holds nothing', async () => {
      const caller = await make();
      await spend(caller.userId, credits);
      expect(await remaining(caller)).toBe(0);
      const slots = syncSlotsInUse();

      const res = await post(await declaredRequest(url, caller.headers, NOT_JSON));

      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain('"code":"invalid_options"');
      expect(await remaining(caller)).toBe(0);
      expect(syncSlotsInUse()).toBe(slots);
    });

    it('answers options that are not an object with 400 invalid_options', async () => {
      const caller = await make();
      await spend(caller.userId, credits);

      const res = await post(await declaredRequest(url, caller.headers, '[1,2]'));

      expect(res.status).toBe(400);
      expect(await remaining(caller)).toBe(0);
    });

    it('keeps the 429 of the day for options that are valid, or absent, and the slot free', async () => {
      const caller = await make();
      await spend(caller.userId, credits);
      const slots = syncSlotsInUse();

      for (const options of ['{}', '{"quality":80}', undefined]) {
        const res = await post(await declaredRequest(url, caller.headers, options));
        expect(res.status).toBe(429);
        expect((await res.json()).type).toBe(QUOTA_EXCEEDED_PROBLEM_TYPE);
        expect(res.headers.get('ratelimit-remaining') ?? res.headers.get('x-ratelimit-remaining')).toBe('0');
      }

      expect(await remaining(caller)).toBe(0);
      expect(syncSlotsInUse()).toBe(slots);
    });

    it('keeps the 429 before any read of a body without a declared length', async () => {
      const caller = await make();
      await spend(caller.userId, credits);
      const chunked = await chunkedRequest(url, caller.headers, NOT_JSON);

      const res = await post(chunked.req);

      expect(res.status).toBe(429);
      expect(chunked.reads()).toBe(0);
    });

    it('keeps the 429 before any read of a body that declares more than a small body', async () => {
      const caller = await make();
      await spend(caller.userId, credits);
      const large = await chunkedRequest(url, { ...caller.headers, 'content-length': String(SMALL_REQUEST_BODY_MAX_BYTES + 1) }, NOT_JSON);

      const res = await post(large.req);

      expect(res.status).toBe(429);
      expect(large.reads()).toBe(0);
    });
  });
});

describe.each(ROUTES)('$name with credits left', ({ url, post, anonymous }) => {
  it('still answers options that are not JSON with 400 and charges no credit', async () => {
    const caller = anonymous ? anonymousVisitor() : await signedInKey();
    const before = await remaining(caller);
    const slots = syncSlotsInUse();

    const res = await post(await declaredRequest(url, caller.headers, NOT_JSON));

    expect(res.status).toBe(400);
    expect(await remaining(caller)).toBe(before);
    expect(syncSlotsInUse()).toBe(slots);
  });
});

describe('the burst limit', () => {
  it('still applies to requests of a visitor with malformed options', async () => {
    const { url, post } = ROUTES[0];
    vi.stubEnv('ANONYMOUS_BURST_CAPACITY', '2');
    vi.stubEnv('ANONYMOUS_BURST_REFILL_RATE', '1');
    const caller = anonymousVisitor();
    await spend(caller.userId, ANONYMOUS_DAILY_CREDITS);

    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < 4; i++) {
      last = await post(await declaredRequest(url, caller.headers, NOT_JSON));
      statuses.push(last.status);
    }

    expect(statuses.slice(0, 2)).toEqual([400, 400]);
    expect(statuses.slice(2)).toEqual([429, 429]);
    expect((await (last as Response).json()).type).toBe(RATE_LIMITED_PROBLEM_TYPE);
  });
});

describe('small form byte counting, slow-body timeout, and scratch cleanup', () => {
  function trackMultipartScratchDirs(): { dirs: string[]; restore: () => void } {
    const dirs: string[] = [];
    const realMkdtemp = fs.promises.mkdtemp.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'mkdtemp').mockImplementation(async (prefix, options) => {
      const created = await realMkdtemp(prefix, options as Parameters<typeof fs.promises.mkdtemp>[1]);
      if (String(prefix).includes('easyconvert-multipart-')) dirs.push(String(created));
      return created;
    });
    return { dirs, restore: () => spy.mockRestore() };
  }

  it.each(ROUTES)('$name removes the multipart scratch directory after reading a used-up caller form (400 and 429)', async ({ url, post }) => {
    const caller = await signedInKey();
    await spend(caller.userId, FREE_DAILY_CREDITS);
    const tracker = trackMultipartScratchDirs();
    try {
      const bad = await post(await declaredRequest(url, caller.headers, NOT_JSON));
      expect(bad.status).toBe(400);
      const valid = await post(await declaredRequest(url, caller.headers, '{}'));
      expect(valid.status).toBe(429);

      expect(tracker.dirs.length).toBeGreaterThanOrEqual(2);
      for (const dir of tracker.dirs) {
        expect(fs.existsSync(dir)).toBe(false);
      }
    } finally {
      tracker.restore();
    }
  });

  it('stops reading immediately when a body sends more bytes than its declared Content-Length and keeps 429', async () => {
    const { url, post } = ROUTES[0];
    const caller = anonymousVisitor();
    await spend(caller.userId, ANONYMOUS_DAILY_CREDITS);
    const { contentType, bytes } = await serializedForm(NOT_JSON);
    const declaredBytes = Math.min(120, Math.floor(bytes.byteLength / 2));
    const chunks = [bytes.subarray(0, 80), bytes.subarray(80, 160), bytes.subarray(160, 240), bytes.subarray(240)];
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulled < chunks.length) {
            controller.enqueue(chunks[pulled++]);
          } else {
            controller.close();
          }
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );
    const tracker = trackMultipartScratchDirs();
    try {
      const req = new NextRequest(url, {
        method: 'POST',
        headers: { ...caller.headers, 'content-type': contentType, 'content-length': String(declaredBytes) },
        body: stream,
        duplex: 'half',
      });
      const res = await post(req);

      expect(res.status).toBe(429);
      expect(pulled).toBe(2);
      expect(cancelled).toBe(true);
      for (const dir of tracker.dirs) {
        expect(fs.existsSync(dir)).toBe(false);
      }
    } finally {
      tracker.restore();
    }
  });

  it('aborts a slow body at the bounded read timeout, cancels the stream, and removes its scratch directory', async () => {
    const boundary = '----SlowUsedUpBoundary';
    const partialFilePart = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.csv"\r\nContent-Type: text/csv\r\n\r\n${CSV}`
    );
    let emitted = false;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (!emitted) {
            emitted = true;
            controller.enqueue(partialFilePart);
          }
          // Stall without closing to simulate a slowloris body.
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );
    const tracker = trackMultipartScratchDirs();
    try {
      const req = new Request('http://localhost/api/convert', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': String(SMALL_REQUEST_BODY_MAX_BYTES),
        },
        body: stream,
        duplex: 'half',
      } as RequestInit);

      const result = await expectNoHang('used-up slow multipart read timeout', () =>
        malformedOptionsRefusal(
          req,
          '/api/convert',
          (detail) => NextResponse.json({ detail }, { status: 400 }),
          undefined,
          60
        )
      );

      expect(result).toBeUndefined();
      expect(cancelled).toBe(true);
      expect(tracker.dirs.length).toBeGreaterThanOrEqual(1);
      for (const dir of tracker.dirs) {
        expect(fs.existsSync(dir)).toBe(false);
      }
    } finally {
      tracker.restore();
    }
  });

  it('keeps 429 with zero stream reads when Content-Length is 0', async () => {
    const { url, post } = ROUTES[0];
    const caller = anonymousVisitor();
    await spend(caller.userId, ANONYMOUS_DAILY_CREDITS);
    const zero = await chunkedRequest(url, { ...caller.headers, 'content-length': '0' }, NOT_JSON);

    const res = await post(zero.req);

    expect(res.status).toBe(429);
    expect(zero.reads()).toBe(0);
  });
});
