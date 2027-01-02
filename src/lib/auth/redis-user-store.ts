import crypto from 'node:crypto';
import Redis from 'ioredis';
import { createConfiguredRedisClientForRole, hasConfiguredRedisForRole, resolveRedisPort } from '../redis/client-factory';
import { readyGatedRedis } from '../redis/when-ready';
import { scanClusterSafe } from '../redis/cluster-ops';
import type { AuthProvider, User, UserRecord, UserRecordUpdates, UserTier } from './types';
import { failClosed } from './store-unavailable';
import {
  applyUserEmailChange,
  applyUserRecordUpdates,
  assertUserTextLengths,
  claimUserRecordForPurge,
  computeNextSessionVersion,
  evaluateTotpStepConsumption,
  evaluateTwoFactorChallengeConsumption,
  isEligibleForUnverifiedPurge,
  normalizeUserEmail,
  parseStoredUserRecord,
  resolveCurrentUserTier,
  sanitizeUserRecord,
  type TotpStepConsumption,
  type TwoFactorChallengeConsumption,
} from './user-mutations';

export type { TotpStepConsumption, TwoFactorChallengeConsumption };

export interface RedisUserStoreOptions {
  redisHost?: string;
  redisPort?: number;
  redisUrl?: string;
  keyPrefix?: string;
  redisClient?: Redis;
}

/**
 * Enterprise Distributed Atomic Lua Scripts for User Records and Quotas.
 */
export const CREATE_USER_LUA_SCRIPT = `
-- KEYS[1]: email index key (e.g. easyconvert:{user}:emailIndex:user@example.com)
-- KEYS[2]: user record key (e.g. easyconvert:{user}:userId)
-- ARGV[1]: user ID
-- ARGV[2]: serialized user JSON
-- ARGV[3]: user key TTL in seconds (optional, 0 for infinite)
local exists = redis.call('EXISTS', KEYS[1])
if exists == 1 then
  return 0
end
redis.call('SET', KEYS[1], ARGV[1])
if tonumber(ARGV[3]) > 0 then
  redis.call('SETEX', KEYS[2], tonumber(ARGV[3]), ARGV[2])
else
  redis.call('SET', KEYS[2], ARGV[2])
end
return 1
`;

/**
 * Atomically creates a user record with both an email index and a GitHub ID index.
 * Returns 1 on success, 0 when the email is already taken, or -1 when the GitHub ID is already bound.
 */
export const CREATE_USER_WITH_GITHUB_LUA_SCRIPT = `
-- KEYS[1]: email index key
-- KEYS[2]: user record key
-- KEYS[3]: github index key
-- ARGV[1]: user ID
-- ARGV[2]: serialized user JSON
if redis.call('EXISTS', KEYS[1]) == 1 then
  return 0
end
if redis.call('EXISTS', KEYS[3]) == 1 then
  return -1
end
redis.call('SET', KEYS[1], ARGV[1])
redis.call('SET', KEYS[3], ARGV[1])
redis.call('SET', KEYS[2], ARGV[2])
return 1
`;

/**
 * Atomically binds a GitHub ID to an existing user record while preserving uniqueness and monotonic sessionVersion.
 * Returns 1 on success, 0 when the user is missing, or -1 when another account already holds the GitHub ID.
 */
export const LINK_GITHUB_LUA_SCRIPT = `
-- KEYS[1]: user record key
-- KEYS[2]: github index key
-- KEYS[3]: session version counter key
-- ARGV[1]: user ID
-- ARGV[2]: github ID
-- ARGV[3]: serialized partial updates JSON
-- ARGV[4]: current timestamp (ms)
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local owner = redis.call('GET', KEYS[2])
if owner and owner ~= ARGV[1] then
  return -1
end
local user = cjson.decode(raw)
if user["githubId"] and user["githubId"] ~= ARGV[2] then
  return -1
end
local updates = cjson.decode(ARGV[3])
if user["erasingAt"] ~= nil then
  return 0
end
if user["purgingAt"] ~= nil and updates["emailVerified"] == true then
  return 0
end
for k, v in pairs(updates) do
  if v == cjson.null then
    user[k] = nil
  else
    user[k] = v
  end
end
user["githubId"] = ARGV[2]
local liveVersion = tonumber(redis.call('GET', KEYS[3]))
if liveVersion and (tonumber(user["sessionVersion"]) or 1) < liveVersion then
  user["sessionVersion"] = liveVersion
end
user["updatedAt"] = tonumber(ARGV[4])
redis.call('SET', KEYS[2], ARGV[1])
redis.call('SET', KEYS[1], cjson.encode(user))
return 1
`;

/**
 * Moves an account to a new address in one step: a taken address, or an account that is gone, leaves every key untouched.
 * A changed address is unverified until its owner confirms it.
 */
export const CHANGE_EMAIL_LUA_SCRIPT = `
-- KEYS[1]: user record key
-- KEYS[2]: old email index key
-- KEYS[3]: new email index key
-- ARGV[1]: user ID
-- ARGV[2]: new normalized email
-- ARGV[3]: current timestamp
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local indexOwner = redis.call('GET', KEYS[3])
if indexOwner and indexOwner ~= ARGV[1] then
  return -1
end
local user = cjson.decode(raw)
redis.call('DEL', KEYS[2])
redis.call('SET', KEYS[3], ARGV[1])
user["email"] = ARGV[2]
user["emailVerified"] = false
user["verifiedAt"] = nil
user["unverifiedSince"] = tonumber(ARGV[3])
user["updatedAt"] = tonumber(ARGV[3])
redis.call('SET', KEYS[1], cjson.encode(user))
return 1
`;

export const UPDATE_USER_LUA_SCRIPT = `
-- KEYS[1]: user record key
-- KEYS[2]: session version counter key
-- ARGV[1]: serialized partial updates JSON
-- ARGV[2]: current timestamp
local raw = redis.call('GET', KEYS[1])
if not raw then
  return nil
end
local user = cjson.decode(raw)
local updates = cjson.decode(ARGV[1])
-- An account the purge of unverified accounts has claimed can no longer be confirmed (CLAIM_UNVERIFIED_FOR_PURGE_LUA_SCRIPT).
if user["purgingAt"] and updates["emailVerified"] == true then
  return nil
end
for k, v in pairs(updates) do
  if v == cjson.null then
    user[k] = nil
  else
    user[k] = v
  end
end
local liveVersion = tonumber(redis.call('GET', KEYS[2]))
if liveVersion and (tonumber(user["sessionVersion"]) or 1) < liveVersion then
  user["sessionVersion"] = liveVersion
end
user["updatedAt"] = tonumber(ARGV[2])
local updatedRaw = cjson.encode(user)
redis.call('SET', KEYS[1], updatedRaw)
return updatedRaw
`;

/**
 * Replaces the password hash of an account only while it is still the one that was checked (a sign-in that upgrades a hash to the
 * current iterations must not undo a password changed in between).
 */
export const REPLACE_PASSWORD_HASH_LUA_SCRIPT = `
-- KEYS[1]: user record key
-- KEYS[2]: session version counter key
-- ARGV[1]: the hash that was checked
-- ARGV[2]: serialized new fields (passwordHash, salt, passwordIterations)
-- ARGV[3]: current timestamp
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local user = cjson.decode(raw)
if user["passwordHash"] ~= ARGV[1] then
  return 0
end
local fields = cjson.decode(ARGV[2])
for k, v in pairs(fields) do
  user[k] = v
end
local liveVersion = tonumber(redis.call('GET', KEYS[2]))
if liveVersion and (tonumber(user["sessionVersion"]) or 1) < liveVersion then
  user["sessionVersion"] = liveVersion
end
user["updatedAt"] = tonumber(ARGV[3])
redis.call('SET', KEYS[1], cjson.encode(user))
return 1
`;

/**
 * Claims an account for the purge of unverified accounts only while it is still unverified and was made at or before the cutoff: the
 * check and the mark are one step, so an address confirmed a moment earlier is never claimed, and once the mark is set the account's
 * confirmation is refused (UPDATE_USER_LUA_SCRIPT). A claimed account answers 1 again, so a purge that stopped halfway can go on.
 */
export const CLAIM_UNVERIFIED_FOR_PURGE_LUA_SCRIPT = `
-- KEYS[1]: user record key
-- ARGV[1]: cutoff, the newest creation time (ms) that may be claimed
-- ARGV[2]: current timestamp (ms)
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local user = cjson.decode(raw)
if user["emailVerified"] == true or (user["provider"] == "google" and user["emailVerified"] ~= false) then
  return 0
end
if user["provider"] == "github" and user["emailVerified"] ~= false then
  return 0
end
local unverifiedSince = math.max(tonumber(user["createdAt"]) or 0, tonumber(user["unverifiedSince"]) or 0)
if unverifiedSince > tonumber(ARGV[1]) then
  return 0
end
if not user["purgingAt"] then
  user["purgingAt"] = tonumber(ARGV[2])
  redis.call('SET', KEYS[1], cjson.encode(user))
end
return 1
`;

export const RECORD_CONVERSION_LUA_SCRIPT = `
-- KEYS[1]: user record key
-- ARGV[1]: current timestamp
local raw = redis.call('GET', KEYS[1])
if not raw then
  return nil
end
local user = cjson.decode(raw)
local currentCount = tonumber(user["conversionsCount"]) or 0
user["conversionsCount"] = currentCount + 1
user["updatedAt"] = tonumber(ARGV[1])
local updatedRaw = cjson.encode(user)
redis.call('SET', KEYS[1], updatedRaw)
return updatedRaw
`;

export const RAISE_SESSION_VERSION_LUA = `
-- KEYS[1]: session version key
-- KEYS[2]: user record key
-- ARGV[1]: the version every issued token already carries at least (floor)
-- ARGV[2]: current timestamp (ms)
local current = tonumber(redis.call('GET', KEYS[1])) or 1
local base = math.max(current, tonumber(ARGV[1]) or 1)
local rawUser = redis.call('GET', KEYS[2])
local user = nil
if rawUser then
  user = cjson.decode(rawUser)
  base = math.max(base, tonumber(user["sessionVersion"]) or 1)
end
local nextVersion = base + 1
redis.call('SET', KEYS[1], nextVersion)
if user then
  user["sessionVersion"] = nextVersion
  user["updatedAt"] = tonumber(ARGV[2])
  redis.call('SET', KEYS[2], cjson.encode(user))
end
return nextVersion
`;

/**
 * Atomically consumes a two-factor sign-in challenge JTI and advances `twoFactorLastUsedStep` monotonically.
 * Prevents concurrent or replayed sign-in completions from reusing either the challenge token or the TOTP step.
 */
export const CONSUME_TWO_FACTOR_CHALLENGE_LUA_SCRIPT = `
-- KEYS[1]: user record key
-- KEYS[2]: session version key
-- KEYS[3]: revoked jti key
-- ARGV[1]: accepted TOTP step (integer)
-- ARGV[2]: sessionVersionAtChallenge (integer)
-- ARGV[3]: jti revocation TTL in seconds (integer >= 1)
-- ARGV[4]: current timestamp (ms)
if redis.call('EXISTS', KEYS[3]) == 1 then
  return 'replayed_jti'
end
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 'invalid_state'
end
local user = cjson.decode(raw)
if user["suspendedAt"] ~= nil then
  return 'invalid_state'
end
if user["twoFactorEnabled"] ~= true or not user["twoFactorSecret"] then
  return 'invalid_state'
end
local liveVersion = tonumber(redis.call('GET', KEYS[2])) or 1
local recordVersion = tonumber(user["sessionVersion"]) or 1
local currentVersion = math.max(liveVersion, recordVersion)
if tonumber(ARGV[2]) < currentVersion then
  return 'invalid_state'
end
local step = tonumber(ARGV[1])
local lastStep = tonumber(user["twoFactorLastUsedStep"])
if lastStep ~= nil and step <= lastStep then
  return 'replayed_step'
end
local ttl = math.max(1, math.floor(tonumber(ARGV[3]) or 300))
local claimed = redis.call('SET', KEYS[3], '1', 'EX', ttl, 'NX')
if not claimed then
  return 'replayed_jti'
end
user["twoFactorLastUsedStep"] = step
if currentVersion > recordVersion then
  user["sessionVersion"] = currentVersion
end
user["updatedAt"] = tonumber(ARGV[4])
redis.call('SET', KEYS[1], cjson.encode(user))
return 'ok'
`;

/**
 * Atomically advances `twoFactorLastUsedStep` for an authenticated two-factor reauthentication step
 * (such as changing the email of a Google account with 2FA enabled).
 */
export const CONSUME_TOTP_STEP_LUA_SCRIPT = `
-- KEYS[1]: user record key
-- ARGV[1]: accepted TOTP step (integer)
-- ARGV[2]: current timestamp (ms)
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 'invalid_state'
end
local user = cjson.decode(raw)
if user["suspendedAt"] ~= nil then
  return 'invalid_state'
end
if user["twoFactorEnabled"] ~= true or not user["twoFactorSecret"] then
  return 'invalid_state'
end
local step = tonumber(ARGV[1])
local lastStep = tonumber(user["twoFactorLastUsedStep"])
if lastStep ~= nil and step <= lastStep then
  return 'replayed_step'
end
user["twoFactorLastUsedStep"] = step
user["updatedAt"] = tonumber(ARGV[2])
redis.call('SET', KEYS[1], cjson.encode(user))
return 'ok'
`;

/**
 * Enterprise Distributed User Store.
 * Supports Redis distributed cluster storage with atomic Lua operations. Without Redis it keeps accounts in this process's
 * memory (local development and tests). With a Redis client every step that fails throws AuthStoreUnavailableError and is
 * never answered from memory: a process-local copy would accept a revoked session or a stale session version.
 */
function hasRedisHashTag(prefix: string): boolean {
  let open = prefix.indexOf('{');
  while (open !== -1) {
    const close = prefix.indexOf('}', open + 1);
    if (close === -1) return false;
    if (close > open + 1) return true;
    open = prefix.indexOf('{', close + 1);
  }
  return false;
}

export class RedisUserStore {
  private readonly keyPrefix: string;
  private isConnectedToRedis = false;
  private redisClient: Redis | null = null;
  private readonly distributedUsers: Map<string, UserRecord> = new Map();
  private readonly distributedEmails: Map<string, string> = new Map();
  private readonly distributedGithubIds: Map<string, string> = new Map();
  private readonly revokedJtis: Map<string, number> = new Map();
  private readonly userSessionVersions: Map<string, number> = new Map();
  private readonly deleteUserHooks: Array<(userId: string) => Promise<void>> = [];
  private readonly resetHooks: Array<() => void> = [];

  constructor(options: RedisUserStoreOptions = {}) {
    const rawPrefix = options.keyPrefix || 'easyconvert:{user}:';
    if (!hasRedisHashTag(rawPrefix)) {
      if (rawPrefix.includes('user')) {
        this.keyPrefix = rawPrefix.replace(/user/g, '{user}');
      } else {
        this.keyPrefix = rawPrefix.endsWith(':') ? `${rawPrefix}{user}:` : `${rawPrefix}:{user}:`;
      }
    } else {
      this.keyPrefix = rawPrefix;
    }
    if (options.redisClient) {
      this.redisClient = options.redisClient;
      this.isConnectedToRedis = true;
    } else {
      const port = options.redisPort || resolveRedisPort();

      const failFast = { enableOfflineQueue: false, maxRetriesPerRequest: 1 };
      try {
        if (options.redisUrl) {
          this.redisClient = readyGatedRedis(new Redis(options.redisUrl, failFast));
          this.isConnectedToRedis = true;
        } else if (options.redisHost) {
          this.redisClient = readyGatedRedis(new Redis({ host: options.redisHost, port, ...failFast }));
          this.isConnectedToRedis = true;
        } else if (hasConfiguredRedisForRole('state')) {
          this.redisClient = readyGatedRedis(createConfiguredRedisClientForRole('state', failFast));
          this.isConnectedToRedis = true;
        }
      } catch {
        this.isConnectedToRedis = false;
      }
    }
  }

  public getKeyPrefix(): string {
    return this.keyPrefix;
  }

  public isDistributed(): boolean {
    return this.isConnectedToRedis;
  }

  public setDistributed(enabled: boolean): void {
    this.isConnectedToRedis = enabled;
  }

  public getRedisClient(): Redis | null {
    return this.redisClient;
  }

  public setRedisClient(client: Redis | null): void {
    this.redisClient = client;
    this.isConnectedToRedis = !!client;
  }

  public async ping(): Promise<{ ok: boolean; latencyMs: number }> {
    const start = Date.now();
    if (this.redisClient) {
      try {
        await this.redisClient.ping();
        return { ok: true, latencyMs: Date.now() - start };
      } catch {
        return { ok: false, latencyMs: Date.now() - start };
      }
    }
    return { ok: true, latencyMs: Date.now() - start };
  }

  public sanitizeUser(record: UserRecord): User {
    return sanitizeUserRecord(record);
  }

  public async findById(id: string): Promise<UserRecord | null> {
    if (!id || typeof id !== 'string') return null;

    if (this.redisClient) {
      try {
        const userKey = `${this.keyPrefix}${id}`;
        const raw = await this.redisClient.get(userKey);
        return raw ? resolveCurrentUserTier(JSON.parse(raw)) : null;
      } catch (err) {
        return failClosed('RedisUserStore', 'findById', err);
      }
    }

    const record = this.distributedUsers.get(id);
    return record ? resolveCurrentUserTier(record) : null;
  }

  public async findByEmail(email: string): Promise<UserRecord | null> {
    if (!email || typeof email !== 'string') return null;
    let normalized: string;
    try {
      normalized = normalizeUserEmail(email);
    } catch {
      return null;
    }

    if (this.redisClient) {
      let id: string | null;
      try {
        id = await this.redisClient.get(`${this.keyPrefix}emailIndex:${normalized}`);
      } catch (err) {
        return failClosed('RedisUserStore', 'findByEmail', err);
      }
      return id ? this.findById(id) : null;
    }

    const id = this.distributedEmails.get(normalized);
    const record = id ? this.distributedUsers.get(id) : undefined;
    return record ? resolveCurrentUserTier(record) : null;
  }

  public onDeleteUser(hook: (userId: string) => Promise<void>): void {
    this.deleteUserHooks.push(hook);
  }

  public onResetStore(hook: () => void): void {
    this.resetHooks.push(hook);
  }

  public async findByGithubId(githubId: string): Promise<UserRecord | null> {
    if (!githubId || typeof githubId !== 'string') return null;
    const normalized = githubId.trim();
    if (!normalized) return null;

    if (this.redisClient) {
      let id: string | null;
      try {
        id = await this.redisClient.get(`${this.keyPrefix}githubIndex:${normalized}`);
      } catch (err) {
        return failClosed('RedisUserStore', 'findByGithubId', err);
      }
      if (!id) return null;
      const record = await this.findById(id);
      return record && record.githubId === normalized ? record : null;
    }

    const id = this.distributedGithubIds.get(normalized);
    const record = id ? this.distributedUsers.get(id) : undefined;
    if (!record || record.githubId !== normalized) return null;
    return resolveCurrentUserTier(record);
  }

  public async linkGithubId(
    userId: string,
    githubId: string,
    updates: UserRecordUpdates = {}
  ): Promise<'ok' | 'missing' | 'conflict'> {
    if (!userId || !githubId || typeof githubId !== 'string') return 'missing';
    const normalizedGithubId = githubId.trim();
    if (!normalizedGithubId) return 'missing';
    assertUserTextLengths(updates);

    if (this.redisClient) {
      try {
        const result = Number(
          await this.redisClient.eval(
            LINK_GITHUB_LUA_SCRIPT,
            3,
            `${this.keyPrefix}${userId}`,
            `${this.keyPrefix}githubIndex:${normalizedGithubId}`,
            `${this.keyPrefix}session_version:${userId}`,
            userId,
            normalizedGithubId,
            JSON.stringify(updates),
            String(Date.now())
          )
        );
        if (result === 0) return 'missing';
        if (result === -1) return 'conflict';
        return 'ok';
      } catch (err) {
        return failClosed('RedisUserStore', 'linkGithubId', err);
      }
    }

    const existing = this.distributedUsers.get(userId);
    if (!existing || existing.erasingAt !== undefined) return 'missing';
    const owner = this.distributedGithubIds.get(normalizedGithubId);
    if (owner && owner !== userId) return 'conflict';
    if (existing.githubId && existing.githubId !== normalizedGithubId) return 'conflict';
    const updated = applyUserRecordUpdates(
      existing,
      { ...updates, githubId: normalizedGithubId },
      this.userSessionVersions.get(userId)
    );
    if (!updated) return 'missing';
    this.distributedGithubIds.set(normalizedGithubId, userId);
    this.distributedUsers.set(userId, updated);
    return 'ok';
  }

  public async createUser(data: {
    email: string;
    name: string;
    avatarUrl?: string;
    tier?: UserTier;
    provider?: AuthProvider;
    githubId?: string;
    passwordHash?: string;
    salt?: string;
    passwordIterations?: number;
    acceptedTermsVersion?: string;
    /** True when the provider vouches for the address (Google or GitHub sign-in); an email sign-up proves it by the mailed link. */
    emailVerified?: boolean;
  }): Promise<UserRecord> {
    const normalizedEmail = normalizeUserEmail(data.email);
    if (!data.name || typeof data.name !== 'string' || data.name.trim().length === 0) {
      throw new Error('Invalid name: name must be a non-empty string');
    }
    assertUserTextLengths(data);
    const normalizedGithubId = typeof data.githubId === 'string' && data.githubId.trim().length > 0 ? data.githubId.trim() : undefined;

    const now = Date.now();
    const userRecord: UserRecord = {
      id: crypto.randomUUID(),
      email: normalizedEmail,
      name: data.name.trim(),
      avatarUrl: data.avatarUrl,
      tier: data.tier || 'free',
      provider: data.provider || 'email',
      ...(normalizedGithubId ? { githubId: normalizedGithubId } : {}),
      passwordHash: data.passwordHash,
      salt: data.salt,
      ...(data.passwordIterations === undefined ? {} : { passwordIterations: data.passwordIterations }),
      acceptedTermsVersion: data.acceptedTermsVersion,
      ...(data.emailVerified === undefined ? {} : { emailVerified: data.emailVerified }),
      createdAt: now,
      updatedAt: now,
    };

    if (this.redisClient) {
      const emailKey = `${this.keyPrefix}emailIndex:${normalizedEmail}`;
      const userKey = `${this.keyPrefix}${userRecord.id}`;
      try {
        const result = normalizedGithubId
          ? await this.redisClient.eval(
              CREATE_USER_WITH_GITHUB_LUA_SCRIPT,
              3,
              emailKey,
              userKey,
              `${this.keyPrefix}githubIndex:${normalizedGithubId}`,
              userRecord.id,
              JSON.stringify(userRecord)
            )
          : await this.redisClient.eval(
              CREATE_USER_LUA_SCRIPT,
              2,
              emailKey,
              userKey,
              userRecord.id,
              JSON.stringify(userRecord),
              0
            );
        if (Number(result) === 0) {
          throw new Error('A user with this email address already exists');
        }
        if (Number(result) === -1) {
          throw new Error('A user with this GitHub account already exists');
        }
        return userRecord;
      } catch (err: unknown) {
        if (err instanceof Error && err.message.includes('already exists')) {
          throw err;
        }
        return failClosed('RedisUserStore', 'createUser', err);
      }
    }

    if (this.distributedEmails.has(normalizedEmail)) {
      throw new Error('A user with this email address already exists');
    }
    if (normalizedGithubId && this.distributedGithubIds.has(normalizedGithubId)) {
      throw new Error('A user with this GitHub account already exists');
    }
    this.distributedUsers.set(userRecord.id, userRecord);
    this.distributedEmails.set(normalizedEmail, userRecord.id);
    if (normalizedGithubId) {
      this.distributedGithubIds.set(normalizedGithubId, userRecord.id);
    }
    return userRecord;
  }

  public async updateUser(
    id: string,
    updates: UserRecordUpdates
  ): Promise<UserRecord | null> {
    if (!id || typeof id !== 'string') return null;
    assertUserTextLengths(updates);

    if (this.redisClient) {
      try {
        const userKey = `${this.keyPrefix}${id}`;
        const versionKey = `${this.keyPrefix}session_version:${id}`;
        const updatedRaw = await this.redisClient.eval(
          UPDATE_USER_LUA_SCRIPT,
          2,
          userKey,
          versionKey,
          JSON.stringify(updates),
          String(Date.now())
        );
        if (!updatedRaw) return null;
        return resolveCurrentUserTier(JSON.parse(updatedRaw as string) as UserRecord);
      } catch (err) {
        return failClosed('RedisUserStore', 'updateUser', err);
      }
    }

    const existing = this.distributedUsers.get(id);
    if (!existing) return null;
    const updated = applyUserRecordUpdates(existing, updates, this.userSessionVersions.get(id));
    if (!updated) return null;
    this.distributedUsers.set(id, updated);
    return resolveCurrentUserTier(updated);
  }

  /**
   * Changes the address of the signed-in account and moves its email index atomically when the new address is free. The new
   * address stays unverified until its link is used. Returns `missing` for an unknown account and `conflict` when another
   * account already holds the address.
   */
  public async changeEmail(id: string, newEmail: string): Promise<'ok' | 'missing' | 'conflict'> {
    if (!id || typeof id !== 'string') return 'missing';
    let normalized: string;
    try {
      normalized = normalizeUserEmail(newEmail);
    } catch {
      return 'conflict';
    }
    if (this.redisClient) {
      try {
        const existing = await this.findById(id);
        if (!existing) return 'missing';
        const previousEmail = normalizeUserEmail(existing.email);
        const result = await this.redisClient.eval(
          CHANGE_EMAIL_LUA_SCRIPT,
          3,
          `${this.keyPrefix}${id}`,
          `${this.keyPrefix}emailIndex:${previousEmail}`,
          `${this.keyPrefix}emailIndex:${normalized}`,
          id,
          normalized,
          String(Date.now())
        );
        const code = Number(result);
        if (code === 0) return 'missing';
        if (code === -1) return 'conflict';
        return 'ok';
      } catch (err) {
        return failClosed('RedisUserStore', 'changeEmail', err);
      }
    }
    const existing = this.distributedUsers.get(id);
    if (!existing) return 'missing';
    const owner = this.distributedEmails.get(normalized);
    if (owner && owner !== id) return 'conflict';
    const previousEmail = normalizeUserEmail(existing.email);
    if (previousEmail !== normalized) this.distributedEmails.delete(previousEmail);
    this.distributedEmails.set(normalized, id);
    const next = applyUserEmailChange(existing, normalized);
    this.distributedUsers.set(id, next);
    return 'ok';
  }

  /**
   * Replaces the password hash of an account with `next` when its stored hash is still `checkedHash`; false when the account is gone or
   * its password changed since the hash was checked. The sessions of the account are not touched: the password is the same.
   */
  public async replacePasswordHash(
    id: string,
    checkedHash: string,
    next: Required<Pick<UserRecord, 'passwordHash' | 'salt' | 'passwordIterations'>>
  ): Promise<boolean> {
    if (!id || typeof id !== 'string') return false;
    if (this.redisClient) {
      try {
        const replaced = await this.redisClient.eval(
          REPLACE_PASSWORD_HASH_LUA_SCRIPT,
          2,
          `${this.keyPrefix}${id}`,
          `${this.keyPrefix}session_version:${id}`,
          checkedHash,
          JSON.stringify(next),
          String(Date.now())
        );
        return Number(replaced) === 1;
      } catch (err) {
        return failClosed('RedisUserStore', 'replacePasswordHash', err);
      }
    }
    if (this.distributedUsers.get(id)?.passwordHash !== checkedHash) return false;
    return (await this.updateUser(id, next)) !== null;
  }

  /**
   * Claims the account `id` for the purge of unverified accounts: true when it exists, its address is unverified and it was made at or
   * before `createdBefore`, in one step (a Lua script on Redis), so an address confirmed a moment ago is never claimed. From the claim
   * on, `updateUser` refuses to confirm it, so what the purge erases next cannot belong to an account that became verified.
   */
  public async claimUnverifiedForPurge(id: string, createdBefore: number): Promise<boolean> {
    if (!id || typeof id !== 'string') return false;
    if (this.redisClient) {
      try {
        const claimed = await this.redisClient.eval(
          CLAIM_UNVERIFIED_FOR_PURGE_LUA_SCRIPT,
          1,
          `${this.keyPrefix}${id}`,
          String(createdBefore),
          String(Date.now())
        );
        return Number(claimed) === 1;
      } catch (err) {
        return failClosed('RedisUserStore', 'claimUnverifiedForPurge', err);
      }
    }
    const existing = this.distributedUsers.get(id);
    if (!existing) return false;
    const claimed = claimUserRecordForPurge(existing, createdBefore);
    if (!claimed) return false;
    this.distributedUsers.set(id, claimed);
    return true;
  }

  /**
   * The user records a page at a time as the keyspace is scanned: a record key is the key prefix and a UUID, so the pattern leaves
   * out the email index, the session counters and the revoked tokens, and each page reads its records with one MGET (all of them
   * share the hash tag of the prefix). Read-only; a record that does not parse is left out.
   */
  public async *scanRecords(pageSize = 1000): AsyncGenerator<UserRecord[]> {
    if (!this.redisClient) {
      const records = [...this.distributedUsers.values()];
      if (records.length > 0) yield records;
      return;
    }
    const client = this.redisClient;
    const glob = this.keyPrefix.replace(/[\\*?[\]]/g, '\\$&');
    try {
      for await (const keys of scanClusterSafe(client, `${glob}????????-????-????-????-????????????`, pageSize)) {
        const records = (await client.mget(...keys)).map(parseStoredUserRecord).filter((record): record is UserRecord => Boolean(record));
        if (records.length > 0) yield records;
      }
    } catch (err) {
      return failClosed('RedisUserStore', 'scanRecords', err);
    }
  }

  /**
   * The ids of the accounts whose address is unverified and that were made at or before `createdBefore`, a page at a time
   * (`scanRecords`). A claim (`claimUnverifiedForPurge`) still decides: an address confirmed after its page was read is not claimed.
   */
  public async *scanUnverifiedBefore(createdBefore: number, pageSize = 1000): AsyncGenerator<string[]> {
    for await (const records of this.scanRecords(pageSize)) {
      const ids = records
        .filter((record) => isEligibleForUnverifiedPurge(record, createdBefore))
        .map((record) => record.id);
      if (ids.length > 0) yield ids;
    }
  }

  public async updateTier(id: string, tier: UserTier): Promise<UserRecord | null> {
    return this.updateUser(id, { tier });
  }

  public async recordConversion(id: string): Promise<void> {
    if (!id || typeof id !== 'string') return;

    if (this.redisClient) {
      try {
        const userKey = `${this.keyPrefix}${id}`;
        await this.redisClient.eval(
          RECORD_CONVERSION_LUA_SCRIPT,
          1,
          userKey,
          String(Date.now())
        );
        return;
      } catch (err) {
        return failClosed('RedisUserStore', 'recordConversion', err);
      }
    }

    const user = await this.findById(id);
    if (user) {
      await this.updateUser(id, { conversionsCount: (user.conversionsCount || 0) + 1 });
    }
  }

  public async revokeJti(jti: string, ttlSeconds: number): Promise<void> {
    if (!jti) return;
    const safeTtl = Math.max(1, Math.floor(ttlSeconds));
    const expiresAt = Date.now() + safeTtl * 1000;

    if (this.redisClient) {
      try {
        const key = `${this.keyPrefix}revoked_jti:${jti}`;
        await this.redisClient.setex(key, safeTtl, '1');
      } catch (err) {
        return failClosed('RedisUserStore', 'revokeJti', err);
      }
    }

    this.revokedJtis.set(jti, expiresAt);
  }

  private isLocallyRevokedJti(jti: string): boolean {
    const expiresAt = this.revokedJtis.get(jti);
    if (!expiresAt) return false;
    if (Date.now() > expiresAt) {
      this.revokedJtis.delete(jti);
      return false;
    }
    return true;
  }

  public async isJtiRevoked(jti: string): Promise<boolean> {
    if (!jti) return false;

    if (this.redisClient) {
      try {
        const key = `${this.keyPrefix}revoked_jti:${jti}`;
        const exists = await this.redisClient.exists(key);
        if (exists === 1) return true;
      } catch (err) {
        return failClosed('RedisUserStore', 'isJtiRevoked', err);
      }
    }

    return this.isLocallyRevokedJti(jti);
  }

  /**
   * Atomically consumes a two-factor sign-in challenge JTI and advances `twoFactorLastUsedStep`.
   * Executes as a single Lua script on Redis and synchronously in memory mode so concurrent requests
   * cannot both pass with the same challenge token or the same TOTP time step.
   */
  public async consumeTwoFactorChallenge(
    userId: string,
    jti: string,
    step: number,
    sessionVersionAtChallenge: number,
    ttlSeconds: number
  ): Promise<TwoFactorChallengeConsumption> {
    if (!userId || !jti || !Number.isInteger(step) || !Number.isInteger(sessionVersionAtChallenge)) {
      return 'invalid_state';
    }
    const safeTtl = Math.max(1, Math.floor(ttlSeconds));
    const now = Date.now();

    if (this.redisClient) {
      try {
        const result = String(
          await this.redisClient.eval(
            CONSUME_TWO_FACTOR_CHALLENGE_LUA_SCRIPT,
            3,
            `${this.keyPrefix}${userId}`,
            `${this.keyPrefix}session_version:${userId}`,
            `${this.keyPrefix}revoked_jti:${jti}`,
            String(step),
            String(sessionVersionAtChallenge),
            String(safeTtl),
            String(now)
          )
        );
        if (result === 'ok') {
          this.revokedJtis.set(jti, now + safeTtl * 1000);
          return 'ok';
        }
        if (result === 'replayed_jti' || result === 'replayed_step') {
          return result;
        }
        return 'invalid_state';
      } catch (err) {
        return failClosed('RedisUserStore', 'consumeTwoFactorChallenge', err);
      }
    }

    const evaluated = evaluateTwoFactorChallengeConsumption(this.distributedUsers.get(userId), {
      jtiAlreadyRevoked: this.isLocallyRevokedJti(jti),
      step,
      sessionVersionAtChallenge,
      liveSessionVersion: this.userSessionVersions.get(userId),
      now,
    });
    if (evaluated.outcome !== 'ok' || !evaluated.nextRecord) {
      return evaluated.outcome;
    }
    this.revokedJtis.set(jti, now + safeTtl * 1000);
    this.distributedUsers.set(userId, evaluated.nextRecord);
    return 'ok';
  }

  /**
   * Atomically verifies that `step` is strictly newer than `twoFactorLastUsedStep` and records it.
   */
  public async consumeTotpStep(userId: string, step: number): Promise<TotpStepConsumption> {
    if (!userId || !Number.isInteger(step)) return 'invalid_state';
    const now = Date.now();

    if (this.redisClient) {
      try {
        const result = String(
          await this.redisClient.eval(
            CONSUME_TOTP_STEP_LUA_SCRIPT,
            1,
            `${this.keyPrefix}${userId}`,
            String(step),
            String(now)
          )
        );
        if (result === 'ok' || result === 'replayed_step') return result;
        return 'invalid_state';
      } catch (err) {
        return failClosed('RedisUserStore', 'consumeTotpStep', err);
      }
    }

    const evaluated = evaluateTotpStepConsumption(this.distributedUsers.get(userId), step, now);
    if (evaluated.outcome !== 'ok' || !evaluated.nextRecord) {
      return evaluated.outcome;
    }
    this.distributedUsers.set(userId, evaluated.nextRecord);
    return 'ok';
  }

  /**
   * Reads session revocation status, user record, and live session version in one Redis `MGET` round-trip
   * (all three keys share `keyPrefix`'s cluster hash tag). Falls back to parallel individual reads when
   * running in-memory or against a mock client without `mget`.
   */
  public async readSessionContext(
    userId: string,
    jti?: string
  ): Promise<{ revoked: boolean; user: UserRecord | null; sessionVersion: number }> {
    if (!userId) return { revoked: false, user: null, sessionVersion: 1 };

    if (this.redisClient && typeof (this.redisClient as { mget?: unknown }).mget === 'function') {
      const keys = [`${this.keyPrefix}${userId}`, `${this.keyPrefix}session_version:${userId}`];
      if (jti) keys.push(`${this.keyPrefix}revoked_jti:${jti}`);
      try {
        const [rawUser, rawVersion, rawRevoked] = await this.redisClient.mget(...keys);
        const revoked = jti ? rawRevoked != null || this.isLocallyRevokedJti(jti) : false;
        const parsed = parseStoredUserRecord(rawUser);
        const user = parsed ? resolveCurrentUserTier(parsed) : null;
        const sessionVersion = rawVersion
          ? parseInt(rawVersion, 10) || 1
          : (this.userSessionVersions.get(userId) ?? user?.sessionVersion ?? 1);
        return { revoked, user, sessionVersion };
      } catch (err) {
        return failClosed('RedisUserStore', 'readSessionContext', err);
      }
    }

    const [revoked, user, sessionVersion] = await Promise.all([
      jti ? this.isJtiRevoked(jti) : Promise.resolve(false),
      this.findById(userId),
      this.getSessionVersion(userId),
    ]);
    return { revoked, user, sessionVersion };
  }

  /**
   * Revokes every session of the account by raising its session version above the one any issued token carries (a token
   * names the version of the record when it was made, 1 for an account that never revoked). The counter starts from the
   * record's own version, so the first revocation also raises it: a plain INCR of an absent counter returns 1, which the
   * tokens of a new account already carry.
   */
  public async incrementSessionVersion(userId: string): Promise<number> {
    if (!userId) return 1;

    const record = await this.findById(userId);
    const floor = Math.max(record?.sessionVersion ?? 1, this.userSessionVersions.get(userId) ?? 1);
    let nextVersion = computeNextSessionVersion(record?.sessionVersion, this.userSessionVersions.get(userId));
    if (this.redisClient) {
      try {
        const versionKey = `${this.keyPrefix}session_version:${userId}`;
        const userKey = `${this.keyPrefix}${userId}`;
        nextVersion = Number(
          await this.redisClient.eval(
            RAISE_SESSION_VERSION_LUA,
            2,
            versionKey,
            userKey,
            String(floor),
            String(Date.now())
          )
        );
      } catch (err) {
        return failClosed('RedisUserStore', 'incrementSessionVersion', err);
      }
      this.userSessionVersions.set(userId, nextVersion);
      return nextVersion;
    }

    this.userSessionVersions.set(userId, nextVersion);

    // Sync user record if it exists in local memory mode
    await this.updateUser(userId, { sessionVersion: nextVersion });
    return nextVersion;
  }

  public async getSessionVersion(userId: string): Promise<number> {
    if (!userId) return 1;

    if (this.redisClient) {
      try {
        const key = `${this.keyPrefix}session_version:${userId}`;
        const val = await this.redisClient.get(key);
        if (val) {
          return parseInt(val, 10) || 1;
        }
      } catch (err) {
        return failClosed('RedisUserStore', 'getSessionVersion', err);
      }
    }

    if (this.userSessionVersions.has(userId)) {
      return this.userSessionVersions.get(userId)!;
    }

    return this.distributedUsers.get(userId)?.sessionVersion || 1;
  }

  /**
   * Removes the account `id`: its record, its email index and its session version. Its sessions stop working, since a
   * session is accepted only while its account's record exists. Returns false when there is no such account.
   */
  public async deleteUser(id: string): Promise<boolean> {
    const record = await this.findById(id);
    if (!record) return false;
    const email = normalizeUserEmail(record.email);
    for (const hook of this.deleteUserHooks) {
      await hook(id);
    }
    if (this.redisClient) {
      const keysToDelete = [
        `${this.keyPrefix}${id}`,
        `${this.keyPrefix}emailIndex:${email}`,
        `${this.keyPrefix}session_version:${id}`,
      ];
      if (record.githubId) {
        keysToDelete.push(`${this.keyPrefix}githubIndex:${record.githubId}`);
      }
      await this.redisClient.del(...keysToDelete);
    }
    this.distributedUsers.delete(id);
    this.distributedEmails.delete(email);
    if (record.githubId) {
      this.distributedGithubIds.delete(record.githubId);
    }
    this.userSessionVersions.delete(id);
    return true;
  }

  public async close(): Promise<void> {
    if (this.redisClient) {
      try {
        await this.redisClient.quit();
      } catch {
        this.redisClient.disconnect();
      }
      this.redisClient = null;
      this.isConnectedToRedis = false;
    }
  }

  public resetStore(): void {
    this.distributedUsers.clear();
    this.distributedEmails.clear();
    this.distributedGithubIds.clear();
    this.revokedJtis.clear();
    this.userSessionVersions.clear();
    for (const hook of this.resetHooks) {
      hook();
    }
  }
}

export const redisUserStore = new RedisUserStore();


