import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as meRoute } from '../src/app/api/auth/me/route';
import { RedisKeyStore, redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { createSessionToken, SESSION_COOKIE_NAME } from '../src/lib/auth/session';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { AuthStoreUnavailableError } from '../src/lib/auth/store-unavailable';
import {
  ACTIVITY_RETENTION_SECONDS,
  dailyActivityKeys,
  getOrCreateDailySalt,
  hashDailyActor,
  isLikelyBrowserUserAgent,
  MAX_REPORT_DAYS,
  MAX_USER_AGENT_CHARS,
  parseReportDays,
  readDailyActivity,
  recentUtcDayKeys,
  recordBrowserVisit,
  recordConversionActivity,
  recordConversionFromReservation,
  SALT_GRACE_SECONDS,
  saltTtlSeconds,
} from '../src/lib/metrics/daily-activity';
import { isFromOwnPage } from '../src/lib/security/own-page';

const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FIREFOX_UA = 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0';
const SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const KAKAO_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 KAKAOTALK 11.1.0';
const NAVER_INAPP_UA =
  'Mozilla/5.0 (Linux; Android 14; SM-S928N Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/128.0.6613.127 Mobile Safari/537.36 NAVER(inapp; search; 2000; 12.8.4)';

interface FakeRedisState {
  strings: Map<string, string>;
  hlls: Map<string, Set<string>>;
  ttls: Map<string, number>;
  setCalls: Array<{ key: string; value: string; args: unknown[] }>;
}

/** In-memory Redis mock supporting GET, SET EX NX, PFADD, PFCOUNT, INCR, EXPIRE, EVAL (quota), and pipeline. */
function createFakeRedis(options: { failActivityWrites?: boolean; failActivityReads?: boolean; raceSetNx?: boolean } = {}): {
  client: Redis;
  state: FakeRedisState;
} {
  const strings = new Map<string, string>();
  const hlls = new Map<string, Set<string>>();
  const ttls = new Map<string, number>();
  const setCalls: FakeRedisState['setCalls'] = [];
  let raceTriggered = false;

  const execCommand = (cmd: string, args: unknown[]): unknown => {
    if (options.failActivityWrites && (cmd === 'pfadd' || cmd === 'incr' || cmd === 'expire' || cmd === 'set')) {
      throw new Error('ECONNREFUSED activity write');
    }
    if (options.failActivityReads && (cmd === 'pfcount' || (cmd === 'get' && String(args[0]).includes(':conv:count:')))) {
      throw new Error('ECONNREFUSED activity read');
    }
    if (cmd === 'get') {
      return strings.get(String(args[0])) ?? null;
    }
    if (cmd === 'set') {
      const [key, value, ...rest] = args;
      setCalls.push({ key: String(key), value: String(value), args: rest });
      const hasNx = rest.includes('NX');
      if (options.raceSetNx && !raceTriggered && hasNx) {
        raceTriggered = true;
        strings.set(String(key), 'raced-winner-salt-0123456789abcdef0123456789abcdef0123456789abcdef');
        return null;
      }
      if (hasNx && strings.has(String(key))) return null;
      strings.set(String(key), String(value));
      const exIndex = rest.indexOf('EX');
      if (exIndex >= 0 && typeof rest[exIndex + 1] === 'number') {
        ttls.set(String(key), rest[exIndex + 1] as number);
      }
      return 'OK';
    }
    if (cmd === 'pfadd') {
      const key = String(args[0]);
      const set = hlls.get(key) ?? new Set<string>();
      const before = set.size;
      for (const item of args.slice(1)) set.add(String(item));
      hlls.set(key, set);
      return set.size > before ? 1 : 0;
    }
    if (cmd === 'pfcount') {
      const union = new Set<string>();
      for (const key of args) {
        for (const item of hlls.get(String(key)) ?? []) union.add(item);
      }
      return union.size;
    }
    if (cmd === 'incr') {
      const key = String(args[0]);
      const next = Number(strings.get(key) ?? '0') + 1;
      strings.set(key, String(next));
      return next;
    }
    if (cmd === 'expire') {
      ttls.set(String(args[0]), Number(args[1]));
      return 1;
    }
    return null;
  };

  const client = {
    get: async (key: string) => execCommand('get', [key]),
    set: async (...args: unknown[]) => execCommand('set', args),
    pfadd: async (...args: unknown[]) => execCommand('pfadd', args),
    pfcount: async (...args: unknown[]) => execCommand('pfcount', args),
    incr: async (key: string) => execCommand('incr', [key]),
    expire: async (key: string, seconds: number) => execCommand('expire', [key, seconds]),
    eval: async () => [1, 0, 0],
    pipeline: () => {
      const queued: Array<{ cmd: string; args: unknown[] }> = [];
      const chain = {
        pfadd: (...args: unknown[]) => {
          queued.push({ cmd: 'pfadd', args });
          return chain;
        },
        expire: (...args: unknown[]) => {
          queued.push({ cmd: 'expire', args });
          return chain;
        },
        incr: (...args: unknown[]) => {
          queued.push({ cmd: 'incr', args });
          return chain;
        },
        pfcount: (...args: unknown[]) => {
          queued.push({ cmd: 'pfcount', args });
          return chain;
        },
        get: (...args: unknown[]) => {
          queued.push({ cmd: 'get', args });
          return chain;
        },
        exec: async () => {
          const replies: Array<[Error | null, unknown]> = [];
          for (const item of queued) {
            try {
              replies.push([null, execCommand(item.cmd, item.args)]);
            } catch (err) {
              replies.push([err instanceof Error ? err : new Error(String(err)), null]);
            }
          }
          return replies;
        },
      };
      return chain;
    },
  } as unknown as Redis;

  return { client, state: { strings, hlls, ttls, setCalls } };
}

let savedKeyStoreClient: Redis | null;
let savedUserStoreClient: Redis | null;

beforeEach(() => {
  savedKeyStoreClient = redisKeyStore.getRedisClient();
  savedUserStoreClient = redisUserStore.getRedisClient();
  redisKeyStore.setRedisClient(null);
  redisUserStore.setRedisClient(null);
  redisKeyStore.resetStore();
  redisUserStore.resetStore();
  vi.stubEnv('TRUSTED_PROXIES', '10.0.0.0/8');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  redisKeyStore.setRedisClient(savedKeyStoreClient);
  redisUserStore.setRedisClient(savedUserStoreClient);
  redisKeyStore.resetStore();
  redisUserStore.resetStore();
});

describe('daily salt lifecycle and privacy hashing', () => {
  it('computes ~28h salt TTL at UTC midnight and expires 4h after UTC day end', () => {
    const startOfDay = Date.UTC(2026, 11, 2, 0, 0, 0);
    expect(saltTtlSeconds(startOfDay)).toBe(28 * 60 * 60);

    const endOfDay = Date.UTC(2026, 11, 2, 23, 59, 59, 500);
    expect(saltTtlSeconds(endOfDay)).toBe(1 + SALT_GRACE_SECONDS);
  });

  it('creates a 256-bit salt once via SET NX EX, reuses it, and resolves concurrent SET NX races cleanly', async () => {
    const { client, state } = createFakeRedis();
    const first = await getOrCreateDailySalt(client, 'ec:', '2026-12-02', 100_800);
    const second = await getOrCreateDailySalt(client, 'ec:', '2026-12-02', 100_800);

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toBe(first);
    expect(state.setCalls).toHaveLength(1);
    expect(state.setCalls[0]?.args).toEqual(['EX', 100_800, 'NX']);
    expect(state.ttls.get(dailyActivityKeys('ec:', '2026-12-02').salt)).toBe(100_800);

    const raced = createFakeRedis({ raceSetNx: true });
    const winner = await getOrCreateDailySalt(raced.client, 'ec:', '2026-12-02', 50_000);
    expect(winner).toBe('raced-winner-salt-0123456789abcdef0123456789abcdef0123456789abcdef');
  });

  it('produces non-reversible, day-isolated, domain-separated HMAC digests with zero raw PII', () => {
    const day1Salt = 'a'.repeat(64);
    const day2Salt = 'b'.repeat(64);
    const ip = '198.51.100.42';
    const userId = 'user-abc-123';

    const t1 = hashDailyActor(day1Salt, 'browser', `anon:${ip}`);
    const t2 = hashDailyActor(day2Salt, 'browser', `anon:${ip}`);
    const tConv = hashDailyActor(day1Salt, 'conv', `anon:${ip}`);
    const tUser = hashDailyActor(day1Salt, 'browser', userId);

    expect(t1).not.toBe(t2);
    expect(t1).not.toBe(tConv);
    expect(t1).not.toBe(tUser);
    expect(t1).not.toContain(ip);
    expect(tUser).not.toContain(userId);
    expect(t1.length).toBe(43);
  });
});

describe('same-origin and automated client filtering', () => {
  it('detects same-origin browser requests and rejects cross-site or missing origin metadata', () => {
    expect(
      isFromOwnPage(new Request('https://convert.example.test/api/auth/me', { headers: { 'sec-fetch-site': 'same-origin' } }))
    ).toBe(true);
    expect(
      isFromOwnPage(
        new Request('https://convert.example.test/api/auth/me', {
          headers: { origin: 'https://convert.example.test', host: 'Convert.Example.Test' },
        })
      )
    ).toBe(true);
    expect(
      isFromOwnPage(new Request('https://convert.example.test/api/auth/me', { headers: { 'sec-fetch-site': 'cross-site' } }))
    ).toBe(false);
    expect(
      isFromOwnPage(new Request('https://convert.example.test/api/auth/me', { headers: { 'sec-fetch-site': 'none' } }))
    ).toBe(false);
    expect(
      isFromOwnPage(
        new Request('https://convert.example.test/api/auth/me', {
          headers: { origin: 'https://evil.example', host: 'convert.example.test' },
        })
      )
    ).toBe(false);
    expect(isFromOwnPage(new Request('https://convert.example.test/api/auth/me'))).toBe(false);
  });

  it('accepts interactive desktop, mobile, and Korean in-app browsers while rejecting bots, headless runners, and CLI clients', () => {
    for (const ua of [CHROME_UA, FIREFOX_UA, SAFARI_UA, KAKAO_UA, NAVER_INAPP_UA]) {
      expect(isLikelyBrowserUserAgent(ua), ua).toBe(true);
    }

    const rejected = [
      null,
      '',
      '   ',
      'curl/8.7.1',
      'Wget/1.24.5',
      'node',
      'undici',
      'node-fetch/1.0',
      'python-requests/2.32.3',
      'Go-http-client/2.0',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      'Mozilla/5.0 (compatible; Yeti/1.1; +https://naver.me/spd)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0)',
      'Mozilla/5.0 Playwright/1.48.0',
      'Mozilla/5.0 Puppeteer/23.0.0',
      'Mozilla/5.0 Selenium/4.0',
      `Mozilla/5.0 ${'a'.repeat(MAX_USER_AGENT_CHARS + 1)}`,
    ];
    for (const ua of rejected) {
      expect(isLikelyBrowserUserAgent(ua), String(ua)).toBe(false);
    }
  });
});

describe('GET /api/auth/me browser DAU tracking', () => {
  it('records signed-in and anonymous browser visits only for valid same-origin browsers and deduplicates repeats', async () => {
    const { client } = createFakeRedis();
    redisKeyStore.setRedisClient(client);

    const day = recentUtcDayKeys(1)[0]!;
    const user = await redisUserStore.createUser({ email: 'visitor@test.dev', name: 'Visitor', emailVerified: true });
    const token = createSessionToken(redisUserStore.sanitizeUser(user));

    const signedInRes = await meRoute(
      new NextRequest('https://convert.example.test/api/auth/me', {
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=${token}`,
          'sec-fetch-site': 'same-origin',
          'user-agent': CHROME_UA,
          'x-forwarded-for': '198.51.100.10',
        },
      })
    );
    expect(signedInRes.status).toBe(200);
    expect(await signedInRes.json()).toMatchObject({ success: true, authenticated: true, user: { id: user.id } });

    // Repeat hit from same signed-in user on another browser UA still deduplicates to 1 signed-in user.
    await meRoute(
      new NextRequest('https://convert.example.test/api/auth/me', {
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=${token}`,
          'sec-fetch-site': 'same-origin',
          'user-agent': FIREFOX_UA,
        },
      })
    );

    // Anonymous same-origin browser via Origin/Host fallback.
    const anonRes = await meRoute(
      new NextRequest('https://convert.example.test/api/auth/me', {
        headers: {
          origin: 'https://convert.example.test',
          host: 'convert.example.test',
          'user-agent': SAFARI_UA,
          'x-forwarded-for': '203.0.113.55',
        },
      })
    );
    expect(anonRes.status).toBe(200);
    expect(await anonRes.json()).toMatchObject({ success: false, authenticated: false, user: null });

    // Excluded traffic: cross-site, HeadlessChrome, curl, node, direct navigation (sec-fetch-site: none).
    await meRoute(
      new NextRequest('https://convert.example.test/api/auth/me', {
        headers: { 'sec-fetch-site': 'cross-site', 'user-agent': CHROME_UA, 'x-forwarded-for': '203.0.113.56' },
      })
    );
    await meRoute(
      new NextRequest('https://convert.example.test/api/auth/me', {
        headers: {
          'sec-fetch-site': 'same-origin',
          'user-agent': 'Mozilla/5.0 HeadlessChrome/131.0.0.0 Safari/537.36',
          'x-forwarded-for': '203.0.113.57',
        },
      })
    );
    await meRoute(
      new NextRequest('https://convert.example.test/api/auth/me', {
        headers: { 'sec-fetch-site': 'same-origin', 'user-agent': 'curl/8.7.1', 'x-forwarded-for': '203.0.113.58' },
      })
    );
    await meRoute(
      new NextRequest('https://convert.example.test/api/auth/me', {
        headers: { 'sec-fetch-site': 'same-origin', 'user-agent': 'node', 'x-forwarded-for': '203.0.113.59' },
      })
    );
    await meRoute(
      new NextRequest('https://convert.example.test/api/auth/me', {
        headers: { 'sec-fetch-site': 'none', 'user-agent': CHROME_UA, 'x-forwarded-for': '203.0.113.60' },
      })
    );

    await vi.waitFor(async () => {
      const report = await readDailyActivity({ days: 1, client, keyPrefix: redisKeyStore.getPrefix() });
      expect(report).toEqual({
        available: true,
        days: [
          {
            date: day,
            browserDau: { all: 2, signedIn: 1, anonymous: 1 },
            conversionDau: { all: 0, signedIn: 0, anonymous: 0 },
            conversions: 0,
          },
        ],
      });
    });
  });

  it('never blocks or fails GET /api/auth/me when Redis activity recording errors or forwarding headers are malformed', async () => {
    const { client } = createFakeRedis({ failActivityWrites: true });
    redisKeyStore.setRedisClient(client);

    const resMalformedIp = await meRoute(
      new NextRequest('https://convert.example.test/api/auth/me', {
        headers: {
          'sec-fetch-site': 'same-origin',
          'user-agent': CHROME_UA,
          'x-forwarded-for': 'not-an-ip',
        },
      })
    );
    expect(resMalformedIp.status).toBe(200);
    expect(await resMalformedIp.json()).toMatchObject({ success: false, authenticated: false });

    const resFailingRedis = await meRoute(
      new NextRequest('https://convert.example.test/api/auth/me', {
        headers: {
          'sec-fetch-site': 'same-origin',
          'user-agent': CHROME_UA,
          'x-forwarded-for': '198.51.100.77',
        },
      })
    );
    expect(resFailingRedis.status).toBe(200);
    expect(await resFailingRedis.json()).toMatchObject({ success: false, authenticated: false });

    // Session store outage still fails closed with 503.
    const user = await redisUserStore.createUser({ email: 'outage@test.dev', name: 'Outage', emailVerified: true });
    const token = createSessionToken(redisUserStore.sanitizeUser(user));
    vi.spyOn(redisUserStore, 'findById').mockRejectedValueOnce(new AuthStoreUnavailableError());
    const resOutage = await meRoute(
      new NextRequest('https://convert.example.test/api/auth/me', {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${token}`, 'sec-fetch-site': 'same-origin', 'user-agent': CHROME_UA },
      })
    );
    expect(resOutage.status).toBe(503);
  });
});

describe('conversion choke-point tracking in RedisKeyStore', () => {
  it('records conversion DAU (all, signedIn, anonymous) and count on commitQuota/settleQuota using UTC day, skipping 0-unit settle and rollback', async () => {
    const { client, state } = createFakeRedis();
    const store = new RedisKeyStore({ redisClient: client, keyPrefix: 'convtest:', isolated: true });

    // Inject a live in-memory ledger reservation while still attaching our fake Redis client for activity HLL writes:
    // Use direct recordConversionFromReservation for monthly/billing reservation ids (`b<ms>` / `m<YYYY-MM>`),
    // and spy on reservation ledger commits/settles to verify the exact RedisKeyStore choke-points.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 2, 15, 30, 0) });
    const day = '2026-12-02';

    const ledger = (store as unknown as { ledger: () => { commit: ReturnType<typeof vi.fn>; settle: ReturnType<typeof vi.fn>; rollback: ReturnType<typeof vi.fn> } }).ledger();
    vi.spyOn(ledger, 'commit').mockResolvedValue({ success: true, difference: 0, uncharged: 0 });
    vi.spyOn(ledger, 'settle').mockResolvedValue({ success: true, difference: -1, uncharged: 0 });
    vi.spyOn(ledger, 'rollback').mockResolvedValue(true);

    const paidReservationId = `res_${encodeURIComponent('user-paid-1')}_b1767225600000_${Date.now()}_abcdef12`;
    const anonReservationId = `res_${encodeURIComponent('anon:198.51.100.88')}_${day}_${Date.now()}_12345678`;

    expect(await store.commitQuota(paidReservationId)).toBe(true);
    expect(await store.settleQuota(anonReservationId, 2)).toEqual({ success: true, difference: -1 });
    // Repeat on same signed-in user increments conversion count but deduplicates HLL.
    expect(await store.commitQuota(paidReservationId)).toBe(true);
    // 0-unit settle and rollback must NOT record conversions.
    expect(await store.settleQuota(anonReservationId, 0)).toEqual({ success: true, difference: -1 });
    expect(await store.rollbackQuota(anonReservationId)).toBe(true);

    // Failed commit/settle must NOT record conversions.
    vi.spyOn(ledger, 'commit').mockResolvedValueOnce({ success: false, difference: 0, uncharged: 0 });
    vi.spyOn(ledger, 'settle').mockResolvedValueOnce({ success: false, difference: 0, uncharged: 0 });
    expect(await store.commitQuota(paidReservationId)).toBe(false);
    expect(await store.settleQuota(anonReservationId, 1)).toEqual({ success: false, difference: 0 });

    await vi.waitFor(async () => {
      const report = await readDailyActivity({ days: 1, client, keyPrefix: 'convtest:' });
      expect(report).toEqual({
        available: true,
        days: [
          {
            date: day,
            browserDau: { all: 0, signedIn: 0, anonymous: 0 },
            conversionDau: { all: 2, signedIn: 1, anonymous: 1 },
            conversions: 3,
          },
        ],
      });
    });

    // Keys must use today's UTC date (`2026-12-02`) with 90-day TTL, never `b1767225600000`.
    const expectedKeys = dailyActivityKeys('convtest:', day);
    expect(state.ttls.get(expectedKeys.convAll)).toBe(ACTIVITY_RETENTION_SECONDS);
    expect(state.ttls.get(expectedKeys.convUser)).toBe(ACTIVITY_RETENTION_SECONDS);
    expect(state.ttls.get(expectedKeys.convAnon)).toBe(ACTIVITY_RETENTION_SECONDS);
    expect(state.ttls.get(expectedKeys.convCount)).toBe(ACTIVITY_RETENTION_SECONDS);
    expect([...state.hlls.keys()].some((key) => key.includes('b1767225600000'))).toBe(false);
  });

  it('never throws or rejects from commitQuota or direct helpers when Redis activity writes fail', async () => {
    const { client } = createFakeRedis({ failActivityWrites: true });
    await expect(recordBrowserVisit({ actorId: 'anon:1.2.3.4', client, keyPrefix: 'ec:' })).resolves.toBeUndefined();
    await expect(recordConversionActivity({ actorId: 'user-1', client, keyPrefix: 'ec:' })).resolves.toBeUndefined();
    await expect(recordConversionFromReservation('invalid-id', { client, keyPrefix: 'ec:' })).resolves.toBeUndefined();
    await expect(recordConversionFromReservation(`res_user-1_2026-12-02_${Date.now()}_00`, { client: null, keyPrefix: 'ec:' })).resolves.toBeUndefined();
  });
});

describe('bounds and error paths for activity queries', () => {
  it('validates --days strictly within 1..90 and builds chronological UTC day keys across year boundaries', () => {
    expect(parseReportDays('1')).toBe(1);
    expect(parseReportDays('7')).toBe(7);
    expect(parseReportDays(` ${MAX_REPORT_DAYS} `)).toBe(MAX_REPORT_DAYS);

    for (const invalid of ['', '0', '-1', '91', '7.5', '7d', '999999999999999999999', crypto.randomUUID()]) {
      expect(parseReportDays(invalid), invalid).toBeNull();
    }

    expect(recentUtcDayKeys(4, Date.UTC(2026, 0, 2, 12, 0, 0))).toEqual([
      '2025-12-30',
      '2025-12-31',
      '2026-01-01',
      '2026-01-02',
    ]);
    expect(recentUtcDayKeys(MAX_REPORT_DAYS, Date.UTC(2026, 11, 2, 0, 0, 0))).toHaveLength(MAX_REPORT_DAYS);
    expect(() => recentUtcDayKeys(0)).toThrow(RangeError);
    expect(() => recentUtcDayKeys(MAX_REPORT_DAYS + 1)).toThrow(RangeError);
    expect(() => recentUtcDayKeys(1.5)).toThrow(RangeError);
    expect(() => recentUtcDayKeys(7, Number.NaN)).toThrow(RangeError);
  });

  it('returns available=false with null metrics when Redis is absent or errors on read', async () => {
    const noRedis = await readDailyActivity({ days: 2, now: Date.UTC(2026, 11, 2), client: null, keyPrefix: 'ec:' });
    expect(noRedis).toEqual({
      available: false,
      days: [
        { date: '2026-12-01', browserDau: null, conversionDau: null, conversions: null },
        { date: '2026-12-02', browserDau: null, conversionDau: null, conversions: null },
      ],
    });

    const { client } = createFakeRedis({ failActivityReads: true });
    const errored = await readDailyActivity({ days: 2, now: Date.UTC(2026, 11, 2), client, keyPrefix: 'ec:' });
    expect(errored.available).toBe(false);
    expect(errored.days.every((day) => day.browserDau === null && day.conversionDau === null && day.conversions === null)).toBe(true);
  });

  it('detects alphabetic bot suffixes linearly without backtracking on long User-Agent headers', () => {
    expect(isLikelyBrowserUserAgent('Mozilla/5.0 (compatible; CustomBot/1.0)')).toBe(false);
    expect(isLikelyBrowserUserAgent('Mozilla/5.0 (compatible; Abbot/1.0)')).toBe(false);
    expect(isLikelyBrowserUserAgent('Mozilla/5.0 (compatible; RoboticsBrowser/1.0)')).toBe(true);
    expect(isLikelyBrowserUserAgent(`Mozilla/5.0 ${'a'.repeat(MAX_USER_AGENT_CHARS - 12)}`)).toBe(true);
    expect(isLikelyBrowserUserAgent(`Mozilla/5.0 ${'a'.repeat(MAX_USER_AGENT_CHARS)}`)).toBe(false);
  });
});
