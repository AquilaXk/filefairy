import { redisKeyStore } from '../api-keys/redis-key-store';
import { sandboxHashesKey } from '../api-keys/sandbox-hashes';
import { mapWithConcurrency } from '../conversions/ocr-page-batch';
import { deleteKeysClusterSafe, isClusterRedis } from '../redis/cluster-ops';
import { billingMonthWindow, calendarMonthWindow, dayWindow } from '../api-keys/quota-window';
import { allConversionQueues } from '../queue/conversion-queue';
import { DEFAULT_QUEUE_KEY_PREFIX } from '../queue/bullmq-engine';
import { userByStateKeys } from '../queue/user-job-list';
import { storageProvider } from '../storage';
import { userConversionPrefix, userUploadPrefix } from '../storage/key-namespace';
import { getRetentionLedger } from '../storage/retention-ledger';
import { presetItemKey, presetUserIndexKey } from '../presets/preset-store';
import { signedUrlOwnerCachePrefix } from '../signed-urls/execute';
import { signedUrlItemKey, signedUrlUserIndexKey } from '../signed-urls/store';
import {
  watchedSourceItemKey,
  watchedSourceSeenKey,
  watchedSourceSeenOrderKey,
  watchedUserIndexKey,
} from '../watched-sources/watched-source-store';

const DELETE_BATCH = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const QUOTA_HISTORY_DAYS = 40;
const QUOTA_HISTORY_MONTHS = 3;
const UPLOAD_COMPLETION_PREFIX = 'upload-completion/';
const RECEIPT_READ_BATCH = 50;
const ERASURE_IO_CONCURRENCY = 16;

type RedisClientLike = NonNullable<ReturnType<typeof redisKeyStore.getRedisClient>>;

export interface TaggedKeyContext {
  apiKeyIds?: readonly string[];
  presetIds?: readonly string[];
  watchedSourceIds?: readonly string[];
  signedUrlIds?: readonly string[];
  uploadSessionIds?: readonly string[];
  tusSessionIds?: readonly string[];
  periodEnd?: number;
}

/** Deletes `keys` in commands of at most DELETE_BATCH keys (single-key routed when connected to Redis Cluster). */
export async function deleteKeysInBatches(client: { del(...keys: string[]): Promise<number> }, keys: readonly string[]): Promise<void> {
  await deleteKeysClusterSafe(client, keys, { batchSize: DELETE_BATCH });
}

function quotaWindowKeys(periodEnd?: number): string[] {
  const now = Date.now();
  const keys = new Set<string>();
  for (let d = 0; d <= QUOTA_HISTORY_DAYS; d++) {
    keys.add(dayWindow(now - d * DAY_MS).key);
  }
  const today = new Date(now);
  for (let m = 0; m <= QUOTA_HISTORY_MONTHS; m++) {
    keys.add(calendarMonthWindow(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - m, 1)).key);
  }
  if (periodEnd !== undefined) {
    const currentBilling = billingMonthWindow(periodEnd, now);
    if (currentBilling) keys.add(currentBilling.key);
    const priorBilling = billingMonthWindow(periodEnd, now - 32 * DAY_MS);
    if (priorBilling) keys.add(priorBilling.key);
  }
  return [...keys];
}

async function checkBatchWithPipeline(client: RedisClientLike, batch: readonly string[]): Promise<string[]> {
  const pipeline = client.pipeline();
  for (const key of batch) pipeline.exists(key);
  const replies = await pipeline.exec();
  if (!replies) throw new Error('Redis pipeline returned null while checking account keys');
  const found: string[] = [];
  for (let i = 0; i < batch.length; i++) {
    const [err, count] = replies[i] ?? [];
    if (err) throw err;
    if (Number(count) > 0) found.push(batch[i]!);
  }
  return found;
}

async function filterExistingKeys(client: RedisClientLike, candidates: Iterable<string>): Promise<string[]> {
  const unique = [...new Set(candidates)];
  if (unique.length === 0) return [];
  const present: string[] = [];
  const hasPipeline = !isClusterRedis(client) && typeof (client as { pipeline?: unknown }).pipeline === 'function';
  for (let at = 0; at < unique.length; at += DELETE_BATCH) {
    const batch = unique.slice(at, at + DELETE_BATCH);
    if (hasPipeline) {
      present.push(...(await checkBatchWithPipeline(client, batch)));
      continue;
    }
    const counts = await Promise.all(batch.map((key) => client.exists(key)));
    for (let i = 0; i < batch.length; i++) {
      if (Number(counts[i]) > 0) present.push(batch[i]!);
    }
  }
  return present.sort((a, b) => a.localeCompare(b));
}

function addOpenUploadLinksFromJson(candidates: Set<string>, prefix: string, raw: string): void {
  try {
    const parsed = JSON.parse(raw) as { open?: Record<string, { uploadId?: unknown }> };
    if (!parsed.open || typeof parsed.open !== 'object') return;
    for (const [openId, entry] of Object.entries(parsed.open)) {
      candidates.add(`${prefix}upload-budget-link:${openId}`);
      if (entry && typeof entry.uploadId === 'string') {
        candidates.add(`${prefix}upload-budget-link:${entry.uploadId}`);
      }
    }
  } catch {
    // ignore malformed upload budget JSON
  }
}

async function addUploadBudgetCandidates(
  candidates: Set<string>,
  maybeClient: Partial<Pick<RedisClientLike, 'smembers' | 'get'>>,
  prefix: string,
  userId: string,
  context: TaggedKeyContext
): Promise<void> {
  for (const bucket of [`uploads:${userId}`, userId]) {
    const bucketKey = `${prefix}upload-budget:{${bucket}}`;
    candidates.add(bucketKey);
    const raw = typeof maybeClient.get === 'function' ? await maybeClient.get(bucketKey) : null;
    if (raw) addOpenUploadLinksFromJson(candidates, prefix, raw);

    const linksKey = `${prefix}upload-budget-links:{${bucket}}`;
    candidates.add(linksKey);
    if (typeof maybeClient.smembers === 'function') {
      for (const uploadId of await maybeClient.smembers(linksKey)) {
        candidates.add(`${prefix}upload-budget-link:${uploadId}`);
      }
    }
  }
  for (const sessionId of [...(context.uploadSessionIds ?? []), ...(context.tusSessionIds ?? [])]) {
    candidates.add(`${prefix}upload-budget-link:${sessionId}`);
  }
}

function addQueueIndexCandidates(candidates: Set<string>, prefix: string, userId: string): void {
  const queueNames = new Set(['conversions', 'easyconvert-webhooks', ...allConversionQueues.map((q) => q.name)]);
  const queuePrefixes = new Set([DEFAULT_QUEUE_KEY_PREFIX, `${prefix}queue:`]);
  for (const qPrefix of queuePrefixes) {
    candidates.add(`${qPrefix}user_graphs:{${userId}}`);
    for (const qName of queueNames) {
      const userJobsKey = `${qPrefix}{${qName}}:user_jobs:${userId}`;
      candidates.add(`${qPrefix}{${qName}}:user_inflight:${userId}`);
      candidates.add(userJobsKey);
      for (const byStateKey of userByStateKeys(userJobsKey)) {
        candidates.add(byStateKey);
      }
    }
  }
}

function addQuotaAndCreditCandidates(
  candidates: Set<string>,
  prefix: string,
  tenantPrefix: string,
  userId: string,
  periodEnd?: number
): void {
  const windows = quotaWindowKeys(periodEnd);
  for (const ledgerPrefix of new Set([prefix, tenantPrefix])) {
    candidates.add(`${ledgerPrefix}usage:{${userId}}`);
    candidates.add(`${ledgerPrefix}sync_slots:{${userId}}`);
    for (const windowKey of windows) {
      candidates.add(`${ledgerPrefix}usage:{${userId}}:${windowKey}`);
      candidates.add(`${ledgerPrefix}leases:{${userId}}:${windowKey}`);
      candidates.add(`${ledgerPrefix}held:{${userId}}:${windowKey}`);
      candidates.add(`${ledgerPrefix}limits:{${userId}}:${windowKey}`);
    }
    for (const suffix of ['', ':plist', ':pholds', ':debt', ':hold', ':log', ':txns', ':adj']) {
      candidates.add(`${ledgerPrefix}credits:{${userId}}${suffix}`);
    }
    for (const suffix of ['', ':qlist', ':qholds']) {
      candidates.add(`${ledgerPrefix}promo:{${userId}}${suffix}`);
    }
  }
}

async function addUserFileCandidates(
  candidates: Set<string>,
  maybeClient: Partial<Pick<RedisClientLike, 'zrange'>>,
  prefix: string,
  tenantPrefix: string,
  userId: string
): Promise<void> {
  const filePrefixes = tenantPrefix === prefix ? [prefix] : [prefix, tenantPrefix];
  for (const filePrefix of filePrefixes) {
    const userFilesKey = `${filePrefix}user_files:{${userId}}`;
    candidates.add(userFilesKey);
    candidates.add(`${filePrefix}user_files_created:{${userId}}`);
    if (typeof maybeClient.zrange === 'function') {
      for (const fileId of await maybeClient.zrange(userFilesKey, '0', '-1')) {
        candidates.add(`${filePrefix}user_file:{${userId}}:${fileId}`);
      }
    }
  }
  for (const file of await redisKeyStore.listUserFiles(userId)) {
    for (const filePrefix of filePrefixes) {
      candidates.add(`${filePrefix}user_file:{${userId}}:${file.id}`);
    }
  }
}

export async function accountTaggedKeys(userId: string, context: TaggedKeyContext = {}): Promise<string[]> {
  const client = redisKeyStore.getRedisClient();
  if (!client) return [];
  const prefix = redisKeyStore.getPrefix?.() ?? 'easyconvert:';
  const safeUser = userId.replace(/[{}]/g, '_');
  const candidates = new Set<string>();
  const maybeClient = client as Partial<Pick<RedisClientLike, 'zrange' | 'smembers' | 'get'>>;

  const apiKeyIds = context.apiKeyIds ?? (await redisKeyStore.listApiKeys(userId)).map((key) => key.id);
  for (const keyId of apiKeyIds) {
    candidates.add(`${prefix}apikeys:${keyId}`);
    candidates.add(`${prefix}rate:apikey:${keyId}`);
    candidates.add(`webhook:sec:{${safeUser}}:${keyId}`);
  }

  const tenantPrefix = typeof redisKeyStore.getTenantPrefix === 'function' ? redisKeyStore.getTenantPrefix() : prefix;
  await addUserFileCandidates(candidates, maybeClient, prefix, tenantPrefix, userId);

  addQuotaAndCreditCandidates(candidates, prefix, tenantPrefix, userId, context.periodEnd);

  await addUploadBudgetCandidates(candidates, maybeClient, prefix, userId, context);

  candidates.add(`vault:user:{${safeUser}}`);
  candidates.add(`${prefix}vault:user:{${safeUser}}`);
  candidates.add(`easyconvert:webhook:dlq:owner:{${userId}}`);
  const secEndpointsKey = `webhook:sec-endpoints:{${safeUser}}`;
  candidates.add(secEndpointsKey);
  if (typeof maybeClient.smembers === 'function') {
    for (const targetId of await maybeClient.smembers(secEndpointsKey)) {
      candidates.add(`webhook:sec:{${safeUser}}:${targetId}`);
    }
  }
  candidates.add(`${prefix}rate:${userId}`);
  candidates.add(`${tenantPrefix}rate:${userId}`);
  candidates.add(`${prefix}user_keys:${userId}`);
  candidates.add(`${prefix}user_active_keys:${userId}`);
  candidates.add(`${prefix}user_active_keys_init:${userId}`);
  candidates.add(`${prefix}user_graphs:{${userId}}`);
  const userToolJobsIndexKey = `${prefix}user:tool_jobs:${userId}`;
  candidates.add(userToolJobsIndexKey);
  if (typeof maybeClient.smembers === 'function') {
    for (const toolJobId of await maybeClient.smembers(userToolJobsIndexKey)) {
      candidates.add(`${prefix}tool_job:${toolJobId}`);
    }
  }
  const presetIndexKey = presetUserIndexKey(userId);
  candidates.add(presetIndexKey);
  const presetIdSet = new Set(context.presetIds ?? []);
  if (typeof maybeClient.smembers === 'function') {
    for (const presetId of await maybeClient.smembers(presetIndexKey)) {
      presetIdSet.add(presetId);
    }
  }
  for (const presetId of presetIdSet) {
    candidates.add(presetItemKey(userId, presetId));
  }
  const watchIndexKey = watchedUserIndexKey(userId);
  candidates.add(watchIndexKey);
  const watchIdSet = new Set(context.watchedSourceIds ?? []);
  if (typeof maybeClient.smembers === 'function') {
    for (const watchId of await maybeClient.smembers(watchIndexKey)) {
      watchIdSet.add(watchId);
    }
  }
  for (const watchId of watchIdSet) {
    candidates.add(watchedSourceItemKey(userId, watchId));
    candidates.add(watchedSourceSeenKey(userId, watchId));
    candidates.add(watchedSourceSeenOrderKey(userId, watchId));
  }
  const suIndexKey = signedUrlUserIndexKey(userId);
  candidates.add(suIndexKey);
  const suIdSet = new Set(context.signedUrlIds ?? []);
  if (typeof maybeClient.smembers === 'function') {
    for (const suId of await maybeClient.smembers(suIndexKey)) {
      suIdSet.add(suId);
    }
  }
  for (const suId of suIdSet) {
    candidates.add(signedUrlItemKey(suId));
  }
  candidates.add(sandboxHashesKey(userId, prefix));
  if (prefix !== 'easyconvert:') {
    candidates.add(sandboxHashesKey(userId));
  }
  addQueueIndexCandidates(candidates, prefix, userId);

  return filterExistingKeys(client, candidates);
}

/**
 * The stored files of the account: the files the retention ledger holds under the account's prefix or a result of its jobs and
 * graphs, and the files its history names (a result whose job record is already gone).
 */
export async function accountStoredKeys(
  userId: string,
  jobIds: readonly string[],
  graphIds: readonly string[],
  ledgerKeys?: readonly string[]
): Promise<string[]> {
  const prefixes = [
    userConversionPrefix(userId),
    userUploadPrefix(userId),
    signedUrlOwnerCachePrefix(userId),
    ...jobIds.map((id) => `results/${id}/`),
    ...graphIds.map((id) => `results/${id}/`),
  ];
  const ledger = getRetentionLedger();
  const keys = ledgerKeys ?? (ledger.allKeys ? await ledger.allKeys() : (await ledger.liveRecords()).map((record) => record.key));
  const owned = new Set(keys.filter((key) => prefixes.some((prefix) => key.startsWith(prefix))));
  const named = [...new Set((await redisKeyStore.listUserFiles(userId)).flatMap((file) => (file.storageKey ? [file.storageKey] : [])))]
    .filter((key) => !owned.has(key));
  const historyChecks = await mapWithConcurrency(named, ERASURE_IO_CONCURRENCY, async (key) => {
    const stat = await Promise.resolve(storageProvider.stat(key)).catch(() => undefined);
    return stat ? key : null;
  });
  for (const key of historyChecks) {
    if (key) owned.add(key);
  }
  return [...owned].sort((a, b) => a.localeCompare(b));
}

export async function forgetUploadCompletionReceipts(
  ledger: ReturnType<typeof getRetentionLedger>,
  ledgerKeys: readonly string[],
  userId: string
): Promise<void> {
  const receiptKeys = ledgerKeys.filter((key) => key.startsWith(UPLOAD_COMPLETION_PREFIX));
  for (let at = 0; at < receiptKeys.length; at += RECEIPT_READ_BATCH) {
    const batch = receiptKeys.slice(at, at + RECEIPT_READ_BATCH);
    const records = ledger.getMany
      ? await ledger.getMany(batch)
      : await Promise.all(batch.map((key) => ledger.get(key)));
    const ownedReceipts: string[] = [];
    for (let i = 0; i < batch.length; i++) {
      if (records[i]?.completion?.ownerUserId === userId) {
        ownedReceipts.push(batch[i]!);
      }
    }
    if (ownedReceipts.length > 0) {
      await mapWithConcurrency(ownedReceipts, ERASURE_IO_CONCURRENCY, (key) => ledger.forget(key));
    }
  }
}
