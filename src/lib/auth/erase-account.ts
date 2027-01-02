import crypto from 'node:crypto';
import { deleteAuthTokensOfUser } from './auth-email-token-store';
import { deleteAllPasskeysForUser, listPasskeysForUser } from './passkey-store';
import { redisUserStore } from './redis-user-store';
import { failClosed } from './store-unavailable';
import { resetLoginAttempts } from './login-rate-limiter';
import { redisKeyStore } from '../api-keys/redis-key-store';
import { sandboxHashStore } from '../api-keys/sandbox-hashes';
import { subscriptionStore } from '../billing/subscription-store';
import type { SubscriptionRecord } from '../billing/types';
import { getWebhookSecretStore } from '../api-keys/webhook-secret-store';
import { webhookDispatcher } from '../api-keys/webhook-dispatcher';
import { purgeMemoryWebhookOutboxForUser } from '../api-keys/webhook-outbox';
import { webhookDeliveryLogStore, webhookSubscriptionStore } from '../webhooks';
import { mapWithConcurrency } from '../conversions/ocr-page-batch';
import { conversionQueue } from '../queue/conversion-queue';
import { graphScheduler } from '../queue/graph/scheduler';
import { CANCELLABLE_JOB_STATES, HEARTBEAT_INTERVAL_MS, type JobState } from '../queue/bullmq-engine';
import { storageProvider } from '../storage';
import { userConversionPrefix, userUploadPrefix } from '../storage/key-namespace';
import { tusEngine } from '../storage/tus-engine';
import { credentialsVault } from '../storage/credentials-vault';
import { getRetentionLedger } from '../storage/retention-ledger';
import { presetStore } from '../presets/preset-store';
import { signedUrlOwnerCachePrefix } from '../signed-urls/execute';
import { signedUrlStore } from '../signed-urls/store';
import { abortLocalToolJobsOfUser, drainLocalToolJobsOfUser, eraseUserToolJobs } from '../tools/tool-job-store';
import { watchedSourceStore } from '../watched-sources/watched-source-store';
import {
  accountStoredKeys,
  accountTaggedKeys,
  deleteKeysInBatches,
  forgetUploadCompletionReceipts,
} from './erase-account-keys';

export { deleteKeysInBatches };

export interface AccountErasurePlan {
  userId: string;
  email: string;
  apiKeyIds: string[];
  passkeyIds?: string[];
  credentialIds: string[];
  presetIds: string[];
  watchedSourceIds: string[];
  signedUrlIds: string[];
  graphIds: string[];
  jobs: { id: string; state: JobState }[];
  tusSessionIds: string[];
  /** The multipart uploads the account has open in the store (a direct upload in parts, or an upload through `/api/storage/multipart`). */
  uploadSessionIds: string[];
  storedKeys: string[];
  deadLetters: number;
  /** The subscription record of the account; a self-serve erasure cancels active subscriptions at the payment provider first. */
  subscription: SubscriptionRecord | null;
  /** The package credits the account holds; they are deleted with the account. */
  packageCredits: number;
  taggedKeys: string[];
}

export interface AccountErasureOutcome {
  /** Jobs that were still running and were only cancelled; a later run removes them, and the account with them. */
  runningJobIds: string[];
}

export interface AccountErasureOptions {
  /** The wait after cancelling a running job, in milliseconds; the default is two heartbeats of the queue. */
  drainMs?: number;
}

export const MAX_ERASURE_JOBS_PER_RUN = 10_000;
const WEBHOOK_JOB_STATES: readonly JobState[] = ['waiting', 'active', 'delayed', 'completed', 'failed', 'cancelled'];
const DEFAULT_DRAIN_MS = HEARTBEAT_INTERVAL_MS * 2;
const CANCEL_ROUNDS = 5;
const ERASURE_BATCH_CONCURRENCY = 16;

async function findAccount(idOrEmail: string) {
  return idOrEmail.includes('@') ? redisUserStore.findByEmail(idOrEmail) : redisUserStore.findById(idOrEmail);
}

/** What erasing the account `idOrEmail` deletes, or undefined when there is no such account. Changes nothing. */
export async function planAccountErasure(idOrEmail: string): Promise<AccountErasurePlan | undefined> {
  const account = await findAccount(idOrEmail);
  if (!account) return undefined;
  const userId = account.id;
  const [keys, passkeys, credentialIds, presetIds, watchedSourceIds, signedUrlIds, graphIds, jobs, letters, subscription, packageCredits, tusSessionIds, uploadSessionIds] = await Promise.all([
    redisKeyStore.listApiKeys(userId),
    listPasskeysForUser(userId),
    credentialsVault.listByUser(userId),
    presetStore.listIdsByUser(userId),
    watchedSourceStore.listIdsByUser(userId),
    signedUrlStore.listIdsByUser(userId),
    graphScheduler.graphsOfUser(userId, { preferIndex: true }),
    conversionQueue.getJobsByUser(userId, undefined, MAX_ERASURE_JOBS_PER_RUN, 0),
    webhookDispatcher.getDlqPage(userId, { includeExpired: true, limit: 1 }),
    subscriptionStore.findByUser(userId),
    redisKeyStore.packageBalance(userId),
    tusEngine.sessionsOfOwner(userId),
    storageProvider.uploadSessionsOfOwner?.(userId) ?? Promise.resolve([]),
  ]);
  const apiKeyIds = keys.map((key) => key.id);
  const passkeyIds = passkeys.map((passkey) => passkey.id);
  const [taggedKeys, storedKeys] = await Promise.all([
    accountTaggedKeys(userId, {
      apiKeyIds,
      presetIds,
      watchedSourceIds,
      signedUrlIds,
      tusSessionIds,
      uploadSessionIds,
      periodEnd: subscription?.currentPeriodEnd,
    }),
    accountStoredKeys(userId, jobs.map((job) => job.id), graphIds),
  ]);
  return {
    userId,
    email: account.email,
    apiKeyIds,
    passkeyIds,
    credentialIds,
    presetIds,
    watchedSourceIds,
    signedUrlIds,
    graphIds,
    jobs: jobs.map((job) => ({ id: job.id, state: job.state })),
    tusSessionIds,
    uploadSessionIds,
    storedKeys,
    deadLetters: letters.total,
    subscription,
    packageCredits,
    taggedKeys,
  };
}

async function currentWork(plan: AccountErasurePlan): Promise<{ jobs: AccountErasurePlan['jobs']; graphIds: string[] }> {
  const listed = await conversionQueue.getJobsByUser(plan.userId, undefined, MAX_ERASURE_JOBS_PER_RUN, 0);
  const jobs = new Map(plan.jobs.map((job) => [job.id, job]));
  for (const job of listed) jobs.set(job.id, { id: job.id, state: job.state });
  const graphIds = new Set([...plan.graphIds, ...(await graphScheduler.graphsOfUser(plan.userId, { preferIndex: true }))]);
  for (const job of listed) if (job.data.graphId) graphIds.add(job.data.graphId);
  return { jobs: [...jobs.values()], graphIds: [...graphIds].sort((a, b) => a.localeCompare(b)) };
}

async function removeEndedJobs(jobIds: readonly string[]): Promise<string[]> {
  const running: string[] = [];
  for (const id of jobIds) {
    if (!(await conversionQueue.remove(id)) && (await conversionQueue.getJob(id))) running.push(id);
  }
  return running;
}

async function cancelAllWork(plan: AccountErasurePlan, drainMs: number): Promise<{ jobs: AccountErasurePlan['jobs']; graphIds: string[] }> {
  const jobs = new Map<string, AccountErasurePlan['jobs'][number]>();
  const graphIds = new Set<string>();
  for (let round = 0; round < CANCEL_ROUNDS; round++) {
    const current = await currentWork(plan);
    const freshJobs = current.jobs.filter((job) => !jobs.has(job.id));
    const freshGraphs = current.graphIds.filter((graphId) => !graphIds.has(graphId));
    if (round > 0 && freshJobs.length === 0 && freshGraphs.length === 0) break;
    for (const graphId of freshGraphs) {
      graphIds.add(graphId);
      await graphScheduler.cancelGraph(graphId, 'The account was deleted');
    }
    for (const job of freshJobs) {
      jobs.set(job.id, job);
      if (CANCELLABLE_JOB_STATES.has(job.state)) await conversionQueue.cancelJob(job.id, 'The account was deleted');
    }
    if (freshJobs.some((job) => job.state === 'active')) await new Promise((resolve) => setTimeout(resolve, drainMs));
  }
  return { jobs: [...jobs.values()], graphIds: [...graphIds].sort((a, b) => a.localeCompare(b)) };
}

async function removeWebhookDeliveries(userId: string): Promise<string[]> {
  const queue = webhookDispatcher.getQueue();
  const jobs =
    typeof queue.getJobsByUser === 'function'
      ? await queue.getJobsByUser(userId, undefined, MAX_ERASURE_JOBS_PER_RUN, 0)
      : await queue.getJobs([...WEBHOOK_JOB_STATES]);
  const remaining: string[] = [];
  for (const job of jobs) {
    if (job.data.options?.ownerUserId !== userId && job.data.userId !== userId) continue;
    if (job.state === 'active' && typeof queue.cancelJob === 'function') {
      await queue.cancelJob(job.id, 'The account was deleted').catch(() => undefined);
    }
    const removed = await queue.remove(job.id);
    if (!removed && typeof queue.getJob === 'function' && (await queue.getJob(job.id))) {
      remaining.push(job.id);
    }
  }
  return remaining;
}

async function forgetFailedLogins(email: string): Promise<void> {
  await resetLoginAttempts(email);
}

async function revokeStandingKeysAndSessions(plan: AccountErasurePlan): Promise<Set<string>> {
  const { userId } = plan;
  const keyIds = new Set([...plan.apiKeyIds, ...(await redisKeyStore.listApiKeys(userId)).map((key) => key.id)]);
  for (const keyId of keyIds) {
    await redisKeyStore.deleteApiKey(userId, keyId);
    await getWebhookSecretStore().deleteSecretRecord(userId, keyId);
  }
  await redisUserStore.incrementSessionVersion(userId);
  await deleteAllPasskeysForUser(userId);
  abortLocalToolJobsOfUser(userId);
  await tusEngine.terminateSessionsOfOwner(userId);
  for (const credentialId of new Set([...plan.credentialIds, ...(await credentialsVault.listByUser(userId))])) {
    await credentialsVault.delete(credentialId, userId);
  }
  await presetStore.deleteAllForUser(userId);
  await watchedSourceStore.deleteAllForUser(userId);
  await signedUrlStore.deleteAllForUser(userId);
  await sandboxHashStore.deleteAllForUser(userId);
  const subscriptionIds = await webhookSubscriptionStore.deleteAllForUser(userId);
  for (const subscriptionId of subscriptionIds) {
    await getWebhookSecretStore().deleteSecretRecord(userId, subscriptionId);
  }
  await webhookDeliveryLogStore.clearForUser(userId);
  return keyIds;
}

async function purgeStoredArtifactsAndLedger(
  userId: string,
  work: { jobs: AccountErasurePlan['jobs']; graphIds: string[] }
): Promise<void> {
  await mapWithConcurrency(work.graphIds, ERASURE_BATCH_CONCURRENCY, async (graphId) => {
    await graphScheduler.deleteGraph(graphId);
    await storageProvider.deleteByPrefix?.(`results/${graphId}/`);
    await storageProvider.deleteByPrefix?.(`intermediate/${graphId}/`);
  });
  const erasedTools = await eraseUserToolJobs(userId);
  const ledger = getRetentionLedger();
  const ledgerKeys = ledger.allKeys ? await ledger.allKeys() : (await ledger.liveRecords()).map((record) => record.key);
  const storedKeys = [
    ...new Set([
      ...(await accountStoredKeys(userId, work.jobs.map((job) => job.id), work.graphIds, ledgerKeys)),
      ...erasedTools.storageKeys,
    ]),
  ];
  await mapWithConcurrency(storedKeys, ERASURE_BATCH_CONCURRENCY, async (key) => {
    await Promise.resolve(storageProvider.deleteObject(key)).catch(() => false);
    await ledger.forget(key);
  });
  await forgetUploadCompletionReceipts(ledger, ledgerKeys, userId);
  await storageProvider.deleteByPrefix?.(userConversionPrefix(userId));
  await storageProvider.deleteByPrefix?.(userUploadPrefix(userId));
  await storageProvider.deleteByPrefix?.(signedUrlOwnerCachePrefix(userId));
}

const ACCOUNT_ERASURE_LOCK_TTL_MS = 60_000;
const RELEASE_ACCOUNT_ERASURE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;
const localAccountErasureLocks = new Set<string>();

/** Thrown when another request or operator sweep is already erasing this account. */
export class AccountErasureInProgressError extends Error {
  readonly status = 409 as const;
  constructor(readonly userId: string) {
    super('Account deletion is already in progress. Please wait a moment and try again.');
    this.name = 'AccountErasureInProgressError';
  }
}

async function acquireAccountErasureLock(userId: string): Promise<() => Promise<void>> {
  const userRedis = redisUserStore.getRedisClient();
  if (userRedis && typeof userRedis.set === 'function') {
    const lockKey = `${redisUserStore.getKeyPrefix()}account:erase:${userId}`;
    const token = crypto.randomUUID();
    let acquired: string | null;
    try {
      acquired = await userRedis.set(lockKey, token, 'PX', ACCOUNT_ERASURE_LOCK_TTL_MS, 'NX');
    } catch (error) {
      return failClosed('AccountErasure', 'acquireLock', error);
    }
    if (acquired !== 'OK') {
      throw new AccountErasureInProgressError(userId);
    }
    return async () => {
      if (typeof (userRedis as { eval?: unknown }).eval === 'function') {
        await userRedis.eval(RELEASE_ACCOUNT_ERASURE_LOCK_LUA, 1, lockKey, token).catch(() => undefined);
      } else {
        const current = await userRedis.get(lockKey).catch(() => null);
        if (current === token) await userRedis.del(lockKey).catch(() => undefined);
      }
    };
  }
  if (localAccountErasureLocks.has(userId)) {
    throw new AccountErasureInProgressError(userId);
  }
  localAccountErasureLocks.add(userId);
  return async () => {
    localAccountErasureLocks.delete(userId);
  };
}

/** Erases the account and every key, session, job, file, webhook, usage counter and subscription index tied to it. */
export async function eraseAccount(plan: AccountErasurePlan, options: AccountErasureOptions = {}): Promise<AccountErasureOutcome> {
  const { userId } = plan;
  const drainMs = options.drainMs ?? DEFAULT_DRAIN_MS;
  const releaseLock = await acquireAccountErasureLock(userId);
  try {
    // Record the erasure tombstone first so concurrent billing webhooks, package credits, and pollers stop writing immediately.
    await redisUserStore.updateUser(userId, { erasingAt: Date.now() });
    const keyIds = await revokeStandingKeysAndSessions(plan);
    const [work, runningLocalTools] = await Promise.all([
      cancelAllWork(plan, drainMs),
      drainLocalToolJobsOfUser(userId, drainMs),
    ]);
    await storageProvider.abortUploadSessionsOfOwner?.(userId);

    const queueStillActive = await removeEndedJobs(work.jobs.map((job) => job.id));
    const webhookStillActive = await removeWebhookDeliveries(userId);
    const stillActive = [...new Set([...queueStillActive, ...runningLocalTools, ...webhookStillActive])];
    if (stillActive.length > 0) return { runningJobIds: stillActive };

    await purgeStoredArtifactsAndLedger(userId, work);
    const left = (await conversionQueue.forgetUser?.(userId, new Set(work.jobs.map((job) => job.id)))) ?? [];
    if (left.length > 0) return { runningJobIds: left };

    await removeWebhookDeliveries(userId);
    purgeMemoryWebhookOutboxForUser(userId);
    await webhookDispatcher.clearDlq(userId, { strict: true });
    await redisKeyStore.forgetUsage(userId);
    const client = redisKeyStore.getRedisClient();
    if (client) {
      await deleteKeysInBatches(
        client,
        await accountTaggedKeys(userId, {
          apiKeyIds: [...keyIds],
          presetIds: plan.presetIds,
          watchedSourceIds: plan.watchedSourceIds,
          signedUrlIds: plan.signedUrlIds,
          uploadSessionIds: plan.uploadSessionIds,
          tusSessionIds: plan.tusSessionIds,
          periodEnd: plan.subscription?.currentPeriodEnd,
        })
      );
    }
    await deleteAuthTokensOfUser(userId);
    await deleteAllPasskeysForUser(userId);
    await subscriptionStore.forgetUser(userId);
    await forgetFailedLogins(plan.email);
    await redisUserStore.deleteUser(userId);
    await removeWebhookDeliveries(userId);
    purgeMemoryWebhookOutboxForUser(userId);
    await webhookDispatcher.clearDlq(userId, { strict: true });
    await subscriptionStore.forgetUser(userId);
    return { runningJobIds: [] };
  } finally {
    await releaseLock();
  }
}
