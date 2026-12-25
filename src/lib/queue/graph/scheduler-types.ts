import type { JobGraph, GraphNode, NodeId } from './types';
import type { Recovery } from '../../api-keys/hand-off';
import type { ResourceClass } from '../../types';

export type GraphStatus = 'running' | 'completed' | 'failed' | 'cancelled';

/** Most graphs of one user the per-user index keeps; the oldest leave it first. */
export const MAX_INDEXED_GRAPHS_PER_USER = 1000;

export type NodeExecutionStatus =
  | 'pending'
  | 'waiting'
  | 'active'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'skipped';

export interface GraphNodeState {
  id: NodeId;
  op: GraphNode['op'];
  status: NodeExecutionStatus;
  /** Resource-class queue the node job was routed to when enqueued. */
  resourceClass?: ResourceClass;
  outputs: string[];
  /** Id of the engine that ran the node's conversions when all ran on one engine and version (as `GET /api/formats` lists it). */
  engine?: string;
  /** Installed version of that engine; absent when the program reports none. */
  engineVersion?: string;
  /** What the node's conversions left out, one line each; absent when nothing was. */
  warnings?: string[];
  error?: string;
  /** The refusal code of the failure that ended the node (`refusalCodeOf`), when it names one; set with `error`. */
  errorCode?: string;
  /** True when a failure of this node does not fail the graph (skips only data `input` descendants). */
  ignoreError?: boolean;
  startedAt?: number;
  finishedAt?: number;
}

/** Engine identity recorded on a completed node when every conversion of the node ran on one engine and version. */
export interface NodeCompletionEngine {
  engine?: string;
  engineVersion?: string;
}

/** What a completed node records beside its outputs: its engine identity and its conversion warnings. */
export interface NodeCompletionMetadata extends NodeCompletionEngine {
  warnings?: string[];
}

/** Normalizes optional per-node engine metadata, dropping empty/whitespace-only values and orphan versions without an engine. */
export function normalizeNodeCompletionEngine(
  info: NodeCompletionEngine | undefined
): { engine: string; engineVersion?: string } | undefined {
  if (typeof info?.engine !== 'string') return undefined;
  const engine = info.engine.trim();
  if (engine.length === 0) return undefined;
  const engineVersion = typeof info.engineVersion === 'string' ? info.engineVersion.trim() : '';
  return engineVersion.length > 0 ? { engine, engineVersion } : { engine };
}

export interface GraphMetadata {
  ownerUserId?: string;
  reservationId?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  /** The API key whose webhook this graph inherited (see `ConversionJobData.webhookKeyId`). */
  webhookKeyId?: string;
  originalFilename?: string;
  sourceStorageKey?: string;
  /** Submission formats and legacy linear tasks, echoed by the job status API. */
  sourceFormat?: string;
  targetFormat?: string;
  tasks?: unknown[];
  /** The graph was submitted as named tasks: its job answers its nodes by name (`namedTaskReports`). */
  namedTasks?: boolean;
  /** Optional caller-defined tag for filtering and correlation. */
  tag?: string;
  /** The request id of the submission, for charge attribution. */
  requestId?: string;
  /** The API key that submitted the graph, when an API key authenticated it. */
  apiKeyId?: string;
  /** True when the graph runs under a sandbox (`ff_sandbox_...`) API key. */
  sandbox?: boolean;
  /** True for ephemeral synchronous waiters (such as signed URL runs) whose outputs must not enter file history. */
  transientSyncWait?: boolean;
  createdAt?: number;
}

/** What the node jobs of a graph carry: its owner, file name and start, never its reservation, which only the graph scheduler settles or gives back. */
export type GraphNodeJobMetadata = Pick<GraphMetadata, 'ownerUserId' | 'originalFilename' | 'createdAt' | 'sandbox'>;

export interface GraphExecutionState {
  graphId: string;
  status: GraphStatus;
  policy: 'fail_fast' | 'continue';
  ownerUserId?: string;
  reservationId?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  webhookKeyId?: string;
  originalFilename?: string;
  /** Storage key of the submitted source object, as persisted by the Redis scheduler. */
  sourceStorageKey?: string;
  sourceFormat?: string;
  targetFormat?: string;
  tasks?: unknown[];
  namedTasks?: boolean;
  tag?: string;
  requestId?: string;
  apiKeyId?: string;
  sandbox?: boolean;
  transientSyncWait?: boolean;
  createdAt: number;
  finishedAt?: number;
  failedReason?: string;
  totalNodes: number;
  completedNodes: number;
  failedNodes: number;
  nodes: Record<NodeId, GraphNodeState>;
  graph: JobGraph;
}

export interface NodeCompletionResult {
  graphCompleted: boolean;
  graphStatus: GraphStatus;
  readyNodeIds: NodeId[];
}

export interface NodeFailureResult {
  graphFailed: boolean;
  graphStatus: GraphStatus;
  cancelledJobIds: string[];
  skippedNodeIds: NodeId[];
  /** Ordering-only (`dependsOn`) downstream nodes unblocked when an `ignoreError` node failed. */
  readyNodeIds?: NodeId[];
}

export interface GraphTerminalEvent {
  graphId: string;
  status: string;
}

export type CancelNodeResult =
  | {
      applied: true;
      graphStatus: GraphStatus;
      graphFinished: boolean;
      nodeStatus: 'cancelled';
      skippedNodeIds: NodeId[];
      readyNodeIds: NodeId[];
    }
  | {
      applied: false;
      reason: 'graph_not_found' | 'node_not_found' | 'graph_not_running' | 'node_not_cancellable';
      graphStatus?: GraphStatus;
      nodeStatus?: NodeExecutionStatus;
    };

export type RetryNodeResult =
  | {
      applied: true;
      graphStatus: 'running';
      nodeStatus: 'waiting';
      restoredNodeIds: NodeId[];
    }
  | {
      applied: false;
      reason:
        | 'graph_not_found'
        | 'node_not_found'
        | 'graph_terminal'
        | 'node_not_retryable'
        | 'upstream_not_completed';
      graphStatus?: GraphStatus;
      nodeStatus?: NodeExecutionStatus;
      missingUpstreamIds?: NodeId[];
    };

declare const sealedGraph: unique symbol;

/** A graph whose nodes carry their secrets sealed under their job ids (`sealGraph` in node-jobs.ts): the only graph a scheduler stores. */
export type SealedJobGraph = JobGraph & { readonly [sealedGraph]: true };

/** Optional keyset cursor and tag filters pushed down into per-user graph listing queries. */
export interface GraphListOptions {
  /** Keyset boundary in `(createdAt DESC, id DESC)` order. */
  before?: { createdAt: number; id: string };
  /** Exact tag filter evaluated before loading full node states. */
  tag?: string;
}

export interface GraphWaitSnapshot {
  status: GraphStatus;
  ownerUserId?: string;
}

export interface IGraphScheduler {
  initGraph(graphId: string, graph: SealedJobGraph, meta?: GraphMetadata): Promise<GraphExecutionState>;
  /**
   * Marks the node active as a worker takes its job, and answers whether the worker may run it: the graph is still running and
   * the node has not ended. False for a node job that outlived its graph or its node (a cancel that could not reach the queue, a
   * job redelivered after the node completed), which the worker then leaves alone.
   */
  onNodeStarted(graphId: string, nodeId: NodeId): Promise<boolean>;
  /**
   * Queues the ready nodes of graph `graphId` that no job was stored for yet: the ones a completion recorded but could not queue
   * (its first try threw after the store took the completion), and the ones a failed start left behind. The queue keeps one job per
   * node id, so a repeat adds none. Rejects when a job cannot be stored.
   */
  queueReadyNodes(graphId: string): Promise<unknown>;
  onNodeCompleted(
    graphId: string,
    nodeId: NodeId,
    outputs: string[],
    actualUnits?: number,
    metadata?: NodeCompletionMetadata
  ): Promise<NodeCompletionResult>;
  /** `errorCode` is the refusal code of the failure, when it names one; the node and its job report it. */
  onNodeFailed(graphId: string, nodeId: NodeId, error: string, errorCode?: string): Promise<NodeFailureResult>;
  getGraphState(graphId: string): Promise<GraphExecutionState | undefined>;
  /**
   * Lightweight status-only read for wait polling: uses one `HMGET status owner` in Redis instead of
   * fetching full `HGETALL :graph` and `HGETALL :nodes` payloads.
   */
  getGraphWaitSnapshot?(graphId: string): Promise<GraphWaitSnapshot | undefined>;
  /**
   * Finishes the start of a graph whose `initGraph` threw after it stored the graph: queues the ready nodes the start left
   * unqueued (the outbox, drained until it is empty) and answers the graph as started. A graph whose nodes still cannot be
   * queued is cancelled, which gives its reservation back, and answered as not started; a graph that was not stored is
   * unknown, as its write may still land.
   */
  recoverStart(graphId: string): Promise<Recovery<GraphExecutionState>>;
  cancelGraph(graphId: string, reason?: string): Promise<boolean>;
  /** The output keys of the nodes `nodeIds`, each key once. */
  getNodeOutputs(graphId: string, nodeIds: NodeId | NodeId[]): Promise<string[]>;
  /** The ids of the graphs `userId` owns. Pass `{ preferIndex: true }` to read `user_graphs:{userId}` without a keyspace scan. */
  graphsOfUser(userId: string, options?: { preferIndex?: boolean }): Promise<string[]>;
  /**
   * The newest `limit` graphs `userId` owns whose status is one of `statuses` (any when omitted), newest first, for a list the
   * client asks for. The Redis scheduler reads the per-user index once (at most `MAX_INDEXED_GRAPHS_PER_USER` graphs, the ones
   * created within the retention of graph state) and then a graph at a time until the page is full, never scanning the keys.
   */
  listGraphsOfUser(
    userId: string,
    limit: number,
    statuses?: readonly GraphStatus[],
    options?: GraphListOptions
  ): Promise<GraphExecutionState[]>;
  /**
   * Lightweight listing variant for `listVisibleWork`: reads windowed index chunks and scalar summary fields via `HMGET`,
   * avoiding transfer/decryption of `webhookSecret`, `tasks`, and full `graph` JSON unless `namedTasks` is set.
   */
  listGraphSummariesOfUser?(
    userId: string,
    limit: number,
    statuses?: readonly GraphStatus[],
    options?: GraphListOptions
  ): Promise<GraphExecutionState[]>;
  /** Removes every stored record of `graphId`. */
  deleteGraph(graphId: string): Promise<boolean>;
  /** Subscribes to terminal status events for `graphId`; returns an idempotent unsubscribe function. */
  subscribeToGraphEvents?(graphId: string, cb: (event: GraphTerminalEvent) => void): () => void;
  /** Cancels one open (`pending|waiting|active`) node of a running graph and skips its data `input` descendants. */
  cancelGraphNode?(graphId: string, nodeId: NodeId, reason?: string): Promise<CancelNodeResult>;
  /** Retries one `failed|cancelled` node of a running graph, restoring `skipped` descendants and re-enqueueing it. */
  retryGraphNode?(graphId: string, nodeId: NodeId): Promise<RetryNodeResult>;
}
