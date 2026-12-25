import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { scanClusterSafe } from '../redis/cluster-ops';
import { withRedisLeaderLock } from '../redis/leader-lock';
import { redactForOutput, redactText } from '../security/redact';
import { openWebhookSecretOrLog, sealWebhookSecret } from '../security/sealed-webhook-secret';
import type { GraphExecutionState } from '../queue/graph/scheduler-types';
import { redisKeyStore } from './redis-key-store';
import type { WebhookEvent } from './webhook-dispatcher';
import { createLogger } from '../logger';

const log = createLogger('api-keys/webhook-outbox');

/** Suffix appended to the key of the job or graph a webhook belongs to; both keys stay in the source's cluster slot. */
export const WEBHOOK_OUTBOX_SUFFIX = ':webhook_outbox';
/** Suffix of the short-lived claim hash paired with an outbox hash in the same cluster slot. */
export const WEBHOOK_OUTBOX_CLAIM_SUFFIX = ':webhook_outbox:claim';
/** Suffix of the Redis set indexing pending outbox keys so the relay avoids full-keyspace scans on regular ticks. */
export const WEBHOOK_OUTBOX_PENDING_INDEX_SUFFIX = 'webhook_outbox:pending';
/** Upper bound for how long an undrained outbox hash can live in Redis so stalled records never leak without a TTL. */
export const WEBHOOK_OUTBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Lease duration for an atomic per-record drain claim so concurrent drainers skip records already being enqueued. */
export const WEBHOOK_OUTBOX_CLAIM_LEASE_MS = 30_000;
/** The reason a dead letter carries when no signing secret could be opened. */
export const MISSING_WEBHOOK_SECRET_REASON = 'missing_webhook_secret';
/** Attempts at moving an outbox event into the delivery queue before it goes to the dead letters. */
export const WEBHOOK_OUTBOX_MAX_ATTEMPTS = 6;
/** Waits before the retries of an outbox event that could not be queued; the last entry is used for later tries. */
export const WEBHOOK_OUTBOX_RETRY_SCHEDULE_MS = [30_000, 120_000, 600_000, 3_600_000, 21_600_000, 86_400_000] as const;
/** How often a process drains the outbox records other processes wrote before a crash. */
export const WEBHOOK_OUTBOX_SWEEP_INTERVAL_MS = 30_000;
/** How often the leader runs a fallback full-keyspace reconciliation scan for orphaned graph outbox markers. */
export const WEBHOOK_OUTBOX_FULL_SCAN_INTERVAL_MS = 10 * 60_000;
const WEBHOOK_OUTBOX_RELAY_LOCK_NAME = 'webhook-outbox-relay';

export type WebhookOutboxSource = 'job' | 'graph';

export interface WebhookOutboxRecord {
  id: string;
  deliveryId: string;
  event: WebhookEvent;
  targetUrl: string;
  payload?: Record<string, unknown>;
  /** The signing secret sealed for `secretBinding`, or empty when none could be stored. */
  sealedSecret: string;
  secretBinding?: string;
  ownerUserId?: string;
  ownerKeyId?: string;
  source: WebhookOutboxSource;
  sourceId: string;
  /** The Redis key of the graph, when its payload still has to be built from the stored graph state. */
  sourceKey?: string;
  createdAt: number;
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
}

export interface WebhookJobSourceData {
  webhookUrl?: string;
  webhookSecret?: string;
  userId?: string;
  webhookKeyId?: string;
  originalFilename?: string;
  sourceFormat?: string;
  targetFormat?: string;
  tag?: string;
  graphId?: string;
}

export interface JobCreatedWebhookParams {
  jobId: string;
  status: string;
  sourceFormat?: string;
  targetFormat?: string;
  originalFilename?: string;
  createdAt: number;
  graphId?: string;
  tag?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  ownerUserId?: string;
  ownerKeyId?: string;
}

export interface WebhookOutboxJobMarker {
  _webhookOutboxEvents?: Set<string>;
}

export function jobWebhookOutboxKey(jobKey: string): string {
  return `${jobKey}${WEBHOOK_OUTBOX_SUFFIX}`;
}

export function graphWebhookOutboxKey(graphKey: string): string {
  return `${graphKey}${WEBHOOK_OUTBOX_SUFFIX}`;
}

export function webhookOutboxClaimKey(outboxKey: string): string {
  return `${outboxKey}:claim`;
}

/** Deterministic delivery ID for a graph webhook event, unique per graph and event so concurrent graphs never collide. */
export function graphWebhookDeliveryId(graphId: string, event: 'job.created' | 'graph.completed' | 'graph.failed'): string {
  return `wh_graph_${graphId}_${event}`;
}

export const CLAIM_OUTBOX_RECORDS_LUA = `
-- KEYS[1]: outboxKey
-- KEYS[2]: claimKey (<outboxKey>:claim, same cluster slot)
-- KEYS[3]: optional queue-local pending index key (same cluster slot)
-- ARGV[1]: nowMs
-- ARGV[2]: claimLeaseMs
-- ARGV[3]: force ('1' or '0')
-- Returns { claimedJsonArray, totalValidCount } without mutating the stored JSON payload.
-- When KEYS[1] is truly empty, atomically removes it from KEYS[3] so a concurrent HSET+SADD is never lost.
local raw = redis.call('HGETALL', KEYS[1])
if not raw or #raw == 0 then
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SREM', KEYS[3], KEYS[1])
  end
  return { {}, 0 }
end
local nowMs = tonumber(ARGV[1]) or 0
local leaseMs = tonumber(ARGV[2]) or 30000
local force = (ARGV[3] == '1')
local claimed = {}
local total = 0
for i = 1, #raw, 2 do
  local field = raw[i]
  local rawVal = raw[i + 1]
  local ok, rec = pcall(cjson.decode, rawVal)
  if ok and type(rec) == 'table' and type(rec.id) == 'string' and type(rec.event) == 'string' and type(rec.targetUrl) == 'string' and type(rec.sealedSecret) == 'string' then
    total = total + 1
    local nextAttemptAt = tonumber(rec.nextAttemptAt) or 0
    local claimedUntil = tonumber(redis.call('HGET', KEYS[2], field) or '0') or 0
    if force or (nextAttemptAt <= nowMs and claimedUntil <= nowMs) then
      redis.call('HSET', KEYS[2], field, tostring(nowMs + leaseMs))
      table.insert(claimed, rawVal)
    end
  end
end
if #claimed > 0 then
  local pttl = redis.call('PTTL', KEYS[2])
  if pttl < leaseMs then
    redis.call('PEXPIRE', KEYS[2], leaseMs)
  end
end
return { claimed, total }
`;

export const UPDATE_OUTBOX_RECORD_IF_PRESENT_LUA = `
-- KEYS[1]: outboxKey
-- KEYS[2]: claimKey (<outboxKey>:claim, same cluster slot)
-- ARGV[1]: recordId
-- ARGV[2]: recordJson
-- ARGV[3]: ttlMs
-- ARGV[4]: releaseClaim ('1' or '0')
-- Updates only if the record still exists so a concurrent account/graph erasure is never resurrected.
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 then
  redis.call('HDEL', KEYS[2], ARGV[1])
  return { 0 }
end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
local ttlMs = tonumber(ARGV[3]) or 604800000
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 or pttl < ttlMs then
  redis.call('PEXPIRE', KEYS[1], ttlMs)
end
if ARGV[4] == '1' then
  redis.call('HDEL', KEYS[2], ARGV[1])
end
return { 1 }
`;

export const REMOVE_OUTBOX_RECORD_LUA = `
-- KEYS[1]: outboxKey
-- KEYS[2]: claimKey (<outboxKey>:claim, same cluster slot)
-- KEYS[3]: optional queue-local pending index key (same cluster slot)
-- ARGV[1]: recordId
-- Uses HDEL only (never DEL on KEYS[1]) so a concurrent HSET into the same hash can never be wiped.
local removed = redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('HDEL', KEYS[2], ARGV[1])
local remaining = redis.call('HLEN', KEYS[1])
if remaining == 0 and KEYS[3] and KEYS[3] ~= '' then
  redis.call('SREM', KEYS[3], KEYS[1])
end
return { removed, remaining }
`;

export function webhookOutboxPendingKey(prefix: string = redisKeyStore.getPrefix()): string {
  return `${prefix}${WEBHOOK_OUTBOX_PENDING_INDEX_SUFFIX}`;
}

function queuePendingIndexKeyForOutbox(outboxKey: string): string | null {
  const match = /^(.*?):job:.+:webhook_outbox$/.exec(outboxKey);
  return match ? `${match[1]}:${WEBHOOK_OUTBOX_PENDING_INDEX_SUFFIX}` : null;
}

async function addPendingOutboxIndex(client: Redis, outboxKey: string): Promise<void> {
  if (typeof client.sadd !== 'function') return;
  await client.sadd(webhookOutboxPendingKey(), outboxKey).catch(() => undefined);
}

function newDeliveryId(): string {
  return `wh_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

interface CreateOutboxRecordInput {
  id: string;
  event: WebhookEvent;
  targetUrl: string;
  payload: Record<string, unknown>;
  sealedSecret: string;
  secretBinding: string;
  ownerUserId?: string;
  ownerKeyId?: string;
  source: WebhookOutboxSource;
  sourceId: string;
  sourceKey?: string;
  createdAt?: number;
  deliveryId?: string;
}

function createOutboxRecord(input: CreateOutboxRecordInput): WebhookOutboxRecord {
  return {
    id: input.id,
    deliveryId: input.deliveryId ?? newDeliveryId(),
    event: input.event,
    targetUrl: input.targetUrl,
    payload: redactForOutput(input.payload) as Record<string, unknown>,
    sealedSecret: input.sealedSecret,
    secretBinding: input.secretBinding,
    ...(input.ownerUserId !== undefined ? { ownerUserId: input.ownerUserId } : {}),
    ...(input.ownerKeyId !== undefined ? { ownerKeyId: input.ownerKeyId } : {}),
    source: input.source,
    sourceId: input.sourceId,
    ...(input.sourceKey ? { sourceKey: input.sourceKey } : {}),
    createdAt: input.createdAt ?? Date.now(),
    attempts: 0,
    nextAttemptAt: 0,
  };
}

export function jobCreatedWebhookPayload(params: JobCreatedWebhookParams): Record<string, unknown> {
  return {
    jobId: params.jobId,
    status: params.status,
    createdAt: params.createdAt,
    ...(params.sourceFormat ? { sourceFormat: params.sourceFormat } : {}),
    ...(params.targetFormat ? { targetFormat: params.targetFormat } : {}),
    ...(params.originalFilename ? { originalFilename: params.originalFilename } : {}),
    ...(params.graphId ? { graphId: params.graphId } : {}),
    ...(params.tag ? { tag: params.tag } : {}),
  };
}

/** Builds the outbox record of a `job.created` or graph-start webhook, or null when the job names no webhook URL. */
export function buildJobCreatedWebhookRecord(params: JobCreatedWebhookParams): WebhookOutboxRecord | null {
  if (!params.webhookUrl) return null;
  const source: WebhookOutboxSource = params.graphId ? 'graph' : 'job';
  const id = `outbox:${source}:${params.jobId}:job.created`;
  return createOutboxRecord({
    id,
    ...(params.graphId ? { deliveryId: graphWebhookDeliveryId(params.graphId, 'job.created') } : {}),
    event: 'job.created',
    targetUrl: params.webhookUrl,
    payload: jobCreatedWebhookPayload(params),
    sealedSecret: params.webhookSecret ? (sealWebhookSecret(params.webhookSecret, id) as string) : '',
    secretBinding: id,
    ownerUserId: params.ownerUserId,
    ownerKeyId: params.ownerKeyId,
    source,
    sourceId: params.jobId,
    createdAt: params.createdAt,
  });
}

/**
 * Builds the `job.created` record that the queue stores in the same atomic step that adds the job, from the job data as stored
 * (its webhook secret is already sealed for the job id). Returns null for a job without a webhook URL and for a sync-wait job.
 */
export function buildAddedJobCreatedRecord(params: {
  jobId: string;
  data: WebhookJobSourceData & { transientSyncWait?: boolean };
  status: string;
  createdAt: number;
}): WebhookOutboxRecord | null {
  const { data, jobId } = params;
  if (!data.webhookUrl || data.transientSyncWait) return null;
  return createOutboxRecord({
    id: `outbox:job:${jobId}:job.created`,
    event: 'job.created',
    targetUrl: data.webhookUrl,
    payload: jobCreatedWebhookPayload({
      jobId,
      status: params.status,
      createdAt: params.createdAt,
      sourceFormat: data.sourceFormat,
      targetFormat: data.targetFormat,
      originalFilename: data.originalFilename,
      tag: data.tag,
    }),
    sealedSecret: data.webhookSecret ?? '',
    secretBinding: jobId,
    ownerUserId: data.userId,
    ownerKeyId: data.webhookKeyId,
    source: 'job',
    sourceId: jobId,
    createdAt: params.createdAt,
  });
}

/** Builds the outbox record of a job's completed or failed webhook from the sealed secret its job record holds. */
export function buildJobWebhookRecord(params: {
  event: 'job.completed' | 'job.failed';
  jobId: string;
  data: WebhookJobSourceData;
  payload: Record<string, unknown>;
  createdAt?: number;
}): WebhookOutboxRecord | null {
  const { data } = params;
  if (!data.webhookUrl) return null;
  const id = `outbox:job:${params.jobId}:${params.event}`;
  return createOutboxRecord({
    id,
    event: params.event,
    targetUrl: data.webhookUrl,
    payload: params.payload,
    sealedSecret: data.webhookSecret ?? '',
    secretBinding: params.jobId,
    ownerUserId: data.userId,
    ownerKeyId: data.webhookKeyId,
    source: 'job',
    sourceId: params.jobId,
    createdAt: params.createdAt,
  });
}

/** Builds the outbox record of a graph event from the state the scheduler read, sealing the secret for the record id. */
export function buildGraphWebhookRecord(params: {
  graphId: string;
  event: 'job.created' | 'graph.completed' | 'graph.failed';
  targetUrl?: string;
  payload: Record<string, unknown>;
  secret?: string;
  ownerUserId?: string;
  ownerKeyId?: string;
  createdAt?: number;
  sourceKey?: string;
}): WebhookOutboxRecord | null {
  if (!params.targetUrl) return null;
  if (params.event !== 'job.created' && !params.secret) return null;
  const id = `outbox:graph:${params.graphId}:${params.event}`;
  return createOutboxRecord({
    id,
    deliveryId: graphWebhookDeliveryId(params.graphId, params.event),
    event: params.event,
    targetUrl: params.targetUrl,
    payload: params.payload,
    sealedSecret: params.secret ? (sealWebhookSecret(params.secret, id) as string) : '',
    secretBinding: id,
    ownerUserId: params.ownerUserId,
    ownerKeyId: params.ownerKeyId,
    source: 'graph',
    sourceId: params.graphId,
    sourceKey: params.sourceKey,
    createdAt: params.createdAt,
  });
}

export function markJobWebhookOutboxRecorded(job: WebhookOutboxJobMarker, event: string): void {
  job._webhookOutboxEvents ??= new Set();
  job._webhookOutboxEvents.add(event);
}

export function hasJobWebhookOutboxRecorded(job: WebhookOutboxJobMarker, event: string): boolean {
  return job._webhookOutboxEvents?.has(event) ?? false;
}

const memoryRecords = new Map<string, WebhookOutboxRecord>();
let memoryDrainChain: Promise<void> | null = null;
const redisDrainChains = new Map<string, Promise<void>>();

export function recordMemoryWebhookOutbox(record: WebhookOutboxRecord): void {
  if (!memoryRecords.has(record.id)) memoryRecords.set(record.id, record);
}

/** The memory outbox records that have not been queued or dead-lettered yet, oldest first. */
export function readPendingMemoryWebhookOutbox(): WebhookOutboxRecord[] {
  return [...memoryRecords.values()].map((record) => ({ ...record })).sort(compareOutboxRecords);
}

/** Removes any pending in-memory outbox records owned by `userId` (used during account erasure). */
export function purgeMemoryWebhookOutboxForUser(userId: string): number {
  let removed = 0;
  for (const [id, record] of memoryRecords.entries()) {
    if (record.ownerUserId === userId) {
      memoryRecords.delete(id);
      removed += 1;
    }
  }
  return removed;
}

interface OutboxStoreOps {
  update(record: WebhookOutboxRecord, options?: { releaseClaim?: boolean }): Promise<void>;
  remove(id: string): Promise<void>;
  readGraphState?: (sourceKey: string) => Promise<{ graph: Record<string, string>; nodes: Record<string, string> }>;
}

interface DrainOptions {
  force?: boolean;
  now?: number;
}

function compareOutboxRecords(a: WebhookOutboxRecord, b: WebhookOutboxRecord): number {
  return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

function retryDelayMs(attempts: number): number {
  const index = Math.min(Math.max(0, attempts - 1), WEBHOOK_OUTBOX_RETRY_SCHEDULE_MS.length - 1);
  return WEBHOOK_OUTBOX_RETRY_SCHEDULE_MS[index];
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

interface OutboxDeliveryHandler {
  enqueue(record: WebhookOutboxRecord, secret: string): Promise<unknown>;
  deadLetter(record: WebhookOutboxRecord, secret: string, errorMessage: string, retryCount: number): Promise<unknown>;
}

let outboxHandler: OutboxDeliveryHandler | null = null;

export function setWebhookOutboxHandler(handler: OutboxDeliveryHandler): void {
  outboxHandler = handler;
}

async function getOutboxHandler(): Promise<OutboxDeliveryHandler> {
  if (outboxHandler) return outboxHandler;
  const { webhookDispatcher } = await import('./webhook-dispatcher');
  const { fanOutWebhookEventToSubscriptions } = await import('../webhooks/dispatch');
  outboxHandler = {
    enqueue: async (record, secret) => {
      const enqueued = await webhookDispatcher.enqueueDelivery(record.targetUrl, record.event, record.payload ?? {}, secret, {
        deliveryId: record.deliveryId,
        ownerUserId: record.ownerUserId,
        ownerKeyId: record.ownerKeyId,
      });
      if (record.ownerUserId) {
        await fanOutWebhookEventToSubscriptions({
          ownerUserId: record.ownerUserId,
          event: record.event,
          data: record.payload ?? {},
          sourceId: record.sourceId,
        });
      }
      return enqueued;
    },
    deadLetter: (record, secret, errorMessage, retryCount) =>
      webhookDispatcher.saveToDlq({
        id: `dlq_${record.deliveryId}`,
        originalDeliveryId: record.deliveryId,
        targetUrl: record.targetUrl,
        event: record.event,
        payload: record.payload ?? {},
        secret,
        failedAt: Date.now(),
        errorMessage,
        retryCount,
        status: 'failed',
        ownerUserId: record.ownerUserId,
        ownerKeyId: record.ownerKeyId,
      }),
  };
  return outboxHandler;
}

function logMissingWebhookSecret(record: WebhookOutboxRecord): void {
  if (record.source === 'job') {
    log.warn(`[ConversionQueue] Skipping webhook dispatch for job ${record.sourceId}: missing webhookSecret`);
    return;
  }
  log.warn(`[WebhookDispatcher] Skipping ${record.event} webhook for graph ${record.sourceId}: missing webhookSecret`);
}

function openRecordSecret(record: WebhookOutboxRecord): string | undefined {
  if (!record.sealedSecret) return undefined;
  const opened = openWebhookSecretOrLog(
    record.sealedSecret,
    record.secretBinding ?? record.id,
    `${record.source} ${record.sourceId}`
  );
  return opened || undefined;
}

async function materializeGraphRecord(
  record: WebhookOutboxRecord,
  readGraphState: OutboxStoreOps['readGraphState']
): Promise<WebhookOutboxRecord> {
  if (!readGraphState || !record.sourceKey) {
    throw new Error(`Outbox record ${record.id} has no payload`);
  }
  const [raw, parsers, payloadModule] = await Promise.all([
    readGraphState(record.sourceKey),
    import('../queue/graph/redis-state-parsers'),
    import('../queue/graph/graph-webhook'),
  ]);
  if (!raw || Object.keys(raw.graph).length === 0) {
    throw new Error(`Graph state for ${record.sourceId} is gone before its webhook was built`);
  }
  const meta = parsers.parseGraphMeta(record.sourceId, raw.graph);
  const nodes = parsers.parseNodeStates(record.sourceId, raw.nodes, meta.totalNodes);
  const state: GraphExecutionState = { ...meta, nodes };
  const outcome = record.event === 'graph.failed'
    ? { status: 'failed' as const, error: state.failedReason ?? '' }
    : { status: 'completed' as const };
  const payload = payloadModule.graphWebhookPayload(state, outcome);
  if (!payload) throw new Error(`No webhook payload for graph ${record.sourceId}`);
  return { ...record, payload: redactForOutput(payload) as Record<string, unknown> };
}

async function sendToDeadLetter(
  record: WebhookOutboxRecord,
  secret: string,
  errorMessage: string,
  retryCount: number,
  ops: OutboxStoreOps
): Promise<void> {
  try {
    const handler = await getOutboxHandler();
    await handler.deadLetter(record, secret, errorMessage, retryCount);
  } catch (err) {
    log.error(`[WebhookOutbox] Could not move the ${record.event} webhook of ${record.sourceId} to the dead letters:`, { error: err });
    await ops
      .update(
        { ...record, attempts: retryCount, nextAttemptAt: Date.now() + retryDelayMs(Math.max(1, retryCount)) },
        { releaseClaim: true }
      )
      .catch(() => undefined);
    return;
  }
  try {
    await ops.remove(record.id);
  } catch (err) {
    log.error(`[WebhookOutbox] Could not remove dead-lettered outbox record ${record.id}:`, { error: err });
  }
}

async function failOutboxAttempt(
  record: WebhookOutboxRecord,
  secret: string,
  err: unknown,
  ops: OutboxStoreOps,
  options: DrainOptions
): Promise<void> {
  const message = errorText(err);
  const attempts = (record.attempts ?? 0) + 1;
  if (attempts >= WEBHOOK_OUTBOX_MAX_ATTEMPTS) {
    await sendToDeadLetter(record, secret, message, attempts, ops);
    return;
  }
  const now = options.now ?? Date.now();
  await ops
    .update(
      {
        ...record,
        attempts,
        nextAttemptAt: now + retryDelayMs(attempts),
        lastError: redactText(message),
      },
      { releaseClaim: true }
    )
    .catch((updateErr: unknown) => {
      log.error(`[WebhookOutbox] Could not record the retry of outbox record ${record.id}:`, { error: updateErr });
    });
}

async function processOutboxRecord(
  initial: WebhookOutboxRecord,
  ops: OutboxStoreOps,
  options: DrainOptions
): Promise<void> {
  let record = initial;
  if (!record.payload) {
    try {
      record = await materializeGraphRecord(record, ops.readGraphState);
      await ops.update(record);
    } catch (err) {
      await failOutboxAttempt(record, '', err, ops, options);
      return;
    }
  }
  // A record a Lua script wrote (stalled sweep) carries the raw fields of the job; masking is idempotent for the others.
  record = { ...record, payload: redactForOutput(record.payload ?? {}) as Record<string, unknown> };
  const secret = openRecordSecret(record);
  if (!secret) {
    logMissingWebhookSecret(record);
    await sendToDeadLetter(record, '', MISSING_WEBHOOK_SECRET_REASON, record.attempts ?? 0, ops);
    return;
  }
  try {
    const handler = await getOutboxHandler();
    await handler.enqueue(record, secret);
  } catch (err) {
    await failOutboxAttempt(record, secret, err, ops, options);
    return;
  }
  try {
    await ops.remove(record.id);
  } catch (err) {
    log.error(`[WebhookOutbox] Could not remove the queued outbox record ${record.id}:`, { error: err });
  }
}

async function drainMemoryOnce(options: DrainOptions): Promise<void> {
  const now = options.now ?? Date.now();
  const due = [...memoryRecords.values()]
    .filter((record) => options.force || record.nextAttemptAt <= now)
    .sort(compareOutboxRecords);
  const ops: OutboxStoreOps = {
    update: async (record) => {
      memoryRecords.set(record.id, record);
    },
    remove: async (id) => {
      memoryRecords.delete(id);
    },
  };
  for (const record of due) {
    if (!memoryRecords.has(record.id)) continue;
    await processOutboxRecord(record, ops, options);
  }
}

/** Drains the records of this process's fallback store (in-memory queue, direct scheduler tests). */
export function drainMemoryWebhookOutbox(options: DrainOptions = {}): Promise<void> {
  const run = memoryDrainChain
    ? memoryDrainChain.then(() => drainMemoryOnce(options), () => drainMemoryOnce(options))
    : drainMemoryOnce(options);
  let tracked: Promise<void>;
  tracked = run.finally(() => {
    if (memoryDrainChain === tracked) memoryDrainChain = null;
  }).catch(() => undefined);
  memoryDrainChain = tracked;
  return tracked;
}

function parseOutboxRecord(raw: string): WebhookOutboxRecord | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<WebhookOutboxRecord> | null;
    if (
      !parsed ||
      typeof parsed.id !== 'string' ||
      typeof parsed.event !== 'string' ||
      typeof parsed.targetUrl !== 'string' ||
      typeof parsed.sealedSecret !== 'string'
    ) {
      return undefined;
    }
    return parsed as WebhookOutboxRecord;
  } catch {
    return undefined;
  }
}

export async function writeRedisWebhookOutboxRecord(
  client: Redis,
  outboxKey: string,
  record: WebhookOutboxRecord
): Promise<void> {
  await client.hset(outboxKey, record.id, JSON.stringify(record));
  if (typeof client.pexpire === 'function') {
    await client.pexpire(outboxKey, WEBHOOK_OUTBOX_TTL_MS).catch(() => undefined);
  }
  await addPendingOutboxIndex(client, outboxKey);
}

async function removePendingIndexIfEmpty(client: Redis, indexKey: string, outboxKey: string): Promise<void> {
  if (typeof client.srem !== 'function') return;
  await client.srem(indexKey, outboxKey).catch(() => undefined);
  // Cross-slot convergence: if a concurrent HSET re-populated outboxKey right before SREM, re-index it.
  if (typeof client.exists === 'function') {
    const stillExists = await client.exists(outboxKey).catch(() => 0);
    if (Number(stillExists) === 1 && typeof client.sadd === 'function') {
      await client.sadd(indexKey, outboxKey).catch(() => undefined);
    }
  }
}

async function removeGlobalPendingIndexIfEmpty(client: Redis, outboxKey: string): Promise<void> {
  await removePendingIndexIfEmpty(client, webhookOutboxPendingKey(), outboxKey);
}

async function claimDueOutboxRecords(
  client: Redis,
  outboxKey: string,
  claimKey: string,
  queueIndex: string | null,
  now: number,
  options: DrainOptions
): Promise<{ records: WebhookOutboxRecord[]; totalValid: number; usedLua: boolean } | null> {
  if (typeof client.eval === 'function') {
    try {
      const reply = queueIndex
        ? await client.eval(
            CLAIM_OUTBOX_RECORDS_LUA,
            3,
            outboxKey,
            claimKey,
            queueIndex,
            String(now),
            String(WEBHOOK_OUTBOX_CLAIM_LEASE_MS),
            options.force ? '1' : '0'
          )
        : await client.eval(
            CLAIM_OUTBOX_RECORDS_LUA,
            2,
            outboxKey,
            claimKey,
            String(now),
            String(WEBHOOK_OUTBOX_CLAIM_LEASE_MS),
            options.force ? '1' : '0'
          );
      if (Array.isArray(reply) && Array.isArray(reply[0])) {
        const claimed = (reply[0] as string[])
          .map(parseOutboxRecord)
          .filter((record): record is WebhookOutboxRecord => record !== undefined)
          .sort(compareOutboxRecords);
        return { records: claimed, totalValid: Number(reply[1]) || 0, usedLua: true };
      }
    } catch (err) {
      log.error(`[WebhookOutbox] Could not claim the outbox ${outboxKey}:`, { error: err });
      return null;
    }
  }
  let raw: Record<string, string>;
  try {
    raw = await client.hgetall(outboxKey);
  } catch (err) {
    log.error(`[WebhookOutbox] Could not read the outbox ${outboxKey}:`, { error: err });
    return null;
  }
  const allRecords = Object.values(raw)
    .map(parseOutboxRecord)
    .filter((record): record is WebhookOutboxRecord => record !== undefined);
  const due = allRecords
    .filter((record) => options.force || (record.nextAttemptAt ?? 0) <= now)
    .sort(compareOutboxRecords);
  return { records: due, totalValid: allRecords.length, usedLua: false };
}

async function drainRedisOnce(client: Redis, outboxKey: string, options: DrainOptions): Promise<void> {
  const now = options.now ?? Date.now();
  const claimKey = webhookOutboxClaimKey(outboxKey);
  const queueIndex = queuePendingIndexKeyForOutbox(outboxKey);
  const claimed = await claimDueOutboxRecords(client, outboxKey, claimKey, queueIndex, now, options);
  if (!claimed) return;
  const { records, totalValid, usedLua } = claimed;
  if (totalValid === 0) {
    await removeGlobalPendingIndexIfEmpty(client, outboxKey);
    if (!usedLua && queueIndex) {
      await removePendingIndexIfEmpty(client, queueIndex, outboxKey);
    }
    return;
  }
  if (records.length === 0) {
    await addPendingOutboxIndex(client, outboxKey);
    return;
  }
  let emptied = false;
  const ops: OutboxStoreOps = {
    update: async (record, updateOpts) => {
      if (typeof client.eval === 'function') {
        const reply = await client.eval(
          UPDATE_OUTBOX_RECORD_IF_PRESENT_LUA,
          2,
          outboxKey,
          claimKey,
          record.id,
          JSON.stringify(record),
          String(WEBHOOK_OUTBOX_TTL_MS),
          updateOpts?.releaseClaim ? '1' : '0'
        );
        if (Array.isArray(reply)) {
          if (Number(reply[0]) === 1) await addPendingOutboxIndex(client, outboxKey);
          return;
        }
      }
      await client.hset(outboxKey, record.id, JSON.stringify(record));
      if (typeof client.pexpire === 'function') {
        await client.pexpire(outboxKey, WEBHOOK_OUTBOX_TTL_MS).catch(() => undefined);
      }
      await addPendingOutboxIndex(client, outboxKey);
    },
    remove: async (id) => {
      if (typeof client.eval === 'function') {
        const reply = queueIndex
          ? await client.eval(REMOVE_OUTBOX_RECORD_LUA, 3, outboxKey, claimKey, queueIndex, id)
          : await client.eval(REMOVE_OUTBOX_RECORD_LUA, 2, outboxKey, claimKey, id);
        if (Array.isArray(reply)) {
          if (Number(reply[1]) === 0) {
            await removeGlobalPendingIndexIfEmpty(client, outboxKey);
            emptied = true;
          }
          return;
        }
      }
      // Fallback for minimal non-Lua test doubles only; real Redis always executes REMOVE_OUTBOX_RECORD_LUA above.
      // Uses HDEL only (never DEL on outboxKey) so a concurrent HSET into the same hash is never wiped.
      await client.hdel(outboxKey, id);
      await client.hdel(claimKey, id).catch(() => undefined);
      if (typeof client.hlen === 'function') {
        const remaining = await client.hlen(outboxKey);
        if (Number(remaining) === 0) {
          await removeGlobalPendingIndexIfEmpty(client, outboxKey);
          if (queueIndex) await removePendingIndexIfEmpty(client, queueIndex, outboxKey);
          emptied = true;
        }
      }
    },
    readGraphState: async (sourceKey) => {
      const [graph, nodes] = await Promise.all([client.hgetall(sourceKey), client.hgetall(`${sourceKey}:nodes`)]);
      return { graph, nodes };
    },
  };
  for (const record of records) {
    await processOutboxRecord(record, ops, options);
  }
  if (!emptied && records.length < totalValid) {
    await addPendingOutboxIndex(client, outboxKey);
  }
}

/** Drains the outbox records stored next to one queue job or graph, retrying and dead-lettering failures. */
export function drainRedisWebhookOutbox(client: Redis, outboxKey: string, options: DrainOptions = {}): Promise<void> {
  const previous = redisDrainChains.get(outboxKey);
  const run = previous
    ? previous.then(() => drainRedisOnce(client, outboxKey, options), () => drainRedisOnce(client, outboxKey, options))
    : drainRedisOnce(client, outboxKey, options);
  let tracked: Promise<void>;
  tracked = run.finally(() => {
    if (redisDrainChains.get(outboxKey) === tracked) redisDrainChains.delete(outboxKey);
  }).catch(() => undefined);
  redisDrainChains.set(outboxKey, tracked);
  return tracked;
}

export interface DrainAllWebhookOutboxOptions extends DrainOptions {
  /** Whether to run a fallback cluster-safe SCAN after draining indexed pending sets (defaults to true). */
  scanFallback?: boolean;
  /** Additional queue-local pending outbox index keys to drain before any scan fallback. */
  extraPendingIndexKeys?: readonly string[];
}

async function readIndexedOutboxKeys(client: Redis, indexKeys: readonly string[]): Promise<string[]> {
  if (typeof client.smembers !== 'function') return [];
  const discovered = new Set<string>();
  for (const indexKey of indexKeys) {
    try {
      const members = await client.smembers(indexKey);
      for (const member of members) {
        if (member) discovered.add(member);
      }
    } catch {
      // Ignore single index read error; subsequent ticks or scan fallback recover it.
    }
  }
  return [...discovered];
}

const WEBHOOK_OUTBOX_DRAIN_CONCURRENCY = 8;

async function drainKeysBounded(
  client: Redis,
  keys: readonly string[],
  options: DrainAllWebhookOutboxOptions
): Promise<void> {
  if (keys.length === 0) return;
  const limit = Math.min(WEBHOOK_OUTBOX_DRAIN_CONCURRENCY, keys.length);
  let cursor = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (cursor < keys.length) {
      const key = keys[cursor++];
      await drainRedisWebhookOutbox(client, key, options);
    }
  });
  await Promise.all(workers);
}

/** Drains pending outbox keys from the pending index sets and, when `scanFallback` is enabled, any unindexed keys. */
export async function drainAllWebhookOutbox(
  client: Redis,
  options: DrainAllWebhookOutboxOptions = {}
): Promise<void> {
  const indexKeys = [webhookOutboxPendingKey(), ...(options.extraPendingIndexKeys ?? [])];
  const indexedKeys = await readIndexedOutboxKeys(client, indexKeys);
  const seen = new Set<string>(indexedKeys);
  await drainKeysBounded(client, indexedKeys, options);
  if (options.scanFallback === false) return;
  for await (const keys of scanClusterSafe(client, `*${WEBHOOK_OUTBOX_SUFFIX}`, 500)) {
    const batch: string[] = [];
    for (const key of keys) {
      if (seen.has(key)) continue;
      seen.add(key);
      batch.push(key);
    }
    await drainKeysBounded(client, batch, options);
  }
}

/** Writes a `job.created` record to the memory outbox and drains it (in-process queue and scheduler; Redis stores it atomically). */
export async function emitJobCreatedWebhook(params: JobCreatedWebhookParams): Promise<void> {
  const record = buildJobCreatedWebhookRecord(params);
  if (!record) return;
  try {
    recordMemoryWebhookOutbox(record);
    await drainMemoryWebhookOutbox();
  } catch (err) {
    log.error(`[WebhookDispatcher] Failed to enqueue job.created webhook for job ${params.jobId}:`, { error: err });
  }
}

export interface StartWebhookOutboxRelayOptions {
  /** Supplies queue-local pending outbox index keys (same hash slot as each queue). */
  extraPendingIndexKeys?: () => readonly string[];
  /** Interval between fallback full-keyspace reconciliation scans by the leader. */
  fullScanIntervalMs?: number;
}

let outboxRelayTimer: NodeJS.Timeout | null = null;
let outboxRelayRunning = false;
let lastFullScanAt = 0;

/** Starts the periodic relay that drains memory and Redis outbox records under a distributed leader lock. */
export function startWebhookOutboxRelay(
  redisClient: () => Redis | null,
  intervalMs: number = WEBHOOK_OUTBOX_SWEEP_INTERVAL_MS,
  options: StartWebhookOutboxRelayOptions = {}
): void {
  if (outboxRelayTimer) return;
  const fullScanIntervalMs = options.fullScanIntervalMs ?? WEBHOOK_OUTBOX_FULL_SCAN_INTERVAL_MS;
  const leaseMs = Math.max(WEBHOOK_OUTBOX_SWEEP_INTERVAL_MS, intervalMs * 2);
  const holdMs = Math.max(0, Math.floor(intervalMs * 0.8));

  const run = (): void => {
    if (outboxRelayRunning) return;
    outboxRelayRunning = true;
    void (async () => {
      await drainMemoryWebhookOutbox();
      const client = redisClient();
      if (!client) return;
      await withRedisLeaderLock(WEBHOOK_OUTBOX_RELAY_LOCK_NAME, leaseMs, holdMs, async () => {
        const now = Date.now();
        const shouldRunFullScan = lastFullScanAt > 0 && now - lastFullScanAt >= fullScanIntervalMs;
        if (lastFullScanAt === 0) {
          lastFullScanAt = now;
        }
        await drainAllWebhookOutbox(client, {
          scanFallback: shouldRunFullScan,
          extraPendingIndexKeys: options.extraPendingIndexKeys?.() ?? [],
        });
        if (shouldRunFullScan) {
          lastFullScanAt = Date.now();
        }
      });
    })()
      .catch((err: unknown) => log.error('[WebhookOutbox] The relay failed:', { error: err }))
      .finally(() => {
        outboxRelayRunning = false;
      });
  };
  run();
  outboxRelayTimer = setInterval(run, intervalMs);
  outboxRelayTimer.unref?.();
}

export function stopWebhookOutboxRelay(): void {
  if (outboxRelayTimer) clearInterval(outboxRelayTimer);
  outboxRelayTimer = null;
  lastFullScanAt = 0;
}
