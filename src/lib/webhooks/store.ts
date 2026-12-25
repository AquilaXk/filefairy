import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { redisKeyStore } from '../api-keys/redis-key-store';
import { createConfiguredRedisClientForRole, hasConfiguredRedisForRole } from '../redis/client-factory';
import { readyGatedRedis } from '../redis/when-ready';
import { maskFailure } from '../security/server-paths';
import {
  MAX_WEBHOOK_SUBSCRIPTIONS_PER_ACCOUNT,
  WEBHOOK_SUBSCRIPTION_ID_PATTERN,
  type WebhookSubscriptionCreateInput,
  type WebhookSubscriptionRecord,
  type WebhookSubscriptionUpdateInput,
} from './types';
import { createLogger } from '../logger';

const log = createLogger('webhooks/store');

const CAS_MAX_ATTEMPTS = 8;
/** Minimum interval between manual test deliveries for the same webhook subscription. */
export const WEBHOOK_TEST_COOLDOWN_MS = 10_000;
const MAX_COOLDOWN_MEMORY_ENTRIES = 1024;

const CREATE_SUB_LUA = `
local indexKey = KEYS[1]
local itemKey = KEYS[2]
local id = ARGV[1]
local payload = ARGV[2]
local maxCount = tonumber(ARGV[3])
if redis.call('SCARD', indexKey) >= maxCount then
  return 0
end
redis.call('SADD', indexKey, id)
redis.call('SET', itemKey, payload)
return 1
`;

const CAS_SET_SUB_LUA = `
local itemKey = KEYS[1]
local expectedRaw = ARGV[1]
local nextRaw = ARGV[2]
local current = redis.call('GET', itemKey)
if not current then return -1 end
if current ~= expectedRaw then return 0 end
redis.call('SET', itemKey, nextRaw, 'XX')
return 1
`;

const DELETE_SUB_LUA = `
local indexKey = KEYS[1]
local itemKey = KEYS[2]
local id = ARGV[1]
redis.call('SREM', indexKey, id)
return redis.call('DEL', itemKey)
`;

function ownerTag(userId: string): string {
  return encodeURIComponent(userId.replace(/[{}]/g, '_'));
}

function subscriptionIndexKey(userId: string): string {
  return `${redisKeyStore.getPrefix()}webhook:subs:{${ownerTag(userId)}}`;
}

function subscriptionItemKey(userId: string, id: string): string {
  return `${redisKeyStore.getPrefix()}webhook:sub:{${ownerTag(userId)}}:${id}`;
}

function testCooldownKey(userId: string, id: string): string {
  return `${redisKeyStore.getPrefix()}webhook:test-cooldown:{${ownerTag(userId)}}:${id}`;
}

export class WebhookSubscriptionLimitError extends Error {
  readonly status = 409;
  readonly code = 'webhook_subscription_limit_reached';

  constructor(limit = MAX_WEBHOOK_SUBSCRIPTIONS_PER_ACCOUNT) {
    super(`An account holds at most ${limit} webhook subscriptions. Delete one you no longer use, then create a new one.`);
    this.name = 'WebhookSubscriptionLimitError';
  }
}

export class WebhookSubscriptionStoreUnavailableError extends Error {
  readonly status = 503;

  constructor(message = 'The webhook subscription store is temporarily unavailable.') {
    super(message);
    this.name = 'WebhookSubscriptionStoreUnavailableError';
  }
}

function failClosed(step: string, err: unknown): never {
  log.error(`[WebhookSubscriptionStore] Redis ${step} failed:`, { error: maskFailure(err) });
  throw new WebhookSubscriptionStoreUnavailableError();
}

function cloneRecord(record: WebhookSubscriptionRecord): WebhookSubscriptionRecord {
  return structuredClone(record);
}

function parseSubscription(raw: string | null): WebhookSubscriptionRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as WebhookSubscriptionRecord;
    if (typeof record.id !== 'string' || typeof record.userId !== 'string') return null;
    return record;
  } catch {
    return null;
  }
}

function sortSubscriptions(records: WebhookSubscriptionRecord[]): WebhookSubscriptionRecord[] {
  return records.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
}

export class WebhookSubscriptionStore {
  private readonly records = new Map<string, WebhookSubscriptionRecord>();
  private readonly userIndex = new Map<string, Set<string>>();
  private readonly testCooldowns = new Map<string, number>();
  private redisOverride: Redis | null | undefined = undefined;
  private configuredRedis: Redis | null = null;

  setRedisClient(client: Redis | null | undefined): void {
    this.redisOverride = client;
  }

  resetStore(): void {
    this.records.clear();
    this.userIndex.clear();
    this.testCooldowns.clear();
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

  /** Enforces a per-subscription cooldown on manual test deliveries using Redis TTL or bounded process memory. */
  async acquireTestCooldown(
    userId: string,
    subscriptionId: string,
    cooldownMs = WEBHOOK_TEST_COOLDOWN_MS
  ): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
    const redis = this.getRedis();
    if (!redis) {
      const now = Date.now();
      if (this.testCooldowns.size >= MAX_COOLDOWN_MEMORY_ENTRIES) {
        for (const [entryKey, expiresAt] of this.testCooldowns) {
          if (expiresAt <= now) this.testCooldowns.delete(entryKey);
        }
        if (this.testCooldowns.size >= MAX_COOLDOWN_MEMORY_ENTRIES) {
          const oldestKey = this.testCooldowns.keys().next().value;
          if (oldestKey !== undefined) this.testCooldowns.delete(oldestKey);
        }
      }
      const key = `${userId}:${subscriptionId}`;
      const expiresAt = this.testCooldowns.get(key);
      if (expiresAt !== undefined && expiresAt > now) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((expiresAt - now) / 1000)) };
      }
      this.testCooldowns.set(key, now + cooldownMs);
      return { allowed: true };
    }
    const key = testCooldownKey(userId, subscriptionId);
    try {
      const claimed = await redis.set(key, '1', 'PX', cooldownMs, 'NX');
      if (claimed === 'OK') return { allowed: true };
      const pttl = await redis.pttl(key);
      const remainingMs = pttl > 0 ? pttl : cooldownMs;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
    } catch (err) {
      failClosed('testCooldown', err);
    }
  }

  async create(
    userId: string,
    input: WebhookSubscriptionCreateInput,
    id: string = `whsub_${crypto.randomBytes(16).toString('hex')}`
  ): Promise<WebhookSubscriptionRecord> {
    const now = Date.now();
    const record: WebhookSubscriptionRecord = {
      id,
      userId,
      url: input.url,
      events: [...input.events],
      paused: input.paused,
      createdAt: now,
      updatedAt: now,
    };
    const redis = this.getRedis();
    if (!redis) {
      const existing = this.userIndex.get(userId) ?? new Set<string>();
      if (existing.size >= MAX_WEBHOOK_SUBSCRIPTIONS_PER_ACCOUNT) {
        throw new WebhookSubscriptionLimitError();
      }
      existing.add(id);
      this.userIndex.set(userId, existing);
      this.records.set(id, record);
      return cloneRecord(record);
    }
    try {
      const created = Number(
        await redis.eval(
          CREATE_SUB_LUA,
          2,
          subscriptionIndexKey(userId),
          subscriptionItemKey(userId, id),
          id,
          JSON.stringify(record),
          String(MAX_WEBHOOK_SUBSCRIPTIONS_PER_ACCOUNT)
        )
      );
      if (created === 0) throw new WebhookSubscriptionLimitError();
      return cloneRecord(record);
    } catch (err) {
      if (err instanceof WebhookSubscriptionLimitError) throw err;
      failClosed('create', err);
    }
  }

  async get(id: string, userId: string): Promise<WebhookSubscriptionRecord | null> {
    if (!userId || !WEBHOOK_SUBSCRIPTION_ID_PATTERN.test(id)) return null;
    const redis = this.getRedis();
    if (!redis) {
      const stored = this.records.get(id);
      if (!stored || stored.userId !== userId) return null;
      return cloneRecord(stored);
    }
    try {
      const parsed = parseSubscription(await redis.get(subscriptionItemKey(userId, id)));
      if (!parsed || parsed.userId !== userId) return null;
      return parsed;
    } catch (err) {
      failClosed('get', err);
    }
  }

  async list(userId: string): Promise<WebhookSubscriptionRecord[]> {
    const redis = this.getRedis();
    if (!redis) {
      const ids = this.userIndex.get(userId);
      if (!ids || ids.size === 0) return [];
      const records: WebhookSubscriptionRecord[] = [];
      for (const id of ids) {
        const record = this.records.get(id);
        if (record && record.userId === userId) records.push(cloneRecord(record));
      }
      return sortSubscriptions(records);
    }
    try {
      const ids = await redis.smembers(subscriptionIndexKey(userId));
      if (ids.length === 0) return [];
      const rawValues = await redis.mget(...ids.map((id) => subscriptionItemKey(userId, id)));
      const records: WebhookSubscriptionRecord[] = [];
      for (const raw of rawValues) {
        const parsed = parseSubscription(raw);
        if (parsed && parsed.userId === userId) records.push(parsed);
      }
      return sortSubscriptions(records);
    } catch (err) {
      failClosed('list', err);
    }
  }

  async update(
    id: string,
    userId: string,
    update: WebhookSubscriptionUpdateInput
  ): Promise<WebhookSubscriptionRecord | null> {
    if (!userId || !WEBHOOK_SUBSCRIPTION_ID_PATTERN.test(id)) return null;
    const redis = this.getRedis();
    if (!redis) {
      const existing = this.records.get(id);
      if (!existing || existing.userId !== userId) return null;
      const updated = applyUpdate(existing, update);
      this.records.set(id, updated);
      return cloneRecord(updated);
    }
    const itemKey = subscriptionItemKey(userId, id);
    try {
      for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt += 1) {
        const expectedRaw = await redis.get(itemKey);
        const existing = parseSubscription(expectedRaw);
        if (!expectedRaw || !existing || existing.userId !== userId) return null;
        const updated = applyUpdate(existing, update);
        const result = Number(await redis.eval(CAS_SET_SUB_LUA, 1, itemKey, expectedRaw, JSON.stringify(updated)));
        if (result === -1) return null;
        if (result === 1) return cloneRecord(updated);
      }
      throw new Error(`Exceeded ${CAS_MAX_ATTEMPTS} CAS attempts updating webhook subscription ${id}`);
    } catch (err) {
      if (err instanceof WebhookSubscriptionStoreUnavailableError) throw err;
      failClosed('update', err);
    }
  }

  async delete(id: string, userId: string): Promise<boolean> {
    if (!userId || !WEBHOOK_SUBSCRIPTION_ID_PATTERN.test(id)) return false;
    const redis = this.getRedis();
    if (!redis) {
      const existing = this.records.get(id);
      if (!existing || existing.userId !== userId) return false;
      this.records.delete(id);
      this.userIndex.get(userId)?.delete(id);
      return true;
    }
    try {
      const removed = Number(
        await redis.eval(DELETE_SUB_LUA, 2, subscriptionIndexKey(userId), subscriptionItemKey(userId, id), id)
      );
      return removed > 0;
    } catch (err) {
      failClosed('delete', err);
    }
  }

  async listIdsByUser(userId: string): Promise<string[]> {
    const redis = this.getRedis();
    if (!redis) {
      return [...(this.userIndex.get(userId) ?? new Set<string>())].sort((a, b) => a.localeCompare(b));
    }
    try {
      return (await redis.smembers(subscriptionIndexKey(userId))).sort((a, b) => a.localeCompare(b));
    } catch (err) {
      failClosed('listIdsByUser', err);
    }
  }

  async deleteAllForUser(userId: string): Promise<string[]> {
    const ids = await this.listIdsByUser(userId);
    const redis = this.getRedis();
    if (!redis) {
      for (const id of ids) this.records.delete(id);
      this.userIndex.delete(userId);
      return ids;
    }
    try {
      const keys = [subscriptionIndexKey(userId), ...ids.map((id) => subscriptionItemKey(userId, id))];
      if (keys.length > 0) await redis.del(...keys);
      return ids;
    } catch (err) {
      failClosed('deleteAllForUser', err);
    }
  }
}

function applyUpdate(existing: WebhookSubscriptionRecord, update: WebhookSubscriptionUpdateInput): WebhookSubscriptionRecord {
  return {
    ...existing,
    ...(update.url !== undefined ? { url: update.url } : {}),
    ...(update.events !== undefined ? { events: [...update.events] } : {}),
    ...(update.paused !== undefined ? { paused: update.paused } : {}),
    updatedAt: Date.now(),
  };
}

export const webhookSubscriptionStore = new WebhookSubscriptionStore();
