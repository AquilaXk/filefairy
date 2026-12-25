import crypto from 'node:crypto';
import type { UserTier } from '../auth/types';
import { redisUserStore, type RedisUserStore } from '../auth/redis-user-store';
import { failClosed } from '../auth/store-unavailable';
import { isClusterRedis, scanClusterSafe } from '../redis/cluster-ops';
import { entitlementOf, isEntitlingStatus } from './entitlement';
import type { SubscriptionChange, SubscriptionRecord } from './types';

/**
 * Subscription records and the tier they give. The records live under the user store's key prefix, so one atomic script can
 * write the subscription, its index and the account's tier together (the prefix carries one hash tag for every key):
 *
 * - `billing:event:<event id>`        a marker that this event was applied, for `EVENT_ID_TTL_SECONDS`;
 * - `billing:sub:<user id>`           the account's subscription, as JSON;
 * - `billing:subindex:<provider id>`  the account a provider's subscription id belongs to;
 * - `billing:lock:<name>`             a lock that keeps one process at a time on a job (the reconciliation).
 *
 * A step that fails throws `AuthStoreUnavailableError` and is never answered from memory when Redis is configured, as in the
 * user store: a process with its own copy would grant or withhold a plan from a stale state. Without Redis (development and
 * tests) the records live in this process.
 */

/**
 * How long an applied event id is remembered. The signature check already refuses an event older than a few seconds, so
 * this bounds the replay of a captured request; Paddle retries a failed delivery for days, and each retry is signed anew.
 */
export const EVENT_ID_TTL_SECONDS = 7 * 24 * 60 * 60;

export type ApplyResult = 'applied' | 'duplicate' | 'stale' | 'other_subscription' | 'unknown_user';

const APPLY_LUA = `
-- KEYS[1]: event marker, KEYS[2]: the account's subscription, KEYS[3]: the account's record,
-- KEYS[4]: the new subscription index, KEYS[5] (optional): the expected old subscription index
-- ARGV[1]: marker ttl seconds, ARGV[2]: subscription JSON, ARGV[3]: event time, ARGV[4]: new subscription id,
-- ARGV[5]: whether the new status can hold a plan (1 or 0), ARGV[6]: the tier, ARGV[7]: when the tier ends ('' for never),
-- ARGV[8]: user id, ARGV[9]: now, ARGV[10]: event id, ARGV[11]: new status, ARGV[12]: expected old subscription id ('' if none)
local rawUser = redis.call('GET', KEYS[3])
if not rawUser then return 'unknown_user' end
local user = cjson.decode(rawUser)
if user.erasingAt ~= nil and user.erasingAt ~= cjson.null then return 'unknown_user' end
if redis.call('EXISTS', KEYS[1]) == 1 then return 'duplicate' end
local statusRank = { trialing = 1, active = 2, past_due = 3, paused = 4, canceled = 5 }
local function isPaddleUlidEvent(id)
  return type(id) == 'string' and #id == 30 and string.match(id, '^evt_[0-9a-hjkmnp-tv-z]+$') ~= nil
end
local oldSubId = nil
local rawSub = redis.call('GET', KEYS[2])
local existing = nil
local existingAt = 0
local incomingAt = tonumber(ARGV[3]) or 0
if rawSub then
  existing = cjson.decode(rawSub)
  existingAt = tonumber(existing.eventAt) or 0
  if existingAt <= incomingAt and existing.providerSubscriptionId ~= ARGV[4] and ARGV[5] == '1' then
    oldSubId = existing.providerSubscriptionId
    if oldSubId and oldSubId ~= '' and (oldSubId ~= ARGV[12] or not KEYS[5]) then
      return {'need_old_subindex', oldSubId}
    end
  end
end
if not redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[1]) then return 'duplicate' end
if existing then
  if existingAt > incomingAt then return 'stale' end
  if existing.providerSubscriptionId ~= ARGV[4] then
    if ARGV[5] ~= '1' then return 'other_subscription' end
  elseif existingAt == incomingAt then
    local existingRank = statusRank[existing.status] or 0
    local incomingRank = statusRank[ARGV[11]] or 0
    if incomingRank < existingRank then return 'stale' end
    if incomingRank == existingRank and isPaddleUlidEvent(existing.eventId) and isPaddleUlidEvent(ARGV[10]) and existing.eventId > ARGV[10] then
      return 'stale'
    end
  end
end
redis.call('SET', KEYS[2], ARGV[2])
redis.call('SET', KEYS[4], ARGV[8])
if oldSubId and oldSubId ~= '' and KEYS[5] and redis.call('GET', KEYS[5]) == ARGV[8] then
  redis.call('DEL', KEYS[5])
end
user.tier = ARGV[6]
if ARGV[7] == '' then user.tierUntil = nil else user.tierUntil = tonumber(ARGV[7]) end
user.updatedAt = tonumber(ARGV[9])
redis.call('SET', KEYS[3], cjson.encode(user))
return 'applied'
`;

/** Atomically deletes a user's subscription and its reverse index when still owned by that user, retrying on concurrent change. */
const FORGET_USER_SUB_LUA = `
-- KEYS[1]: the account's subscription, KEYS[2] (optional): the expected subscription index
-- ARGV[1]: user id, ARGV[2]: expected subscription id ('' if none)
local rawSub = redis.call('GET', KEYS[1])
if not rawSub then return 'empty' end
local existing = cjson.decode(rawSub)
local currentSubId = existing.providerSubscriptionId or ''
if currentSubId ~= '' and (currentSubId ~= ARGV[2] or not KEYS[2]) then
  return {'need_subindex', currentSubId}
end
redis.call('DEL', KEYS[1])
if currentSubId ~= '' and KEYS[2] and redis.call('GET', KEYS[2]) == ARGV[1] then
  redis.call('DEL', KEYS[2])
end
return 'deleted'
`;

/** Maximum CAS retry rounds when a concurrent subscription update changes the old subscription id between pre-read and EVAL. */
const MAX_SUBINDEX_CAS_RETRIES = 3;

/** Releases a lock only for the process that holds it: deletes it, or (ARGV[2] above 0) keeps it for that many more milliseconds. */
const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if tonumber(ARGV[2]) > 0 then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return redis.call('DEL', KEYS[1])
`;

/** Extends a lock only for the process that holds it; returns 1 if renewed, 0 if lost/expired. */
const RENEW_LOCK_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('PEXPIRE', KEYS[1], ARGV[2])
`;

/** The keys one SCAN step asks for, and the most one MGET names. */
const SCAN_BATCH = 500;

const STATUS_RANK: Readonly<Record<SubscriptionRecord['status'], number>> = {
  trialing: 1,
  active: 2,
  past_due: 3,
  paused: 4,
  canceled: 5,
};
const PADDLE_ULID_EVENT_RE = /^evt_[0-9a-hjkmnp-tv-z]{26}$/;
const MEMORY_EVENTS_PRUNE_THRESHOLD = 256;

function isSameTimestampStale(existing: SubscriptionRecord, incoming: SubscriptionRecord, incomingEventId: string): boolean {
  const existingRank = STATUS_RANK[existing.status] ?? 0;
  const incomingRank = STATUS_RANK[incoming.status] ?? 0;
  if (incomingRank < existingRank) return true;
  if (
    incomingRank === existingRank &&
    typeof existing.eventId === 'string' &&
    PADDLE_ULID_EVENT_RE.test(existing.eventId) &&
    PADDLE_ULID_EVENT_RE.test(incomingEventId) &&
    existing.eventId > incomingEventId
  ) {
    return true;
  }
  return false;
}

export class SubscriptionStore {
  private readonly locks = new Map<string, { token: string; until: number }>();
  private readonly bySubscription = new Map<string, string>();
  private readonly byUser = new Map<string, SubscriptionRecord>();
  private readonly events = new Map<string, number>();

  constructor(private readonly users: RedisUserStore = redisUserStore) {}

  private key(...parts: string[]): string {
    return `${this.users.getKeyPrefix()}${parts.join(':')}`;
  }

  /**
   * Applies one event of the provider: the subscription it describes becomes the account's, and the account takes the tier it
   * gives. An event id applies once. An event older than the newest one applied is `stale`. An event about another
   * subscription than the account's current one is `other_subscription` unless its status can hold a plan, so the late
   * cancellation of an old subscription cannot cancel the plan of a new one. An account that no longer exists is `unknown_user`
   * and nothing is kept, so its event id is not used up.
   */
  async apply(change: SubscriptionChange, now: number = Date.now()): Promise<ApplyResult> {
    const record: SubscriptionRecord = {
      ...change.subscription,
      userId: change.userId,
      eventAt: change.eventAt,
      eventId: change.eventId,
    };
    const { tier, until } = entitlementOf(record, now);
    const holdsPlan = isEntitlingStatus(record.status);
    const client = this.users.getRedisClient();
    if (client) {
      try {
        let expectedOldSubId = (await this.findByUser(change.userId))?.providerSubscriptionId ?? '';
        for (let attempt = 0; attempt <= MAX_SUBINDEX_CAS_RETRIES; attempt++) {
          const includeOldSubIndex = expectedOldSubId.length > 0 && expectedOldSubId !== record.providerSubscriptionId;
          const keys = [
            this.key('billing', 'event', change.eventId),
            this.key('billing', 'sub', change.userId),
            this.key(change.userId),
            this.key('billing', 'subindex', record.providerSubscriptionId),
            ...(includeOldSubIndex ? [this.key('billing', 'subindex', expectedOldSubId)] : []),
          ];
          const result = await client.eval(
            APPLY_LUA,
            keys.length,
            ...keys,
            String(EVENT_ID_TTL_SECONDS),
            JSON.stringify(record),
            String(change.eventAt),
            record.providerSubscriptionId,
            holdsPlan ? '1' : '0',
            tier,
            until === undefined ? '' : String(until),
            change.userId,
            String(now),
            change.eventId,
            record.status,
            includeOldSubIndex ? expectedOldSubId : ''
          );
          if (Array.isArray(result) && result[0] === 'need_old_subindex' && typeof result[1] === 'string') {
            expectedOldSubId = result[1];
            continue;
          }
          return String(result) as ApplyResult;
        }
        throw new Error('SubscriptionStore.apply exceeded concurrent subscription-change CAS retries');
      } catch (error) {
        return failClosed('SubscriptionStore', 'apply', error);
      }
    }
    return this.applyInMemory(change.eventId, record, holdsPlan, tier, until, now);
  }

  private pruneExpiredMemoryEvents(now: number): void {
    if (this.events.size < MEMORY_EVENTS_PRUNE_THRESHOLD) return;
    for (const [id, expiresAt] of this.events) {
      if (expiresAt <= now) this.events.delete(id);
    }
  }

  private async applyInMemory(eventId: string, record: SubscriptionRecord, holdsPlan: boolean, tier: UserTier, until: number | undefined, now: number): Promise<ApplyResult> {
    const user = await this.users.findById(record.userId);
    if (!user || typeof user.erasingAt === 'number') return 'unknown_user';
    const existingEventExpiry = this.events.get(eventId);
    if (existingEventExpiry !== undefined) {
      if (existingEventExpiry > now) return 'duplicate';
      this.events.delete(eventId);
    }
    this.pruneExpiredMemoryEvents(now);
    this.events.set(eventId, now + EVENT_ID_TTL_SECONDS * 1000);
    const existing = this.byUser.get(record.userId);
    if (existing && existing.eventAt > record.eventAt) return 'stale';
    if (existing && existing.providerSubscriptionId !== record.providerSubscriptionId) {
      if (!holdsPlan) return 'other_subscription';
    } else if (existing && existing.eventAt === record.eventAt && isSameTimestampStale(existing, record, eventId)) {
      return 'stale';
    }
    if (
      existing &&
      existing.providerSubscriptionId !== record.providerSubscriptionId &&
      this.bySubscription.get(existing.providerSubscriptionId) === record.userId
    ) {
      this.bySubscription.delete(existing.providerSubscriptionId);
    }
    this.byUser.set(record.userId, record);
    this.bySubscription.set(record.providerSubscriptionId, record.userId);
    await this.users.updateUser(record.userId, { tier, tierUntil: until ?? null });
    return 'applied';
  }

  async findByUser(userId: string): Promise<SubscriptionRecord | null> {
    const client = this.users.getRedisClient();
    if (!client) return this.byUser.get(userId) ?? null;
    try {
      const raw = await client.get(this.key('billing', 'sub', userId));
      return raw ? (JSON.parse(raw) as SubscriptionRecord) : null;
    } catch (error) {
      return failClosed('SubscriptionStore', 'findByUser', error);
    }
  }

  /** The account a provider's subscription belongs to, for an event that carries no account of its own. */
  async userOfSubscription(providerSubscriptionId: string): Promise<string | null> {
    const client = this.users.getRedisClient();
    if (!client) return this.bySubscription.get(providerSubscriptionId) ?? null;
    try {
      return await client.get(this.key('billing', 'subindex', providerSubscriptionId));
    } catch (error) {
      return failClosed('SubscriptionStore', 'userOfSubscription', error);
    }
  }

  /** Every account's subscription record, for the comparison with the provider; the keys come from a SCAN, never from KEYS. */
  async listRecords(): Promise<SubscriptionRecord[]> {
    const client = this.users.getRedisClient();
    if (!client) return [...this.byUser.values()];
    try {
      const keys = new Set<string>();
      for await (const batch of scanClusterSafe(client, this.key('billing', 'sub', '*'), SCAN_BATCH)) {
        for (const key of batch) keys.add(key);
      }
      const names = [...keys];
      const records: SubscriptionRecord[] = [];
      const cluster = isClusterRedis(client);
      for (let start = 0; start < names.length; start += SCAN_BATCH) {
        const chunk = names.slice(start, start + SCAN_BATCH);
        const raws = cluster ? await Promise.all(chunk.map((k) => client.get(k))) : await client.mget(...chunk);
        for (const raw of raws) if (raw) records.push(JSON.parse(raw) as SubscriptionRecord);
      }
      return records;
    } catch (error) {
      return failClosed('SubscriptionStore', 'listRecords', error);
    }
  }

  /**
   * Takes the named lock for `ttlMs` and returns its token, or null when another process holds it. The lock ends by itself, so a
   * process that dies while holding it blocks no one for longer than `ttlMs`.
   */
  async acquireLock(name: string, ttlMs: number, now: number = Date.now()): Promise<string | null> {
    const token = crypto.randomUUID();
    const client = this.users.getRedisClient();
    if (!client) {
      const held = this.locks.get(name);
      if (held && held.until > now) return null;
      this.locks.set(name, { token, until: now + ttlMs });
      return token;
    }
    try {
      return (await client.set(this.key('billing', 'lock', name), token, 'PX', ttlMs, 'NX')) === 'OK' ? token : null;
    } catch (error) {
      return failClosed('SubscriptionStore', 'acquireLock', error);
    }
  }

  /** Extends a held lock by `ttlMs` when `token` still matches; returns false if the lock expired or was taken by another caller. */
  async renewLock(name: string, token: string, ttlMs: number, now: number = Date.now()): Promise<boolean> {
    const client = this.users.getRedisClient();
    if (!client) {
      const held = this.locks.get(name);
      if (held?.token !== token || held.until <= now) return false;
      held.until = now + ttlMs;
      return true;
    }
    try {
      return Number(await client.eval(RENEW_LOCK_LUA, 1, this.key('billing', 'lock', name), token, String(ttlMs))) === 1;
    } catch (error) {
      return failClosed('SubscriptionStore', 'renewLock', error);
    }
  }

  /** Lets go of a lock this process took, or (`keepForMs` above 0) keeps it closed for that long after the work, so another process does not repeat it at once. */
  async releaseLock(name: string, token: string, keepForMs: number = 0, now: number = Date.now()): Promise<void> {
    const client = this.users.getRedisClient();
    if (!client) {
      const held = this.locks.get(name);
      if (held?.token !== token) return;
      if (keepForMs > 0) held.until = now + keepForMs;
      else this.locks.delete(name);
      return;
    }
    try {
      await client.eval(RELEASE_LOCK_LUA, 1, this.key('billing', 'lock', name), token, String(keepForMs));
    } catch (error) {
      return failClosed('SubscriptionStore', 'releaseLock', error);
    }
  }

  /** Deletes the account's subscription and its index entry atomically; the erasure of an account calls it before the account goes. */
  async forgetUser(userId: string): Promise<void> {
    const client = this.users.getRedisClient();
    if (client) {
      try {
        let expectedSubId = (await this.findByUser(userId))?.providerSubscriptionId ?? '';
        let completed = false;
        for (let attempt = 0; attempt <= MAX_SUBINDEX_CAS_RETRIES; attempt++) {
          const keys = [
            this.key('billing', 'sub', userId),
            ...(expectedSubId.length > 0 ? [this.key('billing', 'subindex', expectedSubId)] : []),
          ];
          const result = await client.eval(FORGET_USER_SUB_LUA, keys.length, ...keys, userId, expectedSubId);
          if (Array.isArray(result) && result[0] === 'need_subindex' && typeof result[1] === 'string') {
            expectedSubId = result[1];
            continue;
          }
          completed = true;
          break;
        }
        if (!completed) {
          throw new Error('SubscriptionStore.forgetUser exceeded concurrent subscription-change CAS retries');
        }
      } catch (error) {
        return failClosed('SubscriptionStore', 'forgetUser', error);
      }
    }
    const existing = this.byUser.get(userId);
    this.byUser.delete(userId);
    if (existing && this.bySubscription.get(existing.providerSubscriptionId) === userId) {
      this.bySubscription.delete(existing.providerSubscriptionId);
    }
  }

  /** Forgets every record held in this process; for tests. */
  resetStore(): void {
    this.bySubscription.clear();
    this.byUser.clear();
    this.events.clear();
    this.locks.clear();
  }
}

export const subscriptionStore = new SubscriptionStore();
