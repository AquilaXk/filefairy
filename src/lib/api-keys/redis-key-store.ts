import crypto from 'node:crypto';
import Redis from 'ioredis';
import { redisUserStore } from '../auth/redis-user-store';
import { AuthStoreUnavailableError, failClosed } from '../auth/store-unavailable';
import { resolveRedisMode } from '../redis/client-factory';
import { deleteKeysClusterSafe, hasRedisHashTag, isClusterRedis } from '../redis/cluster-ops';
import {
  KeyStore,
  type ApiKeyVerification,
  type ListApiKeysOptions,
  apiKeyHashCandidates,
  apiKeySecretAad,
  resolveMaxActiveKeys,
  timingSafeHashMatch,
} from './key-store';
import { quotaAllowanceOf, type QuotaAllowance } from './quota-window';

const QUOTA_ALLOWANCE_SYMBOL: unique symbol = Symbol('quotaAllowance');

interface QuotaUsageWithAllowance extends QuotaUsage {
  [QUOTA_ALLOWANCE_SYMBOL]?: QuotaAllowance;
}

/** Extracts the `QuotaAllowance` resolved alongside a `QuotaUsage` snapshot, if present. */
export function extractQuotaAllowance(usage: QuotaUsage | undefined): QuotaAllowance | undefined {
  return usage ? (usage as QuotaUsageWithAllowance)[QUOTA_ALLOWANCE_SYMBOL] : undefined;
}
import { isUserTier } from '../plan-limits';
import {
  ApiKeyConflictError,
  ApiKeyLimitError,
  type ApiKey,
  type ApiKeyCreateOptions,
  type ApiKeyCreateResult,
  type ApiKeyRotateOptions,
  type ApiKeyRotateResult,
  type ApiKeyUpdateOptions,
  type ChargeEntry,
  type QuotaUsage,
  type UserConversionFile,
  type UserConversionFileInput,
} from './types';
import type { User, UserTier } from '../auth/types';
import { decryptSecret } from './secret-encryption';
import { RedisUserFileHistory } from './user-file-history';
import { isIpInCidr, isIpAllowed } from './ip-utils';
import { resolveRetentionPolicy } from '../storage/result-retention';
import { createConfiguredRedisClient, hasConfiguredRedis, resolveRedisPort } from '../redis/client-factory';
import { readyGatedRedis } from '../redis/when-ready';
import {
  CREATE_API_KEY_LUA_SCRIPT,
  DEDUCT_QUOTA_LUA_SCRIPT,
  DELETE_API_KEY_LUA_SCRIPT,
  RECORD_VERIFIED_KEY_LUA_SCRIPT,
  ROTATE_API_KEY_LUA_SCRIPT,
  SYNC_ACTIVE_API_KEYS_LUA_SCRIPT,
  TOKEN_BUCKET_RATE_LIMIT_LUA_SCRIPT,
  UPDATE_API_KEY_LUA_SCRIPT,
} from './quota-lua-scripts';
import {
  MemoryReservationLedger,
  RESERVATION_LEASE,
  RedisReservationLedger,
  reservationIdOf,
  parseReservationId,
  type ChargeOptions,
  type PackageGrant,
  type PackageGrantOutcome,
  type PackageRefundRequest,
  type PackageRevokeOutcome,
  type PromoCampaign,
  type PromoGrantRequest,
  type QuotaExtension,
  type ReservationLedger,
  type Settlement,
} from './reservation-ledger';
import type { PromoGrant, PromoGrantOutcome, PromoVoidOutcome } from './promo-grants';
import { recordConversionFromReservation } from '../metrics/daily-activity';
import { logChargedConversion } from './charge-request-log';

const MAX_ACTIVE_KEY_SYNC_ATTEMPTS = 16;

export { isIpInCidr, isIpAllowed, RECORD_VERIFIED_KEY_LUA_SCRIPT };
export type { QuotaExtension };

export interface RedisKeyStoreOptions {
  keyPrefix?: string;
  isolated?: boolean;
  redisHost?: string;
  redisPort?: number;
  redisUrl?: string;
  redisClient?: Redis;
}

/** How long a request burst counter lives after the last request it counted, unless the caller sets `ttlSeconds`. */
export const TOKEN_BUCKET_TTL_SECONDS = 3600;
const MAX_TOKEN_BUCKETS = 50_000;
/** Minimum interval between fire-and-forget Redis `lastUsedAt` writes per API key to avoid per-request AOF churn. */
export const LAST_USED_WRITE_THROTTLE_MS = 60_000;
const MAX_LAST_USED_TRACKED_KEYS = 8_192;
const TOKEN_BUCKET_SWEEP_INTERVAL_MS = 60_000;

export interface TokenBucketOptions {
  capacity?: number;
  refillRate?: number;
  cost?: number;
  ttlSeconds?: number;
}

export interface TokenBucketResult {
  allowed: boolean;
  remainingTokens: number;
  retryAfterMs: number;
  serviceUnavailable?: boolean;
  error?: string;
}

interface RedisEndpoint {
  url?: string;
  host?: string;
  port?: number;
}

/** The fail-fast client for the configured Redis, connecting now and waiting for the connection before each command. */
function connectFromEnvironment(endpoint: RedisEndpoint): Redis | undefined {
  const failFast = { enableOfflineQueue: false, maxRetriesPerRequest: 1 };
  try {
    if (endpoint.url) return readyGatedRedis(new Redis(endpoint.url, failFast));
    if (endpoint.host) {
      const port = endpoint.port || resolveRedisPort();
      return readyGatedRedis(new Redis({ host: endpoint.host, port, ...failFast }));
    }
    if (hasConfiguredRedis()) {
      return readyGatedRedis(createConfiguredRedisClient(failFast));
    }
  } catch {}
  return undefined;
}

/** Seconds from now until `endsAt`, at least a minute: the lifetime of the count of a quota window. */
function secondsUntil(endsAt: number): number {
  return Math.max(60, Math.floor((endsAt - Date.now()) / 1000));
}

/**
 * Redis-backed Key Store with atomic Lua script metering and 2-phase quota transactions
 * (Reserve-Commit/Rollback) preventing TOCTOU races in distributed environments.
 */
export class RedisKeyStore extends KeyStore {
  private static sharedLedger: MemoryReservationLedger | undefined;
  private readonly memoryLedger: MemoryReservationLedger;
  /** The ledger in Redis, made once for the client it was made with. */
  private redisLedger: { client: Redis; ledger: RedisReservationLedger } | undefined;
  private readonly keyPrefix: string;
  private redisClient: Redis | null = null;
  private explicitInMemoryOverride = false;
  /** The history of converted files in Redis, made once for the client it was made with. */
  private fileHistoryOf: { client: Redis; history: RedisUserFileHistory } | undefined;
  private nextTokenBucketSweepAt = 0;

  constructor(
    keyPrefixOrOptions?: string | RedisKeyStoreOptions,
    isolated = false
  ) {
    const defaultPrefix = resolveRedisMode() === 'cluster' ? 'easyconvert:{keys}:' : 'easyconvert:';
    let prefix = defaultPrefix;
    let isIsolated = isolated;
    let client: Redis | undefined = undefined;

    if (typeof keyPrefixOrOptions === 'object' && keyPrefixOrOptions !== null) {
      isIsolated = keyPrefixOrOptions.isolated ?? isolated;
      client = keyPrefixOrOptions.redisClient;
      if (!client) {
        client = connectFromEnvironment({
          url: keyPrefixOrOptions.redisUrl,
          host: keyPrefixOrOptions.redisHost,
          port: keyPrefixOrOptions.redisPort,
        });
      }
      const clusterDefault = isClusterRedis(client) ? 'easyconvert:{keys}:' : defaultPrefix;
      prefix = keyPrefixOrOptions.keyPrefix || clusterDefault;
    } else if (typeof keyPrefixOrOptions === 'string') {
      prefix = keyPrefixOrOptions;
      client = connectFromEnvironment({});
    } else {
      client = connectFromEnvironment({});
      if (isClusterRedis(client)) prefix = 'easyconvert:{keys}:';
    }

    super(isIsolated);
    this.keyPrefix = prefix;
    const persist = () => this.persist();
    this.memoryLedger = isIsolated
      ? new MemoryReservationLedger(this.dailyUsage, persist)
      : (RedisKeyStore.sharedLedger ??= new MemoryReservationLedger(this.dailyUsage, persist));
    this.redisClient = client ?? null;
  }

  private canEvalMultiKey(): boolean {
    return Boolean(
      this.redisClient &&
        typeof (this.redisClient as { eval?: unknown }).eval === 'function' &&
        (!isClusterRedis(this.redisClient) || hasRedisHashTag(this.keyPrefix))
    );
  }

  public getRedisClient(): Redis | null {
    return this.redisClient;
  }

  /**
   * With a Redis client, Redis is the only store of keys and usage: the files of `.easyconvert` are neither read nor written, and
   * a Redis step that fails is refused (AuthStoreUnavailableError, `serviceUnavailable` on a verification), never answered from the
   * memory or the file of this process, which would still hold a key that was deleted or revoked elsewhere.
   */
  protected override mirrorsToDisk(): boolean {
    return this.redisClient === null;
  }

  public setRedisClient(client: Redis | null): void {
    this.redisClient = client;
    this.explicitInMemoryOverride = client === null;
    this.clearStandingCache();
    this.lastUsedWriteAt.clear();
  }

  /** True only when a caller (tests) explicitly called `setRedisClient(null)` to run in process memory. */
  public isRedisExplicitlyDisabled(): boolean {
    return this.explicitInMemoryOverride;
  }

  public getPrefix(): string {
    return this.keyPrefix;
  }

  /**
   * Prefix for tenant-sharded keys that carry their own `{owner}` / `{mp:...}` / `{userId}` hash tag
   * (quota ledger, multipart part admission, sync concurrency slots). Strips a leading `{keys}:` tag so
   * Redis Cluster distributes those keys across slots instead of pinning every tenant to the `{keys}` slot.
   */
  public getTenantPrefix(): string {
    return this.getPrefix().replace(/\{[^}]+\}:/g, '');
  }

  /** The history of converted files: in Redis when the store has it, else none (the files kept in this process are the history). */
  private fileHistory(): RedisUserFileHistory | undefined {
    const client = this.redisClient;
    if (!client) return undefined;
    if (this.fileHistoryOf?.client !== client) this.fileHistoryOf = { client, history: new RedisUserFileHistory(client, this.keyPrefix) };
    return this.fileHistoryOf.history;
  }

  /** The ledger of the reservations: in Redis when the store has it, else in this process. */
  private ledger(): ReservationLedger {
    const client = this.redisClient;
    if (!client) return this.memoryLedger;
    if (this.redisLedger?.client !== client) this.redisLedger = { client, ledger: new RedisReservationLedger(client, this.getTenantPrefix()) };
    return this.redisLedger.ledger;
  }

  /** Gives back the in-memory reservations whose lease ended; Redis gives back its own in every step. */
  public cleanExpiredReservations(): number {
    return this.redisClient ? 0 : this.memoryLedger.reclaim();
  }

  public override async getQuotaUsage(userId: string): Promise<QuotaUsage> {
    this.cleanExpiredReservations();
    this.ensureInitialized();
    try {
      const allowance = await quotaAllowanceOf(userId);
      const { window, limit, subscribed } = allowance;
      const { used, packageCredits, packageHeld, promoCredits, promoNextExpiry } = await this.ledger().used(userId, window.key);
      const free = Math.max(0, limit - used);
      const usage: QuotaUsageWithAllowance = {
        // A payer whose credits are all held by work in flight is still a payer; `remaining`, `promoCredits` and `packageCredits` count what can be spent now.
        // Promotional credits are left out of the tier: a free grant never opens the limits of a paid plan (entry 374).
        tier: subscribed || packageCredits + packageHeld > 0 ? 'paid' : 'free',
        period: window.period,
        dailyLimit: limit,
        usedToday: used,
        remaining: free + promoCredits + packageCredits,
        resetAt: window.endsAt,
        packageCredits,
        promoCredits,
        ...(promoNextExpiry === undefined ? {} : { promoExpiresAt: promoNextExpiry }),
      };
      Object.defineProperty(usage, QUOTA_ALLOWANCE_SYMBOL, { value: allowance, enumerable: false });
      return usage;
    } catch (err) {
      // The account store's own refusal keeps its type (a 503 in the route); any other failure is the quota service's.
      if (err instanceof AuthStoreUnavailableError) throw err;
      console.error('[RedisKeyStore] getQuotaUsage failed:', err);
      throw new Error('Distributed quota service is temporarily unavailable');
    }
  }

  private readonly standingCache = new Map<string, { standing: { balance: number; held: number }; expiresAt: number }>();
  private readonly lastUsedWriteAt = new Map<string, number>();

  public clearStandingCache(userId?: string): void {
    if (userId) {
      this.standingCache.delete(userId);
    } else {
      this.standingCache.clear();
    }
  }

  /** `user` with the paid tier when its package balance, or the package credits that work in flight holds, is above zero: packages are held beside the account, so the tier of the record does not say. Throws `AuthStoreUnavailableError` when the balance cannot be read. */
  public async withCreditTier<T extends { id: string; tier: UserTier }>(user: T): Promise<T> {
    if (user.tier === 'paid') return user;
    const baseUser = isUserTier(user.tier) ? user : { ...user, tier: 'free' as const };
    try {
      const now = Date.now();
      const cached = this.standingCache.get(user.id);
      let standing: { balance: number; held: number };
      if (cached && cached.expiresAt > now) {
        standing = cached.standing;
      } else {
        standing = await this.ledger().packageStanding(user.id);
        if (this.standingCache.size >= 4096) {
          const first = this.standingCache.keys().next().value;
          if (first) this.standingCache.delete(first);
        }
        this.standingCache.set(user.id, { standing, expiresAt: now + 1000 });
      }
      return standing.balance + standing.held > 0 ? { ...baseUser, tier: 'paid' } : baseUser;
    } catch (error) {
      // The balance decides the tier of who a caller is, so a store that cannot answer is a 503 here, as for the account store, never a 500 or a guess.
      return failClosed('RedisKeyStore', 'withCreditTier', error);
    }
  }

  /** The package balance of `userId`. */
  public async packageBalance(userId: string): Promise<number> {
    return this.ledger().packageBalance(userId);
  }

  /** The package credit debt of `userId` carried forward from spent refunded or charged-back package credits. */
  public async packageDebt(userId: string): Promise<number> {
    return this.ledger().packageDebt(userId);
  }

  /** How many package payments were ever credited to `userId`, spent or not; the erasure of the account deletes the index a refund finds the account by. */
  public async packageTransactionCount(userId: string): Promise<number> {
    return this.ledger().packageTransactionCount(userId);
  }

  /** Places an account-level checkout hold (e.g. after an approved payment chargeback). */
  public async setBillingHold(userId: string, reason: string): Promise<void> {
    return this.ledger().setBillingHold(userId, reason);
  }

  /** Clears an account-level checkout hold. */
  public async clearBillingHold(userId: string): Promise<void> {
    return this.ledger().clearBillingHold(userId);
  }

  /** Whether `userId` has an active checkout hold; fails closed via `AuthStoreUnavailableError` if Redis cannot answer. */
  public async hasBillingHold(userId: string): Promise<boolean> {
    try {
      return await this.ledger().hasBillingHold(userId);
    } catch (error) {
      return failClosed('RedisKeyStore', 'hasBillingHold', error);
    }
  }

  /** Adds the credits of a paid package payment to the account, once for each transaction id, and remembers whose payment it is for refunds. */
  public async creditPackage(userId: string, grant: PackageGrant): Promise<PackageGrantOutcome> {
    this.clearStandingCache(userId);
    const outcome = await this.ledger().grantPackage(userId, grant);
    await this.ledger().rememberTransactionOwner(grant.transactionId, userId);
    return outcome;
  }

  /** The account a package payment was credited to, or null. */
  public async packageTransactionOwner(transactionId: string): Promise<string | null> {
    return this.ledger().transactionOwner(transactionId);
  }

  /** Takes back the unused credits of a refunded package payment, once for each adjustment. */
  public async revokePackage(userId: string, refund: PackageRefundRequest): Promise<PackageRevokeOutcome> {
    this.clearStandingCache(userId);
    return this.ledger().revokePackage(userId, refund);
  }

  /** Gives `userId` the promotional grant of a campaign, once for each campaign and account (entry 374). The tier of the account does not change, so the standing cache is left alone. */
  public async grantPromoCredits(userId: string, request: PromoGrantRequest, budget?: number): Promise<PromoGrantOutcome> {
    return this.ledger().grantPromo(userId, request, budget);
  }

  /** Takes the credits left of a campaign's grant out of the account; what was spent stays spent. */
  public async voidPromoCredits(userId: string, campaignId: string, at: number = Date.now()): Promise<PromoVoidOutcome> {
    return this.ledger().voidPromo(userId, campaignId, at);
  }

  /** Marks the campaign voided, so that it takes no more grants. */
  public async voidPromoCampaign(campaignId: string, at: number = Date.now()): Promise<void> {
    return this.ledger().voidPromoCampaign(campaignId, at);
  }

  /** Every promotional grant of an account, voided and ended ones too. */
  public async promoGrants(userId: string): Promise<PromoGrant[]> {
    return this.ledger().promoGrants(userId);
  }

  /** The count of a campaign, or null when it never granted. */
  public async promoCampaign(campaignId: string): Promise<PromoCampaign | null> {
    return this.ledger().promoCampaign(campaignId);
  }

  /** A page of the accounts a campaign counts, from `cursor` ('0' to start); `next` is '0' at the end. */
  public async promoCampaignOwners(campaignId: string, cursor: string = '0'): Promise<{ owners: string[]; next: string }> {
    return this.ledger().promoCampaignOwners(campaignId, cursor);
  }

  /** The newest charges of an account, newest first, at most RECENT_CHARGES. */
  public async recentCharges(userId: string): Promise<ChargeEntry[]> {
    return this.ledger().recentCharges(userId);
  }

  /** The append-only charge history of an account, newest first, optionally bounded to `limit` entries. */
  public async chargeHistory(userId: string, limit?: number): Promise<ChargeEntry[]> {
    return this.ledger().chargeHistory(userId, limit);
  }

  /**
   * Directly deduces quota atomically without 2-phase reservations.
   */
  public async deductQuota(
    userId: string,
    units: number = 1
  ): Promise<{ allowed: boolean; remaining: number; error?: string; serviceUnavailable?: boolean }> {
    if (
      !userId ||
      typeof userId !== 'string' ||
      userId.trim().length === 0 ||
      !Number.isFinite(units) ||
      units < 0
    ) {
      return { allowed: false, remaining: 0 };
    }
    this.cleanExpiredReservations();
    this.ensureInitialized();
    const { window, limit: dailyLimit } = await quotaAllowanceOf(userId);

    if (this.redisClient) {
      try {
        const usageKey = `${this.getTenantPrefix()}usage:{${userId}}:${window.key}`;
        const result = (await this.redisClient.eval(
          DEDUCT_QUOTA_LUA_SCRIPT,
          1,
          usageKey,
          units,
          dailyLimit,
          secondsUntil(window.endsAt)
        )) as [number, number];

        return {
          allowed: Number(result[0]) === 1,
          remaining: Number(result[1]),
        };
      } catch (err) {
        console.error('[RedisKeyStore] Redis deductQuota failed:', err);
        return {
          allowed: false,
          remaining: 0,
          error: 'Distributed quota service is temporarily unavailable',
          serviceUnavailable: true,
        };
      }
    }

    const dateKey = `${userId}:${window.key}`;
    const currentUsed = this.dailyUsage.get(dateKey) ?? 0;

    if (units === 0) {
      return {
        allowed: dailyLimit - currentUsed > 0,
        remaining: Math.max(0, dailyLimit - currentUsed),
      };
    }

    if (currentUsed + units <= dailyLimit) {
      this.dailyUsage.set(dateKey, currentUsed + units);
      this.persist();
      return { allowed: true, remaining: dailyLimit - (currentUsed + units) };
    }
    return { allowed: false, remaining: Math.max(0, dailyLimit - currentUsed) };
  }

  /**
   * 2-Phase Quota Transaction: Phase 1 (Reserve)
   * Atomically verifies and reserves quota units before executing expensive distributed jobs. The reservation is a
   * provisional lease (`RESERVATION_LEASE`): its holder renews it while it runs, or hands it to queued work, else its units
   * come back once the lease ends. Whatever ends it later acts on the UTC day it was made on.
   */
  public async reserveQuota(
    userId: string,
    units: number = 1,
    resolvedAllowance?: QuotaAllowance
  ): Promise<{ allowed: boolean; reservationId?: string; remaining: number; error?: string; serviceUnavailable?: boolean }> {
    if (
      !userId ||
      typeof userId !== 'string' ||
      userId.trim().length === 0 ||
      !Number.isFinite(units) ||
      units < 0
    ) {
      return { allowed: false, remaining: 0 };
    }
    this.ensureInitialized();

    try {
      // One window for the whole reservation: its count, its id and its record never straddle the end of the day or of the month.
      const { window, limit } = resolvedAllowance ?? (await quotaAllowanceOf(userId));
      const day = window.key;
      if (units === 0) {
        const { used, packageCredits, promoCredits } = await this.ledger().used(userId, day);
        const remaining = Math.max(0, limit - used) + promoCredits + packageCredits;
        return { allowed: remaining > 0, remaining };
      }
      const reservationId = reservationIdOf(userId, day);
      const request = { owner: userId, day, dayLeftMs: window.endsAt - Date.now(), reservationId, units, limit, leaseMs: RESERVATION_LEASE.provisionalMs };
      const reserved = await this.ledger().reserve(request);
      this.clearStandingCache(userId);
      return reserved.allowed ? { allowed: true, reservationId, remaining: reserved.remaining } : { allowed: false, remaining: Math.max(0, reserved.remaining) };
    } catch (err) {
      console.error('[RedisKeyStore] Redis reserveQuota failed:', err);
      return {
        allowed: false,
        remaining: 0,
        error: 'Distributed quota service is temporarily unavailable',
        serviceUnavailable: true,
      };
    }
  }

  /**
   * Holds `units` more in the live reservation `reservationId` for the extension `extensionId`, when they fit under the
   * owner's limit for the period: what the extension holds in all, so a repeated call adds only the difference. A reservation that
   * ended, or whose day's count is gone, is not extended and no count is written for it.
   */
  public async extendQuota(reservationId: string, extensionId: string, units: number): Promise<QuotaExtension> {
    const named = parseReservationId(reservationId);
    const extension: QuotaExtension = named
      ? await this.ledger().extend(reservationId, extensionId, units, (await quotaAllowanceOf(named.userId)).limit)
      : { status: 'no-reservation' };
    if (named) this.clearStandingCache(named.userId);
    if (extension.status === 'no-reservation') console.warn(`[RedisKeyStore] Extension ${extensionId} found no live reservation ${reservationId}`);
    return extension;
  }

  /**
   * Moves the end of the lease of the live reservation `reservationId` to `leaseMs` from now, when that is later than it
   * is: a request renews its provisional lease while it runs, and hands the long one to the queued work that ends it.
   * Answers false when the reservation is gone. A failure in Redis throws.
   */
  public async renewReservation(reservationId: string, leaseMs: number): Promise<boolean> {
    return this.ledger().renew(reservationId, leaseMs);
  }

  /**
   * Runs one step that ends a reservation. A failed step is logged and reported as undefined: the count in Redis is unknown,
   * and nothing here tries it again.
   */
  private async endReservation<T>(action: string, reservationId: string, step: (ledger: ReservationLedger) => Promise<T>): Promise<T | undefined> {
    if (!reservationId || typeof reservationId !== 'string') return undefined;
    const ownerId = parseReservationId(reservationId)?.userId;
    if (ownerId) this.clearStandingCache(ownerId);
    try {
      return await step(this.ledger());
    } catch (err) {
      console.error(`[RedisKeyStore] Redis ${action} of reservation ${reservationId} failed:`, err);
      return undefined;
    } finally {
      if (ownerId) this.clearStandingCache(ownerId);
    }
  }

  /**
   * 2-Phase Quota Transaction: Phase 2a (Commit)
   * Confirms successful task completion and finalizes the reservation.
   */
  public async commitQuota(reservationId: string, charge?: ChargeOptions): Promise<boolean> {
    const committed = await this.endReservation('commit', reservationId, (ledger) => ledger.commit(reservationId, charge));
    if (committed?.success === false) console.warn(`[RedisKeyStore] Commit found no live reservation ${reservationId}`);
    this.warnUncharged(reservationId, committed);
    const succeeded = committed?.success === true;
    if (succeeded) {
      this.logCharge(reservationId, committed, charge);
      void recordConversionFromReservation(reservationId, {
        client: this.redisClient,
        keyPrefix: this.keyPrefix,
      }).catch(() => {});
    }
    return succeeded;
  }

  /** Logs the credits a conversion owed on top of its reservation that the account no longer had: the work is done, so the shortfall is only recorded. */
  private warnUncharged(reservationId: string, settlement: Settlement | undefined): void {
    if (settlement && settlement.uncharged > 0) {
      console.warn(`[RedisKeyStore] Reservation ${reservationId} owed ${settlement.uncharged} credits more than the account had left; they were not charged`);
    }
  }

  /** Writes the success line of a charge that ended its reservation; the owner comes from the reservation id. */
  private logCharge(reservationId: string, settlement: Settlement, charge: ChargeOptions | undefined): void {
    const owner = parseReservationId(reservationId)?.userId;
    if (owner && charge?.note) logChargedConversion(owner, charge.note, settlement.uncharged);
  }

  /**
   * 2-Phase Quota Transaction: Phase 2c (Settle with actual units)
   * Adjusts the reserved quota to the actual consumed units (refunding surplus or charging deficit)
   * and finalizes the reservation.
   */
  public async settleQuota(
    reservationId: string,
    actualUnits: number,
    charge?: ChargeOptions
  ): Promise<{ success: boolean; difference: number }> {
    const safeUnits = Math.max(0, Number.isFinite(actualUnits) ? Math.floor(actualUnits) : 0);
    const settled = await this.endReservation('settle', reservationId, (ledger) => ledger.settle(reservationId, safeUnits, charge));
    if (settled?.success === false) console.warn(`[RedisKeyStore] Settle found no live reservation ${reservationId}`);
    this.warnUncharged(reservationId, settled);
    const extraUnits = Math.max(0, Number.isFinite(charge?.extra) ? Math.floor(charge?.extra ?? 0) : 0);
    if (settled?.success === true && (safeUnits > 0 || extraUnits > 0)) {
      this.logCharge(reservationId, settled, charge);
      void recordConversionFromReservation(reservationId, {
        client: this.redisClient,
        keyPrefix: this.keyPrefix,
      }).catch(() => {});
    }
    return settled ? { success: settled.success, difference: settled.difference } : { success: false, difference: 0 };
  }

  /**
   * 2-Phase Quota Transaction: Phase 2b (Rollback / Refund)
   * Rolls back reserved quota units when a conversion fails or times out.
   */
  public async rollbackQuota(reservationId: string): Promise<boolean> {
    return (await this.endReservation('rollback', reservationId, (ledger) => ledger.rollback(reservationId))) === true;
  }

  private async syncActiveApiKeysInRedis(userId: string): Promise<void> {
    const client = this.redisClient!;
    const userKeysKey = `${this.keyPrefix}user_keys:${userId}`;
    const userActiveKeysKey = `${this.keyPrefix}user_active_keys:${userId}`;
    const userActiveInitKey = `${this.keyPrefix}user_active_keys_init:${userId}`;
    for (let attempt = 0; attempt < MAX_ACTIVE_KEY_SYNC_ATTEMPTS; attempt++) {
      const keyIds = await client.smembers(userKeysKey);
      const keyHashes = keyIds.map((id) => `${this.keyPrefix}apikeys:${id}`);
      const outcome = await client.eval(
        SYNC_ACTIVE_API_KEYS_LUA_SCRIPT,
        3 + keyIds.length,
        userActiveKeysKey,
        userActiveInitKey,
        userKeysKey,
        ...keyHashes,
        ...keyIds
      );
      if (outcome === 'OK' || outcome === 'SYNCED') {
        return;
      }
      if (outcome !== 'RETRY') {
        return;
      }
    }
    throw new Error(`Timed out syncing active API keys index for ${userId}`);
  }

  private async createApiKeyInRedisViaLua(key: ApiKey, maxActiveKeys: number): Promise<boolean> {
    if (!this.canEvalMultiKey()) return false;
    const keyPrefix = this.keyPrefix;
    const dataJson = JSON.stringify(key);
    const prevHash = key.previousKeyHash || '';
    for (let attempt = 0; attempt < MAX_ACTIVE_KEY_SYNC_ATTEMPTS; attempt++) {
      const luaRes = await this.redisClient!.eval(
        CREATE_API_KEY_LUA_SCRIPT,
        5,
        `${keyPrefix}apikeys:${key.id}`,
        `${keyPrefix}apikey_hashes`,
        `${keyPrefix}user_keys:${key.userId}`,
        `${keyPrefix}user_active_keys:${key.userId}`,
        `${keyPrefix}user_active_keys_init:${key.userId}`,
        key.id,
        key.userId,
        key.status,
        key.keyHash,
        prevHash,
        dataJson,
        String(maxActiveKeys)
      );
      if (luaRes === 'CREATED') return true;
      if (luaRes === 'LIMIT_REACHED') throw new ApiKeyLimitError(maxActiveKeys);
      if (luaRes === 'NEEDS_SYNC') {
        await this.syncActiveApiKeysInRedis(key.userId);
        continue;
      }
      return false;
    }
    throw new Error(`Timed out creating API key after syncing index for ${key.userId}`);
  }

  private async cleanupFallbackApiKeyWrite(key: ApiKey): Promise<void> {
    const client = this.redisClient;
    if (!client) return;
    const prefix = this.keyPrefix;
    const ops: Array<Promise<unknown>> = [];
    if (typeof client.hdel === 'function') {
      ops.push(client.hdel(`${prefix}apikey_hashes`, key.keyHash));
    }
    if (typeof client.srem === 'function') {
      ops.push(client.srem(`${prefix}user_keys:${key.userId}`, key.id));
      ops.push(client.srem(`${prefix}user_active_keys:${key.userId}`, key.id));
    }
    if (typeof client.del === 'function') {
      ops.push(client.del(`${prefix}apikeys:${key.id}`));
    }
    await Promise.allSettled(ops);
  }

  private async createApiKeyInRedisFallback(
    key: ApiKey,
    maxActiveKeys: number,
    explicitCapRequested: boolean
  ): Promise<void> {
    const client = this.redisClient!;
    if (explicitCapRequested || typeof (client as { smembers?: unknown }).smembers === 'function') {
      const existing = await this.listApiKeys(key.userId, { decryptSecrets: false });
      if (existing.filter((entry) => entry.status === 'active').length >= maxActiveKeys) {
        throw new ApiKeyLimitError(maxActiveKeys);
      }
    }
    const keyPrefix = this.keyPrefix;
    const prevHash = key.previousKeyHash || '';
    await client.hset(`${keyPrefix}apikeys:${key.id}`, {
      id: key.id,
      userId: key.userId,
      status: key.status,
      keyHash: key.keyHash,
      previousKeyHash: prevHash,
      data: JSON.stringify(key),
    });
    try {
      await client.hset(`${keyPrefix}apikey_hashes`, key.keyHash, key.id);
      await client.sadd(`${keyPrefix}user_keys:${key.userId}`, key.id);
      if (key.status === 'active') {
        await client.sadd(`${keyPrefix}user_active_keys:${key.userId}`, key.id);
      }
    } catch (error) {
      await this.cleanupFallbackApiKeyWrite(key);
      throw error;
    }
  }

  public override async generateApiKey(
    userId: string,
    name: string,
    options: ApiKeyCreateOptions = {}
  ): Promise<ApiKeyCreateResult> {
    if (!this.redisClient) {
      return super.generateApiKey(userId, name, options);
    }
    this.ensureInitialized();
    const maxActiveKeys = resolveMaxActiveKeys(options);
    const { storedKey, result } = this.buildApiKeyRecord(userId, name, options);
    try {
      const createdViaLua = await this.createApiKeyInRedisViaLua(storedKey, maxActiveKeys);
      if (!createdViaLua) {
        await this.createApiKeyInRedisFallback(storedKey, maxActiveKeys, options.maxActiveKeys !== undefined);
      }
      this.upsertKeyInMemory(storedKey);
      return result;
    } catch (err) {
      if (err instanceof ApiKeyLimitError) throw err;
      // A key that only this process knows would verify here and nowhere else: it is not issued.
      this.keys.delete(storedKey.id);
      this.keyHashIndex.delete(storedKey.keyHash);
      return failClosed('RedisKeyStore', 'generateApiKey', err);
    }
  }

  private hasLocalKeyChanged(existing: ApiKey | undefined, key: ApiKey): boolean {
    if (!existing) return true;
    return (
      existing.keyHash !== key.keyHash ||
      existing.previousKeyHash !== key.previousKeyHash ||
      existing.status !== key.status ||
      existing.webhookSecret !== key.webhookSecret ||
      existing.graceExpiresAt !== key.graceExpiresAt
    );
  }

  private resolveMigratedHashArgs(
    key: ApiKey,
    oldKeyHash: string,
    oldPreviousKeyHash: string | undefined,
    matchedPreviousKey: boolean
  ): { hashFieldArg: string; newHashArg: string; oldHashArg: string } {
    const oldHash = matchedPreviousKey ? (oldPreviousKeyHash ?? '') : oldKeyHash;
    const newHash = matchedPreviousKey ? (key.previousKeyHash ?? '') : key.keyHash;
    const otherHash = matchedPreviousKey ? key.keyHash : (key.previousKeyHash ?? '');
    const changed = Boolean(newHash) && newHash !== oldHash;
    return {
      hashFieldArg: matchedPreviousKey ? 'previousKeyHash' : 'keyHash',
      newHashArg: changed ? newHash : '',
      oldHashArg: changed && Boolean(oldHash) && oldHash !== otherHash ? oldHash : '',
    };
  }

  private async persistMigratedKeyInRedis(
    keyId: string,
    key: ApiKey,
    hashArgs: { hashFieldArg: string; newHashArg: string; oldHashArg: string }
  ): Promise<void> {
    if (!this.redisClient) return;
    if (this.canEvalMultiKey()) {
      await this.redisClient.eval(
        RECORD_VERIFIED_KEY_LUA_SCRIPT,
        2,
        `${this.keyPrefix}apikeys:${keyId}`,
        `${this.keyPrefix}apikey_hashes`,
        String(key.lastUsedAt),
        JSON.stringify(key),
        hashArgs.newHashArg,
        hashArgs.oldHashArg,
        key.id,
        hashArgs.hashFieldArg
      );
      return;
    }
    if (hashArgs.newHashArg) {
      await this.redisClient.hset(`${this.keyPrefix}apikey_hashes`, hashArgs.newHashArg, key.id);
      if (hashArgs.oldHashArg && hashArgs.oldHashArg !== hashArgs.newHashArg) {
        await this.redisClient.hdel(`${this.keyPrefix}apikey_hashes`, hashArgs.oldHashArg);
      }
    }
    await this.redisClient.hset(`${this.keyPrefix}apikeys:${keyId}`, {
      keyHash: key.keyHash,
      previousKeyHash: key.previousKeyHash || '',
      data: JSON.stringify(key),
      lastUsedAt: String(key.lastUsedAt),
    });
  }

  private async recordVerifiedKeyInRedis(
    keyId: string,
    key: ApiKey,
    candidates: { hashes: string[]; currentHash: string },
    matchedPreviousKey: boolean
  ): Promise<void> {
    this.ensureInitialized();
    const oldKeyHash = key.keyHash;
    const oldPreviousKeyHash = key.previousKeyHash;
    const migrated = matchedPreviousKey
      ? this.migratePreviousKeyHash(key, candidates.currentHash)
      : this.migrateKeyHash(key, candidates.currentHash);

    key.lastUsedAt = Date.now();
    const localDiffers = this.hasLocalKeyChanged(this.keys.get(key.id), key);
    this.upsertKeyInMemory(key);
    if (migrated || localDiffers) {
      this.persist();
    }

    if (!this.redisClient) return;
    if (migrated) {
      const hashArgs = this.resolveMigratedHashArgs(key, oldKeyHash, oldPreviousKeyHash, matchedPreviousKey);
      await this.persistMigratedKeyInRedis(keyId, key, hashArgs);
      this.recordLastUsedWrite(keyId, key.lastUsedAt);
      return;
    }
    const lastWrittenAt = this.lastUsedWriteAt.get(keyId);
    if (lastWrittenAt !== undefined && key.lastUsedAt - lastWrittenAt < LAST_USED_WRITE_THROTTLE_MS) {
      return;
    }
    this.recordLastUsedWrite(keyId, key.lastUsedAt);
    this.redisClient
      .hset(`${this.keyPrefix}apikeys:${keyId}`, 'lastUsedAt', String(key.lastUsedAt))
      .catch(() => {});
  }

  private recordLastUsedWrite(keyId: string, at: number): void {
    this.lastUsedWriteAt.delete(keyId);
    if (this.lastUsedWriteAt.size >= MAX_LAST_USED_TRACKED_KEYS) {
      const oldest = this.lastUsedWriteAt.keys().next().value;
      if (oldest !== undefined) this.lastUsedWriteAt.delete(oldest);
    }
    this.lastUsedWriteAt.set(keyId, at);
  }

  private async verifyActiveRedisKeyRecord(
    keyId: string,
    hashData: Record<string, string>,
    candidates: { hashes: string[]; currentHash: string },
    clientIp?: string
  ): Promise<{ valid: boolean; key?: ApiKey; user?: User; error?: string } | null> {
    const key = JSON.parse(hashData.data) as ApiKey;
    key.status = (hashData.status as 'active' | 'revoked') || key.status;

    const matchedCurrentKey = timingSafeHashMatch(candidates.hashes, key.keyHash);
    const matchedPreviousKey =
      !matchedCurrentKey && Boolean(key.previousKeyHash && timingSafeHashMatch(candidates.hashes, key.previousKeyHash));
    if (!matchedCurrentKey && !matchedPreviousKey) {
      return null;
    }

    if (key.status !== 'active') {
      const local = this.keys.get(keyId);
      if (local && local.status !== 'revoked') {
        local.status = 'revoked';
        this.persist();
      }
      return { valid: false, error: 'API key has been revoked' };
    }

    if (key.expiresAt && Date.now() > key.expiresAt) {
      return { valid: false, error: 'API key has expired' };
    }

    if (matchedPreviousKey && key.graceExpiresAt && Date.now() > key.graceExpiresAt) {
      return { valid: false, error: 'Previous API key has expired following key rotation' };
    }

    if (key.allowedIps && key.allowedIps.length > 0 && clientIp && !isIpAllowed(clientIp, key.allowedIps)) {
      return { valid: false, error: 'Client IP address is not permitted by API key IP whitelist' };
    }

    const userRecord = await redisUserStore.findById(key.userId);
    if (!userRecord) {
      return { valid: false, error: 'User associated with API key not found' };
    }

    if (hashData.lastExpiryNotifiedAt) {
      key.lastExpiryNotifiedAt = Number(hashData.lastExpiryNotifiedAt);
    }

    await this.recordVerifiedKeyInRedis(keyId, key, candidates, matchedPreviousKey);

    return {
      valid: true,
      key: {
        ...key,
        webhookSecret: decryptSecret(key.webhookSecret, apiKeySecretAad(key.userId, key.id)),
      },
      user: await this.withCreditTier(redisUserStore.sanitizeUser(userRecord)),
    };
  }

  private async syncStaleCandidateKeysFromRedis(
    keyId: string | undefined,
    candidates: { hashes: string[]; currentHash: string }
  ): Promise<void> {
    const staleIds = new Set<string>();
    if (keyId) {
      staleIds.add(keyId);
    }
    for (const h of candidates.hashes) {
      const mappedId = this.keyHashIndex.get(h) ?? this.previousKeysByHash.get(h);
      if (mappedId) {
        staleIds.add(mappedId);
      }
      this.keyHashIndex.delete(h);
      this.previousKeysByHash.delete(h);
    }
    await Promise.all(Array.from(staleIds, (staleId) => this.syncKeyFromRedis(staleId)));
  }

  private async verifyWithRedis(
    secretKey: string,
    clientIp?: string
  ): Promise<ApiKeyVerification> {
    if (!secretKey || typeof secretKey !== 'string') {
      return { valid: false, error: 'Missing or invalid API key' };
    }
    const candidates = apiKeyHashCandidates(secretKey.trim());
    const keyIds = await this.redisClient!.hmget(`${this.keyPrefix}apikey_hashes`, ...candidates.hashes);
    const keyId = keyIds.find((id): id is string => typeof id === 'string' && id.length > 0);

    if (keyId) {
      const hashData = await this.redisClient!.hgetall(`${this.keyPrefix}apikeys:${keyId}`);
      if (hashData?.data) {
        const verified = await this.verifyActiveRedisKeyRecord(keyId, hashData, candidates, clientIp);
        if (verified) return verified;
      }
    }
    await this.syncStaleCandidateKeysFromRedis(keyId, candidates);
    return { valid: false, error: 'Invalid or non-existent API key' };
  }

  public override async verifyApiKey(secretKey: string, clientIp?: string): Promise<ApiKeyVerification> {
    this.ensureInitialized();
    if (!this.redisClient) return super.verifyApiKey(secretKey, clientIp);
    try {
      return await this.verifyWithRedis(secretKey, clientIp);
    } catch (err) {
      console.error('[RedisKeyStore] Redis verifyApiKey failed; the key is neither accepted nor refused as unknown:', err);
      return { valid: false, error: 'Service Unavailable: the key store is temporarily unavailable', serviceUnavailable: true };
    }
  }

  private async syncKeyFromRedis(keyId: string): Promise<void> {
    this.ensureInitialized();
    if (!this.redisClient) return;
    try {
      const hashData = await this.redisClient.hgetall(`${this.keyPrefix}apikeys:${keyId}`);
      const existing = this.keys.get(keyId);
      if (hashData?.data) {
        const parsed = JSON.parse(hashData.data) as ApiKey;
        parsed.status = (hashData.status as 'active' | 'revoked') || parsed.status;
        if (hashData.version !== undefined) {
          const parsedVersion = Number(hashData.version);
          if (Number.isInteger(parsedVersion) && parsedVersion >= 0) parsed.version = parsedVersion;
        }
        this.upsertKeyInMemory(parsed);
        this.persist();
      } else if (existing) {
        this.keyHashIndex.delete(existing.keyHash);
        if (existing.previousKeyHash) {
          this.previousKeysByHash.delete(existing.previousKeyHash);
          this.keyHashIndex.delete(existing.previousKeyHash);
        }
        this.keys.delete(keyId);
        this.persist();
      }
    } catch {}
  }

  public override async rotateApiKey(
    userId: string,
    keyId: string,
    options: ApiKeyRotateOptions = {}
  ): Promise<ApiKeyRotateResult | null> {
    if (!this.redisClient) {
      return super.rotateApiKey(userId, keyId, options);
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.syncKeyFromRedis(keyId);
      const prepared = this.prepareApiKeyRotation(userId, keyId, options);
      if (!prepared) {
        return null;
      }
      const storedKey = prepared.nextKey;
      try {
        if (this.canEvalMultiKey()) {
          const luaRes = await this.redisClient.eval(
            ROTATE_API_KEY_LUA_SCRIPT,
            2,
            `${this.keyPrefix}apikeys:${keyId}`,
            `${this.keyPrefix}apikey_hashes`,
            userId,
            prepared.expectedKeyHash,
            storedKey.keyHash,
            storedKey.previousKeyHash || '',
            prepared.outgoingPreviousHash || '',
            String(prepared.graceExpiresAt),
            JSON.stringify(storedKey),
            keyId,
            String(prepared.expectedVersion),
            String(prepared.nextVersion)
          );
          if (luaRes === 'OK') {
            this.commitApiKeyInMemory(storedKey, prepared.outgoingPreviousHash);
            return {
              key: prepared.plainKey,
              newSecretKey: prepared.newSecretKey,
              graceExpiresAt: prepared.graceExpiresAt,
            };
          }
          if (luaRes === 'INACTIVE') {
            await this.syncKeyFromRedis(keyId);
            return null;
          }
          if (luaRes === 'RETRY') {
            continue;
          }
        }
        await this.redisClient.hset(`${this.keyPrefix}apikeys:${keyId}`, {
          data: JSON.stringify(storedKey),
          keyHash: storedKey.keyHash,
          previousKeyHash: storedKey.previousKeyHash || '',
          graceExpiresAt: String(prepared.graceExpiresAt),
          version: String(prepared.nextVersion),
        });
        await this.redisClient.hset(`${this.keyPrefix}apikey_hashes`, storedKey.keyHash, keyId);
        if (storedKey.previousKeyHash) {
          await this.redisClient.hset(`${this.keyPrefix}apikey_hashes`, storedKey.previousKeyHash, keyId);
        }
        if (
          prepared.outgoingPreviousHash &&
          prepared.outgoingPreviousHash !== storedKey.keyHash &&
          prepared.outgoingPreviousHash !== storedKey.previousKeyHash
        ) {
          await this.redisClient.hdel(`${this.keyPrefix}apikey_hashes`, prepared.outgoingPreviousHash);
        }
        this.commitApiKeyInMemory(storedKey, prepared.outgoingPreviousHash);
        return {
          key: prepared.plainKey,
          newSecretKey: prepared.newSecretKey,
          graceExpiresAt: prepared.graceExpiresAt,
        };
      } catch (err) {
        return failClosed('RedisKeyStore', 'rotateApiKey', err);
      }
    }
    await this.syncKeyFromRedis(keyId);
    throw new ApiKeyConflictError();
  }

  public override async updateApiKey(
    userId: string,
    keyId: string,
    updates: ApiKeyUpdateOptions
  ): Promise<ApiKey | null> {
    if (!this.redisClient) {
      return super.updateApiKey(userId, keyId, updates);
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.syncKeyFromRedis(keyId);
      const prepared = this.prepareApiKeyUpdate(userId, keyId, updates);
      if (!prepared) {
        return null;
      }
      const storedKey = prepared.nextKey;
      try {
        if (typeof (this.redisClient as { eval?: unknown }).eval === 'function') {
          const luaRes = await this.redisClient.eval(
            UPDATE_API_KEY_LUA_SCRIPT,
            1,
            `${this.keyPrefix}apikeys:${keyId}`,
            userId,
            prepared.expectedKeyHash,
            JSON.stringify(storedKey),
            String(prepared.expectedVersion),
            String(prepared.nextVersion)
          );
          if (luaRes === 'OK') {
            this.commitApiKeyInMemory(storedKey);
            return prepared.plainKey;
          }
          if (luaRes === 'INACTIVE') {
            await this.syncKeyFromRedis(keyId);
            return null;
          }
          if (luaRes === 'RETRY') {
            continue;
          }
        }
        await this.redisClient.hset(`${this.keyPrefix}apikeys:${keyId}`, {
          data: JSON.stringify(storedKey),
          version: String(prepared.nextVersion),
        });
        this.commitApiKeyInMemory(storedKey);
        return prepared.plainKey;
      } catch (err) {
        return failClosed('RedisKeyStore', 'updateApiKey', err);
      }
    }
    await this.syncKeyFromRedis(keyId);
    throw new ApiKeyConflictError();
  }

  public override async deleteApiKey(userId: string, keyId: string): Promise<boolean> {
    this.ensureInitialized();
    const localKey = this.keys.get(keyId);
    if (localKey && localKey.userId !== userId) {
      return false;
    }
    let deletedInRedis = false;
    if (this.redisClient) {
      try {
        let handledViaLua = false;
        if (this.canEvalMultiKey()) {
          const outcome = await this.redisClient.eval(
            DELETE_API_KEY_LUA_SCRIPT,
            5,
            `${this.keyPrefix}apikeys:${keyId}`,
            `${this.keyPrefix}apikey_hashes`,
            `${this.keyPrefix}user_keys:${userId}`,
            `${this.keyPrefix}rate:apikey:${keyId}`,
            `${this.keyPrefix}user_active_keys:${userId}`,
            userId,
            keyId,
            localKey?.userId ?? ''
          );
          if (outcome === 'FORBIDDEN') {
            return false;
          }
          if (outcome === 'DELETED' || outcome === 'MISSING') {
            this.tokenBuckets.delete(`apikey:${keyId}`);
            deletedInRedis = outcome === 'DELETED';
            handledViaLua = true;
          }
        }
        if (!handledViaLua) {
          const keyData = await this.redisClient.hgetall(`${this.keyPrefix}apikeys:${keyId}`);
          const ownerId = keyData.userId ?? localKey?.userId;
          if (ownerId !== userId) {
            return false;
          }
          if (keyData.keyHash) {
            await this.redisClient.hdel(`${this.keyPrefix}apikey_hashes`, keyData.keyHash);
          }
          if (keyData.previousKeyHash) {
            await this.redisClient.hdel(`${this.keyPrefix}apikey_hashes`, keyData.previousKeyHash);
          }
          await this.redisClient.srem(`${this.keyPrefix}user_keys:${userId}`, keyId);
          if (typeof (this.redisClient as { srem?: unknown }).srem === 'function') {
            await this.redisClient.srem(`${this.keyPrefix}user_active_keys:${userId}`, keyId);
          }
          await deleteKeysClusterSafe(this.redisClient, [
            `${this.keyPrefix}apikeys:${keyId}`,
            `${this.keyPrefix}rate:apikey:${keyId}`,
          ]);
          this.tokenBuckets.delete(`apikey:${keyId}`);
          deletedInRedis = Boolean(keyData.userId);
        }
      } catch (err) {
        return failClosed('RedisKeyStore', 'deleteApiKey', err);
      }
    }
    const deletedLocal = await super.deleteApiKey(userId, keyId);
    return deletedInRedis || deletedLocal;
  }

  public override async listApiKeys(userId: string, options?: ListApiKeysOptions): Promise<ApiKey[]> {
    if (!this.redisClient) return super.listApiKeys(userId, options);
    const shouldDecrypt = options?.decryptSecrets !== false;
    try {
      const keyIds = await this.redisClient.smembers(`${this.keyPrefix}user_keys:${userId}`);
      if (keyIds.length === 0) return [];
      const records: Array<Record<string, string> | null> = [];
      if (!isClusterRedis(this.redisClient) && typeof (this.redisClient as { pipeline?: unknown }).pipeline === 'function') {
        const pipeline = this.redisClient.pipeline();
        for (const id of keyIds) {
          pipeline.hgetall(`${this.keyPrefix}apikeys:${id}`);
        }
        const results = (await pipeline.exec()) ?? [];
        for (const [err, data] of results) {
          if (err) throw err;
          records.push((data as Record<string, string>) ?? null);
        }
      } else {
        const fetched = await Promise.all(
          keyIds.map((id) => this.redisClient!.hgetall(`${this.keyPrefix}apikeys:${id}`))
        );
        records.push(...fetched);
      }
      const keys: ApiKey[] = [];
      for (const record of records) {
        if (record && typeof record === 'object' && 'data' in record) {
          const parsed = JSON.parse(record.data) as ApiKey;
          parsed.status = (record.status as 'active' | 'revoked') || parsed.status;
          keys.push({
            ...parsed,
            webhookSecret: this.resolveListedWebhookSecret(parsed, shouldDecrypt),
          });
        }
      }
      return keys.sort((a, b) => b.createdAt - a.createdAt);
    } catch (err) {
      return failClosed('RedisKeyStore', 'listApiKeys', err);
    }
  }

  public override markKeyExpiryNotified(keyId: string, timestamp: number): void {
    super.markKeyExpiryNotified(keyId, timestamp);
    if (this.redisClient) {
      this.redisClient.hset(`${this.keyPrefix}apikeys:${keyId}`, 'lastExpiryNotifiedAt', String(timestamp)).catch(() => {});
    }
  }

  public async close(): Promise<void> {
    if (this.redisClient) {
      try {
        await this.redisClient.quit();
      } catch {
        this.redisClient.disconnect();
      }
      this.redisClient = null;
    }
  }


  public override async recordUsage(
    userId: string,
    units: number = 1
  ): Promise<{ allowed: boolean; remaining: number }> {
    const res = await this.reserveQuota(userId, units);
    if (!res.allowed) {
      return { allowed: false, remaining: res.remaining };
    }
    if (res.reservationId) {
      await this.commitQuota(res.reservationId);
    }
    return { allowed: true, remaining: res.remaining };
  }

  public override async forgetUsage(userId: string): Promise<number> {
    this.clearStandingCache(userId);
    this.memoryLedger.forgetOwner(userId);
    await this.ledger().forgetPackages(userId);
    for (const key of this.tokenBuckets.keys()) {
      if (key === userId || key.startsWith(`${userId}:`) || key.endsWith(`:${userId}`)) {
        this.tokenBuckets.delete(key);
      }
    }
    const removedHere = await super.forgetUsage(userId);
    return removedHere + ((await this.fileHistory()?.forget(userId))?.length ?? 0);
  }

  public override resetStore() {
    this.memoryLedger.clear();
    this.tokenBuckets.clear();
    this.nextTokenBucketSweepAt = 0;
    super.resetStore();
  }

  /**
   * Keeps the record in Redis, where every process of the service sees it and it expires with the result. A Redis that does not
   * answer leaves it in this process (and `user-files.json`), as before: the conversion it records has already succeeded.
   */
  public override async recordUserFile(data: UserConversionFileInput): Promise<UserConversionFile> {
    const history = this.fileHistory();
    if (!history) return super.recordUserFile(data);
    const now = Date.now();
    const file: UserConversionFile = {
      id: data.id ?? crypto.randomUUID(),
      userId: data.userId,
      fileName: data.fileName,
      fromFormat: data.fromFormat,
      toFormat: data.toFormat,
      size: data.size,
      downloadUrl: data.downloadUrl,
      storageKey: data.storageKey,
      graphId: data.graphId,
      createdAt: now,
      expiresAt: now + (data.ttlMs ?? resolveRetentionPolicy().undeliveredTtlMs),
    };
    try {
      await history.record(file, now);
    } catch (err) {
      console.warn('[RedisKeyStore] Redis recordUserFile failed, keeping the record in local memory:', err);
      this.ensureInitialized();
      this.userFiles.set(file.id, file);
      this.persist();
    }
    return file;
  }

  /** The records of Redis and those this process holds (a record written while Redis did not answer, or kept in `user-files.json` before the history moved), newest first. */
  public override async listUserFiles(userId: string, options?: { limit?: number; offset?: number }): Promise<UserConversionFile[]> {
    const offset = options?.offset !== undefined ? Math.max(0, Math.floor(options.offset)) : 0;
    const limit = options?.limit !== undefined ? Math.max(0, Math.floor(options.limit)) : undefined;
    if (limit === 0) return [];
    const local = await super.listUserFiles(userId);
    // When no local fallback records exist, delegate offset/limit directly to Redis so only the requested page is MGET'd.
    if (local.length === 0) {
      return (await this.fileHistory()?.list(userId, Date.now(), options)) ?? [];
    }
    const fetchWindow = limit !== undefined ? { limit: offset + limit, offset: 0 } : undefined;
    const shared = (await this.fileHistory()?.list(userId, Date.now(), fetchWindow)) ?? [];
    // One id can be in both (kept here during an outage, recorded again into Redis): the record of Redis stands for it.
    const sharedIds = new Set(shared.map((file) => file.id));
    const merged = [...shared, ...local.filter((file) => !sharedIds.has(file.id))].sort((a, b) => b.createdAt - a.createdAt);
    if (limit !== undefined) return merged.slice(offset, offset + limit);
    return offset > 0 ? merged.slice(offset) : merged;
  }

  public override async findUserFile(userId: string, fileId: string): Promise<UserConversionFile | undefined> {
    return (await super.findUserFile(userId, fileId)) ?? (await this.fileHistory()?.find(userId, fileId));
  }

  public override async deleteUserFile(userId: string, fileId: string): Promise<boolean> {
    // Both stores are cleared, as the record can be in both; the delete holds if either had it.
    const here = await super.deleteUserFile(userId, fileId);
    const shared = (await this.fileHistory()?.remove(userId, fileId)) ?? false;
    return here || shared;
  }

  /**
   * Evaluates burst rate limit using an atomic Token Bucket algorithm.
   * If Redis is connected, executes TOKEN_BUCKET_RATE_LIMIT_LUA_SCRIPT.
   * In local/fallback mode, performs atomic in-memory token bucket calculations.
   */
  public async checkTokenBucketRateLimit(
    identifier: string,
    options: TokenBucketOptions = {}
  ): Promise<TokenBucketResult> {
    const capacity = options.capacity ?? 50;
    const refillRate = options.refillRate ?? 10;
    const cost = options.cost ?? 1;
    const ttl = options.ttlSeconds ?? TOKEN_BUCKET_TTL_SECONDS;
    const now = Date.now();

    if (this.redisClient) {
      try {
        const key = `${this.keyPrefix}rate:${identifier}`;
        const res = (await this.redisClient.eval(
          TOKEN_BUCKET_RATE_LIMIT_LUA_SCRIPT,
          1,
          key,
          capacity.toString(),
          refillRate.toString(),
          cost.toString(),
          ttl.toString(),
          now.toString()
        )) as [number, number, number];

        return {
          allowed: res[0] === 1,
          remainingTokens: Number(res[1]),
          retryAfterMs: Number(res[2]),
        };
      } catch (err) {
        console.error('[RedisKeyStore] Redis rate limit Lua failed:', err);
        return {
          allowed: false,
          remainingTokens: 0,
          retryAfterMs: 5000,
          serviceUnavailable: true,
          error: 'Distributed rate limit service is temporarily unavailable',
        };
      }
    }

    // In-memory token bucket
    const ttlMs = ttl * 1000;
    let state = this.tokenBuckets.get(identifier);
    if (!state) {
      this.sweepOrEvictTokenBuckets(now, ttlMs, true);
      state = { tokens: capacity, lastRefill: now };
    } else {
      this.sweepOrEvictTokenBuckets(now, ttlMs, false);
      const elapsed = Math.max(0, now - state.lastRefill);
      const replenished = refillRate > 0 ? (elapsed / 1000) * refillRate : 0;
      state.tokens = Math.min(capacity, state.tokens + replenished);
      state.lastRefill = now;
      this.tokenBuckets.delete(identifier);
    }

    if (state.tokens >= cost) {
      state.tokens -= cost;
      this.tokenBuckets.set(identifier, state);
      return {
        allowed: true,
        remainingTokens: Math.floor(state.tokens),
        retryAfterMs: 0,
      };
    } else {
      const needed = cost - state.tokens;
      const retryAfterMs = refillRate > 0 ? Math.ceil((needed / refillRate) * 1000) : ttl * 1000;
      this.tokenBuckets.set(identifier, state);
      return {
        allowed: false,
        remainingTokens: Math.floor(state.tokens),
        retryAfterMs,
      };
    }
  }

  private sweepOrEvictTokenBuckets(now: number, ttlMs: number, ensureSlot: boolean): void {
    if (now >= this.nextTokenBucketSweepAt || (ensureSlot && this.tokenBuckets.size >= MAX_TOKEN_BUCKETS)) {
      this.nextTokenBucketSweepAt = now + TOKEN_BUCKET_SWEEP_INTERVAL_MS;
      for (const [k, entry] of this.tokenBuckets.entries()) {
        if (now - entry.lastRefill > ttlMs) {
          this.tokenBuckets.delete(k);
        }
      }
    }
    while (ensureSlot && this.tokenBuckets.size >= MAX_TOKEN_BUCKETS) {
      const oldestKey = this.tokenBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.tokenBuckets.delete(oldestKey);
    }
  }
}

export const redisKeyStore = new RedisKeyStore();

export async function checkTokenBucketRateLimit(
  identifier: string,
  options?: TokenBucketOptions
): Promise<TokenBucketResult & { tokensRemaining: number; resetMs: number }> {
  const result = await redisKeyStore.checkTokenBucketRateLimit(identifier, options);
  return {
    ...result,
    tokensRemaining: result.remainingTokens,
    resetMs: result.retryAfterMs,
  };
}
