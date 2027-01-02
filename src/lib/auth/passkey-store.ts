import crypto from 'node:crypto';
import { redisUserStore } from './redis-user-store';
import { failClosed } from './store-unavailable';
import type { PasskeyRecord, PublicPasskeySummary } from './types';
import {
  generateWebAuthnChallenge,
  MAX_PASSKEYS_PER_USER,
  PASSKEY_CHALLENGE_TTL_SECONDS,
} from './webauthn';

export interface PasskeyChallenge {
  challengeId: string;
  challenge: string;
  kind: 'register' | 'login';
  userId?: string;
  rpId: string;
  origin: string;
  createdAt: number;
}

export type CreatePasskeyOutcome =
  | { status: 'ok'; passkey: PasskeyRecord }
  | { status: 'duplicate' }
  | { status: 'limit_reached' };

export type RecordPasskeyUseOutcome = 'ok' | 'not_found' | 'counter_rollback';

/**
 * Atomically registers a passkey credential under `{user}` hash-tagged keys:
 * rejects duplicate credential IDs across all users and enforces `MAX_PASSKEYS_PER_USER`.
 */
export const CREATE_PASSKEY_LUA_SCRIPT = `
-- KEYS[1]: passkey record key (easyconvert:{user}:passkey:<credId>)
-- KEYS[2]: user passkeys set key (easyconvert:{user}:user_passkeys:<userId>)
-- ARGV[1]: credential ID
-- ARGV[2]: serialized PasskeyRecord JSON
-- ARGV[3]: max passkeys per user
if redis.call('EXISTS', KEYS[1]) == 1 then
  return 'duplicate'
end
if redis.call('SCARD', KEYS[2]) >= tonumber(ARGV[3]) then
  return 'limit_reached'
end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('SADD', KEYS[2], ARGV[1])
return 'ok'
`;

/**
 * Atomically verifies passkey ownership and monotonic `signCount` rollback protection, then updates
 * `counter` and `lastUsedAt`. Prevents concurrent assertion replays from accepting the same counter.
 */
export const RECORD_PASSKEY_USE_LUA_SCRIPT = `
-- KEYS[1]: passkey record key
-- ARGV[1]: expected userId
-- ARGV[2]: new counter (integer >= 0)
-- ARGV[3]: current timestamp (ms)
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 'not_found'
end
local rec = cjson.decode(raw)
if rec["userId"] ~= ARGV[1] then
  return 'not_found'
end
local stored = tonumber(rec["counter"]) or 0
local nextCount = tonumber(ARGV[2]) or 0
if (stored > 0 or nextCount > 0) and nextCount <= stored then
  return 'counter_rollback'
end
rec["counter"] = nextCount
rec["lastUsedAt"] = tonumber(ARGV[3])
redis.call('SET', KEYS[1], cjson.encode(rec))
return 'ok'
`;

/**
 * Atomically deletes a passkey only when owned by `userId`.
 */
export const DELETE_PASSKEY_LUA_SCRIPT = `
-- KEYS[1]: passkey record key
-- KEYS[2]: user passkeys set key
-- ARGV[1]: expected userId
-- ARGV[2]: credential ID
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local rec = cjson.decode(raw)
if rec["userId"] ~= ARGV[1] then
  return 0
end
redis.call('DEL', KEYS[1])
redis.call('SREM', KEYS[2], ARGV[2])
return 1
`;

interface LocalChallengeEntry {
  record: PasskeyChallenge;
  expiresAt: number;
}

const localChallenges = new Map<string, LocalChallengeEntry>();
const localPasskeys = new Map<string, PasskeyRecord>();
const localUserPasskeys = new Map<string, Set<string>>();

function cleanExpiredChallenges(): void {
  const now = Date.now();
  for (const [id, entry] of localChallenges.entries()) {
    if (now >= entry.expiresAt) {
      localChallenges.delete(id);
    }
  }
}

function challengeKey(challengeId: string): string {
  return `${redisUserStore.getKeyPrefix()}passkey_challenge:${challengeId}`;
}

export function passkeyRecordKey(credentialId: string): string {
  return `${redisUserStore.getKeyPrefix()}passkey:${credentialId}`;
}

export function userPasskeysIndexKey(userId: string): string {
  return `${redisUserStore.getKeyPrefix()}user_passkeys:${userId}`;
}

/** Strips internal COSE public key and counter fields before sending passkey metadata to clients. */
export function sanitizePasskey(record: PasskeyRecord): PublicPasskeySummary {
  const summary: PublicPasskeySummary = {
    id: record.id,
    label: record.label,
    createdAt: record.createdAt,
  };
  if (record.lastUsedAt !== undefined) summary.lastUsedAt = record.lastUsedAt;
  if (record.transports && record.transports.length > 0) summary.transports = [...record.transports];
  return summary;
}

/** Creates and stores a single-use WebAuthn challenge with a 5-minute TTL. */
export async function createPasskeyChallenge(params: {
  kind: 'register' | 'login';
  rpId: string;
  origin: string;
  userId?: string;
}): Promise<PasskeyChallenge> {
  cleanExpiredChallenges();
  const record: PasskeyChallenge = {
    challengeId: crypto.randomBytes(24).toString('hex'),
    challenge: generateWebAuthnChallenge(),
    kind: params.kind,
    rpId: params.rpId,
    origin: params.origin,
    ...(params.userId ? { userId: params.userId } : {}),
    createdAt: Date.now(),
  };

  const redis = redisUserStore.getRedisClient();
  if (redis) {
    try {
      await redis.setex(challengeKey(record.challengeId), PASSKEY_CHALLENGE_TTL_SECONDS, JSON.stringify(record));
      return record;
    } catch (err) {
      return failClosed('PasskeyStore', 'createPasskeyChallenge', err);
    }
  }

  localChallenges.set(record.challengeId, {
    record,
    expiresAt: record.createdAt + PASSKEY_CHALLENGE_TTL_SECONDS * 1000,
  });
  return record;
}

/** Atomically consumes a WebAuthn challenge (single-use via Redis `GETDEL`). */
export async function consumePasskeyChallenge(challengeId: string): Promise<PasskeyChallenge | null> {
  if (!challengeId || typeof challengeId !== 'string' || challengeId.length > 128) {
    return null;
  }
  cleanExpiredChallenges();

  const redis = redisUserStore.getRedisClient();
  if (redis) {
    let raw: string | null;
    try {
      raw = await redis.getdel(challengeKey(challengeId));
    } catch (err) {
      return failClosed('PasskeyStore', 'consumePasskeyChallenge', err);
    }
    localChallenges.delete(challengeId);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as PasskeyChallenge;
    } catch {
      return null;
    }
  }

  const entry = localChallenges.get(challengeId);
  if (!entry) return null;
  localChallenges.delete(challengeId);
  if (Date.now() >= entry.expiresAt) return null;
  return entry.record;
}

/** Atomically creates a passkey credential, enforcing global credential uniqueness and per-user cap (10). */
export async function createPasskey(record: PasskeyRecord): Promise<CreatePasskeyOutcome> {
  const redis = redisUserStore.getRedisClient();
  if (redis) {
    try {
      const outcome = String(
        await redis.eval(
          CREATE_PASSKEY_LUA_SCRIPT,
          2,
          passkeyRecordKey(record.id),
          userPasskeysIndexKey(record.userId),
          record.id,
          JSON.stringify(record),
          String(MAX_PASSKEYS_PER_USER)
        )
      );
      if (outcome === 'duplicate') return { status: 'duplicate' };
      if (outcome === 'limit_reached') return { status: 'limit_reached' };
      return { status: 'ok', passkey: record };
    } catch (err) {
      return failClosed('PasskeyStore', 'createPasskey', err);
    }
  }

  if (localPasskeys.has(record.id)) {
    return { status: 'duplicate' };
  }
  const existingSet = localUserPasskeys.get(record.userId) ?? new Set<string>();
  if (existingSet.size >= MAX_PASSKEYS_PER_USER) {
    return { status: 'limit_reached' };
  }
  localPasskeys.set(record.id, { ...record });
  existingSet.add(record.id);
  localUserPasskeys.set(record.userId, existingSet);
  return { status: 'ok', passkey: record };
}

/** Looks up a stored passkey by its base64url credential ID. */
export async function findPasskeyById(credentialId: string): Promise<PasskeyRecord | null> {
  if (!credentialId || typeof credentialId !== 'string') return null;

  const redis = redisUserStore.getRedisClient();
  if (redis) {
    try {
      const raw = await redis.get(passkeyRecordKey(credentialId));
      return raw ? (JSON.parse(raw) as PasskeyRecord) : null;
    } catch (err) {
      return failClosed('PasskeyStore', 'findPasskeyById', err);
    }
  }

  const found = localPasskeys.get(credentialId);
  return found ? { ...found } : null;
}

/** Lists all passkeys belonging to `userId`, ordered by creation time ascending. */
export async function listPasskeysForUser(userId: string): Promise<PasskeyRecord[]> {
  if (!userId || typeof userId !== 'string') return [];

  const redis = redisUserStore.getRedisClient();
  if (redis) {
    try {
      const ids = await redis.smembers(userPasskeysIndexKey(userId));
      if (ids.length === 0) return [];
      const keys = ids.map((id) => passkeyRecordKey(id));
      const raws = await redis.mget(...keys);
      const records: PasskeyRecord[] = [];
      for (const raw of raws) {
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw) as PasskeyRecord;
          if (parsed && parsed.userId === userId) {
            records.push(parsed);
          }
        } catch {
          // Skip malformed stored passkey entries
        }
      }
      return records.sort((a, b) => a.createdAt - b.createdAt);
    } catch (err) {
      return failClosed('PasskeyStore', 'listPasskeysForUser', err);
    }
  }

  const ids = localUserPasskeys.get(userId);
  if (!ids || ids.size === 0) return [];
  const records: PasskeyRecord[] = [];
  for (const id of ids) {
    const rec = localPasskeys.get(id);
    if (rec && rec.userId === userId) {
      records.push({ ...rec });
    }
  }
  return records.sort((a, b) => a.createdAt - b.createdAt);
}

/** Atomically enforces monotonic `signCount` rollback protection and updates `counter` + `lastUsedAt`. */
export async function recordPasskeyUse(
  credentialId: string,
  expectedUserId: string,
  newCounter: number,
  now: number = Date.now()
): Promise<RecordPasskeyUseOutcome> {
  if (!credentialId || !expectedUserId || !Number.isInteger(newCounter) || newCounter < 0) {
    return 'not_found';
  }

  const redis = redisUserStore.getRedisClient();
  if (redis) {
    try {
      const result = String(
        await redis.eval(
          RECORD_PASSKEY_USE_LUA_SCRIPT,
          1,
          passkeyRecordKey(credentialId),
          expectedUserId,
          String(newCounter),
          String(now)
        )
      );
      if (result === 'ok' || result === 'counter_rollback') return result;
      return 'not_found';
    } catch (err) {
      return failClosed('PasskeyStore', 'recordPasskeyUse', err);
    }
  }

  const existing = localPasskeys.get(credentialId);
  if (!existing || existing.userId !== expectedUserId) return 'not_found';
  if ((existing.counter > 0 || newCounter > 0) && newCounter <= existing.counter) {
    return 'counter_rollback';
  }
  localPasskeys.set(credentialId, {
    ...existing,
    counter: newCounter,
    lastUsedAt: now,
  });
  return 'ok';
}

/** Atomically deletes a single passkey owned by `userId`. Returns false when absent or owned by another user. */
export async function deletePasskey(userId: string, credentialId: string): Promise<boolean> {
  if (!userId || !credentialId) return false;

  const redis = redisUserStore.getRedisClient();
  if (redis) {
    try {
      const removed = Number(
        await redis.eval(
          DELETE_PASSKEY_LUA_SCRIPT,
          2,
          passkeyRecordKey(credentialId),
          userPasskeysIndexKey(userId),
          userId,
          credentialId
        )
      );
      return removed === 1;
    } catch (err) {
      return failClosed('PasskeyStore', 'deletePasskey', err);
    }
  }

  const existing = localPasskeys.get(credentialId);
  if (!existing || existing.userId !== userId) return false;
  localPasskeys.delete(credentialId);
  const set = localUserPasskeys.get(userId);
  if (set) {
    set.delete(credentialId);
    if (set.size === 0) localUserPasskeys.delete(userId);
  }
  return true;
}

/** Deletes all passkeys and index entries belonging to `userId` (used during account erasure and handover). */
export async function deleteAllPasskeysForUser(userId: string): Promise<void> {
  if (!userId) return;

  const redis = redisUserStore.getRedisClient();
  if (redis) {
    try {
      const indexKey = userPasskeysIndexKey(userId);
      const ids = typeof redis.smembers === 'function' ? await redis.smembers(indexKey) : [];
      const keysToDelete = [indexKey, ...ids.map((id) => passkeyRecordKey(id))];
      await redis.del(...keysToDelete);
    } catch (err) {
      return failClosed('PasskeyStore', 'deleteAllPasskeysForUser', err);
    }
  }

  const ids = localUserPasskeys.get(userId);
  if (ids) {
    for (const id of ids) {
      localPasskeys.delete(id);
    }
    localUserPasskeys.delete(userId);
  }
}

/** Clears in-memory passkey and challenge state (test isolation). */
export function resetPasskeyStore(): void {
  localChallenges.clear();
  localPasskeys.clear();
  localUserPasskeys.clear();
}

redisUserStore.onDeleteUser(deleteAllPasskeysForUser);
redisUserStore.onResetStore(resetPasskeyStore);
