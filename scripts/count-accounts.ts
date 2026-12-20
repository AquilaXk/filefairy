import '../src/lib/config/load-local-env';
import type Redis from 'ioredis';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { dayWindow } from '../src/lib/api-keys/quota-window';
import { isEmailVerified } from '../src/lib/auth/email-verified';
import { parseOperatorCliArgs } from '../src/lib/auth/operator-cli-args';
import { redisUserStore } from '../src/lib/auth/redis-user-store';
import type { UserRecord } from '../src/lib/auth/types';
import {
  DEFAULT_REPORT_DAYS,
  MAX_REPORT_DAYS,
  parseReportDays,
  readDailyActivity,
  recentUtcDayKeys,
  type DailyVisitorCounts,
} from '../src/lib/metrics/daily-activity';

/**
 * Prints how many accounts there are, how they split, and the recent UTC-day breakdown of sign-ups, browser DAU,
 * conversion DAU, and succeeded conversions. It reads the user records a page at a time (`redisUserStore.scanRecords`),
 * updates counters, and drops each page, so memory stays bounded. It writes nothing and prints no address, id, IP, or name.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const USAGE = `Usage: count-accounts [--days <1-${MAX_REPORT_DAYS}>] [--json]`;

export interface AccountCounts {
  total: number;
  /** Sign-in method: `other` is a provider this release does not know. */
  byProvider: { email: number; google: number; other: number };
  /** By `isEmailVerified`: a Google account counts as confirmed, an email account without the field as not confirmed. */
  emailConfirmed: number;
  emailNotConfirmed: number;
  createdLast7Days: number;
  createdLast30Days: number;
  /** By the tier as stored. */
  byTier: Record<string, number>;
  /** The purge of unverified accounts claimed these (`purgingAt`). */
  purging: number;
  suspended: number;
}

export interface DailyActivityRow {
  date: string;
  signups: number;
  browserDau: DailyVisitorCounts | null;
  conversionDau: DailyVisitorCounts | null;
  conversions: number | null;
}

export interface AccountActivityReport extends AccountCounts {
  days: number;
  activityTrackingAvailable: boolean;
  daily: DailyActivityRow[];
}

export interface AccountActivityOptions {
  days?: number;
  now?: number;
  client?: Redis | null;
  keyPrefix?: string;
}

function emptyCounts(): AccountCounts {
  return {
    total: 0,
    byProvider: { email: 0, google: 0, other: 0 },
    emailConfirmed: 0,
    emailNotConfirmed: 0,
    createdLast7Days: 0,
    createdLast30Days: 0,
    byTier: {},
    purging: 0,
    suspended: 0,
  };
}

function addAccount(counts: AccountCounts, user: UserRecord, now: number): void {
  counts.total += 1;
  counts.byProvider[user.provider === 'email' || user.provider === 'google' ? user.provider : 'other'] += 1;
  counts[isEmailVerified(user) ? 'emailConfirmed' : 'emailNotConfirmed'] += 1;
  if (user.createdAt > now - 7 * DAY_MS) counts.createdLast7Days += 1;
  if (user.createdAt > now - 30 * DAY_MS) counts.createdLast30Days += 1;
  counts.byTier[user.tier] = (counts.byTier[user.tier] ?? 0) + 1;
  if (typeof user.purgingAt === 'number') counts.purging += 1;
  if (typeof user.suspendedAt === 'number') counts.suspended += 1;
}

export async function countAccounts(now: number = Date.now()): Promise<AccountCounts> {
  const counts = emptyCounts();
  for await (const page of redisUserStore.scanRecords()) {
    for (const user of page) addAccount(counts, user, now);
  }
  return counts;
}

export async function countAccountsAndActivity(options: AccountActivityOptions = {}): Promise<AccountActivityReport> {
  const days = options.days ?? DEFAULT_REPORT_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_REPORT_DAYS) {
    throw new RangeError(`days must be a whole number from 1 to ${MAX_REPORT_DAYS}`);
  }
  const now = options.now ?? Date.now();
  const dateKeys = recentUtcDayKeys(days, now);
  const nowDate = new Date(now);
  const todayStartMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
  const windowStartMs = todayStartMs - (days - 1) * DAY_MS;
  const windowEndMs = todayStartMs + DAY_MS;

  const counts = emptyCounts();
  const signupsByDay = new Map<string, number>(dateKeys.map((key) => [key, 0]));

  for await (const page of redisUserStore.scanRecords()) {
    for (const user of page) {
      addAccount(counts, user, now);
      if (typeof user.createdAt === 'number' && Number.isFinite(user.createdAt) && user.createdAt >= windowStartMs && user.createdAt < windowEndMs) {
        const dayKey = dayWindow(user.createdAt).key;
        const prev = signupsByDay.get(dayKey);
        if (prev !== undefined) signupsByDay.set(dayKey, prev + 1);
      }
    }
  }

  const client = options.client !== undefined ? options.client : redisKeyStore.getRedisClient();
  const keyPrefix = options.keyPrefix ?? redisKeyStore.getPrefix();
  const activity = await readDailyActivity({ days, now, client, keyPrefix });

  const daily: DailyActivityRow[] = activity.days.map((entry) => ({
    date: entry.date,
    signups: signupsByDay.get(entry.date) ?? 0,
    browserDau: entry.browserDau,
    conversionDau: entry.conversionDau,
    conversions: entry.conversions,
  }));

  return {
    ...counts,
    days,
    activityTrackingAvailable: activity.available,
    daily,
  };
}

export function formatAccountCounts(counts: AccountCounts): string {
  const tiers = Object.entries(counts.byTier).sort(([a], [b]) => a.localeCompare(b));
  return [
    `total accounts: ${counts.total}`,
    `sign-in email: ${counts.byProvider.email}`,
    `sign-in google: ${counts.byProvider.google}`,
    `sign-in other: ${counts.byProvider.other}`,
    `email confirmed: ${counts.emailConfirmed}`,
    `email not confirmed: ${counts.emailNotConfirmed}`,
    `created in the last 7 days: ${counts.createdLast7Days}`,
    `created in the last 30 days: ${counts.createdLast30Days}`,
    ...tiers.map(([tier, count]) => `tier ${tier}: ${count}`),
    `being purged: ${counts.purging}`,
    `suspended: ${counts.suspended}`,
  ].join('\n');
}

function formatDauCell(counts: DailyVisitorCounts | null): string {
  if (!counts) return 'n/a';
  return `${counts.all} (signed_in=${counts.signedIn} anon=${counts.anonymous})`;
}

function formatCountCell(value: number | null): string {
  return value === null ? 'n/a' : String(value);
}

export function formatAccountActivityReport(report: AccountActivityReport): string {
  const unit = report.days === 1 ? 'day' : 'days';
  const statusNote = report.activityTrackingAvailable ? '' : '; redis unavailable';
  const lines = [
    formatAccountCounts(report),
    `daily activity (last ${report.days} UTC ${unit}${statusNote}):`,
    ...report.daily.map(
      (row) =>
        `${row.date}  signups=${row.signups}  browser_dau=${formatDauCell(row.browserDau)}  conv_dau=${formatDauCell(row.conversionDau)}  conversions=${formatCountCell(row.conversions)}`
    ),
  ];
  return lines.join('\n');
}

export async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseOperatorCliArgs(argv, { valueFlags: ['--days'], booleanFlags: ['--json'] });
  if (!parsed.ok) {
    console.error(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  let days = DEFAULT_REPORT_DAYS;
  const rawDays = parsed.values.get('--days');
  if (rawDays !== undefined) {
    const validDays = parseReportDays(rawDays);
    if (validDays === null) {
      console.error(`Invalid --days value "${rawDays}": must be a whole number from 1 to ${MAX_REPORT_DAYS}.\n${USAGE}`);
      return 2;
    }
    days = validDays;
  }
  const report = await countAccountsAndActivity({ days });
  console.log(parsed.flags.has('--json') ? JSON.stringify(report) : formatAccountActivityReport(report));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error);
      process.exit(1);
    }
  );
}
