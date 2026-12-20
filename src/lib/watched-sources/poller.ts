import crypto from 'node:crypto';
import path from 'node:path';
import { reserveConversionUnit, withReservedUnit } from '../api-keys/guard';
import { redisKeyStore } from '../api-keys/redis-key-store';
import { decryptWebhookSecret } from '../api-keys/webhook-secret-store';
import { redisUserStore } from '../auth/redis-user-store';
import type { User } from '../auth/types';
import { baseCredits } from '../billing/credits';
import { normalizeGraphNodes, validateJobGraph, type JobGraph, type TaskNode } from '../jobs/graph';
import { graphReservationUnits } from '../jobs/graph-operations';
import { namedTasksToJobGraph, type NamedTask, type NamedTaskMap } from '../jobs/named-tasks';
import { deepMergePresetOptions, presetStore, terminalNamedTaskNames, type PresetRecord } from '../presets';
import { sanitizeNodeOutputFilename, sealGraph } from '../queue/graph/node-jobs';
import { graphScheduler } from '../queue/graph/scheduler';
import type { JobGraph as SchedulerJobGraph } from '../queue/graph/types';
import { hasConfiguredRedis } from '../redis/client-factory';
import { withRedisLeaderLock, type RenewLease } from '../redis/leader-lock';
import { maskServerText } from '../security/server-paths';
import { redactForOutput } from '../security/redact';
import { assertPublicOutboundUrl } from '../security/safe-fetch';
import { credentialsVault } from '../storage/credentials-vault';
import type { ConversionOptions } from '../types';
import { detectUploadedSourceFormat } from '../uploaded-source-format';
import { listWatchedSourceFiles } from './list-source-files';
import {
  DEFAULT_WATCHED_SOURCES_POLL_TICK_MS,
  LISTABLE_STORAGE_PROVIDERS,
  MAX_FILES_PER_WATCH_LISTING,
  MAX_JOBS_PER_WATCH_TICK,
  MAX_WATCHED_SOURCES_PER_WORKER_TICK,
  MAX_WATCH_ERROR_LENGTH,
  type ListableStorageProvider,
  type WatchedSourceListEntry,
  type WatchedSourcePollResult,
  type WatchedSourceRecord,
  type WatchedSourcesWorkerTickReport,
} from './types';
import { hasWatchLoopRisk, resolvePresetEffectiveTargetFormat, watchPresetCompatibilityError } from './validate-watched-source';
import { watchedSourceItemKey, watchedSourceStore, type WatchedSourceStore } from './watched-source-store';

const WORKER_POLL_LOCK_NAME = 'watched_sources_poll';
const WORKER_POLL_LEASE_MS = 120_000;
const PER_WATCH_LOCK_LEASE_MS = 30_000;
const MAX_TICK_MS = 86_400_000;
const MIN_TICK_MS = 1_000;

export interface PollWatchedSourceDeps {
  store?: WatchedSourceStore;
  now?: () => number;
  listFiles?: (
    watch: WatchedSourceRecord
  ) => Promise<{ provider: ListableStorageProvider; entries: WatchedSourceListEntry[] }>;
}

export interface RunWorkerTickOptions extends PollWatchedSourceDeps {
  maxSources?: number;
  keepLock?: RenewLease;
}

type ResolvedAction =
  | { kind: 'direct'; targetFormat: string; options?: ConversionOptions }
  | { kind: 'tasks'; preset: PresetRecord; targetFormat: string };

const FILE_FORMAT_SKIP_CODES: ReadonlySet<string> = new Set([
  'INCOMPATIBLE_FORMAT_CONVERSION',
  'UNKNOWN_SOURCE_FORMAT',
  'SOURCE_FORMAT_UNKNOWN',
  'UNSUPPORTED_SOURCE_FORMAT',
]);

function sanitizeErrorReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted = redactForOutput(raw);
  const text = typeof redacted === 'string' ? redacted : raw;
  return maskServerText(text).slice(0, MAX_WATCH_ERROR_LENGTH);
}

function buildImportNode(provider: ListableStorageProvider, credentialId: string, key: string): TaskNode {
  const op = `import.${provider}`;
  if (provider === 'sftp' || provider === 'webdav') {
    return { id: 'import', op, credentialRef: credentialId, path: key };
  }
  return { id: 'import', op, credentialRef: credentialId, key };
}

function buildExportNode(
  provider: ListableStorageProvider,
  credentialId: string,
  prefix: string,
  inputNodeId: string | string[]
): TaskNode {
  const op = `export.${provider}`;
  if (provider === 'sftp' || provider === 'webdav') {
    return { id: 'export', op, input: inputNodeId, credentialRef: credentialId, directory: prefix };
  }
  return { id: 'export', op, input: inputNodeId, credentialRef: credentialId, prefix };
}

function isTemplateImportTask(op: string): boolean {
  return op.startsWith('import/') || op.startsWith('import.');
}

function buildTasksGraph(params: {
  preset: PresetRecord;
  sourceProvider: ListableStorageProvider;
  sourceCredentialId: string;
  destProvider: ListableStorageProvider;
  destCredentialId: string;
  destPrefix: string;
  fileKey: string;
}): { ok: true; graph: JobGraph; targetFormat: string } | { ok: false; detail: string } {
  const template = params.preset.tasks;
  if (!template) return { ok: false, detail: 'Tasks preset has no task map.' };

  const importId = Object.hasOwn(template, 'import') ? 'watch_import' : 'import';
  const clonedTasks: NamedTaskMap = {};
  let hasExplicitUpload = false;

  for (const [name, task] of Object.entries(template)) {
    const next: NamedTask = structuredClone(task);
    if (next.operation === 'import/upload') {
      hasExplicitUpload = true;
      continue;
    }
    if (!isTemplateImportTask(next.operation)) {
      if (next.input === undefined || next.input === 'import' || next.input === 'input') {
        next.input = importId;
      } else if (Array.isArray(next.input)) {
        next.input = next.input.map((inp) => (inp === 'import' || inp === 'input' ? importId : inp));
      }
      if (next.operation === 'convert' && params.preset.options) {
        next.options = deepMergePresetOptions(params.preset.options, next.options);
      }
    }
    clonedTasks[name] = next;
  }

  // Rewire dependents if preset defined an explicit `import/upload` task whose key was replaced by `import.<provider>`.
  if (hasExplicitUpload) {
    const uploadNames = new Set(
      Object.entries(template)
        .filter(([, task]) => task.operation === 'import/upload')
        .map(([name]) => name)
    );
    for (const task of Object.values(clonedTasks)) {
      if (typeof task.input === 'string' && uploadNames.has(task.input)) {
        task.input = importId;
      } else if (Array.isArray(task.input)) {
        task.input = task.input.map((inp) => (uploadNames.has(inp) ? importId : inp));
      }
    }
  }

  const translated = namedTasksToJobGraph(clonedTasks);
  if (!translated.ok || !translated.graph.nodes) {
    return { ok: false, detail: 'Could not instantiate tasks preset into a job graph.' };
  }

  const terminals = terminalNamedTaskNames(clonedTasks);
  if (terminals.length === 0) {
    return { ok: false, detail: 'Tasks preset produced no terminal processing node.' };
  }
  const leafInput: string | string[] = terminals.length === 1 ? terminals[0]! : terminals;

  const nodes: Record<string, TaskNode> = {
    [importId]: { ...buildImportNode(params.sourceProvider, params.sourceCredentialId, params.fileKey), id: importId },
    ...translated.graph.nodes,
  };
  const exportId = Object.hasOwn(nodes, 'export') ? 'watch_export' : 'export';
  nodes[exportId] = {
    ...buildExportNode(params.destProvider, params.destCredentialId, params.destPrefix, leafInput),
    id: exportId,
  };

  return {
    ok: true,
    graph: { nodes, failurePolicy: 'fail_fast' },
    targetFormat: resolvePresetEffectiveTargetFormat(params.preset) ?? '',
  };
}

function buildDirectGraph(params: {
  sourceProvider: ListableStorageProvider;
  sourceCredentialId: string;
  destProvider: ListableStorageProvider;
  destCredentialId: string;
  destPrefix: string;
  fileKey: string;
  targetFormat: string;
  options?: ConversionOptions;
}): JobGraph {
  const importNode = buildImportNode(params.sourceProvider, params.sourceCredentialId, params.fileKey);
  const convertNode: TaskNode = {
    id: 'convert',
    op: 'convert',
    input: importNode.id,
    targetFormat: params.targetFormat,
    ...(params.options && Object.keys(params.options).length > 0 ? { options: params.options } : {}),
  };
  const exportNode = buildExportNode(params.destProvider, params.destCredentialId, params.destPrefix, 'convert');
  return {
    nodes: {
      [importNode.id]: importNode,
      convert: convertNode,
      [exportNode.id]: exportNode,
    },
    failurePolicy: 'fail_fast',
  };
}

async function resolveActionForPoll(watch: WatchedSourceRecord): Promise<
  | { ok: true; action: ResolvedAction; effectiveTargetFormat?: string; sourceFormatConstraint?: string }
  | { ok: false; reason: string }
> {
  if ('targetFormat' in watch.action) {
    return {
      ok: true,
      effectiveTargetFormat: watch.action.targetFormat,
      action: { kind: 'direct', targetFormat: watch.action.targetFormat, options: watch.action.options },
    };
  }
  const preset = await presetStore.get(watch.action.presetId, watch.userId);
  if (!preset) {
    return { ok: false, reason: `Referenced preset "${watch.action.presetId}" no longer exists.` };
  }
  const compatError = watchPresetCompatibilityError(preset);
  if (compatError) {
    return { ok: false, reason: compatError };
  }
  if (preset.kind === 'convert') {
    if (!preset.targetFormat) return { ok: false, reason: `Preset "${preset.id}" has no targetFormat.` };
    return {
      ok: true,
      effectiveTargetFormat: preset.targetFormat,
      sourceFormatConstraint: preset.sourceFormat,
      action: { kind: 'direct', targetFormat: preset.targetFormat, options: preset.options },
    };
  }
  const inferredTarget = resolvePresetEffectiveTargetFormat(preset);
  return {
    ok: true,
    effectiveTargetFormat: inferredTarget,
    sourceFormatConstraint: preset.sourceFormat,
    action: { kind: 'tasks', preset, targetFormat: inferredTarget ?? '' },
  };
}

function resolveWatchWebhookSecret(
  watch: WatchedSourceRecord
): { ok: true; secret: string | undefined } | { ok: false; reason: string } {
  if (!watch.webhookUrl) return { ok: true, secret: undefined };
  if (!watch.webhookSecret) {
    return { ok: false, reason: 'Watched source webhookUrl requires webhookSecret.' };
  }
  try {
    const plain = decryptWebhookSecret(watch.webhookSecret, watchedSourceItemKey(watch.userId, watch.id));
    if (!plain) {
      return { ok: false, reason: 'Watched source webhookSecret is empty.' };
    }
    return { ok: true, secret: plain };
  } catch {
    return { ok: false, reason: 'Watched source webhookSecret could not be decrypted.' };
  }
}

async function resolveDestinationProvider(watch: WatchedSourceRecord): Promise<ListableStorageProvider> {
  const destCred = await credentialsVault.get(watch.destination.credentialId, watch.userId);
  if (!destCred || !LISTABLE_STORAGE_PROVIDERS.has(destCred.type)) {
    throw new Error(`Destination credential "${watch.destination.credentialId}" is unavailable.`);
  }
  return destCred.type as ListableStorageProvider;
}

type BuildWatchGraphResult =
  | { status: 'ok'; graph: JobGraph; targetFormat: string; creditsNeeded: number }
  | { status: 'skip' }
  | { status: 'error'; detail: string };

function buildAndValidateWatchGraph(params: {
  watch: WatchedSourceRecord;
  actionRes: { action: ResolvedAction };
  sourceProvider: ListableStorageProvider;
  destProvider: ListableStorageProvider;
  sourceFormat: string;
  fileKey: string;
  basename: string;
  ownerTier: User['tier'];
}): BuildWatchGraphResult {
  const { watch, actionRes, sourceProvider, destProvider, sourceFormat, fileKey, basename, ownerTier } = params;
  let graph: JobGraph;
  let targetFormat: string;
  if (actionRes.action.kind === 'direct') {
    targetFormat = actionRes.action.targetFormat;
    graph = buildDirectGraph({
      sourceProvider,
      sourceCredentialId: watch.source.credentialId,
      destProvider,
      destCredentialId: watch.destination.credentialId,
      destPrefix: watch.destination.prefix,
      fileKey,
      targetFormat,
      options: actionRes.action.options,
    });
  } else {
    const built = buildTasksGraph({
      preset: actionRes.action.preset,
      sourceProvider,
      sourceCredentialId: watch.source.credentialId,
      destProvider,
      destCredentialId: watch.destination.credentialId,
      destPrefix: watch.destination.prefix,
      fileKey,
    });
    if (!built.ok) {
      return { status: 'error', detail: built.detail };
    }
    graph = built.graph;
    targetFormat = built.targetFormat || sourceFormat;
  }

  const validation = validateJobGraph(graph, {
    userTier: ownerTier,
    sourceFormat,
    sourceFilename: basename,
  });
  if (!validation.valid) {
    const onlyFormatMismatch =
      validation.errors.length > 0 && validation.errors.every((err) => FILE_FORMAT_SKIP_CODES.has(err.code));
    if (onlyFormatMismatch) {
      return { status: 'skip' };
    }
    return {
      status: 'error',
      detail: validation.errors[0]?.message ?? 'Generated conversion graph failed validation.',
    };
  }

  const reservedUnits = graphReservationUnits(normalizeGraphNodes(graph));
  const creditsNeeded =
    actionRes.action.kind === 'direct'
      ? Math.max(reservedUnits, baseCredits(sourceFormat, targetFormat))
      : reservedUnits;
  return { status: 'ok', graph, targetFormat, creditsNeeded };
}

/** Deterministic graph ID for one watched file version `(watchId, fileKey, size)` so retries and overlapping polls cannot duplicate graphs or double-charge credits. */
export function watchedFileGraphId(watchId: string, fileKey: string, fileSize: number): string {
  const digest = crypto.createHash('sha256').update(`${watchId}\0${fileKey}\0${fileSize}`).digest('hex').slice(0, 32);
  return `job_ws_${digest}`;
}

async function dispatchWatchedFileJob(params: {
  watch: WatchedSourceRecord;
  file: WatchedSourceListEntry;
  basename: string;
  sourceFormat: string;
  graph: JobGraph;
  targetFormat: string;
  creditsNeeded: number;
  webhookSecret?: string;
  owner: User;
  store: WatchedSourceStore;
}): Promise<
  | { ok: true; jobId: string; deduplicated?: boolean }
  | { ok: false; error: string; countFailure: 'always' | 'if_none' | 'never' }
> {
  const { watch, file, basename, sourceFormat, graph, targetFormat, creditsNeeded, webhookSecret, owner, store } = params;
  if (watch.webhookUrl) {
    if (!webhookSecret) {
      return { ok: false, error: 'Watched source webhookUrl requires webhookSecret.', countFailure: 'always' };
    }
    try {
      await assertPublicOutboundUrl(watch.webhookUrl);
    } catch (err) {
      return { ok: false, error: sanitizeErrorReason(err), countFailure: 'always' };
    }
  }

  const graphId = watchedFileGraphId(watch.id, file.key, file.size);
  const existingGraph = await graphScheduler.getGraphState(graphId).catch(() => null);
  if (existingGraph) {
    await markWatchedFileSeenBestEffort(store, watch, file, graphId);
    return { ok: true, jobId: graphId, deduplicated: true };
  }

  const reservation = await reserveConversionUnit(owner, creditsNeeded);
  if (!reservation.reserved) {
    const err = reservation.refusal.reason === 'used-up' ? 'Quota exhausted' : sanitizeErrorReason(reservation.refusal.error);
    return { ok: false, error: err, countFailure: 'never' };
  }

  try {
    await withReservedUnit(reservation.reservationId, async (reserved) => {
      const sealed = sealGraph(graphId, graph as unknown as SchedulerJobGraph);
      await reserved.handOff({
        start: (reservationId) =>
          graphScheduler.initGraph(graphId, sealed, {
            ownerUserId: watch.userId,
            reservationId,
            webhookUrl: watch.webhookUrl,
            webhookSecret,
            originalFilename: basename,
            sourceFormat,
            targetFormat,
          }),
        recover: async () => {
          // Check graph ownership BEFORE recoverStart so a racing duplicate poll never touches or cancels another poll's live graph.
          const existing = await graphScheduler.getGraphState(graphId).catch(() => undefined);
          if (existing && existing.reservationId !== reservation.reservationId) {
            return { status: 'not-started' };
          }
          const recovered = await graphScheduler.recoverStart(graphId);
          if (recovered.status === 'started' && recovered.work.reservationId !== reservation.reservationId) {
            return { status: 'not-started' };
          }
          return recovered;
        },
      });
    });
  } catch (err) {
    const racedGraph = await graphScheduler.getGraphState(graphId).catch(() => null);
    if (racedGraph && racedGraph.reservationId !== reservation.reservationId) {
      await markWatchedFileSeenBestEffort(store, watch, file, graphId);
      return { ok: true, jobId: graphId, deduplicated: true };
    }
    return { ok: false, error: sanitizeErrorReason(err), countFailure: 'if_none' };
  }

  await markWatchedFileSeenBestEffort(store, watch, file, graphId);
  return { ok: true, jobId: graphId };
}

async function markWatchedFileSeenBestEffort(
  store: WatchedSourceStore,
  watch: WatchedSourceRecord,
  file: WatchedSourceListEntry,
  graphId: string
): Promise<void> {
  try {
    await store.markFilesSeen(watch.id, watch.userId, [file]);
  } catch (err) {
    console.error(
      `[WatchedSourcesPoller] Failed marking seen file after submitting graph ${graphId}:`,
      sanitizeErrorReason(err)
    );
  }
}

async function dispatchWatchedCandidates(params: {
  watch: WatchedSourceRecord;
  candidates: readonly WatchedSourceListEntry[];
  actionRes: Extract<Awaited<ReturnType<typeof resolveActionForPoll>>, { ok: true }>;
  sourceProvider: ListableStorageProvider;
  destProvider: ListableStorageProvider;
  owner: User;
  webhookSecret?: string;
  store: WatchedSourceStore;
  renew?: RenewLease;
}): Promise<{ triggeredJobIds: string[]; skipped: number; stopError?: string; countFailure: boolean }> {
  const { watch, candidates, actionRes, sourceProvider, destProvider, owner, webhookSecret, store, renew } = params;
  const triggeredJobIds: string[] = [];
  let skipped = 0;
  let stopError: string | undefined;
  let countFailure = false;

  for (const file of candidates) {
    if (triggeredJobIds.length >= MAX_JOBS_PER_WATCH_TICK) break;
    if (renew && !(await renew())) {
      stopError = 'Poll lock expired.';
      break;
    }

    const basename = sanitizeNodeOutputFilename(path.posix.basename(file.key), 'input');
    const sourceDef = detectUploadedSourceFormat(basename);
    if (!sourceDef || (actionRes.sourceFormatConstraint && sourceDef.id !== actionRes.sourceFormatConstraint)) {
      skipped += 1;
      await store.markFilesSeen(watch.id, watch.userId, [file]);
      continue;
    }

    const built = buildAndValidateWatchGraph({
      watch,
      actionRes,
      sourceProvider,
      destProvider,
      sourceFormat: sourceDef.id,
      fileKey: file.key,
      basename,
      ownerTier: owner.tier,
    });
    if (built.status === 'skip') {
      skipped += 1;
      await store.markFilesSeen(watch.id, watch.userId, [file]);
      continue;
    }
    if (built.status === 'error') {
      stopError = built.detail;
      countFailure = true;
      break;
    }

    const dispatch = await dispatchWatchedFileJob({
      watch,
      file,
      basename,
      sourceFormat: sourceDef.id,
      graph: built.graph,
      targetFormat: built.targetFormat,
      creditsNeeded: built.creditsNeeded,
      webhookSecret,
      owner,
      store,
    });
    if (!dispatch.ok) {
      stopError = dispatch.error;
      if (dispatch.countFailure === 'always' || (dispatch.countFailure === 'if_none' && triggeredJobIds.length === 0)) {
        countFailure = true;
      }
      break;
    }
    if (dispatch.deduplicated) {
      skipped += 1;
      continue;
    }
    triggeredJobIds.push(dispatch.jobId);
  }

  return { triggeredJobIds, skipped, stopError, countFailure };
}

async function resolveActiveWatchOwner(
  userId: string
): Promise<{ ok: true; owner: User } | { ok: false; reason: string }> {
  const rawOwner = await redisUserStore.findById(userId);
  if (!rawOwner || typeof rawOwner.erasingAt === 'number') {
    return { ok: false, reason: 'Owner account was not found.' };
  }
  if (typeof rawOwner.suspendedAt === 'number') {
    return { ok: false, reason: 'Owner account is suspended.' };
  }
  const owner: User = await redisKeyStore.withCreditTier(redisUserStore.sanitizeUser(rawOwner));
  return { ok: true, owner };
}

async function runSingleWatchedPollLocked(
  watch: WatchedSourceRecord,
  deps: PollWatchedSourceDeps,
  renew?: RenewLease
): Promise<WatchedSourcePollResult> {
  const store = deps.store ?? watchedSourceStore;
  const nowFn = deps.now ?? Date.now;
  const now = nowFn();

  const recordPollFailure = async (reason: string, seeded = watch.seeded): Promise<WatchedSourcePollResult> => {
    const masked = maskServerText(reason).slice(0, MAX_WATCH_ERROR_LENGTH);
    await store.recordPollOutcome(watch.id, watch.userId, {
      now,
      seeded,
      triggeredAny: false,
      lastError: masked,
      countAsFailure: true,
    });
    return { polled: true, seeded: false, discovered: 0, triggeredJobIds: [], skipped: 0, lastError: masked };
  };

  if (watch.webhookUrl) {
    try {
      await assertPublicOutboundUrl(watch.webhookUrl);
    } catch (err) {
      return recordPollFailure(sanitizeErrorReason(err));
    }
  }
  const secretRes = resolveWatchWebhookSecret(watch);
  if (!secretRes.ok) {
    return recordPollFailure(secretRes.reason);
  }

  const ownerRes = await resolveActiveWatchOwner(watch.userId);
  if (!ownerRes.ok) {
    return recordPollFailure(ownerRes.reason);
  }
  const owner = ownerRes.owner;

  const actionRes = await resolveActionForPoll(watch);
  if (!actionRes.ok) {
    return recordPollFailure(actionRes.reason);
  }

  let destProvider: ListableStorageProvider;
  let sourceProvider: ListableStorageProvider;
  let entries: WatchedSourceListEntry[];
  try {
    destProvider = await resolveDestinationProvider(watch);
    const listed = deps.listFiles
      ? await deps.listFiles(watch)
      : await listWatchedSourceFiles(watch.source, watch.userId, MAX_FILES_PER_WATCH_LISTING);
    sourceProvider = listed.provider;
    entries = listed.entries;
  } catch (err) {
    return recordPollFailure(sanitizeErrorReason(err));
  }

  if (
    hasWatchLoopRisk({
      provider: sourceProvider,
      sourceCredentialId: watch.source.credentialId,
      sourcePrefix: watch.source.prefix,
      excludePrefix: watch.source.excludePrefix,
      includeExtensions: watch.source.includeExtensions,
      destinationCredentialId: watch.destination.credentialId,
      destinationPrefix: watch.destination.prefix,
      targetFormat: actionRes.effectiveTargetFormat,
    })
  ) {
    return recordPollFailure('Watched source destination overlaps source prefix and risks an infinite conversion loop.');
  }

  if (renew && !(await renew())) {
    return { polled: true, seeded: false, discovered: 0, triggeredJobIds: [], skipped: 0, lastError: 'Poll lock expired.' };
  }

  if (watch.seedExisting && !watch.seeded) {
    await store.markFilesSeen(watch.id, watch.userId, entries);
    await store.recordPollOutcome(watch.id, watch.userId, {
      now,
      seeded: true,
      triggeredAny: false,
      countAsFailure: false,
    });
    return {
      polled: true,
      seeded: true,
      discovered: entries.length,
      triggeredJobIds: [],
      skipped: entries.length,
    };
  }

  const seenMap = await store.listSeen(watch.id, watch.userId);
  const candidates = entries.filter((entry) => seenMap.get(entry.key) !== entry.size);
  const alreadySeenCount = entries.length - candidates.length;

  const { triggeredJobIds, skipped: candidateSkipped, stopError, countFailure } = await dispatchWatchedCandidates({
    watch,
    candidates,
    actionRes,
    sourceProvider,
    destProvider,
    owner,
    webhookSecret: secretRes.secret,
    store,
    renew,
  });
  const skipped = alreadySeenCount + candidateSkipped;

  await store.recordPollOutcome(watch.id, watch.userId, {
    now,
    seeded: true,
    triggeredAny: triggeredJobIds.length > 0,
    lastError: stopError,
    countAsFailure: countFailure,
  });

  return {
    polled: true,
    seeded: false,
    discovered: entries.length,
    triggeredJobIds,
    skipped,
    ...(stopError ? { lastError: stopError } : {}),
  };
}

/** Runs one bounded poll for a user-owned watched source, serialized under a short per-source lock. */
export async function pollWatchedSource(
  id: string,
  userId: string,
  deps: PollWatchedSourceDeps = {}
): Promise<WatchedSourcePollResult | null> {
  const store = deps.store ?? watchedSourceStore;
  const watch = await store.get(id, userId);
  if (!watch) return null;

  let result: WatchedSourcePollResult | null = null;
  const acquired = await withRedisLeaderLock(`watched_source:${id}`, PER_WATCH_LOCK_LEASE_MS, 0, async (renew) => {
    const fresh = await store.get(id, userId);
    if (!fresh) return;
    result = await runSingleWatchedPollLocked(fresh, deps, renew);
  });

  if (!acquired) {
    return {
      polled: true,
      seeded: false,
      discovered: 0,
      triggeredJobIds: [],
      skipped: 0,
      lastError: 'Poll already in progress.',
    };
  }
  return result;
}

/** Reads background poller worker runtime flags declared in `src/lib/config/schema.ts`. */
export function readWatchedSourcesPollSettings(): { enabled: boolean; tickMs: number } {
  const enabledRaw = process.env.WATCHED_SOURCES_POLL_ENABLED?.trim().toLowerCase();
  const enabled = enabledRaw === undefined || enabledRaw === '' ? true : !['false', '0', 'no', 'off'].includes(enabledRaw);
  const parsedTick = Number.parseInt(process.env.WATCHED_SOURCES_POLL_TICK_MS ?? '', 10);
  const tickMs =
    Number.isFinite(parsedTick) && parsedTick >= MIN_TICK_MS && parsedTick <= MAX_TICK_MS
      ? parsedTick
      : DEFAULT_WATCHED_SOURCES_POLL_TICK_MS;
  return { enabled, tickMs };
}

/** Runs one worker poll sweep under a distributed leader lock across up to 25 due enabled sources. */
export async function runWatchedSourcesPollTick(
  options: RunWorkerTickOptions = {}
): Promise<WatchedSourcesWorkerTickReport> {
  const report: WatchedSourcesWorkerTickReport = {
    polledSources: 0,
    triggeredJobs: 0,
    failures: 0,
    stoppedEarly: false,
  };
  const store = options.store ?? watchedSourceStore;
  const nowFn = options.now ?? Date.now;
  const maxSources = Math.min(options.maxSources ?? MAX_WATCHED_SOURCES_PER_WORKER_TICK, MAX_WATCHED_SOURCES_PER_WORKER_TICK);
  const { tickMs } = readWatchedSourcesPollSettings();

  await withRedisLeaderLock(WORKER_POLL_LOCK_NAME, WORKER_POLL_LEASE_MS, Math.max(0, Math.floor(tickMs * 0.8)), async (renew) => {
    const due = await store.listDueActiveSources(nowFn(), maxSources);
    for (const target of due) {
      if (options.keepLock && !(await options.keepLock())) {
        report.stoppedEarly = true;
        return;
      }
      if (!(await renew())) {
        report.stoppedEarly = true;
        return;
      }
      try {
        const watch = await store.get(target.id, target.userId);
        if (!watch || !watch.enabled) {
          await store.removeFromActiveIndex(target.userId, target.id);
          continue;
        }
        const pollResult = await pollWatchedSource(watch.id, watch.userId, options);
        if (!pollResult) continue;
        report.polledSources += 1;
        report.triggeredJobs += pollResult.triggeredJobIds.length;
        if (pollResult.lastError) report.failures += 1;
      } catch (err) {
        report.failures += 1;
        console.error(
          `[WatchedSourcesPoller] Failed polling watched source ${target.id}:`,
          sanitizeErrorReason(err)
        );
      }
    }
  });

  return report;
}

let pollTimer: NodeJS.Timeout | undefined;
let initialPollTimer: NodeJS.Timeout | undefined;

/** Starts the worker background poller timer when configured and Redis is active. */
export function startWatchedSourcesPoller(): void {
  if (pollTimer || initialPollTimer) return;
  const { enabled, tickMs } = readWatchedSourcesPollSettings();
  if (!enabled || !hasConfiguredRedis()) return;

  const run = (): void => {
    runWatchedSourcesPollTick().catch((err: unknown) => {
      console.error('[WatchedSourcesPoller] Poll tick failed:', err instanceof Error ? err.message : String(err));
    });
  };
  initialPollTimer = setTimeout(run, Math.min(tickMs, 10_000));
  initialPollTimer.unref();
  pollTimer = setInterval(run, tickMs);
  pollTimer.unref();
}

export function stopWatchedSourcesPoller(): void {
  if (pollTimer) clearInterval(pollTimer);
  if (initialPollTimer) clearTimeout(initialPollTimer);
  pollTimer = undefined;
  initialPollTimer = undefined;
}
