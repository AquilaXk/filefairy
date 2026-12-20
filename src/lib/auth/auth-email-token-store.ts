import crypto from 'node:crypto';
import { readConfigVar } from '../config';
import { hmacSha256, sha256 } from './crypto';
import { redisUserStore } from './redis-user-store';
import { failClosed } from './store-unavailable';

/**
 * Single-use tokens that a mail carries: the password reset link (valid 10 minutes) and the email verification link
 * (valid 24 hours). Only a hash is stored, as for API key secrets: HMAC-SHA256 under `KEY_HASH_PEPPER` (the previous
 * pepper still verifies during a rotation), so a copy of the store cannot be turned into a working link. The token is 256
 * random bits, so the hash needs no slow function.
 *
 * Per account and purpose only the newest token is valid: issuing replaces the previous one. Using a token deletes it in
 * the same atomic step that reads it, so two requests with one token cannot both succeed.
 */

export type AuthTokenPurpose = 'reset' | 'verify';

export const AUTH_TOKEN_TTL_SECONDS: Readonly<Record<AuthTokenPurpose, number>> = {
  reset: 10 * 60,
  verify: 24 * 60 * 60,
};

const PURPOSES = Object.keys(AUTH_TOKEN_TTL_SECONDS) as AuthTokenPurpose[];
const TOKEN_BYTES = 32;
/** 32 bytes as unpadded base64url. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const HASH_LABEL = 'easyconvert:auth-token:v1:';

export interface AuthTokenSubject {
  userId: string;
  email: string;
}

interface MemoryToken extends AuthTokenSubject {
  expiresAt: number;
}

const ISSUE_LUA = `
-- KEYS[1]: new token key, KEYS[2]: the account's pointer to its newest token
-- ARGV[1]: payload JSON, ARGV[2]: ttl seconds, ARGV[3]: token hash
-- Returns the previously pointed token hash (if any) so the caller deletes it by explicit key.
local old = redis.call('GET', KEYS[2])
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
redis.call('SET', KEYS[2], ARGV[3], 'EX', tonumber(ARGV[2]))
return old
`;

const CONSUME_TOKEN_LUA = `
-- KEYS[1]: token key
local raw = redis.call('GET', KEYS[1])
if not raw then return nil end
redis.call('DEL', KEYS[1])
return raw
`;

const CLEAR_POINTER_LUA = `
-- KEYS[1]: the account's pointer key; ARGV[1]: consumed token hash
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const CONSUME_BY_HASH_LUA = `
-- KEYS[1]: token key, KEYS[2]: pointer key; ARGV[1]: token hash
redis.call('DEL', KEYS[1])
if redis.call('GET', KEYS[2]) == ARGV[1] then redis.call('DEL', KEYS[2]) end
return 1
`;

const memoryTokens = new Map<string, MemoryToken>();
const memoryPointers = new Map<string, string>();

function pepperHashes(purpose: AuthTokenPurpose, token: string): string[] {
  const material = `${HASH_LABEL}${purpose}:${token}`;
  const pepper = readConfigVar('KEY_HASH_PEPPER');
  if (!pepper) {
    if (readConfigVar('NODE_ENV') === 'production') throw new Error('KEY_HASH_PEPPER is required in production');
    return [sha256(material)];
  }
  const hashes = [hmacSha256(pepper, material)];
  const previous = readConfigVar('KEY_HASH_PEPPER_PREVIOUS');
  if (previous) hashes.push(hmacSha256(previous, material));
  return hashes;
}

const tokenKey = (purpose: AuthTokenPurpose, hash: string) => `${redisUserStore.getKeyPrefix()}auth_token:${purpose}:${hash}`;
const pointerKey = (purpose: AuthTokenPurpose, userId: string) =>
  `${redisUserStore.getKeyPrefix()}auth_token_user:${purpose}:${userId}`;

/** Whether `value` has the shape of a token this store issues; anything else cannot be one. */
export function isAuthTokenShape(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_SHAPE.test(value);
}

/** Makes a token for the account and returns it; this is the only time the token exists in the clear. */
export async function issueAuthToken(purpose: AuthTokenPurpose, subject: AuthTokenSubject): Promise<string> {
  const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  const [hash] = pepperHashes(purpose, token);
  const ttl = AUTH_TOKEN_TTL_SECONDS[purpose];
  const redis = redisUserStore.getRedisClient();
  if (redis) {
    try {
      const old = await redis.eval(
        ISSUE_LUA,
        2,
        tokenKey(purpose, hash),
        pointerKey(purpose, subject.userId),
        JSON.stringify(subject),
        String(ttl),
        hash
      );
      if (typeof old === 'string' && old.length > 0 && old !== hash) {
        await redis.del(tokenKey(purpose, old));
      }
      return token;
    } catch (error) {
      return failClosed('AuthEmailTokenStore', 'issueAuthToken', error);
    }
  }
  const pointer = pointerKey(purpose, subject.userId);
  const old = memoryPointers.get(pointer);
  if (old) memoryTokens.delete(tokenKey(purpose, old));
  memoryTokens.set(tokenKey(purpose, hash), { ...subject, expiresAt: Date.now() + ttl * 1000 });
  memoryPointers.set(pointer, hash);
  return token;
}

function parseSubject(raw: string): AuthTokenSubject | null {
  try {
    const data = JSON.parse(raw) as Partial<AuthTokenSubject>;
    return typeof data.userId === 'string' && typeof data.email === 'string' ? { userId: data.userId, email: data.email } : null;
  } catch {
    return null;
  }
}

async function consumeHash(purpose: AuthTokenPurpose, hash: string): Promise<AuthTokenSubject | null> {
  const redis = redisUserStore.getRedisClient();
  if (redis) {
    try {
      const raw = await redis.eval(CONSUME_TOKEN_LUA, 1, tokenKey(purpose, hash));
      if (typeof raw !== 'string') return null;
      const subject = parseSubject(raw);
      if (subject) {
        await redis.eval(CLEAR_POINTER_LUA, 1, pointerKey(purpose, subject.userId), hash).catch(() => undefined);
      }
      return subject;
    } catch (error) {
      return failClosed('AuthEmailTokenStore', 'consumeHash', error);
    }
  }
  const key = tokenKey(purpose, hash);
  const entry = memoryTokens.get(key);
  if (!entry) return null;
  memoryTokens.delete(key);
  if (memoryPointers.get(pointerKey(purpose, entry.userId)) === hash) memoryPointers.delete(pointerKey(purpose, entry.userId));
  return Date.now() < entry.expiresAt ? { userId: entry.userId, email: entry.email } : null;
}

/** Reads a valid token without deleting it so idempotent actions can consume it only after persisting the update. */
export async function peekAuthToken(
  purpose: AuthTokenPurpose,
  token: string
): Promise<{ subject: AuthTokenSubject; hash: string } | null> {
  if (!isAuthTokenShape(token)) return null;
  const redis = redisUserStore.getRedisClient();
  for (const hash of pepperHashes(purpose, token)) {
    const key = tokenKey(purpose, hash);
    if (redis) {
      let raw: string | null;
      try {
        raw = await redis.get(key);
      } catch (error) {
        return failClosed('AuthEmailTokenStore', 'peekAuthToken', error);
      }
      const subject = typeof raw === 'string' ? parseSubject(raw) : null;
      if (subject) return { subject, hash };
      continue;
    }
    const entry = memoryTokens.get(key);
    if (!entry) continue;
    if (Date.now() < entry.expiresAt) {
      return { subject: { userId: entry.userId, email: entry.email }, hash };
    }
    memoryTokens.delete(key);
    if (memoryPointers.get(pointerKey(purpose, entry.userId)) === hash) {
      memoryPointers.delete(pointerKey(purpose, entry.userId));
    }
  }
  return null;
}

/** Deletes a previously peeked token and clears its per-user pointer if it still points to this hash. */
export async function consumeAuthTokenByHash(
  purpose: AuthTokenPurpose,
  hash: string,
  userId: string
): Promise<void> {
  const key = tokenKey(purpose, hash);
  const pointer = pointerKey(purpose, userId);
  const redis = redisUserStore.getRedisClient();
  if (redis) {
    try {
      await redis.eval(CONSUME_BY_HASH_LUA, 2, key, pointer, hash);
      return;
    } catch (error) {
      return failClosed('AuthEmailTokenStore', 'consumeAuthTokenByHash', error);
    }
  }
  memoryTokens.delete(key);
  if (memoryPointers.get(pointer) === hash) {
    memoryPointers.delete(pointer);
  }
}

/** Uses up the token: the account it was issued for, or null when it is unknown, used or expired. A token works once. */
export async function consumeAuthToken(purpose: AuthTokenPurpose, token: string): Promise<AuthTokenSubject | null> {
  if (!isAuthTokenShape(token)) return null;
  for (const hash of pepperHashes(purpose, token)) {
    const subject = await consumeHash(purpose, hash);
    if (subject) return subject;
  }
  return null;
}

/** Deletes every token of the account, for the erasure of the account. */
export async function deleteAuthTokensOfUser(userId: string): Promise<void> {
  const redis = redisUserStore.getRedisClient();
  for (const purpose of PURPOSES) {
    const pointer = pointerKey(purpose, userId);
    if (redis) {
      try {
        const hash = await redis.get(pointer);
        await redis.del(...(hash ? [tokenKey(purpose, hash), pointer] : [pointer]));
      } catch (error) {
        return failClosed('AuthEmailTokenStore', 'deleteAuthTokensOfUser', error);
      }
    }
    const hash = memoryPointers.get(pointer);
    if (hash) memoryTokens.delete(tokenKey(purpose, hash));
    memoryPointers.delete(pointer);
  }
}

/** Forgets every in-memory token; for tests. */
export function resetAuthTokenMemory(): void {
  memoryTokens.clear();
  memoryPointers.clear();
}
