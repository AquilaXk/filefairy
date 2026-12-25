import { redisKeyStore } from '../../api-keys/redis-key-store';
import type { ChargeNote } from '../../api-keys/types';
import { minuteSurcharge } from '../../billing/credits';
import { STORAGE_IMPORT_OPERATIONS, isSurchargeEligibleOperation } from '../../jobs/graph-operations';
import {
  buildGraphWebhookRecord,
  drainMemoryWebhookOutbox,
  recordMemoryWebhookOutbox,
} from '../../api-keys/webhook-outbox';
import { storageProvider } from '../../storage';
import { formatOfFilename, recordGraphOutputsInHistory } from './graph-history';
import { releaseInputHolds } from './input-cleanup';
import type { GraphExecutionState } from './scheduler-types';
import { graphWebhookPayload } from './graph-webhook';
import { createLogger } from '../../logger';

const log = createLogger('queue/graph/graph-end');

/** How a graph ended: completed, failed for a reason, or cancelled. */
export type GraphOutcome = { status: 'completed' } | { status: 'failed'; error: string } | { status: 'cancelled' };

/** Removes the intermediate files (and, when `purgeResults` is true, unsettled `results/` outputs) of graph `graphId`. */
async function removeIntermediateFiles(graphId: string, purgeResults: boolean): Promise<void> {
  if (typeof storageProvider.deleteByPrefix === 'function') {
    await storageProvider.deleteByPrefix(`intermediate/${graphId}/`);
    if (purgeResults) await storageProvider.deleteByPrefix(`results/${graphId}/`);
  }
}

/** Gives back the holds the graph took on its input files and removes its intermediate files; a failure is logged. */
async function removeGraphFiles(graphId: string, inputKeys: readonly string[], purgeResults: boolean): Promise<void> {
  try {
    await releaseInputHolds(graphId, inputKeys);
    await removeIntermediateFiles(graphId, purgeResults);
  } catch (err) {
    log.error(`[GraphScheduler] The files of graph ${graphId} could not be removed:`, { error: err });
  }
}

/** How the reservation of a graph ends: settled to the units its nodes charged, or given back. */
export type ReservationEnd = { kind: 'settle'; units: number } | { kind: 'rollback' };

/** How a graph ended, and what that does to its reservation. */
export interface GraphEnd {
  outcome: GraphOutcome;
  reservation: ReservationEnd;
}

/**
 * The graph whose end a scheduler recorded: its id, its reservation, the stored files it read as inputs (known without its
 * state, so their holds end even when the state cannot be read), and how to read its state.
 */
export interface EndedGraph {
  graphId: string;
  reservationId: string | undefined;
  inputKeys: readonly string[];
  readState: () => Promise<GraphExecutionState | undefined>;
  /** Empties the webhook secret of the state and lets the state go `endedJobRetentionMs` after now, as its node jobs go. */
  forget: () => Promise<void>;
  /** Records the end webhook in the scheduler's durable outbox and drains it; the memory outbox is used when absent. */
  recordWebhook?: (state: GraphExecutionState, outcome: GraphOutcome) => Promise<void>;
}

/** How often the state of an ended graph is read before the end goes on without it. */
const ENDED_STATE_READS = 2;

/** The format named by a file name or URL path, when it has an extension. */
function extensionOf(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const path = name.split('?')[0].split('#')[0];
  const filename = path.split('/').pop() ?? '';
  const format = formatOfFilename(filename);
  return format && format !== filename ? format : undefined;
}

/** The one format among `formats`, or undefined when none is known or several differ (a graph charges many conversions). */
function singleFormat(formats: readonly (string | undefined)[]): string | undefined {
  const known = [...new Set(formats.filter((format): format is string => Boolean(format)))];
  return known.length === 1 ? known[0] : undefined;
}

/** The source format of a graph: the submission's when named, else the one format its imports read. */
function graphSourceFormat(state: GraphExecutionState): string | undefined {
  if (state.sourceFormat) return state.sourceFormat;
  return singleFormat(
    Object.entries(state.graph.nodes).map(([nodeId, node]) => {
      const firstOutput = state.nodes[nodeId]?.outputs?.[0];
      if (node.op === 'capture.website') return 'html';
      if (node.op === 'import.upload') return extensionOf(node.storageKey || firstOutput);
      if (node.op === 'import.url') return extensionOf(firstOutput) ?? extensionOf(node.url);
      if (node.op === 'import.base64' || node.op === 'import.raw') {
        return extensionOf(node.filename ?? firstOutput) ?? node.inputFormat?.toLowerCase();
      }
      if (STORAGE_IMPORT_OPERATIONS.has(node.op)) return extensionOf(firstOutput);
      return undefined;
    })
  );
}

/** The target format of a graph: the submission's when named, else the one format its nodes convert to. */
function graphTargetFormat(state: GraphExecutionState): string | undefined {
  if (state.targetFormat) return state.targetFormat;
  return singleFormat(
    Object.values(state.graph.nodes).map((node) => ('targetFormat' in node && typeof node.targetFormat === 'string' ? node.targetFormat.toLowerCase() : undefined))
  );
}

/**
 * The note of a graph's charge: the graph's formats and attribution when the state is known, and the processing time and
 * minute surcharge of its completed nodes, with the surcharge split out of the settled units so base plus surcharge stays
 * the credits the graph was charged.
 */
function graphChargeNote(state: GraphExecutionState | undefined, units: number): ChargeNote {
  if (!state) return { kind: 'graph', base: units };
  let processingMs = 0;
  let surcharge = 0;
  for (const node of Object.values(state.nodes)) {
    if (node.status !== 'completed' || node.startedAt === undefined || node.finishedAt === undefined || node.finishedAt <= node.startedAt) continue;
    const durationMs = node.finishedAt - node.startedAt;
    processingMs += durationMs;
    if (node.outputs.length > 0 && isSurchargeEligibleOperation(node.op)) surcharge += minuteSurcharge(durationMs);
  }
  const chargedSurcharge = Math.min(surcharge, units);
  const from = graphSourceFormat(state);
  const to = graphTargetFormat(state);
  return {
    kind: 'graph',
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    base: units - chargedSurcharge,
    ...(chargedSurcharge > 0 ? { surcharge: chargedSurcharge } : {}),
    processingMs,
    ...(state.requestId === undefined ? {} : { requestId: state.requestId }),
    ...(state.apiKeyId === undefined ? {} : { apiKeyId: state.apiKeyId }),
  };
}

const GRAPH_SETTLE_RETRY_DELAYS_MS = [100, 300] as const;

/**
 * Ends the reservation of graph `graphId`: settled or given back as `end` says. Retries transient
 * store errors up to 3 attempts (the Lua settlement is atomic and idempotent on lost replies).
 * Never throws; any remaining failure is logged with the graph and reservation id.
 */
async function endGraphReservation(
  graphId: string,
  reservationId: string | undefined,
  end: ReservationEnd,
  state: GraphExecutionState | undefined
): Promise<void> {
  if (!reservationId) return;
  const action = end.kind === 'rollback' ? 'given back' : `settled to ${end.units} units`;
  const chargeNote = end.kind === 'settle' ? graphChargeNote(state, end.units) : undefined;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= GRAPH_SETTLE_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const ended =
        end.kind === 'rollback'
          ? await redisKeyStore.rollbackQuota(reservationId)
          : (await redisKeyStore.settleQuota(reservationId, end.units, { note: chargeNote })).success;
      if (!ended) log.error(`[GraphScheduler] Reservation ${reservationId} of graph ${graphId} was not ${action}: the key store holds no such reservation.`);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < GRAPH_SETTLE_RETRY_DELAYS_MS.length) {
        await new Promise((resolve) => setTimeout(resolve, GRAPH_SETTLE_RETRY_DELAYS_MS[attempt]));
      }
    }
  }
  log.error(`[GraphScheduler] Reservation ${reservationId} of graph ${graphId} could not be ${action}:`, { error: lastErr });
}

/** What `step` answers, or undefined once its failure is logged: the graph ended, and nothing tries the step again. */
async function orLogged<T>(graphId: string, failure: string, step: () => Promise<T>): Promise<T | undefined> {
  try {
    return await step();
  } catch (err) {
    log.error(`[GraphScheduler] Graph ${graphId} ended, but ${failure}:`, { error: err });
    return undefined;
  }
}

/** Records the graph end webhook in the memory outbox and drains it; a cancel was asked for by the owner, so it is not announced. */
async function notifyWebhook(state: GraphExecutionState, outcome: GraphOutcome): Promise<void> {
  if (outcome.status === 'cancelled') return;
  const payload = graphWebhookPayload(state, outcome);
  if (!payload) return;
  const event = outcome.status === 'completed' ? 'graph.completed' : 'graph.failed';
  const { webhookUrl, webhookSecret } = state;
  if (webhookUrl && webhookSecret) {
    const record = buildGraphWebhookRecord({
      graphId: state.graphId,
      event,
      targetUrl: webhookUrl,
      payload,
      secret: webhookSecret,
      ownerUserId: state.ownerUserId,
      ownerKeyId: state.webhookKeyId,
      createdAt: state.finishedAt ?? Date.now(),
    });
    if (record) {
      recordMemoryWebhookOutbox(record);
      await drainMemoryWebhookOutbox();
    }
  }
  if (state.ownerUserId) {
    const { fanOutWebhookEventToSubscriptions } = await import('../../webhooks/dispatch');
    await fanOutWebhookEventToSubscriptions({
      ownerUserId: state.ownerUserId,
      event,
      data: payload,
      sourceId: state.graphId,
    });
  }
}

/**
 * The state of the ended graph, read up to ENDED_STATE_READS times while a read fails. A read that fails every time, or that
 * finds no state, is logged and answers undefined: the webhook cannot be addressed without it.
 */
async function readEndedState(graph: EndedGraph): Promise<GraphExecutionState | undefined> {
  for (let read = 1; read <= ENDED_STATE_READS; read++) {
    try {
      const state = await graph.readState();
      if (!state) log.error(`[GraphScheduler] Graph ${graph.graphId} ended, but its state is gone, so its webhook was not told.`);
      return state;
    } catch (err) {
      const outcome = read < ENDED_STATE_READS ? 'it is read again' : 'its webhook was not told';
      log.error(`[GraphScheduler] Graph ${graph.graphId} ended, but its state could not be read, so ${outcome}:`, { error: err });
    }
  }
  return undefined;
}

/**
 * The end of `graph`, run once by the one call that recorded it (the Lua transition in Redis, `recordEnd` in the process).
 * The state is read once (`readEndedState`), its notes go into the charge of the reservation, which is ended before any later
 * step can leave it open, and the state is handed to `between` (cancelling the other node jobs, draining the outbox); then,
 * for a completed graph, its final outputs are put in the history of its owner's files; then the webhook is told, when the
 * state was read, the holds on the input files and the intermediate files are removed, which needs no state, and the state
 * is set to expire without its webhook secret (`forget`). A failure of
 * `between` is logged and never stops what follows, and nothing here throws. Answers what `between` returned, or undefined
 * when it failed.
 */
export async function finishGraph<T>(
  graph: EndedGraph,
  end: GraphEnd,
  between?: (state: GraphExecutionState | undefined) => Promise<T>
): Promise<T | undefined> {
  // The state is read once, and its attribution and timings go into the charge note; its failure never stops the settle.
  const state = await readEndedState(graph);
  await endGraphReservation(graph.graphId, graph.reservationId, end.reservation, state);
  const result = between && (await orLogged(graph.graphId, 'a step between its settle and its announcement failed', () => between(state)));
  if (state && end.outcome.status === 'completed' && !state.transientSyncWait) {
    await orLogged(graph.graphId, 'its outputs could not be recorded in the file history', () => recordGraphOutputsInHistory(state));
  }
  if (state) {
    const recordEndWebhook = graph.recordWebhook ?? notifyWebhook;
    await orLogged(graph.graphId, 'its webhook could not be recorded in the outbox', () => recordEndWebhook(state, end.outcome));
  }
  const purgeUnpaidResults = end.outcome.status !== 'completed' && end.reservation.kind === 'rollback';
  await removeGraphFiles(graph.graphId, graph.inputKeys, purgeUnpaidResults);
  await orLogged(graph.graphId, 'its state could not be set to expire', graph.forget);
  return result;
}
