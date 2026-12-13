import crypto from 'node:crypto';
import Redis from 'ioredis';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as meRoute } from '../src/app/api/auth/me/route';
import { POST as convertRoute } from '../src/app/api/convert/route';
import { countAccountsAndActivity } from '../scripts/count-accounts';
import { RedisKeyStore, redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { anonymousUserId } from '../src/lib/auth/anonymous-identity';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { createSessionToken, SESSION_COOKIE_NAME } from '../src/lib/auth/session';
import {
  ACTIVITY_RETENTION_SECONDS,
  dailyActivityKeys,
  getOrCreateDailySalt,
  readDailyActivity,
  recentUtcDayKeys,
  recordBrowserVisit,
  recordConversionActivity,
} from '../src/lib/metrics/daily-activity';

const REDIS_URL = process.env.REDIS_URL;
const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CSV = 'name,score\nAlice,100\nBob,95\n';

// skip-ok: mode selection. The shards run without REDIS_URL; the Redis-mode CI step (npm run test:redis) sets it and runs this file.
describe.skipIf(!REDIS_URL)('daily activity HyperLogLog tracking on real Redis', () => {
  let admin: Redis;
  let keyPrefix: string;
  const createdUsers: string[] = [];
  const createdOwners: string[] = [];
  const cleanedDefaultDailyKeys: string[] = [];

  beforeEach(() => {
    keyPrefix = `dau-redis-${crypto.randomBytes(6).toString('hex')}:`;
    admin = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1 });
    vi.stubEnv('TRUSTED_PROXIES', '10.0.0.0/8');
    vi.stubEnv('ANONYMOUS_DAILY_LIMIT', '');
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const userId of createdUsers.splice(0)) {
      await redisUserStore.deleteUser(userId);
    }
    const keysToDelete = [
      ...(await admin.keys(`${keyPrefix}*`)),
      ...(await Promise.all(createdOwners.splice(0).map((owner) => admin.keys(`*${owner}*`)))).flat(),
      ...cleanedDefaultDailyKeys.splice(0),
    ];
    if (keysToDelete.length > 0) await admin.del(...keysToDelete);
    await admin.quit();
  });

  it('stores a 256-bit daily salt with <=28h TTL and HyperLogLog + conversion counter keys with 90-day TTL', async () => {
    const now = Date.now();
    const today = recentUtcDayKeys(1, now)[0]!;
    const keys = dailyActivityKeys(keyPrefix, today);

    const [saltA, saltB] = await Promise.all([
      getOrCreateDailySalt(admin, keyPrefix, today, 28 * 3600),
      getOrCreateDailySalt(admin, keyPrefix, today, 28 * 3600),
    ]);
    expect(saltA).toMatch(/^[0-9a-f]{64}$/);
    expect(saltB).toBe(saltA);

    const saltTtl = await admin.ttl(keys.salt);
    expect(saltTtl).toBeGreaterThan(0);
    expect(saltTtl).toBeLessThanOrEqual(28 * 3600);

    await recordBrowserVisit({ actorId: 'anon:198.51.100.1', client: admin, keyPrefix, now });
    await recordBrowserVisit({ actorId: 'anon:198.51.100.1', client: admin, keyPrefix, now });
    await recordBrowserVisit({ actorId: 'anon:198.51.100.2', client: admin, keyPrefix, now });
    await recordBrowserVisit({ actorId: 'user-uuid-1', client: admin, keyPrefix, now });

    await recordConversionActivity({ actorId: 'anon:198.51.100.1', client: admin, keyPrefix, now });
    await recordConversionActivity({ actorId: 'anon:198.51.100.1', client: admin, keyPrefix, now });
    await recordConversionActivity({ actorId: 'user-uuid-1', client: admin, keyPrefix, now });

    for (const key of [keys.browserAll, keys.browserUser, keys.browserAnon, keys.convAll, keys.convUser, keys.convAnon, keys.convCount]) {
      const ttl = await admin.ttl(key);
      expect(ttl, key).toBeGreaterThan(ACTIVITY_RETENTION_SECONDS - 60);
      expect(ttl, key).toBeLessThanOrEqual(ACTIVITY_RETENTION_SECONDS);
    }

    const report = await readDailyActivity({ days: 1, now, client: admin, keyPrefix });
    expect(report).toEqual({
      available: true,
      days: [
        {
          date: today,
          browserDau: { all: 3, signedIn: 1, anonymous: 2 },
          conversionDau: { all: 2, signedIn: 1, anonymous: 1 },
          conversions: 3,
        },
      ],
    });
  });

  it('tracks real GET /api/auth/me, POST /api/convert, and countAccountsAndActivity against Redis', async () => {
    const ip = `198.51.${crypto.randomInt(1, 250)}.${crypto.randomInt(1, 250)}`;
    createdOwners.push(anonymousUserId(ip));

    const user = await redisUserStore.createUser({
      email: `dau_${crypto.randomBytes(6).toString('hex')}@redis.test`,
      name: 'DAU Redis User',
      emailVerified: true,
    });
    createdUsers.push(user.id);
    createdOwners.push(user.id);
    const token = createSessionToken(redisUserStore.sanitizeUser(user));

    const prefix = redisKeyStore.getPrefix();
    const today = recentUtcDayKeys(1)[0]!;
    const defaultDailyKeys = Object.values(dailyActivityKeys(prefix, today));
    // Prior test:redis suites share the default prefix and leave actors in today's HLL sketches;
    // a single PFADD into a populated HLL can collide on an occupied register and leave PFCOUNT unchanged.
    await admin.del(...defaultDailyKeys);
    cleanedDefaultDailyKeys.push(...defaultDailyKeys);
    const before = await readDailyActivity({ days: 1, client: admin, keyPrefix: prefix });
    const beforeDay = before.days[0]!;
    expect(beforeDay.browserDau).toEqual({ all: 0, signedIn: 0, anonymous: 0 });
    expect(beforeDay.conversionDau).toEqual({ all: 0, signedIn: 0, anonymous: 0 });
    expect(beforeDay.conversions).toBe(0);

    // 1. Browser visits on GET /api/auth/me (1 signed-in user twice + 1 anonymous visitor)
    expect(
      (
        await meRoute(
          new NextRequest('https://convert.example.test/api/auth/me', {
            headers: { cookie: `${SESSION_COOKIE_NAME}=${token}`, 'sec-fetch-site': 'same-origin', 'user-agent': CHROME_UA },
          })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await meRoute(
          new NextRequest('https://convert.example.test/api/auth/me', {
            headers: { cookie: `${SESSION_COOKIE_NAME}=${token}`, 'sec-fetch-site': 'same-origin', 'user-agent': CHROME_UA },
          })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await meRoute(
          new NextRequest('https://convert.example.test/api/auth/me', {
            headers: { 'x-forwarded-for': ip, 'sec-fetch-site': 'same-origin', 'user-agent': CHROME_UA },
          })
        )
      ).status
    ).toBe(200);

    // 2. Succeeded anonymous conversion + failed spoofed conversion
    const goodForm = new FormData();
    goodForm.append('file', new File([CSV], 'scores.csv'));
    goodForm.append('targetFormat', 'json');
    const goodRes = await convertRoute(
      new NextRequest('https://convert.example.test/api/convert', {
        method: 'POST',
        headers: { 'x-forwarded-for': ip },
        body: goodForm,
      })
    );
    expect(goodRes.status).toBe(200);

    const badForm = new FormData();
    badForm.append('file', new File(['not a png'], 'bad.png'));
    badForm.append('targetFormat', 'jpg');
    const badRes = await convertRoute(
      new NextRequest('https://convert.example.test/api/convert', {
        method: 'POST',
        headers: { 'x-forwarded-for': ip },
        body: badForm,
      })
    );
    expect(badRes.status).toBe(400);

    // 3. Isolated RedisKeyStore commitQuota records conversion under isolated prefix
    const isolatedStore = new RedisKeyStore({ redisClient: admin, keyPrefix, isolated: true });
    const unit = await isolatedStore.reserveQuota(user.id, 1);
    expect(unit.allowed).toBe(true);
    expect(await isolatedStore.commitQuota(unit.reservationId as string)).toBe(true);

    await vi.waitFor(
      async () => {
        const after = await readDailyActivity({ days: 1, client: admin, keyPrefix: prefix });
        const afterDay = after.days[0]!;
        expect(afterDay.browserDau).toEqual({ all: 2, signedIn: 1, anonymous: 1 });
        expect(afterDay.conversionDau).toEqual({ all: 1, signedIn: 0, anonymous: 1 });
        expect(afterDay.conversions).toBe(1);

        const isolatedActivity = await countAccountsAndActivity({ days: 3, client: admin, keyPrefix });
        expect(isolatedActivity.activityTrackingAvailable).toBe(true);
        expect(isolatedActivity.days).toBe(3);
        expect(isolatedActivity.daily).toHaveLength(3);
        expect(isolatedActivity.daily[2]!.conversionDau).toEqual({ all: 1, signedIn: 1, anonymous: 0 });
        expect(isolatedActivity.daily[2]!.conversions).toBe(1);
      },
      { timeout: 5_000 }
    );
  });
});
