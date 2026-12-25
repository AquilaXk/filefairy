import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { redisKeyStore } from '../api-keys/redis-key-store';
import { createConfiguredRedisClientForRole, hasConfiguredRedisForRole } from '../redis/client-factory';
import { readyGatedRedis } from '../redis/when-ready';
import {
  MAX_PRESETS_PER_ACCOUNT,
  PRESET_ID_PATTERN,
  type PresetCreateInput,
  type PresetRecord,
} from './types';
import { createLogger } from '../logger';

const log = createLogger('presets/preset-store');

const PRESET_USER_PREFIX = 'preset:user:';
const PRESET_ITEM_PREFIX = 'preset:item:';
const CREATE_PRESET_LUA = `
local userKey = KEYS[1]
local itemKey = KEYS[2]
local id = ARGV[1]
local payload = ARGV[2]
local maxCount = tonumber(ARGV[3])
if redis.call('SCARD', userKey) >= maxCount then
  return 0
end
redis.call('SADD', userKey, id)
redis.call('SET', itemKey, payload)
return 1
`;
const DELETE_PRESET_LUA = `
local userKey = KEYS[1]
local itemKey = KEYS[2]
local id = ARGV[1]
redis.call('SREM', userKey, id)
return redis.call('DEL', itemKey)
`;

export function safePresetOwnerTag(userId: string): string {
  return encodeURIComponent(userId);
}

export function presetUserIndexKey(userId: string): string {
  return `${PRESET_USER_PREFIX}{${safePresetOwnerTag(userId)}}`;
}

export function presetItemKey(userId: string, presetId: string): string {
  return `${PRESET_ITEM_PREFIX}{${safePresetOwnerTag(userId)}}:${presetId}`;
}

export class PresetLimitError extends Error {
  readonly status = 409;
  readonly code = 'preset_limit_reached';

  constructor(limit = MAX_PRESETS_PER_ACCOUNT) {
    super(`Maximum number of presets per account reached (${limit}).`);
    this.name = 'PresetLimitError';
  }
}

export class PresetStoreUnavailableError extends Error {
  readonly status = 503;

  constructor(message = 'The preset store is temporarily unavailable.') {
    super(message);
    this.name = 'PresetStoreUnavailableError';
  }
}

function failClosed(step: string, err: unknown): never {
  log.error(`[PresetStore] Redis ${step} failed; refusing to answer from process memory:`, { error: err });
  throw new PresetStoreUnavailableError();
}

function clonePreset(record: PresetRecord): PresetRecord {
  return structuredClone(record);
}

function parseStoredPreset(raw: string | null): PresetRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const candidate = parsed as PresetRecord;
    if (typeof candidate.id !== 'string' || typeof candidate.userId !== 'string') return null;
    return candidate;
  } catch {
    return null;
  }
}

export class PresetStore {
  private readonly records = new Map<string, PresetRecord>();
  private readonly userIndex = new Map<string, Set<string>>();
  private redisOverride: Redis | null | undefined = undefined;
  private configuredRedis: Redis | null = null;

  constructor(redisClient?: Redis) {
    if (redisClient !== undefined) {
      this.redisOverride = redisClient;
    }
  }

  /** Overrides the Redis handle (`null` forces process memory for unit tests; `undefined` restores default lookup). */
  setRedisClient(client: Redis | null | undefined): void {
    this.redisOverride = client;
  }

  resetStore(): void {
    this.records.clear();
    this.userIndex.clear();
  }

  private getRedis(): Redis | null {
    if (this.redisOverride !== undefined) return this.redisOverride;
    const shared = redisKeyStore.getRedisClient();
    if (shared) return shared;
    if (hasConfiguredRedisForRole('state')) {
      this.configuredRedis ??= readyGatedRedis(
        createConfiguredRedisClientForRole('state', { maxRetriesPerRequest: 1, enableOfflineQueue: false })
      );
      return this.configuredRedis;
    }
    return null;
  }

  async create(userId: string, input: PresetCreateInput): Promise<PresetRecord> {
    const id = `prs_${crypto.randomBytes(16).toString('hex')}`;
    const now = Date.now();
    const record: PresetRecord = clonePreset({
      id,
      userId,
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
      kind: input.kind,
      ...(input.sourceFormat !== undefined ? { sourceFormat: input.sourceFormat } : {}),
      ...(input.targetFormat !== undefined ? { targetFormat: input.targetFormat } : {}),
      ...(input.options !== undefined ? { options: input.options } : {}),
      ...(input.tasks !== undefined ? { tasks: input.tasks } : {}),
      createdAt: now,
      updatedAt: now,
    });

    const redis = this.getRedis();
    if (!redis) {
      const existing = this.userIndex.get(userId) ?? new Set<string>();
      if (existing.size >= MAX_PRESETS_PER_ACCOUNT) {
        throw new PresetLimitError();
      }
      existing.add(id);
      this.userIndex.set(userId, existing);
      this.records.set(id, record);
      return clonePreset(record);
    }

    try {
      const created = await redis.eval(
        CREATE_PRESET_LUA,
        2,
        presetUserIndexKey(userId),
        presetItemKey(userId, id),
        id,
        JSON.stringify(record),
        String(MAX_PRESETS_PER_ACCOUNT)
      );
      if (Number(created) === 0) {
        throw new PresetLimitError();
      }
      return clonePreset(record);
    } catch (err) {
      if (err instanceof PresetLimitError) throw err;
      failClosed('create', err);
    }
  }

  async get(id: string, userId: string): Promise<PresetRecord | null> {
    if (!userId || !PRESET_ID_PATTERN.test(id)) return null;
    const redis = this.getRedis();
    if (!redis) {
      const stored = this.records.get(id);
      if (!stored || stored.userId !== userId) return null;
      return clonePreset(stored);
    }
    try {
      const parsed = parseStoredPreset(await redis.get(presetItemKey(userId, id)));
      if (!parsed || parsed.userId !== userId) return null;
      return parsed;
    } catch (err) {
      failClosed('get', err);
    }
  }

  async list(userId: string): Promise<PresetRecord[]> {
    const redis = this.getRedis();
    if (!redis) {
      const ids = this.userIndex.get(userId);
      if (!ids || ids.size === 0) return [];
      const items: PresetRecord[] = [];
      for (const id of ids) {
        const rec = this.records.get(id);
        if (rec && rec.userId === userId) items.push(clonePreset(rec));
      }
      return items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    }

    try {
      const ids = await redis.smembers(presetUserIndexKey(userId));
      if (ids.length === 0) return [];
      const keys = ids.map((id) => presetItemKey(userId, id));
      const rawValues = await redis.mget(...keys);
      const items: PresetRecord[] = [];
      for (const raw of rawValues) {
        const parsed = parseStoredPreset(raw);
        if (parsed && parsed.userId === userId) items.push(parsed);
      }
      return items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    } catch (err) {
      failClosed('list', err);
    }
  }

  async update(id: string, userId: string, next: PresetCreateInput): Promise<PresetRecord | null> {
    if (!userId || !PRESET_ID_PATTERN.test(id)) return null;
    const now = Date.now();
    const redis = this.getRedis();
    if (!redis) {
      const existing = this.records.get(id);
      if (!existing || existing.userId !== userId) return null;
      const updated: PresetRecord = clonePreset({
        id: existing.id,
        userId,
        name: next.name,
        ...(next.description !== undefined ? { description: next.description } : {}),
        kind: next.kind,
        ...(next.sourceFormat !== undefined ? { sourceFormat: next.sourceFormat } : {}),
        ...(next.targetFormat !== undefined ? { targetFormat: next.targetFormat } : {}),
        ...(next.options !== undefined ? { options: next.options } : {}),
        ...(next.tasks !== undefined ? { tasks: next.tasks } : {}),
        createdAt: existing.createdAt,
        updatedAt: now,
      });
      this.records.set(id, updated);
      return clonePreset(updated);
    }

    const baseWithoutCreatedAt = {
      id,
      userId,
      name: next.name,
      ...(next.description !== undefined ? { description: next.description } : {}),
      kind: next.kind,
      ...(next.sourceFormat !== undefined ? { sourceFormat: next.sourceFormat } : {}),
      ...(next.targetFormat !== undefined ? { targetFormat: next.targetFormat } : {}),
      ...(next.options !== undefined ? { options: next.options } : {}),
      ...(next.tasks !== undefined ? { tasks: next.tasks } : {}),
      updatedAt: now,
    };

    try {
      const itemKey = presetItemKey(userId, id);
      if (typeof (redis as { eval?: unknown }).eval === 'function') {
        const rawUpdated = await redis.eval(
          `
          local raw = redis.call('GET', KEYS[1])
          if not raw then return nil end
          local existing = cjson.decode(raw)
          if existing.userId ~= ARGV[1] then return nil end
          local createdAt = tonumber(existing.createdAt) or tonumber(ARGV[3])
          local encoded = string.sub(ARGV[2], 1, -2) .. ',"createdAt":' .. string.format('%.0f', createdAt) .. '}'
          redis.call('SET', KEYS[1], encoded, 'XX')
          return encoded
          `,
          1,
          itemKey,
          userId,
          JSON.stringify(baseWithoutCreatedAt),
          String(now)
        );
        if (typeof rawUpdated !== 'string') return null;
        return parseStoredPreset(rawUpdated);
      }

      const existing = await this.get(id, userId);
      if (!existing) return null;
      const updated: PresetRecord = clonePreset({
        ...baseWithoutCreatedAt,
        createdAt: existing.createdAt,
        updatedAt: now,
      });
      const setRes = await redis.set(itemKey, JSON.stringify(updated), 'XX');
      return setRes === 'OK' ? clonePreset(updated) : null;
    } catch (err) {
      failClosed('update', err);
    }
  }

  async delete(id: string, userId: string): Promise<boolean> {
    if (!userId || !PRESET_ID_PATTERN.test(id)) return false;
    const redis = this.getRedis();
    if (!redis) {
      const existing = this.records.get(id);
      if (!existing || existing.userId !== userId) return false;
      this.records.delete(id);
      this.userIndex.get(userId)?.delete(id);
      return true;
    }

    try {
      const removed = await redis.eval(DELETE_PRESET_LUA, 2, presetUserIndexKey(userId), presetItemKey(userId, id), id);
      return Number(removed) > 0;
    } catch (err) {
      failClosed('delete', err);
    }
  }

  async listIdsByUser(userId: string): Promise<string[]> {
    const redis = this.getRedis();
    if (!redis) {
      const ids = this.userIndex.get(userId);
      return ids ? [...ids].sort((a, b) => a.localeCompare(b)) : [];
    }
    try {
      const ids = await redis.smembers(presetUserIndexKey(userId));
      return ids.sort((a, b) => a.localeCompare(b));
    } catch (err) {
      failClosed('listIdsByUser', err);
    }
  }

  async deleteAllForUser(userId: string): Promise<string[]> {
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
      const keysToDelete = [presetUserIndexKey(userId), ...ids.map((id) => presetItemKey(userId, id))];
      if (keysToDelete.length > 0) {
        await redis.del(...keysToDelete);
      }
      return ids;
    } catch (err) {
      failClosed('deleteAllForUser', err);
    }
  }
}

export const presetStore = new PresetStore();
export function createPresetStore(redisClient?: Redis): PresetStore {
  return new PresetStore(redisClient);
}
