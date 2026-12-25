import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { redisKeyStore } from '../api-keys/redis-key-store';
import { redactText, redactUrl } from '../security/redact';
import { maskFailure } from '../security/server-paths';
import {
  MAX_WEBHOOK_DELIVERY_LOG_ENTRIES,
  type WebhookDeliveryLogEntry,
  type WebhookDeliveryLogOptions,
  type WebhookDeliveryLogPage,
} from './types';
import { createLogger } from '../logger';

const log = createLogger('webhooks/deliveries');

const DELIVERY_TTL_SECONDS = 30 * 24 * 60 * 60;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

function ownerKey(userId: string): string {
  return `${redisKeyStore.getPrefix()}webhook:deliveries:{${encodeURIComponent(userId.replace(/[{}]/g, '_'))}}`;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(limit)));
}

function parseEntry(raw: string | null | undefined): WebhookDeliveryLogEntry | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as WebhookDeliveryLogEntry;
    if (typeof parsed.id !== 'string' || typeof parsed.ownerUserId !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function sanitizeEntry(entry: WebhookDeliveryLogEntry): WebhookDeliveryLogEntry {
  return {
    ...entry,
    url: redactUrl(entry.url),
    ...(entry.errorMessage !== undefined ? { errorMessage: redactText(entry.errorMessage) } : {}),
  };
}

/** Persistent log of recent webhook delivery attempts per account (Redis list with an in-process fallback). */
export class WebhookDeliveryLogStore {
  private readonly memory = new Map<string, WebhookDeliveryLogEntry[]>();
  private redisOverride: Redis | null | undefined = undefined;

  setRedisClient(client: Redis | null | undefined): void {
    this.redisOverride = client;
  }

  resetStore(): void {
    this.memory.clear();
  }

  private getRedis(): Redis | null {
    if (this.redisOverride !== undefined) return this.redisOverride;
    return redisKeyStore.getRedisClient();
  }

  async record(input: Omit<WebhookDeliveryLogEntry, 'id' | 'createdAt'> & { id?: string; createdAt?: number }): Promise<WebhookDeliveryLogEntry> {
    const entry = sanitizeEntry({
      ...input,
      id: input.id ?? `dlv_${crypto.randomBytes(12).toString('hex')}`,
      createdAt: input.createdAt ?? Date.now(),
    });
    const redis = this.getRedis();
    if (redis) {
      try {
        await redis.lpush(ownerKey(entry.ownerUserId), JSON.stringify(entry));
        await redis.ltrim(ownerKey(entry.ownerUserId), 0, MAX_WEBHOOK_DELIVERY_LOG_ENTRIES - 1);
        await redis.expire(ownerKey(entry.ownerUserId), DELIVERY_TTL_SECONDS);
        return entry;
      } catch (err) {
        log.error('[WebhookDeliveryLogStore] Redis record failed; falling back to process memory:', { error: maskFailure(err) });
      }
    }
    const list = this.memory.get(entry.ownerUserId) ?? [];
    list.unshift(entry);
    if (list.length > MAX_WEBHOOK_DELIVERY_LOG_ENTRIES) list.length = MAX_WEBHOOK_DELIVERY_LOG_ENTRIES;
    this.memory.set(entry.ownerUserId, list);
    return entry;
  }

  async list(userId: string, options: WebhookDeliveryLogOptions = {}): Promise<WebhookDeliveryLogPage> {
    const limit = clampLimit(options.limit);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const all = await this.readAll(userId);
    const filtered = options.subscriptionId
      ? all.filter((entry) => entry.subscriptionId === options.subscriptionId)
      : all;
    return {
      entries: filtered.slice(offset, offset + limit),
      total: filtered.length,
    };
  }

  private async readAll(userId: string): Promise<WebhookDeliveryLogEntry[]> {
    const redis = this.getRedis();
    if (redis) {
      try {
        const raws = await redis.lrange(ownerKey(userId), 0, MAX_WEBHOOK_DELIVERY_LOG_ENTRIES - 1);
        const entries: WebhookDeliveryLogEntry[] = [];
        for (const raw of raws) {
          const parsed = parseEntry(raw);
          if (parsed && parsed.ownerUserId === userId) entries.push(parsed);
        }
        return entries;
      } catch (err) {
        log.error('[WebhookDeliveryLogStore] Redis read failed; falling back to process memory:', { error: maskFailure(err) });
      }
    }
    return [...(this.memory.get(userId) ?? [])];
  }

  async clearForUser(userId: string): Promise<void> {
    const redis = this.getRedis();
    if (redis) {
      await redis.del(ownerKey(userId)).catch(() => undefined);
    }
    this.memory.delete(userId);
  }
}

export const webhookDeliveryLogStore = new WebhookDeliveryLogStore();
