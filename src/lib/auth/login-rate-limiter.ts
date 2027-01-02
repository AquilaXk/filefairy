import { NextRequest, NextResponse } from 'next/server';
import { extractClientIp } from '../api-keys/ip-utils';
import { RATE_LIMITED_PROBLEM_TYPE, codedRefusal } from '../api/problem-details';
import type { AuthErrorCode } from '../refusal-codes';
import {
  CLIENT_IP_CONFIG_RETRY_AFTER_SECONDS,
  ClientIpError,
  UNATTRIBUTED_CLIENT_KEY,
  rateLimitKey,
} from '../security/client-ip';
import { sha256 } from './crypto';
import { redisUserStore } from './redis-user-store';
import { failClosed } from './store-unavailable';

const authRefusal = codedRefusal<AuthErrorCode>;
const HTTP_SERVICE_UNAVAILABLE = 503;
const CLIENT_IP_MALFORMED_MESSAGE = 'Client address could not be determined from the request headers.';
const CLIENT_IP_CONFIG_MESSAGE = "Server misconfiguration: the server's client-IP trust configuration is missing or invalid.";

export function resolveAuthClientIp(
  req: NextRequest
): { clientIp: string | null } | { refused: NextResponse } {
  try {
    const resolvedIp = extractClientIp(req);
    return {
      clientIp: resolvedIp === UNATTRIBUTED_CLIENT_KEY ? null : rateLimitKey(resolvedIp),
    };
  } catch (error) {
    if (!(error instanceof ClientIpError)) throw error;
    if (error.status === HTTP_SERVICE_UNAVAILABLE) {
      return {
        refused: authRefusal(error.status, 'client_ip_unconfigured', CLIENT_IP_CONFIG_MESSAGE, {}, {
          'Retry-After': String(CLIENT_IP_CONFIG_RETRY_AFTER_SECONDS),
        }),
      };
    }
    return {
      refused: authRefusal(error.status, 'client_address_unknown', CLIENT_IP_MALFORMED_MESSAGE),
    };
  }
}

export function authRateLimitRefusal(
  retryAfterSeconds: number,
  detail: string,
  code: AuthErrorCode = 'login_locked'
): NextResponse {
  return NextResponse.json(
    {
      type: RATE_LIMITED_PROBLEM_TYPE,
      title: 'Too Many Requests',
      status: 429,
      code,
      detail,
      retryAfterSeconds,
    },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfterSeconds),
      },
    }
  );
}

export const LOGIN_MAX_FAILED_ATTEMPTS_PER_EMAIL = 5;
export const LOGIN_MAX_FAILED_ATTEMPTS_PER_IP = 10;
export const LOGIN_WINDOW_SECONDS = 300; // 5 minutes
// Coarse cross-account failure counter, used only for unattributed clients (no per-IP counter exists for them).
// High enough that honest typos never reach it, low enough to bound credential stuffing across many accounts.
export const LOGIN_GLOBAL_MAX_FAILED_ATTEMPTS = 300;
export const LOGIN_GLOBAL_WINDOW_SECONDS = 300; // 5 minutes
const GLOBAL_ATTEMPTS_KEY = 'global';

/** Sign-up attempts one client may make in an hour (docs/policy-decisions.md, entry 343): each one that is new can use a mail of the day's verification budget. */
export const REGISTER_MAX_ATTEMPTS_PER_IP = 5;
export const REGISTER_WINDOW_SECONDS = 60 * 60;
export const REGISTER_GLOBAL_MAX_ATTEMPTS = 300;
export const REGISTER_GLOBAL_WINDOW_SECONDS = 300;
const REGISTER_GLOBAL_ATTEMPTS_KEY = 'register:global';

export interface LoginRateLimitCheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
  reason?: 'email' | 'ip' | 'global';
}

interface AttemptEntry {
  count: number;
  expiresAt: number;
}

// In-memory fallback cache for isolated unit test and development environments
const inMemoryAttempts = new Map<string, AttemptEntry>();

function cleanStaleAttempts() {
  const now = Date.now();
  for (const [key, entry] of inMemoryAttempts.entries()) {
    if (now > entry.expiresAt) {
      inMemoryAttempts.delete(key);
    }
  }
}

/**
 * A null ip means the client could not be attributed. Every unattributed caller would share one per-IP
 * counter, letting one client lock out everyone, so the per-IP counter is skipped (the per-email counter and
 * lockout still apply). An empty string keeps the legacy loopback key.
 */
function normalizeLoginIp(ip: string | null): string {
  if (ip === null) return '';
  return ip ? ip.trim() : '127.0.0.1';
}

/**
 * A null ip is an unattributed client: it has no per-IP counter, so it feeds the coarse global counter instead.
 */
function usesGlobalCounter(ip: string | null): boolean {
  return ip === null;
}

/**
 * The counter of failed sign-ins of one address, named by the hash of the address: a key built from the address itself would let an
 * address of any length make a key of that length. The address is lower-cased and trimmed first, as the account store reads it.
 */
export function loginEmailAttemptsKey(email: string): string {
  return `${redisUserStore.getKeyPrefix()}login_attempts:email:${sha256(email.toLowerCase().trim())}`;
}

/**
 * Checks whether login is permitted for the given IP address and email.
 */
export async function checkLoginRateLimit(
  ip: string | null,
  email: string
): Promise<LoginRateLimitCheckResult> {
  const normEmail = email ? email.toLowerCase().trim() : '';
  const normIp = normalizeLoginIp(ip);
  const useGlobal = usesGlobalCounter(ip);

  const redis = redisUserStore.getRedisClient();
  const prefix = redisUserStore.getKeyPrefix();

  if (redis) {
    try {
      const emailKey = loginEmailAttemptsKey(normEmail);
      const ipKey = `${prefix}login_attempts:ip:${normIp}`;

      if (normEmail) {
        const emailAttempts = parseInt((await redis.get(emailKey)) || '0', 10);
        if (emailAttempts >= LOGIN_MAX_FAILED_ATTEMPTS_PER_EMAIL) {
          const ttl = Math.max(1, await redis.ttl(emailKey));
          return { allowed: false, retryAfterSeconds: ttl, reason: 'email' };
        }
      }

      if (normIp) {
        const ipAttempts = parseInt((await redis.get(ipKey)) || '0', 10);
        if (ipAttempts >= LOGIN_MAX_FAILED_ATTEMPTS_PER_IP) {
          const ttl = Math.max(1, await redis.ttl(ipKey));
          return { allowed: false, retryAfterSeconds: ttl, reason: 'ip' };
        }
      }

      if (useGlobal) {
        const globalKey = `${prefix}login_attempts:${GLOBAL_ATTEMPTS_KEY}`;
        const globalAttempts = parseInt((await redis.get(globalKey)) || '0', 10);
        if (globalAttempts >= LOGIN_GLOBAL_MAX_FAILED_ATTEMPTS) {
          const ttl = Math.max(1, await redis.ttl(globalKey));
          return { allowed: false, retryAfterSeconds: ttl, reason: 'global' };
        }
      }

      return { allowed: true, retryAfterSeconds: 0 };
    } catch (err) {
      return failClosed('LoginRateLimiter', 'checkLoginRateLimit', err);
    }
  }

  cleanStaleAttempts();
  const now = Date.now();

  if (normEmail) {
    const entry = inMemoryAttempts.get(`email:${sha256(normEmail)}`);
    if (entry && entry.count >= LOGIN_MAX_FAILED_ATTEMPTS_PER_EMAIL && now < entry.expiresAt) {
      const retryAfter = Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
      return { allowed: false, retryAfterSeconds: retryAfter, reason: 'email' };
    }
  }

  if (normIp) {
    const entry = inMemoryAttempts.get(`ip:${normIp}`);
    if (entry && entry.count >= LOGIN_MAX_FAILED_ATTEMPTS_PER_IP && now < entry.expiresAt) {
      const retryAfter = Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
      return { allowed: false, retryAfterSeconds: retryAfter, reason: 'ip' };
    }
  }

  if (useGlobal) {
    const entry = inMemoryAttempts.get(GLOBAL_ATTEMPTS_KEY);
    if (entry && entry.count >= LOGIN_GLOBAL_MAX_FAILED_ATTEMPTS && now < entry.expiresAt) {
      const retryAfter = Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
      return { allowed: false, retryAfterSeconds: retryAfter, reason: 'global' };
    }
  }

  return { allowed: true, retryAfterSeconds: 0 };
}

export const FIXED_WINDOW_INCR_LUA = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('TTL', KEYS[1])
if count == 1 or ttl < 0 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
  ttl = tonumber(ARGV[1])
end
return { count, ttl }
`;

/**
 * Increments failed login attempt counters for the IP and email using an atomic fixed window.
 */
export async function recordFailedLogin(ip: string | null, email: string): Promise<void> {
  const normEmail = email ? email.toLowerCase().trim() : '';
  const normIp = normalizeLoginIp(ip);
  const useGlobal = usesGlobalCounter(ip);

  const redis = redisUserStore.getRedisClient();
  const prefix = redisUserStore.getKeyPrefix();

  if (redis) {
    try {
      const counters: Array<{ key: string; windowSeconds: number }> = [];
      if (normEmail) {
        counters.push({ key: loginEmailAttemptsKey(normEmail), windowSeconds: LOGIN_WINDOW_SECONDS });
      }
      if (normIp) {
        counters.push({ key: `${prefix}login_attempts:ip:${normIp}`, windowSeconds: LOGIN_WINDOW_SECONDS });
      }
      if (useGlobal) {
        counters.push({ key: `${prefix}login_attempts:${GLOBAL_ATTEMPTS_KEY}`, windowSeconds: LOGIN_GLOBAL_WINDOW_SECONDS });
      }
      if (typeof redis.eval === 'function') {
        for (const counter of counters) {
          await redis.eval(FIXED_WINDOW_INCR_LUA, 1, counter.key, String(counter.windowSeconds));
        }
        return;
      }
      const pipeline = redis.pipeline();
      for (const counter of counters) {
        pipeline.incr(counter.key);
        pipeline.expire(counter.key, counter.windowSeconds);
      }
      const results = await pipeline.exec();
      if (!results || results.some(([err]) => err !== null)) {
        throw new Error('Redis login rate-limit pipeline failed');
      }
      return;
    } catch (err) {
      return failClosed('LoginRateLimiter', 'recordFailedLogin', err);
    }
  }

  cleanStaleAttempts();
  const now = Date.now();
  const expiresAt = now + LOGIN_WINDOW_SECONDS * 1000;

  if (normEmail) {
    const key = `email:${sha256(normEmail)}`;
    const existing = inMemoryAttempts.get(key);
    inMemoryAttempts.set(key, {
      count: (existing?.count || 0) + 1,
      expiresAt: existing ? existing.expiresAt : expiresAt,
    });
  }

  if (normIp) {
    const key = `ip:${normIp}`;
    const existing = inMemoryAttempts.get(key);
    inMemoryAttempts.set(key, {
      count: (existing?.count || 0) + 1,
      expiresAt: existing ? existing.expiresAt : expiresAt,
    });
  }

  if (useGlobal) {
    const existing = inMemoryAttempts.get(GLOBAL_ATTEMPTS_KEY);
    inMemoryAttempts.set(GLOBAL_ATTEMPTS_KEY, {
      count: (existing?.count || 0) + 1,
      expiresAt: existing ? existing.expiresAt : now + LOGIN_GLOBAL_WINDOW_SECONDS * 1000,
    });
  }
}

/**
 * Resets the failed login counter of `email` after a successful sign-in. The per-address counter stays: a client that
 * owns one account would otherwise clear its count of guesses against other accounts with every sign-in of its own.
 */
export async function resetLoginAttempts(email: string): Promise<void> {
  const normEmail = email ? email.toLowerCase().trim() : '';
  if (!normEmail) return;

  const redis = redisUserStore.getRedisClient();
  if (redis) {
    try {
      await redis.del(loginEmailAttemptsKey(normEmail));
      return;
    } catch (err) {
      return failClosed('LoginRateLimiter', 'resetLoginAttempts', err);
    }
  }

  inMemoryAttempts.delete(`email:${sha256(normEmail)}`);
}

async function consumeRedisFixedWindow(
  redis: NonNullable<ReturnType<typeof redisUserStore.getRedisClient>>,
  key: string,
  windowSeconds: number,
  maxAttempts: number,
  reason: 'email' | 'ip' | 'global'
): Promise<LoginRateLimitCheckResult | null> {
  if (typeof redis.eval === 'function') {
    const raw = (await redis.eval(FIXED_WINDOW_INCR_LUA, 1, key, String(windowSeconds))) as [number, number];
    const count = Number(raw?.[0] ?? 0);
    const ttlRaw = Number(raw?.[1] ?? windowSeconds);
    const retryAfterSeconds = ttlRaw < 0 ? windowSeconds : Math.max(1, ttlRaw);
    return count > maxAttempts ? { allowed: false, retryAfterSeconds, reason } : null;
  }
  const pipeline = redis.pipeline();
  pipeline.set(key, 0, 'EX', windowSeconds, 'NX');
  pipeline.incr(key);
  pipeline.ttl(key);
  const results = await pipeline.exec();
  if (!results || results.some(([err]) => err !== null)) {
    throw new Error('Redis registration rate-limit pipeline failed');
  }
  const count = Number(results[1]?.[1] ?? 0);
  const ttlRaw = Number(results[2]?.[1] ?? windowSeconds);
  if (ttlRaw < 0) {
    await redis.expire(key, windowSeconds);
  }
  const retryAfterSeconds = ttlRaw < 0 ? windowSeconds : Math.max(1, ttlRaw);
  if (count > maxAttempts) {
    return { allowed: false, retryAfterSeconds, reason };
  }
  return null;
}

export async function consumeRegistrationRateLimit(
  ip: string | null
): Promise<LoginRateLimitCheckResult> {
  const normIp = normalizeLoginIp(ip);
  const useGlobal = usesGlobalCounter(ip);

  const redis = redisUserStore.getRedisClient();
  const prefix = redisUserStore.getKeyPrefix();

  if (redis) {
    try {
      if (normIp) {
        const ipKey = `${prefix}register_attempts:ip:${normIp}`;
        const blocked = await consumeRedisFixedWindow(
          redis,
          ipKey,
          REGISTER_WINDOW_SECONDS,
          REGISTER_MAX_ATTEMPTS_PER_IP,
          'ip'
        );
        if (blocked) return blocked;
      }

      if (useGlobal) {
        const globalKey = `${prefix}register_attempts:${GLOBAL_ATTEMPTS_KEY}`;
        const blocked = await consumeRedisFixedWindow(
          redis,
          globalKey,
          REGISTER_GLOBAL_WINDOW_SECONDS,
          REGISTER_GLOBAL_MAX_ATTEMPTS,
          'global'
        );
        if (blocked) return blocked;
      }

      return { allowed: true, retryAfterSeconds: 0 };
    } catch (err) {
      return failClosed('LoginRateLimiter', 'consumeRegistrationRateLimit', err);
    }
  }

  cleanStaleAttempts();
  const now = Date.now();
  const expiresAt = now + REGISTER_WINDOW_SECONDS * 1000;

  if (normIp) {
    const key = `register:ip:${normIp}`;
    const existing = inMemoryAttempts.get(key);
    const entry: AttemptEntry =
      existing && now < existing.expiresAt
        ? { count: existing.count + 1, expiresAt: existing.expiresAt }
        : { count: 1, expiresAt };
    inMemoryAttempts.set(key, entry);
    if (entry.count > REGISTER_MAX_ATTEMPTS_PER_IP) {
      const retryAfter = Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
      return { allowed: false, retryAfterSeconds: retryAfter, reason: 'ip' };
    }
  }

  if (useGlobal) {
    const existing = inMemoryAttempts.get(REGISTER_GLOBAL_ATTEMPTS_KEY);
    const entry: AttemptEntry =
      existing && now < existing.expiresAt
        ? { count: existing.count + 1, expiresAt: existing.expiresAt }
        : { count: 1, expiresAt: now + REGISTER_GLOBAL_WINDOW_SECONDS * 1000 };
    inMemoryAttempts.set(REGISTER_GLOBAL_ATTEMPTS_KEY, entry);
    if (entry.count > REGISTER_GLOBAL_MAX_ATTEMPTS) {
      const retryAfter = Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
      return { allowed: false, retryAfterSeconds: retryAfter, reason: 'global' };
    }
  }

  return { allowed: true, retryAfterSeconds: 0 };
}

/**
 * Resets all in-memory login rate limit state (useful for test isolation).
 */
export function resetLoginRateLimiterStore(): void {
  inMemoryAttempts.clear();
}

// ---------------------------------------------------------------------------------------------------------
// Mailed links: password reset and email verification
// ---------------------------------------------------------------------------------------------------------

export type MailLinkAction = 'reset-request' | 'verify-resend' | 'reset-confirm' | 'verify-confirm';

export const MAIL_LINK_WINDOW_SECONDS = 600;
/** Mails per address (reset) or account (verification) in one window; the same for known and unknown addresses. */
export const MAIL_LINK_MAX_PER_SUBJECT = 3;
export const MAIL_LINK_MAX_PER_IP = 10;
/** Uses of a link per client in one window; a token is 256 random bits, so this only bounds the load. */
export const MAIL_LINK_CONFIRM_MAX_PER_IP = 30;
export const MAIL_LINK_GLOBAL_MAX = 300;

interface MailLimit {
  key: string;
  max: number;
  windowSeconds: number;
  reason: 'email' | 'ip' | 'global';
}

function memoryWindow(key: string, max: number, windowSeconds: number, reason: MailLimit['reason']): LoginRateLimitCheckResult | null {
  const now = Date.now();
  const existing = inMemoryAttempts.get(key);
  const entry: AttemptEntry =
    existing && now < existing.expiresAt
      ? { count: existing.count + 1, expiresAt: existing.expiresAt }
      : { count: 1, expiresAt: now + windowSeconds * 1000 };
  inMemoryAttempts.set(key, entry);
  if (entry.count <= max) return null;
  return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((entry.expiresAt - now) / 1000)), reason };
}

/**
 * Counts one request for a mailed-link action against its limits and says whether it may go on. The subject (an email
 * address or an account id) is counted whether or not an account exists, so the limit tells nothing about accounts; it is
 * kept as a hash. A client that cannot be attributed (`ip` null) shares one coarse counter instead of a per-client one.
 */
export async function consumeMailLinkRateLimit(
  action: MailLinkAction,
  ip: string | null,
  subject: string | null
): Promise<LoginRateLimitCheckResult> {
  const confirming = action === 'reset-confirm' || action === 'verify-confirm';
  const normIp = normalizeLoginIp(ip);
  const limits: MailLimit[] = [];
  if (subject) {
    limits.push({
      key: `mail_link:${action}:subject:${sha256(subject.toLowerCase().trim())}`,
      max: MAIL_LINK_MAX_PER_SUBJECT,
      windowSeconds: MAIL_LINK_WINDOW_SECONDS,
      reason: 'email',
    });
  }
  if (normIp) {
    limits.push({
      key: `mail_link:${action}:ip:${normIp}`,
      max: confirming ? MAIL_LINK_CONFIRM_MAX_PER_IP : MAIL_LINK_MAX_PER_IP,
      windowSeconds: MAIL_LINK_WINDOW_SECONDS,
      reason: 'ip',
    });
  }
  if (usesGlobalCounter(ip)) {
    limits.push({ key: `mail_link:${action}:global`, max: MAIL_LINK_GLOBAL_MAX, windowSeconds: MAIL_LINK_WINDOW_SECONDS, reason: 'global' });
  }
  return consumeLimits(limits);
}

/** Counts one request against each limit in turn; the first one that is over its maximum answers. */
async function consumeLimits(limits: readonly MailLimit[]): Promise<LoginRateLimitCheckResult> {
  const redis = redisUserStore.getRedisClient();
  const prefix = redisUserStore.getKeyPrefix();
  for (const limit of limits) {
    let blocked: LoginRateLimitCheckResult | null;
    if (redis) {
      try {
        blocked = await consumeRedisFixedWindow(redis, `${prefix}${limit.key}`, limit.windowSeconds, limit.max, limit.reason);
      } catch (err) {
        return failClosed('LoginRateLimiter', 'consumeLimits', err);
      }
    } else {
      blocked = memoryWindow(limit.key, limit.max, limit.windowSeconds, limit.reason);
    }
    if (blocked) return blocked;
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

// ---------------------------------------------------------------------------------------------------------
// Verification mails: the link a sign-up and a resend send
// ---------------------------------------------------------------------------------------------------------

export const VERIFY_MAIL_PAIR_WINDOW_SECONDS = 60;
/** Verification mails one address may be sent in a minute at the request of one client (entry 288 of docs/policy-decisions.md). */
export const VERIFY_MAIL_MAX_PER_ADDRESS_AND_IP = 2;
export const VERIFY_MAIL_DAY_SECONDS = 24 * 60 * 60;
/** Verification mails one address is sent in a day, whoever asks and by whatever route (a sign-up, a resend). */
export const VERIFY_MAIL_MAX_PER_ADDRESS_PER_DAY = 5;

/**
 * Counts one sign-up for the mail it may send against its limits: per address and client two a minute, and per address,
 * whatever the client, as many as a reset mail (`MAIL_LINK_MAX_PER_SUBJECT` in `MAIL_LINK_WINDOW_SECONDS`), so that many clients
 * cannot fill one mailbox or the day's mail budget with one address. The address is counted whether or not it has an account,
 * so the limit tells nothing about accounts; it is kept as a hash. A client that cannot be attributed (`ip` null) has no pair counter.
 */
export async function consumeVerifyMailRateLimit(ip: string | null, email: string): Promise<LoginRateLimitCheckResult> {
  const hashed = sha256(email.toLowerCase().trim());
  const limits: MailLimit[] = [];
  const normIp = normalizeLoginIp(ip);
  if (normIp) {
    limits.push({
      key: `verify_mail:pair:${hashed}:${normIp}`,
      max: VERIFY_MAIL_MAX_PER_ADDRESS_AND_IP,
      windowSeconds: VERIFY_MAIL_PAIR_WINDOW_SECONDS,
      reason: 'ip',
    });
  }
  limits.push({
    key: `verify_mail:address:${hashed}`,
    max: MAIL_LINK_MAX_PER_SUBJECT,
    windowSeconds: MAIL_LINK_WINDOW_SECONDS,
    reason: 'email',
  });
  return consumeLimits(limits);
}

/**
 * Counts one verification mail against the daily cap of its address. Every verification mail goes through it (the one of a
 * sign-up and the ones of resends), so the cap holds for the address however the mails are asked for. Only a mail that is
 * about to be sent is counted.
 */
export async function consumeVerifyMailDailyCap(email: string): Promise<LoginRateLimitCheckResult> {
  return consumeLimits([
    {
      key: `verify_mail:day:${sha256(email.toLowerCase().trim())}`,
      max: VERIFY_MAIL_MAX_PER_ADDRESS_PER_DAY,
      windowSeconds: VERIFY_MAIL_DAY_SECONDS,
      reason: 'email',
    },
  ]);
}

// ---------------------------------------------------------------------------------------------------------
// Crash reports of the browser (entry 384 of docs/policy-decisions.md)
// ---------------------------------------------------------------------------------------------------------

export const CLIENT_ERROR_WINDOW_SECONDS = 60;
/** Reports one client may send in a minute: a page load sends at most 5, so this covers a few tabs open at once. */
export const CLIENT_ERROR_MAX_PER_IP = 10;
/** Reports all clients that cannot be attributed share in a minute. */
export const CLIENT_ERROR_GLOBAL_MAX = 200;

/** Counts one crash report against the limit of its client (`ip` null: a client that cannot be attributed shares one coarse counter). */
export async function consumeClientErrorRateLimit(ip: string | null): Promise<LoginRateLimitCheckResult> {
  const normIp = normalizeLoginIp(ip);
  const limits: MailLimit[] = [];
  if (normIp) {
    limits.push({ key: `client_error:ip:${normIp}`, max: CLIENT_ERROR_MAX_PER_IP, windowSeconds: CLIENT_ERROR_WINDOW_SECONDS, reason: 'ip' });
  }
  if (usesGlobalCounter(ip)) {
    limits.push({ key: 'client_error:global', max: CLIENT_ERROR_GLOBAL_MAX, windowSeconds: CLIENT_ERROR_WINDOW_SECONDS, reason: 'global' });
  }
  return consumeLimits(limits);
}

// ---------------------------------------------------------------------------------------------------------
// Email address changes (prevents unthrottled address enumeration and spam)
// ---------------------------------------------------------------------------------------------------------

export const EMAIL_CHANGE_WINDOW_SECONDS = 600;
export const EMAIL_CHANGE_MAX_PER_USER = 5;
export const EMAIL_CHANGE_MAX_PER_IP = 10;
export const EMAIL_CHANGE_GLOBAL_MAX = 300;

/** Counts one email-change attempt per signed-in account and per client IP before reauth or email lookup. */
export async function consumeEmailChangeRateLimit(
  ip: string | null,
  userId: string
): Promise<LoginRateLimitCheckResult> {
  const normIp = normalizeLoginIp(ip);
  const limits: MailLimit[] = [
    {
      key: `email_change:user:${sha256(userId)}`,
      max: EMAIL_CHANGE_MAX_PER_USER,
      windowSeconds: EMAIL_CHANGE_WINDOW_SECONDS,
      reason: 'email',
    },
  ];
  if (normIp) {
    limits.push({
      key: `email_change:ip:${normIp}`,
      max: EMAIL_CHANGE_MAX_PER_IP,
      windowSeconds: EMAIL_CHANGE_WINDOW_SECONDS,
      reason: 'ip',
    });
  }
  if (usesGlobalCounter(ip)) {
    limits.push({
      key: 'email_change:global',
      max: EMAIL_CHANGE_GLOBAL_MAX,
      windowSeconds: EMAIL_CHANGE_WINDOW_SECONDS,
      reason: 'global',
    });
  }
  return consumeLimits(limits);
}

// ---------------------------------------------------------------------------------------------------------
// WebAuthn passkey authentication (bounds challenge generation and assertion attempts)
// ---------------------------------------------------------------------------------------------------------

export const PASSKEY_AUTH_WINDOW_SECONDS = 300;
export const PASSKEY_OPTIONS_MAX_PER_IP = 20;
export const PASSKEY_VERIFY_MAX_PER_IP = 15;
export const PASSKEY_AUTH_MAX_PER_EMAIL = 10;
export const PASSKEY_AUTH_GLOBAL_MAX = 300;

/** Counts one passkey sign-in options or verify request per client IP (and optional email hash). */
export async function consumePasskeyAuthRateLimit(
  action: 'options' | 'verify',
  ip: string | null,
  email?: string
): Promise<LoginRateLimitCheckResult> {
  const normIp = normalizeLoginIp(ip);
  const limits: MailLimit[] = [];
  if (email && email.trim().length > 0) {
    limits.push({
      key: `passkey_${action}:email:${sha256(email.toLowerCase().trim())}`,
      max: PASSKEY_AUTH_MAX_PER_EMAIL,
      windowSeconds: PASSKEY_AUTH_WINDOW_SECONDS,
      reason: 'email',
    });
  }
  if (normIp) {
    limits.push({
      key: `passkey_${action}:ip:${normIp}`,
      max: action === 'options' ? PASSKEY_OPTIONS_MAX_PER_IP : PASSKEY_VERIFY_MAX_PER_IP,
      windowSeconds: PASSKEY_AUTH_WINDOW_SECONDS,
      reason: 'ip',
    });
  }
  if (usesGlobalCounter(ip)) {
    limits.push({
      key: `passkey_${action}:global`,
      max: PASSKEY_AUTH_GLOBAL_MAX,
      windowSeconds: PASSKEY_AUTH_WINDOW_SECONDS,
      reason: 'global',
    });
  }
  return consumeLimits(limits);
}
