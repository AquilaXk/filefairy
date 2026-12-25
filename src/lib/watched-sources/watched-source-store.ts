import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { redisKeyStore } from '../api-keys/redis-key-store';
import { encryptWebhookSecret } from '../api-keys/webhook-secret-store';
import { createConfiguredRedisClientForRole, hasConfiguredRedisForRole } from '../redis/client-factory';
import { readyGatedRedis } from '../redis/when-ready';
import {
  MAX_CONSECUTIVE_FAILURES,
  MAX_SEEN_KEYS_PER_WATCH,
  MAX_WATCHED_SOURCES_PER_ACCOUNT,
  MAX_WATCH_ERROR_LENGTH,
  WATCHED_SOURCE_ID_PATTERN,
  type WatchedSourceCreateInput,
  type WatchedSourceListEntry,
  type WatchedSourceRecord,
} from './types';
import { createLogger } from '../logger';

const log = createLogger('watched-sources/watched-source-store');

const WATCH_USER_PREFIX = 'watched:user:';
const WATCH_ITEM_PREFIX = 'watched:src:';
const WATCH_SEEN_PREFIX = 'watched:seen:';
const WATCH_SEEN_ORDER_PREFIX = 'watched:seen-order:';
const WATCH_ACTIVE_INDEX_KEY = 'watched:active';
const SEEN_BATCH_SIZE = 500;
const WATCH_CAS_MAX_ATTEMPTS = 8;

const CREATE_WATCH_LUA = `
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

const CAS_SET_WATCH_LUA = `
local itemKey = KEYS[1]
local expectedRaw = ARGV[1]
local nextRaw = ARGV[2]
local current = redis.call('GET', itemKey)
if not current then
  return -1
end
if current ~= expectedRaw then
  return 0
end
redis.call('SET', itemKey, nextRaw, 'XX')
return 1
`;

const DELETE_WATCH_LUA = `
local userKey = KEYS[1]
local itemKey = KEYS[2]
local seenKey = KEYS[3]
local orderKey = KEYS[4]
local id = ARGV[1]
redis.call('SREM', userKey, id)
local deleted = redis.call('DEL', itemKey)
redis.call('DEL', seenKey, orderKey)
return deleted
`;

const MARK_SEEN_LUA = `
local seenKey = KEYS[1]
local orderKey = KEYS[2]
local itemKey = KEYS[3]
if itemKey and redis.call('EXISTS', itemKey) == 0 then
  return 0
end
local maxSeen = tonumber(ARGV[1])
local top = redis.call('ZREVRANGE', orderKey, 0, 0, 'WITHSCORES')
local seq = (#top == 2) and (tonumber(top[2]) + 1) or 1
for i = 2, #ARGV, 2 do
  local fileKey = ARGV[i]
  local sizeStr = ARGV[i + 1]
  redis.call('HSET', seenKey, fileKey, sizeStr)
  redis.call('ZADD', orderKey, seq, fileKey)
  seq = seq + 1
end
local count = redis.call('ZCARD', orderKey)
if count > maxSeen then
  local overflow = count - maxSeen
  local oldest = redis.call('ZRANGE', orderKey, 0, overflow - 1)
  redis.call('ZREMRANGEBYRANK', orderKey, 0, overflow - 1)
  for _, k in ipairs(oldest) do
    redis.call('HDEL', seenKey, k)
  end
  return maxSeen
end
return count
`;

export function safeWatchedOwnerTag(userId: string): string {
  return encodeURIComponent(userId);
}

export function watchedUserIndexKey(userId: string): string {
  return `${WATCH_USER_PREFIX}{${safeWatchedOwnerTag(userId)}}`;
}

export function watchedSourceItemKey(userId: string, watchId: string): string {
  return `${WATCH_ITEM_PREFIX}{${safeWatchedOwnerTag(userId)}}:${watchId}`;
}

export function watchedSourceSeenKey(userId: string, watchId: string): string {
  return `${WATCH_SEEN_PREFIX}{${safeWatchedOwnerTag(userId)}}:${watchId}`;
}

export function watchedSourceSeenOrderKey(userId: string, watchId: string): string {
  return `${WATCH_SEEN_ORDER_PREFIX}{${safeWatchedOwnerTag(userId)}}:${watchId}`;
}

export function watchedActiveIndexKey(): string {
  return WATCH_ACTIVE_INDEX_KEY;
}

function activeScheduleMember(userId: string, watchId: string): string {
  return `${safeWatchedOwnerTag(userId)}:${watchId}`;
}

function parseActiveScheduleMember(member: string): { userId: string; id: string } | null {
  const splitAt = member.lastIndexOf(':');
  if (splitAt <= 0) return null;
  const watchId = member.slice(splitAt + 1);
  if (!WATCHED_SOURCE_ID_PATTERN.test(watchId)) return null;
  try {
    return { userId: decodeURIComponent(member.slice(0, splitAt)), id: watchId };
  } catch {
    return null;
  }
}

export class WatchedSourceLimitError extends Error {
  readonly status = 409;
  readonly code = 'watched_source_limit_reached';

  constructor(limit = MAX_WATCHED_SOURCES_PER_ACCOUNT) {
    super(`Maximum number of watched sources per account reached (${limit}).`);
    this.name = 'WatchedSourceLimitError';
  }
}

export class WatchedSourceStoreUnavailableError extends Error {
  readonly status = 503;

  constructor(message = 'The watched source store is temporarily unavailable.') {
    super(message);
    this.name = 'WatchedSourceStoreUnavailableError';
  }
}

function failClosed(step: string, err: unknown): never {
  log.error(`[WatchedSourceStore] Redis ${step} failed; refusing to answer from process memory:`, { error: err });
  throw new WatchedSourceStoreUnavailableError();
}

function cloneWatch(record: WatchedSourceRecord): WatchedSourceRecord {
  return structuredClone(record);
}

function parseStoredWatch(raw: string | null): WatchedSourceRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as WatchedSourceRecord;
    if (typeof rec.id !== 'string' || typeof rec.userId !== 'string') return null;
    return rec;
  } catch {
    return null;
  }
}

function resolveStoredWebhookSecret(
  userId: string,
  watchId: string,
  input: Pick<WatchedSourceCreateInput, 'webhookUrl' | 'webhookSecret' | 'webhookSecretEncrypted'>
): string | undefined {
  if (!input.webhookUrl) return undefined;
  if (input.webhookSecret) {
    return encryptWebhookSecret(input.webhookSecret, watchedSourceItemKey(userId, watchId));
  }
  return input.webhookSecretEncrypted;
}

export class WatchedSourceStore {
  private readonly records = new Map<string, WatchedSourceRecord>();
  private readonly userIndex = new Map<string, Set<string>>();
  private readonly seenMaps = new Map<string, Map<string, number>>();
  private readonly activeSchedule = new Map<string, number>();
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
    this.seenMaps.clear();
    this.activeSchedule.clear();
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

  private async syncActiveIndex(record: WatchedSourceRecord, nextPollAtMs: number): Promise<void> {
    const member = activeScheduleMember(record.userId, record.id);
    const redis = this.getRedis();
    if (!redis) {
      const current = this.records.get(record.id);
      if (current && current.userId === record.userId && current.enabled) {
        this.activeSchedule.set(member, nextPollAtMs);
      } else {
        this.activeSchedule.delete(member);
      }
      return;
    }
    if (record.enabled) {
      await redis.zadd(WATCH_ACTIVE_INDEX_KEY, nextPollAtMs, member);
      // Guard against concurrent delete or disable finishing between CAS write and ZADD.
      const latest = parseStoredWatch(await redis.get(watchedSourceItemKey(record.userId, record.id)));
      if (!latest || latest.userId !== record.userId || !latest.enabled) {
        await redis.zrem(WATCH_ACTIVE_INDEX_KEY, member);
      }
    } else {
      await redis.zrem(WATCH_ACTIVE_INDEX_KEY, member);
      // Guard against concurrent re-enable finishing between CAS write and ZREM.
      const latest = parseStoredWatch(await redis.get(watchedSourceItemKey(record.userId, record.id)));
      if (latest && latest.userId === record.userId && latest.enabled) {
        const dueAt =
          latest.lastPolledAt !== undefined
            ? latest.lastPolledAt + latest.pollIntervalSeconds * 1000
            : Date.now();
        await redis.zadd(WATCH_ACTIVE_INDEX_KEY, dueAt, member);
      }
    }
  }

  private async mutateRecordAtomically(
    id: string,
    userId: string,
    stepName: string,
    transform: (existing: WatchedSourceRecord) => { updated: WatchedSourceRecord; nextPollAtMs: number }
  ): Promise<WatchedSourceRecord | null> {
    const redis = this.getRedis();
    if (!redis) {
      const existing = this.records.get(id);
      if (!existing || existing.userId !== userId) return null;
      const { updated, nextPollAtMs } = transform(cloneWatch(existing));
      this.records.set(id, cloneWatch(updated));
      await this.syncActiveIndex(updated, nextPollAtMs);
      return cloneWatch(updated);
    }

    const itemKey = watchedSourceItemKey(userId, id);
    try {
      for (let attempt = 0; attempt < WATCH_CAS_MAX_ATTEMPTS; attempt++) {
        const expectedRaw = await redis.get(itemKey);
        const existing = parseStoredWatch(expectedRaw);
        if (!expectedRaw || !existing || existing.userId !== userId) return null;

        const { updated, nextPollAtMs } = transform(existing);
        const nextRaw = JSON.stringify(updated);
        const casResult = Number(await redis.eval(CAS_SET_WATCH_LUA, 1, itemKey, expectedRaw, nextRaw));
        if (casResult === -1) return null;
        if (casResult === 1) {
          await this.syncActiveIndex(updated, nextPollAtMs);
          return cloneWatch(updated);
        }
      }
      throw new Error(`Exceeded ${WATCH_CAS_MAX_ATTEMPTS} CAS attempts updating watched source ${id}`);
    } catch (err) {
      failClosed(stepName, err);
    }
  }

  async create(userId: string, input: WatchedSourceCreateInput): Promise<WatchedSourceRecord> {
    const id = `ws_${crypto.randomBytes(16).toString('hex')}`;
    const now = Date.now();
    const storedSecret = resolveStoredWebhookSecret(userId, id, input);
    const record: WatchedSourceRecord = cloneWatch({
      id,
      userId,
      name: input.name,
      enabled: input.enabled,
      seedExisting: input.seedExisting,
      source: input.source,
      action: input.action,
      destination: input.destination,
      pollIntervalSeconds: input.pollIntervalSeconds,
      ...(input.webhookUrl !== undefined ? { webhookUrl: input.webhookUrl } : {}),
      ...(storedSecret !== undefined ? { webhookSecret: storedSecret } : {}),
      seeded: false,
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
    });

    const redis = this.getRedis();
    if (!redis) {
      const existing = this.userIndex.get(userId) ?? new Set<string>();
      if (existing.size >= MAX_WATCHED_SOURCES_PER_ACCOUNT) {
        throw new WatchedSourceLimitError();
      }
      existing.add(id);
      this.userIndex.set(userId, existing);
      this.records.set(id, record);
      this.seenMaps.set(id, new Map());
      await this.syncActiveIndex(record, now);
      return cloneWatch(record);
    }

    try {
      const created = await redis.eval(
        CREATE_WATCH_LUA,
        2,
        watchedUserIndexKey(userId),
        watchedSourceItemKey(userId, id),
        id,
        JSON.stringify(record),
        String(MAX_WATCHED_SOURCES_PER_ACCOUNT)
      );
      if (Number(created) === 0) {
        throw new WatchedSourceLimitError();
      }
      await this.syncActiveIndex(record, now);
      return cloneWatch(record);
    } catch (err) {
      if (err instanceof WatchedSourceLimitError) throw err;
      failClosed('create', err);
    }
  }

  async get(id: string, userId: string): Promise<WatchedSourceRecord | null> {
    if (!userId || !WATCHED_SOURCE_ID_PATTERN.test(id)) return null;
    const redis = this.getRedis();
    if (!redis) {
      const stored = this.records.get(id);
      if (!stored || stored.userId !== userId) return null;
      return cloneWatch(stored);
    }
    try {
      const parsed = parseStoredWatch(await redis.get(watchedSourceItemKey(userId, id)));
      if (!parsed || parsed.userId !== userId) return null;
      return parsed;
    } catch (err) {
      failClosed('get', err);
    }
  }

  async list(userId: string): Promise<WatchedSourceRecord[]> {
    const redis = this.getRedis();
    if (!redis) {
      const ids = this.userIndex.get(userId);
      if (!ids || ids.size === 0) return [];
      const items: WatchedSourceRecord[] = [];
      for (const id of ids) {
        const rec = this.records.get(id);
        if (rec && rec.userId === userId) items.push(cloneWatch(rec));
      }
      return items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    }

    try {
      const ids = await redis.smembers(watchedUserIndexKey(userId));
      if (ids.length === 0) return [];
      const keys = ids.map((id) => watchedSourceItemKey(userId, id));
      const rawValues = await redis.mget(...keys);
      const items: WatchedSourceRecord[] = [];
      for (const raw of rawValues) {
        const parsed = parseStoredWatch(raw);
        if (parsed && parsed.userId === userId) items.push(parsed);
      }
      return items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    } catch (err) {
      failClosed('list', err);
    }
  }

  async update(
    id: string,
    userId: string,
    next: WatchedSourceCreateInput,
    options?: { resetFailures?: boolean }
  ): Promise<WatchedSourceRecord | null> {
    if (!userId || !WATCHED_SOURCE_ID_PATTERN.test(id)) return null;
    const resetFailures = Boolean(options?.resetFailures && next.enabled);
    const now = Date.now();
    const storedSecret = resolveStoredWebhookSecret(userId, id, next);

    return this.mutateRecordAtomically(id, userId, 'update', (existing) => {
      const updated: WatchedSourceRecord = cloneWatch({
        id: existing.id,
        userId,
        name: next.name,
        enabled: next.enabled,
        seedExisting: next.seedExisting,
        source: next.source,
        action: next.action,
        destination: next.destination,
        pollIntervalSeconds: next.pollIntervalSeconds,
        ...(next.webhookUrl !== undefined ? { webhookUrl: next.webhookUrl } : {}),
        ...(storedSecret !== undefined ? { webhookSecret: storedSecret } : {}),
        seeded: existing.seeded,
        ...(existing.lastPolledAt !== undefined ? { lastPolledAt: existing.lastPolledAt } : {}),
        ...(existing.lastTriggeredAt !== undefined ? { lastTriggeredAt: existing.lastTriggeredAt } : {}),
        ...(!resetFailures && existing.lastError !== undefined ? { lastError: existing.lastError } : {}),
        consecutiveFailures: resetFailures ? 0 : existing.consecutiveFailures,
        createdAt: existing.createdAt,
        updatedAt: now,
      });
      return { updated, nextPollAtMs: now };
    });
  }

  async recordPollOutcome(
    id: string,
    userId: string,
    outcome: {
      now: number;
      seeded: boolean;
      triggeredAny: boolean;
      lastError?: string;
      countAsFailure: boolean;
    }
  ): Promise<WatchedSourceRecord | null> {
    if (!userId || !WATCHED_SOURCE_ID_PATTERN.test(id)) return null;
    const safeError = outcome.lastError ? outcome.lastError.slice(0, MAX_WATCH_ERROR_LENGTH) : undefined;

    return this.mutateRecordAtomically(id, userId, 'recordPollOutcome', (existing) => {
      const nextFailures = outcome.countAsFailure ? existing.consecutiveFailures + 1 : 0;
      const shouldPause = outcome.countAsFailure && nextFailures >= MAX_CONSECUTIVE_FAILURES;
      const updated: WatchedSourceRecord = {
        ...existing,
        seeded: existing.seeded || outcome.seeded,
        enabled: shouldPause ? false : existing.enabled,
        lastPolledAt: outcome.now,
        lastTriggeredAt: outcome.triggeredAny ? outcome.now : existing.lastTriggeredAt,
        consecutiveFailures: nextFailures,
        updatedAt: outcome.now,
      };
      if (safeError !== undefined) {
        updated.lastError = safeError;
      } else {
        delete updated.lastError;
      }
      return { updated, nextPollAtMs: outcome.now + updated.pollIntervalSeconds * 1000 };
    });
  }

  async delete(id: string, userId: string): Promise<boolean> {
    if (!userId || !WATCHED_SOURCE_ID_PATTERN.test(id)) return false;
    const redis = this.getRedis();
    if (!redis) {
      const existing = this.records.get(id);
      if (!existing || existing.userId !== userId) return false;
      this.records.delete(id);
      this.seenMaps.delete(id);
      this.userIndex.get(userId)?.delete(id);
      this.activeSchedule.delete(activeScheduleMember(userId, id));
      return true;
    }

    try {
      // Delete the item first so concurrent CAS mutations fail closed before pruning the active index.
      const removed = await redis.eval(
        DELETE_WATCH_LUA,
        4,
        watchedUserIndexKey(userId),
        watchedSourceItemKey(userId, id),
        watchedSourceSeenKey(userId, id),
        watchedSourceSeenOrderKey(userId, id),
        id
      );
      await redis.zrem(WATCH_ACTIVE_INDEX_KEY, activeScheduleMember(userId, id));
      return Number(removed) > 0;
    } catch (err) {
      failClosed('delete', err);
    }
  }

  async listSeen(id: string, userId: string, keys?: readonly string[]): Promise<Map<string, number>> {
    if (keys !== undefined && keys.length === 0) return new Map();
    const redis = this.getRedis();
    if (!redis) {
      const map = this.seenMaps.get(id);
      if (!map) return new Map();
      if (keys === undefined) return new Map(map);
      const out = new Map<string, number>();
      for (const key of keys) {
        const size = map.get(key);
        if (size !== undefined) out.set(key, size);
      }
      return out;
    }
    try {
      const seenKey = watchedSourceSeenKey(userId, id);
      const out = new Map<string, number>();
      if (keys !== undefined) {
        const uniqueKeys = [...new Set(keys)];
        for (let i = 0; i < uniqueKeys.length; i += SEEN_BATCH_SIZE) {
          const batch = uniqueKeys.slice(i, i + SEEN_BATCH_SIZE);
          const values = await redis.hmget(seenKey, ...batch);
          for (let j = 0; j < batch.length; j += 1) {
            const raw = values[j];
            if (raw === null || raw === undefined) continue;
            const size = Number(raw);
            if (Number.isFinite(size)) out.set(batch[j]!, size);
          }
        }
        return out;
      }
      const raw = await redis.hgetall(seenKey);
      for (const [key, value] of Object.entries(raw)) {
        const size = Number(value);
        if (Number.isFinite(size)) out.set(key, size);
      }
      return out;
    } catch (err) {
      failClosed('listSeen', err);
    }
  }

  async listSeenForKeys(id: string, userId: string, keys: readonly string[]): Promise<Map<string, number>> {
    return this.listSeen(id, userId, keys);
  }

  async markFilesSeen(
    id: string,
    userId: string,
    entries: ReadonlyArray<WatchedSourceListEntry>,
    maxSeen = MAX_SEEN_KEYS_PER_WATCH
  ): Promise<number> {
    if (entries.length === 0) return 0;
    const redis = this.getRedis();
    if (!redis) {
      const existing = this.records.get(id);
      if (!existing || existing.userId !== userId) return 0;
      let map = this.seenMaps.get(id);
      if (!map) {
        map = new Map();
        this.seenMaps.set(id, map);
      }
      for (const entry of entries) {
        map.delete(entry.key);
        map.set(entry.key, entry.size);
        while (map.size > maxSeen) {
          const oldest = map.keys().next();
          if (oldest.done) break;
          map.delete(oldest.value);
        }
      }
      return map.size;
    }

    try {
      let finalCount = 0;
      for (let i = 0; i < entries.length; i += SEEN_BATCH_SIZE) {
        const batch = entries.slice(i, i + SEEN_BATCH_SIZE);
        const args: string[] = [String(maxSeen)];
        for (const item of batch) {
          args.push(item.key, String(item.size));
        }
        finalCount = Number(
          await redis.eval(
            MARK_SEEN_LUA,
            3,
            watchedSourceSeenKey(userId, id),
            watchedSourceSeenOrderKey(userId, id),
            watchedSourceItemKey(userId, id),
            ...args
          )
        );
      }
      return finalCount;
    } catch (err) {
      failClosed('markFilesSeen', err);
    }
  }

  async listDueActiveSources(nowMs: number, limit: number): Promise<Array<{ userId: string; id: string }>> {
    if (limit <= 0) return [];
    const redis = this.getRedis();
    if (!redis) {
      const due: Array<{ userId: string; id: string; at: number }> = [];
      for (const [member, dueAt] of this.activeSchedule.entries()) {
        if (dueAt <= nowMs) {
          const parsed = parseActiveScheduleMember(member);
          if (parsed) due.push({ ...parsed, at: dueAt });
        }
      }
      due.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
      return due.slice(0, limit).map(({ userId, id }) => ({ userId, id }));
    }

    try {
      const members = await redis.zrangebyscore(WATCH_ACTIVE_INDEX_KEY, '-inf', String(nowMs), 'LIMIT', 0, limit);
      const out: Array<{ userId: string; id: string }> = [];
      for (const member of members) {
        const parsed = parseActiveScheduleMember(member);
        if (parsed) out.push(parsed);
      }
      return out;
    } catch (err) {
      failClosed('listDueActiveSources', err);
    }
  }

  /** Removes a deleted or disabled member from `watched:active` so it no longer consumes tick slots. */
  async removeFromActiveIndex(userId: string, id: string): Promise<void> {
    const member = activeScheduleMember(userId, id);
    const redis = this.getRedis();
    if (!redis) {
      this.activeSchedule.delete(member);
      return;
    }
    try {
      await redis.zrem(WATCH_ACTIVE_INDEX_KEY, member);
    } catch (err) {
      log.error('[WatchedSourceStore] Failed pruning stale watched:active entry:', { error: err });
    }
  }

  async listIdsByUser(userId: string): Promise<string[]> {
    const redis = this.getRedis();
    if (!redis) {
      const ids = this.userIndex.get(userId);
      return ids ? [...ids].sort((a, b) => a.localeCompare(b)) : [];
    }
    try {
      const ids = await redis.smembers(watchedUserIndexKey(userId));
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
        this.seenMaps.delete(id);
        this.activeSchedule.delete(activeScheduleMember(userId, id));
      }
      this.userIndex.delete(userId);
      return ids;
    }
    try {
      const keysToDelete: string[] = [watchedUserIndexKey(userId)];
      for (const id of ids) {
        keysToDelete.push(
          watchedSourceItemKey(userId, id),
          watchedSourceSeenKey(userId, id),
          watchedSourceSeenOrderKey(userId, id)
        );
      }
      if (keysToDelete.length > 0) {
        await redis.del(...keysToDelete);
      }
      if (ids.length > 0) {
        const activeMembers = ids.map((id) => activeScheduleMember(userId, id));
        await redis.zrem(WATCH_ACTIVE_INDEX_KEY, ...activeMembers);
      }
      return ids;
    } catch (err) {
      failClosed('deleteAllForUser', err);
    }
  }
}

export const watchedSourceStore = new WatchedSourceStore();
export function createWatchedSourceStore(redisClient?: Redis): WatchedSourceStore {
  return new WatchedSourceStore(redisClient);
}
