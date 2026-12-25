import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { decryptSecret, encryptSecret, SecretEncryptionKeyMissingError } from '../api-keys/secret-encryption';
import { createConfiguredRedisClientForRole, hasConfiguredRedisForRole } from '../redis/client-factory';
import { deleteKeysClusterSafe, isClusterRedis } from '../redis/cluster-ops';
import { readyGatedRedis } from '../redis/when-ready';
import { createLogger } from '../logger';

const log = createLogger('signed-urls/store');

export const MAX_SIGNED_URL_BASES_PER_ACCOUNT = 20;
export const SIGNED_URL_ID_PATTERN = /^su_[a-f0-9]{32}$/;
export const MAX_SIGNED_URL_NAME_LENGTH = 100;
export const MIN_SIGNED_URL_CACHE_TTL_SECONDS = 1;
export const DEFAULT_SIGNED_URL_CACHE_TTL_SECONDS = 3600;
export const MAX_SIGNED_URL_CACHE_TTL_SECONDS = 86_400;
export const MAX_ALLOWED_OPERATIONS_LIST = 32;

const SU_USER_PREFIX = 'su:user:';
const SU_ITEM_PREFIX = 'su:item:';

const CREATE_BASE_LUA = `
local userKey = KEYS[1]
local itemKey = KEYS[2]
local id = ARGV[1]
local payload = ARGV[2]
local maxCount = tonumber(ARGV[3])
if redis.call('SCARD', userKey) >= maxCount then
  return 0
end
redis.call('SADD', userKey, id)
if itemKey then
  redis.call('SET', itemKey, payload)
end
return 1
`;

const RESERVE_SLOT_LUA = `
local userKey = KEYS[1]
local id = ARGV[1]
local maxCount = tonumber(ARGV[2])
if redis.call('SCARD', userKey) >= maxCount then
  return 0
end
redis.call('SADD', userKey, id)
return 1
`;

const DELETE_BASE_LUA = `
local userKey = KEYS[1]
local itemKey = KEYS[2]
local id = ARGV[1]
redis.call('SREM', userKey, id)
if itemKey then
  return redis.call('DEL', itemKey)
end
return 1
`;

function safeOwnerTag(userId: string): string {
  return encodeURIComponent(userId);
}

export function signedUrlUserIndexKey(userId: string): string {
  return `${SU_USER_PREFIX}{${safeOwnerTag(userId)}}`;
}

export function signedUrlItemKey(id: string): string {
  return `${SU_ITEM_PREFIX}${id}`;
}

function userIndexKey(userId: string): string {
  return signedUrlUserIndexKey(userId);
}

function baseItemKey(id: string): string {
  return signedUrlItemKey(id);
}

export function signedUrlSecretAad(userId: string, baseId: string): string {
  return `signed-url:${userId}:${baseId}`;
}

export interface SignedUrlBaseRecord {
  id: string;
  userId: string;
  name: string;
  sealedSigningSecret: string;
  allowedOperations?: string[];
  maxCacheTtlSeconds: number;
  createdAt: number;
}

export interface PublicSignedUrlBase {
  id: string;
  userId: string;
  name: string;
  allowedOperations?: string[];
  maxCacheTtlSeconds: number;
  createdAt: number;
}

export interface CreateSignedUrlBaseInput {
  name: string;
  allowedOperations?: string[];
  maxCacheTtlSeconds?: number;
}

export class SignedUrlBaseLimitError extends Error {
  readonly status = 409;
  readonly code = 'signed_url_limit_reached';

  constructor(limit = MAX_SIGNED_URL_BASES_PER_ACCOUNT) {
    super(`Maximum number of signed URL bases per account reached (${limit}).`);
    this.name = 'SignedUrlBaseLimitError';
  }
}

export class SignedUrlStoreError extends Error {
  readonly status = 503;

  constructor(message = 'The signed URL store is temporarily unavailable.') {
    super(message);
    this.name = 'SignedUrlStoreError';
  }
}

function failClosed(step: string, err: unknown): never {
  log.error(`[SignedUrlStore] Redis ${step} failed; refusing to answer from memory:`, { error: err });
  throw new SignedUrlStoreError();
}

export function toPublicSignedUrlBase(record: SignedUrlBaseRecord): PublicSignedUrlBase {
  return {
    id: record.id,
    userId: record.userId,
    name: record.name,
    ...(record.allowedOperations !== undefined ? { allowedOperations: [...record.allowedOperations] } : {}),
    maxCacheTtlSeconds: record.maxCacheTtlSeconds,
    createdAt: record.createdAt,
  };
}

function parseStoredRecord(raw: string | null): SignedUrlBaseRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const candidate = parsed as SignedUrlBaseRecord;
    if (
      typeof candidate.id !== 'string' ||
      typeof candidate.userId !== 'string' ||
      typeof candidate.name !== 'string' ||
      typeof candidate.sealedSigningSecret !== 'string'
    ) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

export class SignedUrlStore {
  private readonly records = new Map<string, SignedUrlBaseRecord>();
  private readonly userIndex = new Map<string, Set<string>>();
  private redisOverride: Redis | null | undefined = undefined;
  private configuredRedis: Redis | null = null;

  constructor(redisClient?: Redis) {
    if (redisClient) this.redisOverride = redisClient;
  }

  setRedisClient(redisClient?: Redis | null): void {
    this.redisOverride = redisClient;
  }

  clearInMemoryForTest(): void {
    this.records.clear();
    this.userIndex.clear();
  }

  private getRedis(): Redis | null {
    if (this.redisOverride !== undefined) {
      return this.redisOverride ? readyGatedRedis(this.redisOverride) : null;
    }
    if (hasConfiguredRedisForRole('state')) {
      if (!this.configuredRedis) {
        this.configuredRedis = readyGatedRedis(createConfiguredRedisClientForRole('state'));
      }
      return this.configuredRedis;
    }
    return null;
  }

  async create(
    userId: string,
    input: CreateSignedUrlBaseInput
  ): Promise<{ base: PublicSignedUrlBase; signingSecret: string }> {
    const id = `su_${crypto.randomBytes(16).toString('hex')}`;
    const signingSecret = crypto.randomBytes(32).toString('hex');
    const sealedSigningSecret = encryptSecret(signingSecret, signedUrlSecretAad(userId, id));
    if (!sealedSigningSecret) {
      throw new SecretEncryptionKeyMissingError();
    }

    const record: SignedUrlBaseRecord = {
      id,
      userId,
      name: input.name,
      ...(input.allowedOperations !== undefined ? { allowedOperations: [...input.allowedOperations] } : {}),
      maxCacheTtlSeconds: input.maxCacheTtlSeconds ?? DEFAULT_SIGNED_URL_CACHE_TTL_SECONDS,
      sealedSigningSecret,
      createdAt: Date.now(),
    };

    const redis = this.getRedis();
    if (!redis) {
      let bucket = this.userIndex.get(userId);
      if (!bucket) {
        bucket = new Set();
        this.userIndex.set(userId, bucket);
      }
      if (bucket.size >= MAX_SIGNED_URL_BASES_PER_ACCOUNT) {
        throw new SignedUrlBaseLimitError();
      }
      bucket.add(id);
      this.records.set(id, structuredClone(record));
      return { base: toPublicSignedUrlBase(record), signingSecret };
    }

    const uKey = userIndexKey(userId);
    const iKey = baseItemKey(id);
    const serialized = JSON.stringify(record);
    try {
      if (isClusterRedis(redis)) {
        const reserved = await redis.eval(RESERVE_SLOT_LUA, 1, uKey, id, MAX_SIGNED_URL_BASES_PER_ACCOUNT);
        if (Number(reserved) !== 1) throw new SignedUrlBaseLimitError();
        try {
          await redis.set(iKey, serialized);
        } catch (err) {
          await redis.srem(uKey, id).catch(() => undefined);
          throw err;
        }
      } else {
        const created = await redis.eval(
          CREATE_BASE_LUA,
          2,
          uKey,
          iKey,
          id,
          serialized,
          MAX_SIGNED_URL_BASES_PER_ACCOUNT
        );
        if (Number(created) !== 1) throw new SignedUrlBaseLimitError();
      }
      return { base: toPublicSignedUrlBase(record), signingSecret };
    } catch (err) {
      if (err instanceof SignedUrlBaseLimitError) throw err;
      failClosed('create', err);
    }
  }

  async list(userId: string): Promise<PublicSignedUrlBase[]> {
    if (!userId) return [];
    const redis = this.getRedis();
    if (!redis) {
      const ids = this.userIndex.get(userId);
      if (!ids) return [];
      const items: PublicSignedUrlBase[] = [];
      for (const id of ids) {
        const record = this.records.get(id);
        if (record && record.userId === userId) {
          items.push(toPublicSignedUrlBase(record));
        }
      }
      return items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    }

    try {
      const ids = await redis.smembers(userIndexKey(userId));
      if (ids.length === 0) return [];
      const raws = isClusterRedis(redis)
        ? await Promise.all(ids.map((id) => redis.get(baseItemKey(id))))
        : await redis.mget(...ids.map(baseItemKey));
      const items: PublicSignedUrlBase[] = [];
      for (const raw of raws) {
        const parsed = parseStoredRecord(raw);
        if (parsed && parsed.userId === userId) {
          items.push(toPublicSignedUrlBase(parsed));
        }
      }
      return items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    } catch (err) {
      failClosed('list', err);
    }
  }

  async get(id: string, userId: string): Promise<PublicSignedUrlBase | null> {
    const record = await this.getRecord(id);
    if (!record || record.userId !== userId) return null;
    return toPublicSignedUrlBase(record);
  }

  async getWithSecret(id: string): Promise<{ base: PublicSignedUrlBase; signingSecret: string } | null> {
    const record = await this.getRecord(id);
    if (!record) return null;
    const signingSecret = decryptSecret(record.sealedSigningSecret, signedUrlSecretAad(record.userId, record.id));
    if (!signingSecret) return null;
    return { base: toPublicSignedUrlBase(record), signingSecret };
  }

  private async getRecord(id: string): Promise<SignedUrlBaseRecord | null> {
    if (!SIGNED_URL_ID_PATTERN.test(id)) return null;
    const redis = this.getRedis();
    if (!redis) {
      const record = this.records.get(id);
      return record ? structuredClone(record) : null;
    }
    try {
      const raw = await redis.get(baseItemKey(id));
      return parseStoredRecord(raw);
    } catch (err) {
      failClosed('get', err);
    }
  }

  async delete(id: string, userId: string): Promise<boolean> {
    if (!userId || !SIGNED_URL_ID_PATTERN.test(id)) return false;
    const existing = await this.getRecord(id);
    if (!existing || existing.userId !== userId) return false;

    const redis = this.getRedis();
    if (!redis) {
      this.records.delete(id);
      this.userIndex.get(userId)?.delete(id);
      return true;
    }

    const uKey = userIndexKey(userId);
    const iKey = baseItemKey(id);
    try {
      if (isClusterRedis(redis)) {
        const removed = await redis.del(iKey);
        await redis.srem(uKey, id);
        return removed > 0;
      }
      const removed = await redis.eval(DELETE_BASE_LUA, 2, uKey, iKey, id);
      return Number(removed) > 0;
    } catch (err) {
      failClosed('delete', err);
    }
  }

  async listIdsByUser(userId: string): Promise<string[]> {
    if (!userId) return [];
    const redis = this.getRedis();
    if (!redis) {
      const ids = this.userIndex.get(userId);
      return ids ? [...ids].sort((a, b) => a.localeCompare(b)) : [];
    }
    try {
      const ids = await redis.smembers(userIndexKey(userId));
      return ids.sort((a, b) => a.localeCompare(b));
    } catch (err) {
      failClosed('listIdsByUser', err);
    }
  }

  async deleteAllForUser(userId: string): Promise<string[]> {
    if (!userId) return [];
    const ids = await this.listIdsByUser(userId);
    const redis = this.getRedis();
    if (!redis) {
      for (const id of ids) {
        this.records.delete(id);
      }
      this.userIndex.delete(userId);
      return ids;
    }
    try {
      await deleteKeysClusterSafe(redis, [userIndexKey(userId), ...ids.map(baseItemKey)]);
      return ids;
    } catch (err) {
      failClosed('deleteAllForUser', err);
    }
  }
}

export const signedUrlStore = new SignedUrlStore();
