import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { GraphExecutionState, GraphNodeJobMetadata, IGraphScheduler, SealedJobGraph } from './scheduler-types';
import { foundOrUnknown, RECOVERY_UNKNOWN, type Recovery } from '../../api-keys/hand-off';
import type { GraphNode, JobGraph, NodeId } from './types';
import { getQueueForResourceClass } from '../queue-registry';
import { enqueueConversionJob, tierForOwner } from '../enqueue';
import { tierMaxDeadlineMs } from '../job-deadline';
import {
  extractFormatFromFilename,
  isStaticLightNodeOp,
  RESOURCE_CLASSES,
  resolveNodeResourceClass,
  tierToPriority,
  type ResourceClass,
} from '../resource-class';
import { storageProvider } from '../../storage';
import { sealGraphNode } from './sealed-nodes';
import { finishGraph } from './graph-end';
import { graphInputKeys } from './input-cleanup';
import { createLogger } from '../../logger';

const log = createLogger('queue/graph/node-jobs');

/** Attempts per graph node job; the node fails the graph only after the last one. */
export const GRAPH_NODE_JOB_ATTEMPTS = 3;

/** Queue job ID of a graph node. Deterministic so a repeated enqueue is a no-op. */
export function graphNodeJobId(graphId: string, nodeId: NodeId): string {
  return `${graphId}:${nodeId}`;
}

/** A scheduler was given a graph that `sealGraph` did not seal for the id it is stored under. */
export class GraphNotSealedError extends Error {
  constructor(graphId: string) {
    super(`Graph ${graphId} was not sealed for its own id, so it is not stored`);
    this.name = 'GraphNotSealedError';
  }
}

/** The id of the graph `sealGraph` sealed a graph for, as a signature names its key. */
const SEALED_FOR = Symbol('sealedFor');

/**
 * A copy of the graph `graphId` with every node's secrets sealed under that node's job id, done once by the route before the
 * hand-off, so a secret that cannot be sealed refuses the request before its unit is handed off. The copy carries `graphId`
 * under a property that is not stored, for `assertSealedFor`.
 */
export function sealGraph(graphId: string, graph: JobGraph): SealedJobGraph {
  const nodes = Object.fromEntries(Object.entries(graph.nodes).map(([nodeId, node]) => [nodeId, sealGraphNode(node, graphNodeJobId(graphId, nodeId))]));
  return Object.defineProperty({ ...graph, nodes }, SEALED_FOR, { value: graphId }) as SealedJobGraph;
}

/** Throws a GraphNotSealedError unless `sealGraph` sealed `graph` for `graphId`: a scheduler stores no other graph. */
export function assertSealedFor(graphId: string, graph: SealedJobGraph): void {
  if ((graph as { [SEALED_FOR]?: string })[SEALED_FOR] !== graphId) throw new GraphNotSealedError(graphId);
}

/** Where a node's files go: `intermediate` until the graph ends, or `results` for what an `export.internal` node keeps. */
export type NodeOutputArea = 'intermediate' | 'results';

const CONTROL_OR_SEPARATOR_CHARS = /[\0-\x1f\x7f\\/]+/g;
/** The longest file name that file systems and object stores take is 255 bytes, not 255 characters: a Korean letter is 3 bytes in UTF-8. */
const MAX_NODE_OUTPUT_FILENAME_BYTES = 255;
const MAX_PRESERVED_EXTENSION_LENGTH = 32;
const COMPOUND_TAR_EXT_PATTERN = /\.(?:tar\.(?:gz|bz2|bz|xz|7z|lz|lzma|lzo|z))$/i;

function splitPreservedExtension(filename: string): { stem: string; ext: string } {
  const compoundMatch = filename.match(COMPOUND_TAR_EXT_PATTERN);
  let rawExt = compoundMatch ? compoundMatch[0] : path.posix.extname(filename);
  if (!rawExt && filename.startsWith('.')) {
    rawExt = filename;
  }
  if (rawExt.length > 0 && rawExt.length <= MAX_PRESERVED_EXTENSION_LENGTH) {
    return { stem: filename.slice(0, filename.length - rawExt.length), ext: rawExt };
  }
  return { stem: filename, ext: '' };
}

/** The longest start of `text` that is at most `maxBytes` long in UTF-8 and ends between two code points. */
function truncateToUtf8Bytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const codePoint of text) {
    bytes += Buffer.byteLength(codePoint, 'utf8');
    if (bytes > maxBytes) break;
    end += codePoint.length;
  }
  return text.slice(0, end);
}

export function sanitizeNodeOutputFilename(rawFilename: string, fallback = 'output.bin'): string {
  const base = path.posix
    .basename(String(rawFilename || '').replace(/\\/g, '/'))
    .replace(CONTROL_OR_SEPARATOR_CHARS, '_')
    .trim();
  if (!base || !/[^\s._]/.test(base)) {
    return fallback;
  }
  const { stem, ext } = splitPreservedExtension(base);
  if (!/[^\s._]/.test(stem)) {
    return fallback;
  }
  if (Buffer.byteLength(base, 'utf8') <= MAX_NODE_OUTPUT_FILENAME_BYTES) {
    return base;
  }
  const truncatedStem = truncateToUtf8Bytes(stem, MAX_NODE_OUTPUT_FILENAME_BYTES - Buffer.byteLength(ext, 'utf8'));
  if (!/[^\s._]/.test(truncatedStem)) {
    return fallback;
  }
  return `${truncatedStem}${ext}`;
}

const SAFE_NODE_ATTEMPT_TOKEN = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * The key of what node `nodeId` of graph `graphId` made of its input number `index` (0 for a node that makes one file of all
 * its inputs): each node and each input in a folder of its own, so two outputs that share a file name never overwrite each
 * other, and each keeps its readable name. When `attemptToken` is present, each attempt writes under its own subpath so a
 * stalled earlier attempt cannot overwrite a later attempt's output.
 */
export function nodeOutputKey(
  area: NodeOutputArea,
  graphId: string,
  nodeId: NodeId,
  index: number,
  filename: string,
  attemptToken?: string
): string {
  const safeName = sanitizeNodeOutputFilename(filename);
  const safeToken = attemptToken && SAFE_NODE_ATTEMPT_TOKEN.test(attemptToken) ? attemptToken : undefined;
  return safeToken
    ? `${area}/${graphId}/${nodeId}/${index}/${safeToken}/${safeName}`
    : `${area}/${graphId}/${nodeId}/${index}/${safeName}`;
}

/** The metadata the node jobs of a graph carry: exactly the fields a node job reads, so nothing else reaches the queue. */
export function graphNodeJobMetadata(graph: GraphNodeJobMetadata): GraphNodeJobMetadata {
  return {
    ownerUserId: graph.ownerUserId,
    originalFilename: graph.originalFilename,
    createdAt: graph.createdAt,
    ...(graph.sandbox ? { sandbox: true } : {}),
  };
}

/**
 * Infers known input formats and total byte size from a node's declared `inputFormat` and its
 * materialized upstream `inputArtifacts` keys so heavy inputs are routed to the right queue.
 */
async function resolveNodeInputContext(
  node: GraphNode,
  inputArtifacts: readonly string[]
): Promise<{ inputFormats: string[]; sizeBytes: number }> {
  const inputFormats: string[] = [];
  const pushFormat = (fmt: string | undefined): void => {
    const clean = fmt?.trim().toLowerCase().replace(/^\./, '');
    if (clean && clean !== 'bin' && !inputFormats.includes(clean)) {
      inputFormats.push(clean);
    }
  };
  pushFormat(node.inputFormat);
  for (const key of inputArtifacts) {
    pushFormat(extractFormatFromFilename(key));
  }
  if (inputArtifacts.length === 0) {
    return { inputFormats, sizeBytes: 0 };
  }
  const sizes = await Promise.all(
    inputArtifacts.map(async (key) => {
      try {
        const meta = await storageProvider.stat(key);
        return typeof meta?.size === 'number' && Number.isFinite(meta.size) && meta.size > 0 ? meta.size : 0;
      } catch {
        return 0;
      }
    })
  );
  const sizeBytes = sizes.reduce((sum, n) => sum + n, 0);
  return { inputFormats, sizeBytes };
}

/**
 * Enqueues a ready graph node on the queue of its resource class. The engine ignores a second
 * add with the same job ID, so replaying an outbox entry after a crash never runs a node twice.
 */
export async function enqueueGraphNodeJob(
  graphId: string,
  nodeId: NodeId,
  node: GraphNode,
  meta: GraphNodeJobMetadata,
  inputArtifacts: string[],
  enqueueOptions?: { sandboxDerivedArtifacts?: string[] }
): Promise<ResourceClass> {
  const { inputFormats, sizeBytes } = await resolveNodeInputContext(node, inputArtifacts);
  const resourceClass = resolveNodeResourceClass(node, { inputFormats, sizeBytes });
  const jobId = graphNodeJobId(graphId, nodeId);
  const nodeFields = node as { targetFormat?: string; options?: Record<string, unknown> };
  const deadlineOwner = await graphDeadlineOwner(meta);
  await enqueueConversionJob(
    getQueueForResourceClass(resourceClass),
    'graph-node',
    {
      jobId,
      originalFilename: meta.originalFilename || `${nodeId}.bin`,
      sourceFormat: inputFormats[0] || 'bin',
      targetFormat: nodeFields.targetFormat || 'bin',
      fileSize: sizeBytes,
      options: nodeFields.options || {},
      userId: meta.ownerUserId,
      graphId,
      graphNodeId: nodeId,
      // Fail closed: whatever path got a node here, its secrets are sealed before the queue sees it.
      graphNode: sealGraphNode(node, jobId),
      inputArtifacts,
      resourceClass,
      ...(meta.sandbox ? { sandbox: true } : {}),
      ...(enqueueOptions?.sandboxDerivedArtifacts?.length
        ? { sandboxDerivedArtifacts: enqueueOptions.sandboxDerivedArtifacts }
        : {}),
    },
    { jobId, attempts: GRAPH_NODE_JOB_ATTEMPTS, priority: tierToPriority(deadlineOwner.tier) },
    // The size of a node's inputs is not known until it runs, so it gets the deadline maximum of its owner's tier,
    // and no node runs past the end of the graph's own deadline (the graph start plus that maximum): a graph is
    // bounded by the tier maximum, not by its node count times it.
    deadlineOwner
  );
  return resourceClass;
}

/**
 * Why the job of a graph node is not cancelled on its own, or undefined for any other job. A graph is run, charged and
 * cancelled as one job: cancelling one node would leave its graph to the node's failure policy, so its owner cancels the
 * graph by its id instead.
 */
export function nodeJobCancelRefusal(data: { graphId?: string; graphNodeId?: string } | undefined): { graphId: string; detail: string } | undefined {
  if (!data?.graphId || !data.graphNodeId) return undefined;
  return {
    graphId: data.graphId,
    detail: `This job is node "${data.graphNodeId}" of the graph job "${data.graphId}", which is cancelled as a whole. Cancel "${data.graphId}" instead.`,
  };
}

/** Why a graph is cancelled when its ready nodes cannot be queued after its start failed. */
const START_FAILED_REASON = 'The job could not be queued';

/** Tries of the cancel of a graph whose start failed; the wait before a retry is GRAPH_START_CANCEL_RETRY_DELAY_MS times the try. */
export const GRAPH_START_CANCEL_ATTEMPTS = 3;
const GRAPH_START_CANCEL_RETRY_DELAY_MS = 100;

/** Cancels graph `graphId` with `cancel`, up to GRAPH_START_CANCEL_ATTEMPTS times while it throws; undefined when every try threw. */
async function cancelAfterFailedStart(graphId: string, cancel: (reason: string) => Promise<boolean>): Promise<boolean | undefined> {
  for (let attempt = 1; attempt <= GRAPH_START_CANCEL_ATTEMPTS; attempt++) {
    try {
      return await cancel(START_FAILED_REASON);
    } catch (err) {
      log.error(`[GraphScheduler] Graph ${graphId}, whose start failed, could not be cancelled (try ${attempt} of ${GRAPH_START_CANCEL_ATTEMPTS}):`, { error: err });
      if (attempt < GRAPH_START_CANCEL_ATTEMPTS) await sleep(GRAPH_START_CANCEL_RETRY_DELAY_MS * attempt);
    }
  }
  return undefined;
}

/** What finishing a failed graph start needs of the scheduler that stored the graph. */
export interface StartingGraphScheduler extends Pick<IGraphScheduler, 'cancelGraph' | 'getGraphState' | 'queueReadyNodes'> {
  /** The `forget` step of the end of graph `graphId` (graph-end.ts `EndedGraph`). */
  forgetEndedGraph(graphId: string): Promise<void>;
  /** Cancels the queue job of one node; the node's resource-class queue when absent. */
  readonly cancelNode?: typeof cancelGraphNodeJob;
}

/**
 * Runs the end of the cancelled graph `state` again: an earlier try of its cancel recorded the end and lost its reply, so the
 * steps after the transition may not have run. The reservation is given back, the node jobs the cancel stopped are cancelled,
 * and the holds on the input files and the intermediate files end. Each step does nothing the second time, so an end that did
 * run is ended again to no effect.
 */
async function endCancelledStart(state: GraphExecutionState, scheduler: StartingGraphScheduler): Promise<void> {
  const { graphId } = state;
  const stopped = Object.values(state.nodes).filter((node) => node.status === 'cancelled');
  const graph = {
    graphId,
    reservationId: state.reservationId,
    inputKeys: graphInputKeys(state.graph.nodes),
    readState: async () => state,
    forget: () => scheduler.forgetEndedGraph(graphId),
  };
  await finishGraph(graph, { outcome: { status: 'cancelled' }, reservation: { kind: 'rollback' } }, async () => {
    for (const node of stopped) {
      await cancelGraphNodeJobOrLog(
        graphId,
        node.id,
        state.graph.nodes[node.id],
        START_FAILED_REASON,
        scheduler.cancelNode,
        node.resourceClass
      );
    }
  });
}

/**
 * Finishes the start of the stored graph `state` by queueing its ready nodes, which answers it as started, or cancels it when
 * they still cannot be queued, which gives its reservation back and answers it as not started. Only a failed start cancels a
 * graph whose id its client was never given, so a cancel refused because the graph is already cancelled for that reason met
 * the end of an earlier try whose reply was lost: that end is run again (`endCancelledStart`) and the graph answered as not
 * started. A graph that refuses the cancel because it completed, failed or was cancelled for another reason, or that still
 * runs, is answered as started with the state read after the cancel. A graph whose cancel throws on every try is answered as unknown: it may stay running with ready nodes
 * nobody queues, and its reservation keeps the provisional lease (docs/policy-decisions.md, entry 15).
 */
export async function queueReadyNodesOrCancel(state: GraphExecutionState, scheduler: StartingGraphScheduler): Promise<Recovery<GraphExecutionState>> {
  const { graphId } = state;
  try {
    await scheduler.queueReadyNodes(graphId);
    return { status: 'started', work: state };
  } catch (err) {
    log.error(`[GraphScheduler] The ready nodes of graph ${graphId} could not be queued after its start failed, so it is cancelled:`, { error: err });
  }
  const cancelled = await cancelAfterFailedStart(graphId, (reason) => scheduler.cancelGraph(graphId, reason));
  if (cancelled === undefined) return RECOVERY_UNKNOWN;
  if (cancelled) return { status: 'not-started' };
  const ended = await scheduler.getGraphState(graphId).catch((err: unknown) => {
    log.error(`[GraphScheduler] Graph ${graphId} ended before its failed start was cancelled, but its state could not be read:`, { error: err });
    return undefined;
  });
  if (ended?.status !== 'cancelled' || ended.failedReason !== START_FAILED_REASON) return foundOrUnknown(ended);
  await endCancelledStart(ended, scheduler);
  return { status: 'not-started' };
}

/** Cancels the queue job of a graph node on the queue it was routed to, falling back across queues when input-sized routing upgraded its class. */
export async function cancelGraphNodeJob(
  graphId: string,
  nodeId: NodeId,
  node: GraphNode | undefined,
  reason: string,
  resourceClass?: ResourceClass
): Promise<boolean> {
  if (!node && !resourceClass) {
    return false;
  }
  const jobId = graphNodeJobId(graphId, nodeId);
  const primaryClass = resourceClass ?? resolveNodeResourceClass(node);
  const cancelled = await getQueueForResourceClass(primaryClass).cancelJob(jobId, reason);
  if (cancelled || resourceClass !== undefined || isStaticLightNodeOp(node?.op)) {
    return cancelled;
  }
  // Probe other resource-class queues with read-only getJob first so unqueued/already-ended nodes never fan out cancelJob calls.
  const alternateClasses = RESOURCE_CLASSES.filter((cls) => cls !== primaryClass);
  const located = await Promise.all(
    alternateClasses.map(async (cls) => {
      const queue = getQueueForResourceClass(cls);
      const job = await queue.getJob(jobId);
      return job ? queue : undefined;
    })
  );
  const actualQueue = located.find(Boolean);
  if (!actualQueue) {
    return false;
  }
  return actualQueue.cancelJob(jobId, reason);
}

/**
 * Removes any stored terminal queue job for a graph node so an explicit node retry can re-enqueue
 * under the deterministic `${graphId}:${nodeId}` job ID.
 */
export async function removeGraphNodeJob(
  graphId: string,
  nodeId: NodeId,
  node: GraphNode | undefined,
  resourceClass?: ResourceClass
): Promise<boolean> {
  if (!node && !resourceClass) {
    return false;
  }
  const jobId = graphNodeJobId(graphId, nodeId);
  const primaryClass = resourceClass ?? resolveNodeResourceClass(node);
  const removed = await getQueueForResourceClass(primaryClass).remove(jobId);
  if (removed || resourceClass !== undefined || isStaticLightNodeOp(node?.op)) {
    return removed;
  }
  const alternateClasses = RESOURCE_CLASSES.filter((cls) => cls !== primaryClass);
  const located = await Promise.all(
    alternateClasses.map(async (cls) => {
      const queue = getQueueForResourceClass(cls);
      const job = await queue.getJob(jobId);
      return job ? queue : undefined;
    })
  );
  const actualQueue = located.find(Boolean);
  if (!actualQueue) {
    return false;
  }
  return actualQueue.remove(jobId);
}

/** Tries of the cancel of one node job; the wait before a retry is GRAPH_NODE_CANCEL_RETRY_DELAY_MS times the try. */
export const GRAPH_NODE_CANCEL_ATTEMPTS = 3;
const GRAPH_NODE_CANCEL_RETRY_DELAY_MS = 100;

/**
 * Cancels the queue job of node `nodeId` with `cancel`, trying again after a wait while the cancel throws (a connection that
 * dropped for a moment), and logs a cancel that fails every try, so one node job that cannot be cancelled never leaves the
 * others of its graph running. Answers false when every try failed.
 *
 * A job left in the queue by a cancel that never landed (or by a process that died before it ran) is not run: the graph is
 * ended in the scheduler before its jobs are cancelled, and a worker asks the scheduler whether the node may run before it
 * does anything (`IGraphScheduler.onNodeStarted`), so the retry only spares the job a trip through the queue.
 */
export async function cancelGraphNodeJobOrLog(
  graphId: string,
  nodeId: NodeId,
  node: GraphNode | undefined,
  reason: string,
  cancel: typeof cancelGraphNodeJob = cancelGraphNodeJob,
  resourceClass?: ResourceClass
): Promise<boolean> {
  for (let attempt = 1; attempt <= GRAPH_NODE_CANCEL_ATTEMPTS; attempt++) {
    try {
      await cancel(graphId, nodeId, node, reason, resourceClass);
      return true;
    } catch (err) {
      log.error(`[GraphScheduler] The job of node ${nodeId} of graph ${graphId} could not be cancelled (try ${attempt} of ${GRAPH_NODE_CANCEL_ATTEMPTS}):`, { error: err });
      if (attempt < GRAPH_NODE_CANCEL_ATTEMPTS) await sleep(GRAPH_NODE_CANCEL_RETRY_DELAY_MS * attempt);
    }
  }
  return false;
}

async function graphDeadlineOwner(meta: GraphNodeJobMetadata): Promise<{ tier: string; notAfter?: number }> {
  const tier = await tierForOwner(meta.ownerUserId);
  return meta.createdAt === undefined ? { tier } : { tier, notAfter: meta.createdAt + tierMaxDeadlineMs(tier) };
}
