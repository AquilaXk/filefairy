import { redisUserStore } from '../auth/redis-user-store';
import { redisKeyStore, type RedisKeyStore } from '../api-keys/redis-key-store';
import type { PackagePurchase, PackageRefund } from './types';
import { createLogger } from '../logger';

const log = createLogger('billing/package-credits');

/**
 * Package payments in the credit ledger (docs/policy-decisions.md, entry 285). The webhook, which reads one event, and the
 * reconciliation, which reads the provider's list, apply a payment through the same two functions, so a payment is credited once
 * whichever finds it first, and a refund takes back what is left of its credits once for each adjustment.
 */

const PENDING_REFUND_TTL_SECONDS = 24 * 60 * 60;
const PENDING_REFUND_MAX_MEMORY = 2048;

interface MemoryPendingRefundEntry {
  refunds: Map<string, PackageRefund>;
  expiresAt: number;
}

const memoryPendingRefunds = new Map<string, MemoryPendingRefundEntry>();

const TAKE_PENDING_REFUNDS_LUA = `
local entries = redis.call('HVALS', KEYS[1])
if #entries > 0 then
  redis.call('DEL', KEYS[1])
end
return entries
`;

function pendingRefundRedisKey(store: RedisKeyStore, transactionId: string): string {
  const prefix = typeof store.getTenantPrefix === 'function' ? store.getTenantPrefix() : store.getPrefix();
  return `${prefix}billing:pending_refund:{${transactionId}}`;
}

function pruneMemoryPendingRefunds(now: number): void {
  if (memoryPendingRefunds.size < PENDING_REFUND_MAX_MEMORY) return;
  for (const [txnId, entry] of memoryPendingRefunds) {
    if (entry.expiresAt <= now) memoryPendingRefunds.delete(txnId);
  }
  while (memoryPendingRefunds.size >= PENDING_REFUND_MAX_MEMORY) {
    const oldest = memoryPendingRefunds.keys().next().value;
    if (oldest === undefined) break;
    memoryPendingRefunds.delete(oldest);
  }
}

async function bufferPendingRefund(refund: PackageRefund, store: RedisKeyStore): Promise<void> {
  const redis = store.getRedisClient();
  if (redis && typeof redis.hset === 'function' && typeof redis.expire === 'function') {
    try {
      const key = pendingRefundRedisKey(store, refund.transactionId);
      await redis.hset(key, refund.adjustmentId, JSON.stringify(refund));
      await redis.expire(key, PENDING_REFUND_TTL_SECONDS);
      return;
    } catch {
      // Best-effort pending refund buffer; periodic reconcileRefunds remains the durable fallback.
    }
  }
  const now = Date.now();
  pruneMemoryPendingRefunds(now);
  const existing = memoryPendingRefunds.get(refund.transactionId);
  const entry: MemoryPendingRefundEntry =
    existing && existing.expiresAt > now
      ? existing
      : { refunds: new Map(), expiresAt: now + PENDING_REFUND_TTL_SECONDS * 1000 };
  entry.refunds.set(refund.adjustmentId, refund);
  entry.expiresAt = now + PENDING_REFUND_TTL_SECONDS * 1000;
  memoryPendingRefunds.set(refund.transactionId, entry);
}

function parsePendingRefundValues(
  rawValues: Iterable<string>,
  seen: Set<string>,
  results: PackageRefund[]
): void {
  for (const raw of rawValues) {
    try {
      const parsed = JSON.parse(raw) as PackageRefund;
      if (parsed?.adjustmentId && !seen.has(parsed.adjustmentId)) {
        seen.add(parsed.adjustmentId);
        results.push(parsed);
      }
    } catch {
      // Skip malformed buffered entries.
    }
  }
}

async function takePendingRefunds(transactionId: string, store: RedisKeyStore): Promise<PackageRefund[]> {
  const results: PackageRefund[] = [];
  const seen = new Set<string>();
  const redis = store.getRedisClient();
  if (redis) {
    const key = pendingRefundRedisKey(store, transactionId);
    if (typeof (redis as { eval?: unknown }).eval === 'function') {
      try {
        const rawList = await redis.eval(TAKE_PENDING_REFUNDS_LUA, 1, key);
        if (Array.isArray(rawList) && rawList.length > 0) {
          parsePendingRefundValues(
            rawList.filter((item): item is string => typeof item === 'string'),
            seen,
            results
          );
        }
      } catch {
        // Ignore transient lookup errors; periodic reconcileRefunds still catches any unapplied refund.
      }
    } else if (typeof redis.hgetall === 'function') {
      try {
        const rawMap = await redis.hgetall(key);
        const fields = rawMap ? Object.keys(rawMap) : [];
        if (fields.length > 0) {
          if (typeof redis.hdel === 'function') {
            await redis.hdel(key, ...fields);
          } else if (typeof redis.del === 'function') {
            await redis.del(key);
          }
          parsePendingRefundValues(Object.values(rawMap), seen, results);
        }
      } catch {
        // Ignore transient lookup errors; periodic reconcileRefunds still catches any unapplied refund.
      }
    }
  }
  const mem = memoryPendingRefunds.get(transactionId);
  if (!mem) return results;
  memoryPendingRefunds.delete(transactionId);
  if (mem.expiresAt <= Date.now()) return results;
  for (const refund of mem.refunds.values()) {
    if (!seen.has(refund.adjustmentId)) {
      seen.add(refund.adjustmentId);
      results.push(refund);
    }
  }
  return results;
}

/** Clears buffered early-arriving refunds held in memory; for tests. */
export function resetPendingPackageRefunds(): void {
  memoryPendingRefunds.clear();
}

export type PackageCreditResult = 'granted' | 'duplicate' | 'unknown_user';

/** Credits a completed package payment to its account: once for each transaction id, only for an account that exists. */
export async function creditPackagePurchase(purchase: PackagePurchase, userId: string, store: RedisKeyStore = redisKeyStore): Promise<PackageCreditResult> {
  const user = await redisUserStore.findById(userId);
  if (!user || typeof user.erasingAt === 'number') return 'unknown_user';
  const result = await store.creditPackage(userId, {
    transactionId: purchase.transactionId,
    credits: purchase.credits,
    paid: purchase.paid,
    at: purchase.occurredAt,
  });
  // Drain any refund/chargeback webhook that arrived before `transaction.completed` was processed.
  const pendingRefunds = await takePendingRefunds(purchase.transactionId, store);
  for (const pending of pendingRefunds) {
    await refundPackagePurchase(pending, store);
  }
  return result;
}

export type PackageRefundResult = 'revoked' | 'duplicate' | 'unknown_transaction';

/**
 * Takes back the unused credits of a refunded or charged-back package payment (never below a zero balance) and logs what it took,
 * what conversions in flight hold (taken back when they end) and what was already spent. The payment is found by its transaction id in the index the credit wrote.
 */
export async function refundPackagePurchase(refund: PackageRefund, store: RedisKeyStore = redisKeyStore): Promise<PackageRefundResult> {
  const userId = await store.packageTransactionOwner(refund.transactionId);
  if (!userId) {
    await bufferPendingRefund(refund, store);
    return 'unknown_transaction';
  }
  const outcome = await store.revokePackage(userId, { transactionId: refund.transactionId, adjustmentId: refund.adjustmentId, amount: refund.amount, full: refund.full });
  if (outcome.status === 'unknown-transaction') {
    await bufferPendingRefund(refund, store);
    return 'unknown_transaction';
  }
  if (refund.action === 'chargeback') {
    await store.setBillingHold(userId, `${refund.action}:${refund.adjustmentId}`);
  }
  if (outcome.status === 'duplicate') return 'duplicate';
  log.warn(`[billing] ${refund.action} ${refund.adjustmentId} of package payment ${refund.transactionId}: took back ${outcome.revoked} credits of account ${userId}` +
      (outcome.deferred > 0 ? `, ${outcome.deferred} more are held by conversions in flight and are taken back when they end` : '') +
      (outcome.unrecovered > 0 ? `, ${outcome.unrecovered} more were owed and are already spent (carried as debt)` : ''));
  return 'revoked';
}
