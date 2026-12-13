import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { isAnonymousUserId } from '../auth/anonymous-identity';
import { dayWindow } from '../api-keys/quota-window';
import { parseReservationId } from '../api-keys/reservation-ledger';
import { isClusterRedis } from '../redis/cluster-ops';

/**
 * First-party, cookie-free daily activity tracking backed by Redis HyperLogLog (docs/policy-decisions.md, entry 491).
 *
 * Each UTC day creates a fresh 256-bit random salt (`SET NX EX`) that expires four hours after the UTC day ends
 * (at most 28 hours total). Visitor and account identifiers are HMAC-SHA256 hashed with that day's salt before
 * entering HyperLogLog sketches (`PFADD`/`PFCOUNT`, 90-day TTL), so past sketches hold anonymous cardinality only and
 * cannot be linked back to an IP address or account ID after the daily salt expires. Clean-room daily-salt design
 * inspired by `plausible/analytics` (`lib/plausible/session/salts.ex`, AGPL-3.0, behaviour-only; zero code copied).
 */

export const ACTIVITY_RETENTION_DAYS = 90;
export const ACTIVITY_RETENTION_SECONDS = ACTIVITY_RETENTION_DAYS * 24 * 60 * 60;
export const MAX_REPORT_DAYS = ACTIVITY_RETENTION_DAYS;
export const DEFAULT_REPORT_DAYS = 7;
export const SALT_GRACE_SECONDS = 4 * 60 * 60;
export const SALT_BYTES = 32;
export const MAX_USER_AGENT_CHARS = 2048;
export const MAX_ACTOR_ID_CHARS = 512;

const DAY_MS = 24 * 60 * 60 * 1000;
const BROWSER_UA_PREFIX_RE = /^Mozilla\/\d/i;
const AUTOMATED_USER_AGENT_RE =
  /headlesschrome|phantomjs|playwright|puppeteer|selenium|webdriver|cypress|chrome-lighthouse|lighthouse|google-inspectiontool|apis-google|mediapartners-google|adsbot-google|feedfetcher|facebookexternalhit|facebot|ia_archiver|whatsapp|bytespider|ahrefs|semrush|mj12bot|dotbot|petalbot|pingdom|uptimerobot|statuscake|checkly|datadog|newrelic|gtmetrix|ptst|yandex|baiduspider|sogou|crawler|spider|slurp|scraper|archiver|\bbot\b|[a-z]bot\b|\b(?:curl|wget|httpie|node|nodejs|node-fetch|undici|axios|superagent|python-requests|python-urllib|python-httpx|aiohttp|urllib|go-http-client|okhttp|libwww-perl|mechanize|scrapy|postmanruntime|insomnia|powershell|yeti|deno|bun)\b/i;
const DIGITS_ONLY_RE = /^\d+$/;

export type ActivityActorScope = 'user' | 'anon';

export interface DailyVisitorCounts {
  all: number;
  signedIn: number;
  anonymous: number;
}

export interface DailyActivityDay {
  date: string;
  browserDau: DailyVisitorCounts | null;
  conversionDau: DailyVisitorCounts | null;
  conversions: number | null;
}

export interface DailyActivityReport {
  available: boolean;
  days: DailyActivityDay[];
}

export interface ActivityKeys {
  salt: string;
  browserAll: string;
  browserUser: string;
  browserAnon: string;
  convAll: string;
  convUser: string;
  convAnon: string;
  convCount: string;
}

/** Whether `userAgent` looks like a real interactive browser rather than a crawler, headless runner, or HTTP client. */
export function isLikelyBrowserUserAgent(userAgent: string | null): boolean {
  if (typeof userAgent !== 'string') return false;
  const trimmed = userAgent.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_USER_AGENT_CHARS) return false;
  if (!BROWSER_UA_PREFIX_RE.test(trimmed)) return false;
  return !AUTOMATED_USER_AGENT_RE.test(trimmed);
}

/** Parses a CLI `--days` string into a bounded integer in `1..MAX_REPORT_DAYS`, or returns null. */
export function parseReportDays(raw: string): number | null {
  const trimmed = raw.trim();
  if (!DIGITS_ONLY_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_REPORT_DAYS) return null;
  return parsed;
}

/** Returns chronological UTC `YYYY-MM-DD` keys for the `days` ending on the UTC day of `now`. */
export function recentUtcDayKeys(days: number, now: number = Date.now()): string[] {
  if (!Number.isInteger(days) || days < 1 || days > MAX_REPORT_DAYS) {
    throw new RangeError(`days must be a whole number from 1 to ${MAX_REPORT_DAYS}`);
  }
  if (!Number.isFinite(now)) {
    throw new RangeError('now must be a finite timestamp');
  }
  const date = new Date(now);
  const todayStartMs = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const keys: string[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    keys.push(dayWindow(todayStartMs - offset * DAY_MS).key);
  }
  return keys;
}

/** TTL in seconds for the UTC day's salt: expires four hours after the UTC day ends (at most 28 hours total). */
export function saltTtlSeconds(now: number): number {
  const window = dayWindow(now);
  const remainingSeconds = Math.max(1, Math.ceil((window.endsAt - now) / 1000));
  return remainingSeconds + SALT_GRACE_SECONDS;
}

/** Returns the Redis keys (hash-tagged `{dau}`) for one UTC day. */
export function dailyActivityKeys(keyPrefix: string, day: string): ActivityKeys {
  const base = `${keyPrefix}metrics:{dau}`;
  return {
    salt: `${base}:salt:${day}`,
    browserAll: `${base}:browser:all:${day}`,
    browserUser: `${base}:browser:user:${day}`,
    browserAnon: `${base}:browser:anon:${day}`,
    convAll: `${base}:conv:all:${day}`,
    convUser: `${base}:conv:user:${day}`,
    convAnon: `${base}:conv:anon:${day}`,
    convCount: `${base}:conv:count:${day}`,
  };
}

/** Hashes an actor identifier with the UTC day's ephemeral salt using domain-separated HMAC-SHA256. */
export function hashDailyActor(salt: string, kind: 'browser' | 'conv', actorId: string): string {
  const bounded = actorId.slice(0, MAX_ACTOR_ID_CHARS);
  return crypto.createHmac('sha256', salt).update(`${kind}:${bounded}`).digest('base64url');
}

/** Reads today's ephemeral 256-bit salt or creates it atomically with `SET NX EX`. */
export async function getOrCreateDailySalt(
  client: Redis,
  keyPrefix: string,
  day: string,
  ttlSeconds: number
): Promise<string | null> {
  const key = dailyActivityKeys(keyPrefix, day).salt;
  const existing = await client.get(key);
  if (typeof existing === 'string' && existing.length > 0) return existing;

  const candidate = crypto.randomBytes(SALT_BYTES).toString('hex');
  const created = await client.set(key, candidate, 'EX', ttlSeconds, 'NX');
  if (created === 'OK') return candidate;

  const raced = await client.get(key);
  return typeof raced === 'string' && raced.length > 0 ? raced : null;
}

async function addHllSample(
  client: Redis,
  allKey: string,
  scopeKey: string,
  token: string,
  countKey?: string
): Promise<void> {
  if (!isClusterRedis(client) && typeof (client as { pipeline?: unknown }).pipeline === 'function') {
    const pipe = client.pipeline();
    pipe.pfadd(allKey, token);
    pipe.expire(allKey, ACTIVITY_RETENTION_SECONDS);
    pipe.pfadd(scopeKey, token);
    pipe.expire(scopeKey, ACTIVITY_RETENTION_SECONDS);
    if (countKey) {
      pipe.incr(countKey);
      pipe.expire(countKey, ACTIVITY_RETENTION_SECONDS);
    }
    const replies = await pipe.exec();
    if (!replies || replies.some(([err]) => err !== null)) {
      throw new Error('Redis daily-activity write pipeline failed');
    }
    return;
  }

  const ops: Promise<unknown>[] = [
    client.pfadd(allKey, token).then(() => client.expire(allKey, ACTIVITY_RETENTION_SECONDS)),
    client.pfadd(scopeKey, token).then(() => client.expire(scopeKey, ACTIVITY_RETENTION_SECONDS)),
  ];
  if (countKey) {
    ops.push(client.incr(countKey).then(() => client.expire(countKey, ACTIVITY_RETENTION_SECONDS)));
  }
  await Promise.all(ops);
}

export interface RecordActivityInput {
  actorId: string;
  client: Redis | null;
  keyPrefix: string;
  now?: number;
}

async function recordSaltedHllEvent(
  kind: 'browser' | 'conv',
  input: RecordActivityInput
): Promise<void> {
  const { actorId, client, keyPrefix } = input;
  const now = input.now ?? Date.now();
  if (!client || !actorId || actorId.trim().length === 0 || !Number.isFinite(now)) return;

  try {
    const day = dayWindow(now).key;
    const salt = await getOrCreateDailySalt(client, keyPrefix, day, saltTtlSeconds(now));
    if (!salt) return;

    const token = hashDailyActor(salt, kind, actorId);
    const keys = dailyActivityKeys(keyPrefix, day);
    const isAnon = isAnonymousUserId(actorId);

    if (kind === 'browser') {
      await addHllSample(client, keys.browserAll, isAnon ? keys.browserAnon : keys.browserUser, token);
    } else {
      await addHllSample(client, keys.convAll, isAnon ? keys.convAnon : keys.convUser, token, keys.convCount);
    }
  } catch {
    // Best-effort telemetry must never reject or surface failures to request or quota callers.
  }
}

/** Best-effort recording of a same-origin browser visit into today's salted HLL sketches. */
export async function recordBrowserVisit(input: RecordActivityInput): Promise<void> {
  await recordSaltedHllEvent('browser', input);
}

/** Best-effort recording of a succeeded server conversion into today's salted HLL sketches and counter. */
export async function recordConversionActivity(input: RecordActivityInput): Promise<void> {
  await recordSaltedHllEvent('conv', input);
}

/** Best-effort recording of a committed/settled quota reservation into today's server conversion activity. */
export async function recordConversionFromReservation(
  reservationId: string,
  input: Omit<RecordActivityInput, 'actorId'>
): Promise<void> {
  if (!reservationId || !input.client) return;
  const parsed = parseReservationId(reservationId);
  if (!parsed) return;
  await recordConversionActivity({ ...input, actorId: parsed.userId });
}

function toNonNegativeCount(raw: unknown): number {
  const value = Number(raw ?? 0);
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function unavailableReport(dates: readonly string[]): DailyActivityReport {
  return {
    available: false,
    days: dates.map((date) => ({
      date,
      browserDau: null,
      conversionDau: null,
      conversions: null,
    })),
  };
}

export interface ReadDailyActivityInput {
  days?: number;
  now?: number;
  client: Redis | null;
  keyPrefix: string;
}

const COMMANDS_PER_DAY = 7;

/** Reads recent N-day browser DAU, server conversion DAU, and conversion counts from Redis HLL sketches. */
export async function readDailyActivity(input: ReadDailyActivityInput): Promise<DailyActivityReport> {
  const days = input.days ?? DEFAULT_REPORT_DAYS;
  const now = input.now ?? Date.now();
  const dates = recentUtcDayKeys(days, now);
  if (!input.client) return unavailableReport(dates);

  const client = input.client;
  const keyGroups = dates.map((date) => ({ date, keys: dailyActivityKeys(input.keyPrefix, date) }));

  try {
    let values: unknown[];
    if (!isClusterRedis(client) && typeof (client as { pipeline?: unknown }).pipeline === 'function') {
      const pipe = client.pipeline();
      for (const { keys } of keyGroups) {
        pipe.pfcount(keys.browserAll);
        pipe.pfcount(keys.browserUser);
        pipe.pfcount(keys.browserAnon);
        pipe.pfcount(keys.convAll);
        pipe.pfcount(keys.convUser);
        pipe.pfcount(keys.convAnon);
        pipe.get(keys.convCount);
      }
      const replies = await pipe.exec();
      if (!replies || replies.length !== keyGroups.length * COMMANDS_PER_DAY) {
        return unavailableReport(dates);
      }
      values = replies.map(([err, val]) => {
        if (err) throw err;
        return val;
      });
    } else {
      const batches = await Promise.all(
        keyGroups.map(({ keys }) =>
          Promise.all([
            client.pfcount(keys.browserAll),
            client.pfcount(keys.browserUser),
            client.pfcount(keys.browserAnon),
            client.pfcount(keys.convAll),
            client.pfcount(keys.convUser),
            client.pfcount(keys.convAnon),
            client.get(keys.convCount),
          ])
        )
      );
      values = batches.flat();
    }

    const reportDays: DailyActivityDay[] = keyGroups.map(({ date }, index) => {
      const offset = index * COMMANDS_PER_DAY;
      return {
        date,
        browserDau: {
          all: toNonNegativeCount(values[offset]),
          signedIn: toNonNegativeCount(values[offset + 1]),
          anonymous: toNonNegativeCount(values[offset + 2]),
        },
        conversionDau: {
          all: toNonNegativeCount(values[offset + 3]),
          signedIn: toNonNegativeCount(values[offset + 4]),
          anonymous: toNonNegativeCount(values[offset + 5]),
        },
        conversions: toNonNegativeCount(values[offset + 6]),
      };
    });

    return { available: true, days: reportDays };
  } catch {
    return unavailableReport(dates);
  }
}
