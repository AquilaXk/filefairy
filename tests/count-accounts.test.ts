import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  countAccounts,
  countAccountsAndActivity,
  formatAccountActivityReport,
  formatAccountCounts,
  main,
  type AccountCounts,
} from '../scripts/count-accounts';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import { TERMS_VERSION } from '../src/lib/legal/documents';
import { MAX_REPORT_DAYS } from '../src/lib/metrics/daily-activity';

/**
 * The operator's account counts. Without REDIS_URL the user store keeps accounts in this process; the Redis-mode CI step
 * (npm run test:redis) runs the same cases against a real Redis, where the scan is the real one. Each case counts before and after
 * it seeds, so accounts that other tests left in a shared Redis do not change the result.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const created: { id: string; email: string; name: string }[] = [];

async function account(ageDays: number, fields: { provider?: 'email' | 'google'; emailVerified?: boolean; tier?: 'free' | 'paid' } = {}) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - ageDays * DAY_MS });
  try {
    const name = `Name${crypto.randomUUID()}`;
    const user = await redisUserStore.createUser({ email: `count_${crypto.randomUUID()}@count.test`, name, acceptedTermsVersion: TERMS_VERSION, provider: 'email', ...fields });
    created.push({ id: user.id, email: user.email, name });
    return user;
  } finally {
    vi.useRealTimers();
  }
}

function difference(after: AccountCounts, before: AccountCounts): AccountCounts {
  const tiers = new Set([...Object.keys(after.byTier), ...Object.keys(before.byTier)]);
  return {
    total: after.total - before.total,
    byProvider: { email: after.byProvider.email - before.byProvider.email, google: after.byProvider.google - before.byProvider.google, other: after.byProvider.other - before.byProvider.other },
    emailConfirmed: after.emailConfirmed - before.emailConfirmed,
    emailNotConfirmed: after.emailNotConfirmed - before.emailNotConfirmed,
    createdLast7Days: after.createdLast7Days - before.createdLast7Days,
    createdLast30Days: after.createdLast30Days - before.createdLast30Days,
    byTier: Object.fromEntries([...tiers].map((tier) => [tier, (after.byTier[tier] ?? 0) - (before.byTier[tier] ?? 0)])),
    purging: after.purging - before.purging,
    suspended: after.suspended - before.suspended,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const { id } of created.splice(0)) await redisUserStore.deleteUser(id);
});

describe('count-accounts, the operator tool that counts accounts', () => {
  it('counts each kind of account and prints no email, id or name', async () => {
    const before = await countAccounts();
    const confirmed = await account(1, { emailVerified: true });
    const unconfirmed = await account(10);
    const google = await account(40, { provider: 'google' });
    const paid = await account(3, { emailVerified: true, tier: 'paid' });
    const purging = await account(45);
    await redisUserStore.claimUnverifiedForPurge(purging.id, Date.now());
    await redisUserStore.updateUser(paid.id, { suspendedAt: Date.now(), suspendedReason: 'test' });
    const after = await countAccounts();

    expect(difference(after, before)).toEqual({
      total: 5,
      byProvider: { email: 4, google: 1, other: 0 },
      emailConfirmed: 3,
      emailNotConfirmed: 2,
      createdLast7Days: 2,
      createdLast30Days: 3,
      byTier: { free: 4, paid: 1 },
      purging: 1,
      suspended: 1,
    });

    const text = formatAccountCounts(after);
    const json = JSON.stringify(after);
    for (const user of [confirmed, unconfirmed, google, paid, purging]) {
      const seeded = created.find((entry) => entry.id === user.id) as { id: string; email: string; name: string };
      for (const secret of [seeded.id, seeded.email, seeded.name]) {
        expect(text).not.toContain(secret);
        expect(json).not.toContain(secret);
      }
    }
  });

  it('prints one line per figure, or JSON with --json, and refuses an unknown option', async () => {
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    expect(await main([])).toBe(0);
    expect(lines[0].split('\n')[0]).toMatch(/^total accounts: \d+$/);
    expect(await main(['--json'])).toBe(0);
    expect(JSON.parse(lines[1])).toHaveProperty('byProvider');
    log.mockRestore();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await main(['--user', 'x'])).toBe(2);
    expect(error).toHaveBeenCalled();
  });

  it('reports daily UTC signup breakdown with --days and --json while keeping existing fields backwards-compatible and zero PII', async () => {
    const fixedNow = Date.UTC(2026, 11, 2, 12, 0, 0);
    const before = await countAccountsAndActivity({ days: 3, now: fixedNow, client: null });

    const seedAt = async (timestampMs: number, label: string) => {
      vi.useFakeTimers({ toFake: ['Date'], now: timestampMs });
      try {
        const name = `Daily_${label}_${crypto.randomUUID()}`;
        const user = await redisUserStore.createUser({
          email: `daily_${label}_${crypto.randomUUID()}@count.test`,
          name,
          acceptedTermsVersion: TERMS_VERSION,
          provider: 'email',
        });
        created.push({ id: user.id, email: user.email, name });
        return user;
      } finally {
        vi.useRealTimers();
      }
    };

    // Day 2026-11-30
    await seedAt(Date.UTC(2026, 10, 30, 5, 0, 0), 'nov30');
    // Day 2026-12-01 (exact end of UTC day boundary)
    await seedAt(Date.UTC(2026, 11, 1, 23, 59, 59, 999), 'dec01a');
    await seedAt(Date.UTC(2026, 11, 1, 0, 0, 0, 0), 'dec01b');
    // Day 2026-12-02 (exact start of UTC day)
    await seedAt(Date.UTC(2026, 11, 2, 0, 0, 0, 0), 'dec02');
    // Older than 3-day window (2026-11-29) must count in total, not in 3-day daily rows.
    await seedAt(Date.UTC(2026, 10, 29, 23, 59, 59, 999), 'nov29');

    const mockActivityClient = {
      pipeline: () => {
        const queued: string[] = [];
        const chain = {
          pfcount: (key: string) => {
            queued.push(`pfcount:${key}`);
            return chain;
          },
          get: (key: string) => {
            queued.push(`get:${key}`);
            return chain;
          },
          exec: async () =>
            queued.map((op) => {
              if (op.endsWith(':2026-12-02')) {
                if (op.includes(':browser:all:')) return [null, 15];
                if (op.includes(':browser:user:')) return [null, 5];
                if (op.includes(':browser:anon:')) return [null, 10];
                if (op.includes(':conv:all:')) return [null, 6];
                if (op.includes(':conv:user:')) return [null, 2];
                if (op.includes(':conv:anon:')) return [null, 4];
                if (op.includes(':conv:count:')) return [null, '11'];
              }
              return [null, op.startsWith('get:') ? null : 0];
            }),
        };
        return chain;
      },
    } as unknown as Redis;

    const after = await countAccountsAndActivity({ days: 3, now: fixedNow, client: mockActivityClient, keyPrefix: 'test:' });
    expect(after.total - before.total).toBe(5);
    expect(after.days).toBe(3);
    expect(after.activityTrackingAvailable).toBe(true);
    expect(after.daily.map((row, idx) => ({ date: row.date, signupsDelta: row.signups - before.daily[idx]!.signups }))).toEqual([
      { date: '2026-11-30', signupsDelta: 1 },
      { date: '2026-12-01', signupsDelta: 2 },
      { date: '2026-12-02', signupsDelta: 1 },
    ]);
    expect(after.daily[2]).toMatchObject({
      date: '2026-12-02',
      browserDau: { all: 15, signedIn: 5, anonymous: 10 },
      conversionDau: { all: 6, signedIn: 2, anonymous: 4 },
      conversions: 11,
    });

    const text = formatAccountActivityReport(after);
    const json = JSON.stringify(after);
    expect(text).toContain('daily activity (last 3 UTC days):');
    expect(text).toContain('2026-12-02');
    expect(text).toContain('browser_dau=15 (signed_in=5 anon=10)');
    expect(text).toContain('conv_dau=6 (signed_in=2 anon=4)');
    expect(text).toContain('conversions=11');

    const unavailableText = formatAccountActivityReport(before);
    expect(unavailableText).toContain('redis unavailable');
    expect(unavailableText).toContain('browser_dau=n/a');

    for (const secret of created.flatMap((entry) => [entry.id, entry.email, entry.name])) {
      expect(text).not.toContain(secret);
      expect(json).not.toContain(secret);
    }

    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    expect(await main(['--days', '1', '--json'])).toBe(0);
    const cliJson = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(cliJson.days).toBe(1);
    expect(Array.isArray(cliJson.daily)).toBe(true);
    expect(cliJson.daily as unknown[]).toHaveLength(1);
    expect(cliJson).toHaveProperty('byProvider');
    expect(cliJson).toHaveProperty('total');
    log.mockRestore();
  });

  it('refuses invalid or out-of-range --days arguments with exit code 2', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const badArgs of [
      ['--days', '0'],
      ['--days', String(MAX_REPORT_DAYS + 1)],
      ['--days', '-3'],
      ['--days', '3.5'],
      ['--days', 'abc'],
      ['--days', '--json'],
    ]) {
      expect(await main(badArgs), badArgs.join(' ')).toBe(2);
    }
    expect(error).toHaveBeenCalledTimes(6);
  });
});
