import Redis, { ReplyError } from 'ioredis';
import { isClusterRedis, scanClusterSafe } from '../../redis/cluster-ops';
import type { GraphNode, NodeId } from './types';
import { getNodeAllDependencies, getNodeInputs } from './validate-graph';
import {
  MAX_INDEXED_GRAPHS_PER_USER,
  normalizeNodeCompletionEngine,
  type CancelNodeResult,
  type GraphExecutionState,
  type GraphListOptions,
  type GraphMetadata,
  type GraphStatus,
  type GraphTerminalEvent,
  type GraphWaitSnapshot,
  type IGraphScheduler,
  type NodeCompletionMetadata,
  type NodeCompletionResult,
  type NodeExecutionStatus,
  type NodeFailureResult,
  type RetryNodeResult,
  type SealedJobGraph,
} from './scheduler-types';
import {
  INIT_GRAPH_LUA_SCRIPT,
  NODE_STARTED_LUA_SCRIPT,
  NODE_COMPLETED_LUA_SCRIPT,
  NODE_FAILED_LUA_SCRIPT,
  CANCEL_GRAPH_LUA_SCRIPT,
  CANCEL_NODE_LUA_SCRIPT,
  RETRY_NODE_LUA_SCRIPT,
  FORGET_ENDED_GRAPH_LUA_SCRIPT,
  INDEX_USER_GRAPH_LUA_SCRIPT,
  PATCH_GRAPH_WEBHOOK_OUTBOX_LUA_SCRIPT,
} from './lua-scripts';
import { endedJobRetentionMs } from '../enqueue';
import { JOB_DEADLINE_CEILING_MS } from '../../config/schema';
import { isAnonymousUserId } from '../../auth/anonymous-identity';
import {
  assertSealedFor,
  cancelGraphNodeJob,
  cancelGraphNodeJobOrLog,
  enqueueGraphNodeJob,
  graphNodeJobId,
  graphNodeJobMetadata,
  queueReadyNodesOrCancel,
  removeGraphNodeJob,
  type StartingGraphScheduler,
} from './node-jobs';
import { subscribeSharedGraphEvents, type GraphEventListener } from '../shared-redis-hub';
import { graphInputKeys } from './input-cleanup';
import { maskTaskRecords } from './sealed-nodes';
import { maskServerText } from '../../security/server-paths';
import { redactForOutput } from '../../security/redact';
import { publicConversionWarnings } from '../../api/conversion-warnings';
import { sealWebhookSecret } from '../../security/sealed-webhook-secret';
import { DEFAULT_QUEUE_KEY_PREFIX } from '../bullmq-engine';
import { evalQueueLua, isNoScriptError } from '../eval-lua';
import { GraphStateCorruptError, QueueUnavailableError } from '../../types';
import { finishGraph, type EndedGraph, type GraphEnd, type ReservationEnd } from './graph-end';
import {
  SUMMARY_META_FIELDS,
  parseGraphMeta,
  parseGraphStatus,
  parseGraphSummaryMeta,
  parseNodeStates,
  parseStoredCount,
  parseStoredList,
} from './redis-state-parsers';
import { leaseToHandedOffWork, RECOVERY_UNKNOWN, type Recovery } from '../../api-keys/hand-off';
import {
  buildJobCreatedWebhookRecord,
  drainRedisWebhookOutbox,
  graphWebhookOutboxKey,
  WEBHOOK_OUTBOX_TTL_MS,
  webhookOutboxClaimKey,
  webhookOutboxPendingKey,
} from '../../api-keys/webhook-outbox';
import { SOURCE_OPERATIONS } from '../../jobs/graph-operations';
import { graphWebhookPayload } from './graph-webhook';

type GraphNodeEnqueuer = (...args: Parameters<typeof enqueueGraphNodeJob>) => Promise<unknown>;

export interface RedisGraphSchedulerOptions {
  redisClient: Redis;
  /** Defaults to the queue engine prefix so graph and queue keys share one namespace. */
  keyPrefix?: string;
  /** Moves a ready node onto a queue. Defaults to the node's resource-class queue. */
  enqueueNode?: GraphNodeEnqueuer;
  /** Cancels a node's queue job. Defaults to the node's resource-class queue. */
  cancelNode?: typeof cancelGraphNodeJob;
  /** Removes a stored terminal queue job before retrying a node. */
  removeNode?: typeof removeGraphNodeJob;
  /** Reuses the process-wide `SharedQueueRedisHub` Pub/Sub socket for `${keyPrefix}graph:events` when true. */
  useSharedPubSub?: boolean;
}

/** The Redis commands this scheduler sends. */
const SCHEDULER_REDIS_COMMANDS: ReadonlySet<PropertyKey> = new Set([
  'eval',
  'evalsha',
  'script',
  'hgetall',
  'hmget',
  'lrange',
  'lrem',
  'del',
  'hget',
  'scan',
  'zrevrange',
  'zrevrangebyscore',
  'zrem',
]);
const SCHEDULER_QUEUE_NAME = 'graph-scheduler';
const GRAPH_STATUS_COUNT = 4;

/**
 * Fails closed when Redis does not answer: a rejected command becomes `QueueUnavailableError` (503
 * at the API). A reply error is Redis answering (a script refusing a duplicate graph, for example)
 * and propagates unchanged.
 */
function failClosedRedis(client: Redis): Redis {
  return new Proxy(client, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function' || !SCHEDULER_REDIS_COMMANDS.has(prop)) {
        return value;
      }
      return (...args: unknown[]) =>
        Promise.resolve(value.apply(target, args)).catch((err: unknown) => {
          if (err instanceof ReplyError || isNoScriptError(err)) {
            throw err;
          }
          throw new QueueUnavailableError(SCHEDULER_QUEUE_NAME, err instanceof Error ? err.message : String(err));
        });
    },
  });
}

function resolveInitialReadyNodes(
  graphId: string,
  rawReady: unknown,
  nodes: ReadonlyArray<{ id: NodeId; inDegree: number }>
): string[] {
  if (rawReady === '{}') return [];
  if (typeof rawReady === 'string' && rawReady.length > 0) {
    return parseStoredList<string>(graphId, 'the initial ready node list', rawReady);
  }
  return nodes.filter((node) => node.inDegree === 0).map((node) => node.id);
}

function buildInitialGraphExecutionState(
  graphId: string,
  fields: Record<string, string>,
  nodes: ReadonlyArray<{ id: NodeId; op: GraphNode['op']; inDegree: number; ignoreError?: boolean }>
): { initialMeta: ReturnType<typeof parseGraphMeta>; initialState: GraphExecutionState } {
  const initialMeta = parseGraphMeta(graphId, {
    ...fields,
    graphId,
    status: 'running',
    completedNodes: '0',
    failedNodes: '0',
    remainingNodes: String(nodes.length),
  });
  const initialNodes: GraphExecutionState['nodes'] = {};
  for (const node of nodes) {
    initialNodes[node.id] = {
      id: node.id,
      op: node.op,
      status: node.inDegree === 0 ? 'waiting' : 'pending',
      outputs: [],
      ...(node.ignoreError === true ? { ignoreError: true } : {}),
    };
  }
  return { initialMeta, initialState: { ...initialMeta, nodes: initialNodes } };
}

export class RedisGraphScheduler implements IGraphScheduler, StartingGraphScheduler {
  private readonly rawRedisClient: Redis;
  private readonly redisClient: Redis;
  private readonly keyPrefix: string;
  private readonly graphEventsChannel: string;
  private readonly useSharedPubSub: boolean;
  private readonly enqueueNode: GraphNodeEnqueuer;
  readonly cancelNode: typeof cancelGraphNodeJob;
  private readonly removeNode: typeof removeGraphNodeJob;
  private localSubClient: Redis | null = null;
  private readonly localGraphListeners = new Map<string, Set<GraphEventListener>>();

  constructor(options: RedisGraphSchedulerOptions) {
    this.rawRedisClient = options.redisClient;
    this.redisClient = failClosedRedis(options.redisClient);
    this.keyPrefix = options.keyPrefix ?? DEFAULT_QUEUE_KEY_PREFIX;
    this.graphEventsChannel = `${this.keyPrefix}graph:events`;
    this.useSharedPubSub = Boolean(options.useSharedPubSub);
    this.enqueueNode = options.enqueueNode ?? enqueueGraphNodeJob;
    this.cancelNode = options.cancelNode ?? cancelGraphNodeJob;
    this.removeNode = options.removeNode ?? removeGraphNodeJob;
  }

  /** Keys of one graph; all carry the `{gid}` hash tag so a script stays in one cluster slot. */
  graphKeys(gid: string) {
    const base = `${this.keyPrefix}graph:{${gid}}`;
    return {
      graph: base,
      deps: `${base}:deps`,
      children: `${base}:children`,
      nodes: `${base}:nodes`,
      outputs: `${base}:outputs`,
      outbox: `${base}:outbox`,
      open: `${base}:open`,
      webhookOutbox: graphWebhookOutboxKey(base),
    };
  }

  /** The sorted set of the graphs of `userId`, scored by creation time; the `{userId}` tag puts it in one slot, and `erase-account` finds it with the rest of the account's keys. */
  userGraphsKey(userId: string): string {
    return `${this.keyPrefix}user_graphs:{${userId}}`;
  }

  /**
   * Adds the graph to the index of its owner, after its state is stored, so an indexed graph always has a state. The index holds
   * a graph as long as its state can live (its deadline, then the retention of an ended job) and at most
   * MAX_INDEXED_GRAPHS_PER_USER graphs. A graph without an account owner is not indexed: no list names it.
   */
  private async indexGraph(graphId: string, ownerUserId: string | undefined, createdAt: number): Promise<void> {
    if (!ownerUserId || isAnonymousUserId(ownerUserId)) return;
    await evalQueueLua(
      this.redisClient,
      INDEX_USER_GRAPH_LUA_SCRIPT,
      1,
      this.userGraphsKey(ownerUserId),
      graphId,
      String(createdAt),
      String(Date.now()),
      String(endedJobRetentionMs() + JOB_DEADLINE_CEILING_MS),
      String(MAX_INDEXED_GRAPHS_PER_USER)
    );
  }

  async initGraph(graphId: string, graph: SealedJobGraph, meta: GraphMetadata = {}): Promise<GraphExecutionState> {
    assertSealedFor(graphId, graph);
    const k = this.graphKeys(graphId);
    const entries = Object.entries(graph.nodes);
    const children = new Map<NodeId, NodeId[]>(entries.map(([id]) => [id, []]));
    for (const [id, node] of entries) {
      for (const dep of getNodeAllDependencies(node)) children.get(dep)?.push(id);
    }
    const nodes = entries.map(([id, node]) => ({
      id,
      op: node.op,
      inDegree: getNodeAllDependencies(node).length,
      children: children.get(id) ?? [],
      ...(node.ignoreError === true ? { ignoreError: true } : {}),
    }));
    const createdAt = meta.createdAt ?? Date.now();
    const fields: Record<string, string> = {
      policy: graph.failurePolicy || 'fail_fast',
      owner: meta.ownerUserId || '',
      reservationId: meta.reservationId || '',
      webhookUrl: meta.webhookUrl || '',
      webhookSecret: sealWebhookSecret(meta.webhookSecret, graphId) || '',
      webhookKeyId: meta.webhookKeyId || '',
      originalFilename: meta.originalFilename || '',
      sourceStorageKey: meta.sourceStorageKey || '',
      sourceFormat: meta.sourceFormat || '',
      targetFormat: meta.targetFormat || '',
      tasks: meta.tasks ? JSON.stringify(maskTaskRecords(meta.tasks)) : '',
      namedTasks: meta.namedTasks ? '1' : '',
      tag: meta.tag || '',
      requestId: meta.requestId || '',
      apiKeyId: meta.apiKeyId || '',
      sandbox: meta.sandbox ? '1' : '',
      transientSyncWait: meta.transientSyncWait ? '1' : '',
      inputKeys: JSON.stringify(graphInputKeys(graph.nodes)),
      createdAt: String(createdAt),
      totalNodes: String(entries.length),
      graph: JSON.stringify(graph),
    };

    const createdRecord = meta.webhookUrl
      ? buildJobCreatedWebhookRecord({
          jobId: graphId,
          graphId,
          status: 'running',
          sourceFormat: meta.sourceFormat,
          targetFormat: meta.targetFormat,
          originalFilename: meta.originalFilename,
          createdAt,
          tag: meta.tag,
          webhookUrl: meta.webhookUrl,
          webhookSecret: meta.webhookSecret,
          ownerUserId: meta.ownerUserId,
          ownerKeyId: meta.webhookKeyId,
        })
      : null;

    const rawReady = await evalQueueLua(
      this.redisClient,
      INIT_GRAPH_LUA_SCRIPT,
      6,
      k.graph,
      k.deps,
      k.children,
      k.nodes,
      k.outputs,
      k.outbox,
      graphId,
      JSON.stringify(fields),
      JSON.stringify(nodes),
      String(createdAt),
      String(endedJobRetentionMs() + JOB_DEADLINE_CEILING_MS),
      createdRecord ? JSON.stringify(createdRecord) : ''
    );
    if (!meta.transientSyncWait) {
      await this.indexGraph(graphId, meta.ownerUserId, createdAt);
    }

    const { initialMeta, initialState } = buildInitialGraphExecutionState(graphId, fields, nodes);
    const readyFromLua = resolveInitialReadyNodes(graphId, rawReady, nodes);

    await this.drainOutbox(graphId, { ready: readyFromLua, record: initialMeta });

    // Renewed after the last step, so a start that throws leaves the reservation on the provisional lease.
    if (meta.reservationId) await leaseToHandedOffWork(meta.reservationId);
    if (createdRecord) await drainRedisWebhookOutbox(this.redisClient, graphWebhookOutboxKey(k.graph));
    await fanOutGraphCreatedSubscriptions(meta, graphId, createdAt);
    return initialState;
  }

  /** Queues the ready nodes of graph `graphId` by draining its outbox. */
  async queueReadyNodes(graphId: string): Promise<number> {
    return this.drainOutbox(graphId);
  }

  /**
   * Moves ready nodes from the graph outbox onto their queues. An entry leaves the outbox only
   * after its enqueue succeeded; enqueue is idempotent by job ID, so a replay after a crash is safe.
   */
  async drainOutbox(
    graphId: string,
    prefetched?: { ready: readonly string[]; record: ReturnType<typeof parseGraphMeta> }
  ): Promise<number> {
    const k = this.graphKeys(graphId);
    const ready = prefetched ? [...prefetched.ready] : await this.redisClient.lrange(k.outbox, 0, -1);
    if (ready.length === 0) {
      return 0;
    }
    // A damaged record fails the graph here; a ready node is never skipped or dropped from the outbox.
    const record = prefetched?.record ?? parseGraphMeta(graphId, await this.redisClient.hgetall(k.graph));
    const graph = record.graph;
    const graphMeta = graphNodeJobMetadata(record);

    const readyNodes = ready.map((nodeId) => {
      const node = Object.hasOwn(graph.nodes, nodeId) ? graph.nodes[nodeId] : undefined;
      if (!node) {
        throw new GraphStateCorruptError(`Graph ${graphId} has a corrupt scheduler record: the outbox names node "${nodeId}", which the graph does not define.`);
      }
      return { nodeId, node, inputs: getNodeInputs(node) };
    });

    const allInputIds = Array.from(new Set(readyNodes.flatMap((entry) => entry.inputs)));
    const outputsByNode = new Map<NodeId, string[]>();
    if (allInputIds.length > 0) {
      const values = await this.redisClient.hmget(k.outputs, ...allInputIds);
      allInputIds.forEach((inputId, index) => {
        const raw = values[index];
        outputsByNode.set(inputId, raw ? parseStoredList<string>(graphId, 'a node output list', raw) : []);
      });
    }

    const removeFromOutbox = async (nodeIds: readonly string[]): Promise<void> => {
      if (nodeIds.length === 0) return;
      if (nodeIds.length === 1 || typeof this.redisClient.pipeline !== 'function') {
        for (const nodeId of nodeIds) {
          await this.redisClient.lrem(k.outbox, 1, nodeId);
        }
        return;
      }
      const pipeline = this.redisClient.pipeline();
      for (const nodeId of nodeIds) pipeline.lrem(k.outbox, 1, nodeId);
      await this.execFailClosed(pipeline, nodeIds.length);
    };

    const enqueued: string[] = [];
    try {
      const enqueueConcurrency = 16;
      for (let i = 0; i < readyNodes.length; i += enqueueConcurrency) {
        const batch = readyNodes.slice(i, i + enqueueConcurrency);
        const results = await Promise.allSettled(
          batch.map(async ({ nodeId, node, inputs }) => {
            const inputArtifacts =
              inputs.length === 0
                ? []
                : Array.from(new Set(inputs.flatMap((inputId) => outputsByNode.get(inputId) ?? [])));
            if (record.sandbox) {
              const derivedArtifacts = Array.from(
                new Set(
                  inputs.flatMap((inputId) => {
                    const upstream = Object.hasOwn(graph.nodes, inputId) ? graph.nodes[inputId] : undefined;
                    return upstream && !SOURCE_OPERATIONS.has(upstream.op) ? (outputsByNode.get(inputId) ?? []) : [];
                  })
                )
              );
              await this.enqueueNode(graphId, nodeId, node, graphMeta, inputArtifacts, {
                sandboxDerivedArtifacts: derivedArtifacts,
              });
            } else {
              await this.enqueueNode(graphId, nodeId, node, graphMeta, inputArtifacts);
            }
            return nodeId;
          })
        );
        let firstError: unknown;
        let hasError = false;
        for (const r of results) {
          if (r.status === 'fulfilled') {
            enqueued.push(r.value);
          } else if (!hasError) {
            hasError = true;
            firstError = r.reason;
          }
        }
        if (hasError) throw firstError;
      }
    } catch (err) {
      await removeFromOutbox(enqueued).catch(() => undefined);
      throw err;
    }
    await removeFromOutbox(enqueued);
    return ready.length;
  }

  async onNodeStarted(graphId: string, nodeId: NodeId): Promise<boolean> {
    const k = this.graphKeys(graphId);
    return Number(await evalQueueLua(this.redisClient, NODE_STARTED_LUA_SCRIPT, 2, k.graph, k.nodes, nodeId, String(Date.now()))) === 1;
  }

  async onNodeCompleted(
    graphId: string,
    nodeId: NodeId,
    outputs: string[],
    actualUnits: number = 1,
    metadata?: NodeCompletionMetadata
  ): Promise<NodeCompletionResult> {
    const k = this.graphKeys(graphId);
    const normalizedEngine = normalizeNodeCompletionEngine(metadata);
    const engine = normalizedEngine?.engine ?? '';
    const engineVersion = normalizedEngine?.engineVersion ?? '';
    const warnings = publicConversionWarnings(metadata?.warnings);
    const raw = (await evalQueueLua(
      this.redisClient,
      NODE_COMPLETED_LUA_SCRIPT,
      6,
      k.graph,
      k.deps,
      k.children,
      k.nodes,
      k.outputs,
      k.outbox,
      nodeId,
      JSON.stringify(outputs),
      String(Date.now()),
      String(actualUnits),
      engine,
      engineVersion,
      warnings.length > 0 ? JSON.stringify(warnings) : ''
    )) as [number, string, string, string, string?, string?];

    const graphCompleted = Number(raw[0]) === 1 && raw[1] === 'completed';
    const proceed = async (): Promise<NodeCompletionResult> => {
      const graphStatus = parseGraphStatus(graphId, raw[1]);
      const readyNodeIds = parseStoredList<NodeId>(graphId, 'the ready node list', raw[2]);
      await this.drainOutbox(graphId);
      return { graphCompleted, graphStatus, readyNodeIds };
    };
    // Only the call whose script recorded the completion ends the graph. A failure while it proceeds is then logged, as the
    // node is done, and the answer is what the script recorded: a completed graph readies no node. Any other completion
    // fails with it, so the node job is tried again and the outbox drained then.
    if (!graphCompleted) return proceed();
    this.publishGraphEvent(graphId, 'completed');
    const end: GraphEnd = { outcome: { status: 'completed' }, reservation: reservationEnd(graphId, raw[3]) };
    return (await finishGraph(this.endedGraph(graphId, raw[4], raw[5]), end, proceed)) ?? { graphCompleted, graphStatus: 'completed', readyNodeIds: [] };
  }

  /** The graph `graphId` whose end a script recorded, with the reservation id and the input keys the script returned. */
  private endedGraph(graphId: string, reservationId: string | undefined, inputKeys: string | undefined): EndedGraph {
    return {
      graphId,
      reservationId: reservationId || undefined,
      inputKeys: endedInputKeys(graphId, inputKeys),
      readState: () => this.getGraphState(graphId),
      forget: () => this.forgetEndedGraph(graphId),
      recordWebhook: (state, outcome) => this.recordGraphEndWebhook(state, outcome),
    };
  }

  /**
   * Enriches the Lua-recorded graph end webhook marker in place (preserving its deliveryId) and drains it.
   * If the periodic relay already drained and removed the marker, this is a no-op so the event is never sent twice.
   */
  private async recordGraphEndWebhook(
    state: GraphExecutionState,
    outcome: { status: 'completed' } | { status: 'failed'; error: string } | { status: 'cancelled' }
  ): Promise<void> {
    if (outcome.status === 'cancelled') return;
    const event = outcome.status === 'completed' ? 'graph.completed' : 'graph.failed';
    const payload = graphWebhookPayload(state, outcome);
    if (payload && state.ownerUserId) {
      const { fanOutWebhookEventToSubscriptions } = await import('../../webhooks/dispatch');
      await fanOutWebhookEventToSubscriptions({
        ownerUserId: state.ownerUserId,
        event,
        data: payload,
        sourceId: state.graphId,
      });
    }
    if (!state.webhookUrl || !state.webhookSecret) return;
    const recordId = `outbox:graph:${state.graphId}:${event}`;
    const outboxKey = this.graphKeys(state.graphId).webhookOutbox;
    const raw = await this.redisClient.hget(outboxKey, recordId);
    if (!raw) return;
    if (payload) {
      let existing: Record<string, unknown> | null = null;
      try {
        existing = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        existing = null;
      }
      if (existing && existing.payload === undefined) {
        const patched = JSON.stringify({
          ...existing,
          payload: redactForOutput(payload),
        });
        const stillPresent = Number(
          await evalQueueLua(
            this.redisClient,
            PATCH_GRAPH_WEBHOOK_OUTBOX_LUA_SCRIPT,
            1,
            outboxKey,
            recordId,
            raw,
            patched,
            String(WEBHOOK_OUTBOX_TTL_MS)
          )
        );
        if (stillPresent !== 1) return;
      }
    }
    await drainRedisWebhookOutbox(this.redisClient, outboxKey);
  }

  /** Empties the webhook secret of the ended graph `graphId` and sets every key of it to expire `endedJobRetentionMs` from now. */
  async forgetEndedGraph(graphId: string): Promise<void> {
    const k = this.graphKeys(graphId);
    await evalQueueLua(
      this.redisClient,
      FORGET_ENDED_GRAPH_LUA_SCRIPT,
      7,
      k.graph,
      k.deps,
      k.children,
      k.nodes,
      k.outputs,
      k.outbox,
      k.webhookOutbox,
      String(endedJobRetentionMs())
    );
  }

  async onNodeFailed(graphId: string, nodeId: NodeId, reportedError: string, errorCode = ''): Promise<NodeFailureResult> {
    // The reason is stored, returned by the job API and sent in webhooks: credentials and server paths are masked here, on write.
    const error = maskServerText(reportedError);
    const k = this.graphKeys(graphId);
    const raw = (await evalQueueLua(
      this.redisClient,
      NODE_FAILED_LUA_SCRIPT,
      5,
      k.graph,
      k.children,
      k.nodes,
      k.outbox,
      k.deps,
      nodeId,
      error,
      String(Date.now()),
      errorCode
    )) as [number, string, string, string, string?, string?, string?, string?, string?];

    const graphStatus = parseGraphStatus(graphId, raw[1]);
    const cancelledNodeIds = parseStoredList<NodeId>(graphId, 'the cancelled node list', raw[2]);
    const skippedNodeIds = parseStoredList<NodeId>(graphId, 'the skipped node list', raw[3]);
    const readyNodeIds =
      typeof raw[8] === 'string' && raw[8].length > 0
        ? parseStoredList<NodeId>(graphId, 'the ready node list', raw[8])
        : [];
    const stoppedNodeIds = [...cancelledNodeIds, ...skippedNodeIds];
    /** Cancels the node jobs the script cancelled or skipped, with their nodes read from `state`, and answers what it did. */
    const stopNodes = async (state: GraphExecutionState | undefined): Promise<Omit<NodeFailureResult, 'graphFailed'>> => {
      const reason = `Graph failed due to node ${nodeId}`;
      const cancelledSet = new Set(cancelledNodeIds);
      const cancelledJobIds: string[] = [];
      const concurrency = 16;
      for (let i = 0; i < stoppedNodeIds.length; i += concurrency) {
        const batch = stoppedNodeIds.slice(i, i + concurrency);
        const outcomes = await Promise.all(
          batch.map((nid) => cancelGraphNodeJobOrLog(graphId, nid, state?.graph.nodes[nid], reason, this.cancelNode))
        );
        outcomes.forEach((cancelled, idx) => {
          const nid = batch[idx];
          if (cancelled && cancelledSet.has(nid)) cancelledJobIds.push(graphNodeJobId(graphId, nid));
        });
      }
      if (readyNodeIds.length > 0 && graphStatus === 'running') {
        await this.drainOutbox(graphId);
      }
      return { graphStatus, cancelledJobIds, skippedNodeIds, ...(readyNodeIds.length > 0 ? { readyNodeIds } : {}) };
    };
    const end = recordedFailureEnd(graphId, raw, error);
    if (!end) return { graphFailed: false, ...(await stopNodes(stoppedNodeIds.length > 0 ? await this.getGraphState(graphId) : undefined)) };
    this.publishGraphEvent(graphId, end.outcome.status);
    // A graph whose end this call recorded has no stopped nodes to report when stopping them failed (`finishGraph` logs it).
    const stopped = await finishGraph(this.endedGraph(graphId, raw[5], raw[6]), end, stopNodes);
    return { graphFailed: end.outcome.status === 'failed', ...(stopped ?? { graphStatus: end.outcome.status, cancelledJobIds: [], skippedNodeIds: [] }) };
  }

  async getGraphState(graphId: string): Promise<GraphExecutionState | undefined> {
    const k = this.graphKeys(graphId);
    let rawGraph: Record<string, string> | null;
    let rawNodes: Record<string, string> | null;
    if (!isClusterRedis(this.redisClient) && typeof this.redisClient.pipeline === 'function') {
      const pipe = this.redisClient.pipeline();
      pipe.hgetall(k.graph);
      pipe.hgetall(k.nodes);
      const [graphReply, nodesReply] = (await this.execFailClosed(pipe, 2)) as [
        Record<string, string> | null,
        Record<string, string> | null,
      ];
      rawGraph = graphReply;
      rawNodes = nodesReply;
    } else {
      [rawGraph, rawNodes] = await Promise.all([
        this.redisClient.hgetall(k.graph),
        this.redisClient.hgetall(k.nodes),
      ]);
    }
    if (!rawGraph || Object.keys(rawGraph).length === 0) {
      return undefined;
    }

    const meta = parseGraphMeta(graphId, rawGraph);
    const nodes = parseNodeStates(graphId, rawNodes ?? {}, meta.totalNodes);
    return { ...meta, nodes };
  }

  async getGraphWaitSnapshot(graphId: string): Promise<GraphWaitSnapshot | undefined> {
    const k = this.graphKeys(graphId);
    if (typeof (this.redisClient as { hmget?: unknown }).hmget === 'function') {
      const [rawStatus, rawOwner] = await this.redisClient.hmget(k.graph, 'status', 'owner');
      if (rawStatus === null || rawStatus === undefined) {
        return undefined;
      }
      return {
        status: parseGraphStatus(graphId, rawStatus),
        ownerUserId: rawOwner || undefined,
      };
    }
    const state = await this.getGraphState(graphId);
    if (!state) return undefined;
    return { status: state.status, ownerUserId: state.ownerUserId };
  }

  async recoverStart(graphId: string): Promise<Recovery<GraphExecutionState>> {
    const state = await this.getGraphState(graphId);
    if (!state) return RECOVERY_UNKNOWN;
    // A start that threw after it stored the graph may not have indexed it.
    if (!state.transientSyncWait) {
      await this.indexGraph(graphId, state.ownerUserId, state.createdAt);
    }
    return queueReadyNodesOrCancel(state, this);
  }

  async cancelGraph(graphId: string, reason: string = 'Cancelled by user'): Promise<boolean> {
    const k = this.graphKeys(graphId);
    const raw = (await evalQueueLua(
      this.redisClient,
      CANCEL_GRAPH_LUA_SCRIPT,
      3,
      k.graph,
      k.nodes,
      k.outbox,
      reason,
      String(Date.now())
    )) as [number, string, string, string?, string?, string?, string?];

    if (Number(raw[0]) !== 1) {
      return false;
    }
    this.publishGraphEvent(graphId, 'cancelled');
    const reservation = raw[6] === '1' ? reservationEnd(graphId, raw[5]) : { kind: 'rollback' as const };
    await finishGraph(this.endedGraph(graphId, raw[3], raw[4]), { outcome: { status: 'cancelled' }, reservation }, async (state) => {
      const ids = parseStoredList<NodeId>(graphId, 'the cancelled node list', raw[2]);
      const concurrency = 16;
      for (let i = 0; i < ids.length; i += concurrency) {
        await Promise.all(
          ids
            .slice(i, i + concurrency)
            .map((nid) => cancelGraphNodeJobOrLog(graphId, nid, state?.graph.nodes[nid] as GraphNode | undefined, reason, this.cancelNode))
        );
      }
    });
    return true;
  }

  async getNodeOutputs(graphId: string, nodeIds: NodeId | NodeId[]): Promise<string[]> {
    const targetIds = Array.isArray(nodeIds) ? nodeIds : [nodeIds];
    if (targetIds.length === 0) return [];
    const values = await this.redisClient.hmget(this.graphKeys(graphId).outputs, ...targetIds);
    return [...new Set(values.flatMap((v) => (v ? parseStoredList<string>(graphId, 'a node output list', v) : [])))];
  }

  async graphsOfUser(userId: string, options?: { preferIndex?: boolean }): Promise<string[]> {
    const cluster = isClusterRedis(this.redisClient);
    if (options?.preferIndex) {
      const indexed = await this.redisClient.zrange(this.userGraphsKey(userId), '0', '-1');
      if (indexed.length === 0) return [];
      const graphKeys = indexed.map((id) => this.graphKeys(id).graph);
      let owners: Array<string | null>;
      if (cluster) {
        owners = await Promise.all(graphKeys.map((key) => this.redisClient.hget(key, 'owner')));
      } else {
        const pipeline = this.redisClient.pipeline();
        for (const key of graphKeys) pipeline.hget(key, 'owner');
        owners = (await this.execFailClosed(pipeline, graphKeys.length)) as Array<string | null>;
      }
      const owned: string[] = [];
      for (let i = 0; i < indexed.length; i++) {
        if (owners[i] === userId) owned.push(indexed[i]!);
      }
      return [...new Set(owned)].sort((a, b) => a.localeCompare(b));
    }
    const prefix = `${this.keyPrefix}graph:{`;
    const graphIds = new Set<string>();
    for await (const keys of scanClusterSafe(this.redisClient, `${prefix}*}`, 500)) {
      const validKeys = keys.filter((key) => key.endsWith('}'));
      if (validKeys.length === 0) continue;
      let owners: Array<string | null>;
      if (cluster) {
        owners = await Promise.all(validKeys.map((key) => this.redisClient.hget(key, 'owner')));
      } else {
        const pipeline = this.redisClient.pipeline();
        for (const key of validKeys) pipeline.hget(key, 'owner');
        owners = (await this.execFailClosed(pipeline, validKeys.length)) as Array<string | null>;
      }
      for (let i = 0; i < validKeys.length; i++) {
        if (owners[i] === userId) {
          graphIds.add(validKeys[i].slice(prefix.length, -1));
        }
      }
    }
    return [...graphIds].sort((a, b) => a.localeCompare(b));
  }

  async listGraphsOfUser(
    userId: string,
    limit: number,
    statuses?: readonly GraphStatus[],
    options?: GraphListOptions
  ): Promise<GraphExecutionState[]> {
    if (limit <= 0) return [];
    const index = this.userGraphsKey(userId);
    const before = options?.before;
    const tag = options?.tag;
    const filterByStatus = Boolean(statuses && new Set(statuses).size < GRAPH_STATUS_COUNT);
    const listed: GraphExecutionState[] = [];
    const vanished: string[] = [];
    let cursor = 0;
    let window = Math.min(MAX_INDEXED_GRAPHS_PER_USER, Math.max(limit, 50));

    // Read bounded index windows instead of up to MAX_INDEXED_GRAPHS_PER_USER upfront, and hydrate each
    // window in `limit`-sized pages so small unfiltered limits never HGETALL the entire window.
    while (cursor < MAX_INDEXED_GRAPHS_PER_USER && listed.length < limit) {
      const fetchCount = Math.min(window, MAX_INDEXED_GRAPHS_PER_USER - cursor);
      const ids = before
        ? await this.redisClient.zrevrangebyscore(index, before.createdAt, '-inf', 'LIMIT', cursor, fetchCount)
        : await this.redisClient.zrevrange(index, cursor, cursor + fetchCount - 1);
      if (ids.length === 0) break;

      for (let at = 0; at < ids.length && listed.length < limit; at += limit) {
        const page = ids.slice(at, at + limit);
        const wanted = filterByStatus && statuses ? await this.idsOfStatus(page, userId, statuses, vanished) : page;
        const states = await this.readIndexedGraphs(wanted);
        states.forEach((state, position) => {
          if (state === undefined) {
            vanished.push(wanted[position]);
            return;
          }
          if (!state || state.ownerUserId !== userId) return;
          if (statuses && !statuses.includes(state.status)) return;
          if (tag !== undefined && state.tag !== tag) return;
          if (before && (state.createdAt > before.createdAt || (state.createdAt === before.createdAt && state.graphId >= before.id))) {
            return;
          }
          listed.push(state);
        });
      }

      if (ids.length < fetchCount) break;
      cursor += ids.length;
      window = Math.min(MAX_INDEXED_GRAPHS_PER_USER - cursor, Math.min(200, window * 2));
    }
    // A graph whose state expired leaves the index; the index is also pruned whenever a graph is added.
    if (vanished.length > 0) await this.redisClient.zrem(index, ...vanished).catch(() => undefined);
    return listed.slice(0, limit);
  }

  private matchesGraphSummaryFilter(
    graphId: string,
    values: readonly (string | null)[],
    filter: {
      userId: string;
      statusSet: ReadonlySet<GraphStatus> | null;
      tag?: string;
      before?: { createdAt: number; id: string };
      tagIdx: number;
      createdAtIdx: number;
    }
  ): boolean {
    if (values[3] !== filter.userId) return false;
    if (filter.statusSet && !filter.statusSet.has(values[1] as GraphStatus)) return false;
    if (filter.tag !== undefined && values[filter.tagIdx] !== filter.tag) return false;
    if (filter.before) {
      const createdAt = Number(values[filter.createdAtIdx]);
      if (
        Number.isFinite(createdAt) &&
        (createdAt > filter.before.createdAt || (createdAt === filter.before.createdAt && graphId >= filter.before.id))
      ) {
        return false;
      }
    }
    return true;
  }

  async listGraphSummariesOfUser(
    userId: string,
    limit: number,
    statuses?: readonly GraphStatus[],
    options?: GraphListOptions
  ): Promise<GraphExecutionState[]> {
    if (limit <= 0) return [];
    const index = this.userGraphsKey(userId);
    const statusSet = statuses && new Set(statuses).size < GRAPH_STATUS_COUNT ? new Set(statuses) : null;
    const before = options?.before;
    const filter = {
      userId,
      statusSet,
      tag: options?.tag,
      before,
      tagIdx: SUMMARY_META_FIELDS.indexOf('tag'),
      createdAtIdx: SUMMARY_META_FIELDS.indexOf('createdAt'),
    };
    const namedTasksIdx = SUMMARY_META_FIELDS.indexOf('namedTasks');
    const listed: GraphExecutionState[] = [];
    const vanished: string[] = [];
    let cursor = 0;
    let window = Math.min(MAX_INDEXED_GRAPHS_PER_USER, Math.max(limit, 50));

    while (cursor < MAX_INDEXED_GRAPHS_PER_USER && listed.length < limit) {
      const fetchCount = Math.min(window, MAX_INDEXED_GRAPHS_PER_USER - cursor);
      const page = before
        ? await this.redisClient.zrevrangebyscore(index, before.createdAt, '-inf', 'LIMIT', cursor, fetchCount)
        : await this.redisClient.zrevrange(index, cursor, cursor + fetchCount - 1);
      if (page.length === 0) break;

      const metaReplies = await this.readGraphSummaryMetaBatch(page);

      const matched: { graphId: string; values: (string | null)[]; needsGraphDef: boolean }[] = [];
      let examined = 0;
      for (let i = 0; i < page.length; i++) {
        examined = i + 1;
        const graphId = page[i];
        const values = metaReplies[i] ?? [];
        if (values.every((v) => v === null)) {
          vanished.push(graphId);
          continue;
        }
        if (!this.matchesGraphSummaryFilter(graphId, values, filter)) continue;
        matched.push({ graphId, values, needsGraphDef: values[namedTasksIdx] === '1' });
        if (listed.length + matched.length >= limit) break;
      }

      if (matched.length > 0) {
        const details = await this.readGraphSummaryDetailsBatch(matched);
        for (let i = 0; i < matched.length; i++) {
          const item = matched[i];
          const { rawNodes, rawGraphDef } = details[i];
          try {
            const summaryMeta = parseGraphSummaryMeta(item.graphId, item.values, rawGraphDef);
            const nodes = parseNodeStates(item.graphId, rawNodes ?? {}, summaryMeta.totalNodes);
            listed.push({ ...summaryMeta, nodes });
          } catch (err) {
            if (!(err instanceof GraphStateCorruptError)) throw err;
            console.error(`[GraphScheduler] Graph ${item.graphId} is left out of a list because its record is damaged:`, err);
          }
        }
      }

      if (examined === page.length && page.length < fetchCount) break;
      cursor += examined;
      window = Math.min(MAX_INDEXED_GRAPHS_PER_USER, window * 4);
    }

    if (vanished.length > 0) await this.redisClient.zrem(index, ...vanished).catch(() => undefined);
    return listed.slice(0, limit);
  }

  /**
   * The replies of a pipeline, one per command. A failure of the connection, of one command (a Redis that drops while the pipeline
   * runs answers its commands with errors) or of the count of replies is the same QueueUnavailableError the single commands of this
   * scheduler raise; an error Redis itself answers (a ReplyError) is kept.
   */
  private async execFailClosed(pipeline: ReturnType<Redis['pipeline']>, expected: number): Promise<unknown[]> {
    const unavailable = (err: unknown) => new QueueUnavailableError(SCHEDULER_QUEUE_NAME, err instanceof Error ? err.message : String(err));
    let results: [Error | null, unknown][];
    try {
      results = (await pipeline.exec()) ?? [];
    } catch (err) {
      throw err instanceof ReplyError ? err : unavailable(err);
    }
    if (results.length !== expected) throw unavailable(new Error('The pipeline answered fewer replies than commands.'));
    for (const [error] of results) if (error) throw error instanceof ReplyError ? error : unavailable(error);
    return results.map(([, reply]) => reply);
  }

  private async runClusterSafe<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw err instanceof ReplyError
        ? err
        : new QueueUnavailableError(SCHEDULER_QUEUE_NAME, err instanceof Error ? err.message : String(err));
    }
  }

  private async readGraphSummaryMetaBatch(page: readonly string[]): Promise<(string | null)[][]> {
    if (isClusterRedis(this.redisClient)) {
      return this.runClusterSafe(() =>
        Promise.all(page.map((graphId) => this.redisClient.hmget(this.graphKeys(graphId).graph, ...SUMMARY_META_FIELDS)))
      );
    }
    const metaPipe = this.redisClient.pipeline();
    for (const graphId of page) metaPipe.hmget(this.graphKeys(graphId).graph, ...SUMMARY_META_FIELDS);
    return (await this.execFailClosed(metaPipe, page.length)) as (string | null)[][];
  }

  private async readGraphSummaryDetailsBatch(
    matched: ReadonlyArray<{ graphId: string; needsGraphDef: boolean }>
  ): Promise<Array<{ rawNodes: Record<string, string>; rawGraphDef: string | null }>> {
    if (isClusterRedis(this.redisClient)) {
      return this.runClusterSafe(() =>
        Promise.all(
          matched.map(async (item) => {
            const k = this.graphKeys(item.graphId);
            const [rawNodes, rawGraphDef] = await Promise.all([
              this.redisClient.hgetall(k.nodes),
              item.needsGraphDef ? this.redisClient.hget(k.graph, 'graph') : Promise.resolve(null),
            ]);
            return { rawNodes, rawGraphDef };
          })
        )
      );
    }
    const detailPipe = this.redisClient.pipeline();
    let expectedReplies = 0;
    for (const item of matched) {
      const k = this.graphKeys(item.graphId);
      detailPipe.hgetall(k.nodes);
      expectedReplies += 1;
      if (item.needsGraphDef) {
        detailPipe.hget(k.graph, 'graph');
        expectedReplies += 1;
      }
    }
    const detailReplies = await this.execFailClosed(detailPipe, expectedReplies);
    let replyIdx = 0;
    return matched.map((item) => ({
      rawNodes: detailReplies[replyIdx++] as Record<string, string>,
      rawGraphDef: item.needsGraphDef ? (detailReplies[replyIdx++] as string | null) : null,
    }));
  }

  /** The ids of `page` whose graph is of `userId` and has one of `statuses`: one pipelined read of two fields each, so the rest of a thinned page is never read whole. Gone graphs go to `vanished`. */
  private async idsOfStatus(page: readonly string[], userId: string, statuses: readonly GraphStatus[], vanished: string[]): Promise<string[]> {
    let replies: unknown[];
    if (isClusterRedis(this.redisClient)) {
      replies = await this.runClusterSafe(() =>
        Promise.all(page.map((graphId) => this.redisClient.hmget(this.graphKeys(graphId).graph, 'status', 'owner')))
      );
    } else {
      const pipeline = this.redisClient.pipeline();
      for (const graphId of page) pipeline.hmget(this.graphKeys(graphId).graph, 'status', 'owner');
      replies = await this.execFailClosed(pipeline, page.length);
    }
    return page.filter((graphId, position) => {
      const [status, owner] = replies[position] as (string | null)[];
      if (status === null && owner === null) {
        vanished.push(graphId);
        return false;
      }
      return owner === userId && statuses.includes(status as GraphStatus);
    });
  }

  /** The states of the graphs, all read in one round trip: undefined when one expired, null when its record is damaged (logged; the list goes on without it). */
  private async readIndexedGraphs(graphIds: readonly string[]): Promise<(GraphExecutionState | undefined | null)[]> {
    if (graphIds.length === 0) return [];
    let replies: unknown[];
    if (isClusterRedis(this.redisClient)) {
      const pairs = await this.runClusterSafe(() =>
        Promise.all(
          graphIds.map(async (graphId) => {
            const k = this.graphKeys(graphId);
            return Promise.all([this.redisClient.hgetall(k.graph), this.redisClient.hgetall(k.nodes)]);
          })
        )
      );
      replies = pairs.flat();
    } else {
      const pipeline = this.redisClient.pipeline();
      for (const graphId of graphIds) {
        const k = this.graphKeys(graphId);
        pipeline.hgetall(k.graph).hgetall(k.nodes);
      }
      replies = await this.execFailClosed(pipeline, graphIds.length * 2);
    }
    return graphIds.map((graphId, position) => {
      const rawGraph = replies[position * 2];
      const rawNodes = replies[position * 2 + 1];
      if (!rawGraph || Object.keys(rawGraph).length === 0) return undefined;
      try {
        const meta = parseGraphMeta(graphId, rawGraph as Record<string, string>);
        return { ...meta, nodes: parseNodeStates(graphId, rawNodes as Record<string, string>, meta.totalNodes) };
      } catch (err) {
        if (!(err instanceof GraphStateCorruptError)) throw err;
        console.error(`[GraphScheduler] Graph ${graphId} is left out of a list because its record is damaged:`, err);
        return null;
      }
    });
  }

  async deleteGraph(graphId: string): Promise<boolean> {
    const k = this.graphKeys(graphId);
    const owner = await this.redisClient.hget(k.graph, 'owner');
    const deleted =
      (await this.redisClient.del(
        k.graph,
        k.deps,
        k.children,
        k.nodes,
        k.outputs,
        k.outbox,
        k.open,
        k.webhookOutbox,
        webhookOutboxClaimKey(k.webhookOutbox)
      )) > 0;
    if (typeof this.redisClient.srem === 'function') {
      await this.redisClient.srem(webhookOutboxPendingKey(), k.webhookOutbox).catch(() => undefined);
    }
    if (owner && !isAnonymousUserId(owner)) {
      await this.redisClient.zrem(this.userGraphsKey(owner), graphId).catch(() => undefined);
    }
    return deleted;
  }

  subscribeToGraphEvents(graphId: string, cb: (event: GraphTerminalEvent) => void): () => void {
    if (this.useSharedPubSub) {
      return subscribeSharedGraphEvents(this.graphEventsChannel, graphId, cb);
    }
    return this.subscribeLocalGraphEvent(graphId, cb);
  }

  async cancelGraphNode(graphId: string, nodeId: NodeId, reason: string = 'Cancelled by user'): Promise<CancelNodeResult> {
    const k = this.graphKeys(graphId);
    const raw = (await evalQueueLua(
      this.redisClient,
      CANCEL_NODE_LUA_SCRIPT,
      6,
      k.graph,
      k.deps,
      k.children,
      k.nodes,
      k.outbox,
      k.open,
      nodeId,
      reason,
      String(Date.now())
    )) as [number, string, string, string, string?, string?, string?, string?];

    if (Number(raw[0]) !== 1) {
      return {
        applied: false,
        reason: raw[1] as Extract<CancelNodeResult, { applied: false }>['reason'],
        ...(raw[2] ? { graphStatus: parseGraphStatus(graphId, raw[2]) } : {}),
        ...(raw[3] ? { nodeStatus: raw[3] as NodeExecutionStatus } : {}),
      };
    }

    const graphStatus = parseGraphStatus(graphId, raw[1]);
    const skippedNodeIds = parseStoredList<NodeId>(graphId, 'the skipped node list', raw[2]);
    const readyNodeIds = parseStoredList<NodeId>(graphId, 'the ready node list', raw[3]);
    const graphFinished = graphStatus === 'completed' || graphStatus === 'cancelled';
    const cancelTargets = [nodeId, ...skippedNodeIds];

    const cancelNodeJobs = async (state: GraphExecutionState | undefined): Promise<void> => {
      const concurrency = 16;
      for (let i = 0; i < cancelTargets.length; i += concurrency) {
        const batch = cancelTargets.slice(i, i + concurrency);
        await Promise.all(
          batch.map((nid) =>
            cancelGraphNodeJobOrLog(
              graphId,
              nid,
              state?.graph.nodes[nid] as GraphNode | undefined,
              nid === nodeId ? reason : `Skipped because upstream node ${nodeId} was cancelled`,
              this.cancelNode
            )
          )
        );
      }
    };

    if (graphFinished) {
      this.publishGraphEvent(graphId, graphStatus);
      const reservation: ReservationEnd =
        graphStatus === 'completed'
          ? reservationEnd(graphId, raw[4])
          : { kind: 'rollback' };
      const outcome =
        graphStatus === 'completed'
          ? ({ status: 'completed' } as const)
          : ({ status: 'cancelled' } as const);
      await finishGraph(this.endedGraph(graphId, raw[5], raw[6]), { outcome, reservation }, cancelNodeJobs);
    } else {
      const state = await this.getGraphState(graphId);
      await cancelNodeJobs(state);
      if (readyNodeIds.length > 0) {
        await this.drainOutbox(graphId);
      }
    }

    return {
      applied: true,
      graphStatus,
      graphFinished,
      nodeStatus: 'cancelled',
      skippedNodeIds,
      readyNodeIds,
    };
  }

  async retryGraphNode(graphId: string, nodeId: NodeId): Promise<RetryNodeResult> {
    const k = this.graphKeys(graphId);
    const raw = (await evalQueueLua(
      this.redisClient,
      RETRY_NODE_LUA_SCRIPT,
      6,
      k.graph,
      k.deps,
      k.children,
      k.nodes,
      k.outbox,
      k.open,
      nodeId,
      String(Date.now())
    )) as [number, string, string, string?, string?];

    if (Number(raw[0]) !== 1) {
      const missingUpstreamIds =
        raw[1] === 'upstream_not_completed' && raw[4]
          ? parseStoredList<NodeId>(graphId, 'the missing upstream list', raw[4])
          : undefined;
      return {
        applied: false,
        reason: raw[1] as Extract<RetryNodeResult, { applied: false }>['reason'],
        ...(raw[2] ? { graphStatus: parseGraphStatus(graphId, raw[2]) } : {}),
        ...(raw[3] ? { nodeStatus: raw[3] as NodeExecutionStatus } : {}),
        ...(missingUpstreamIds ? { missingUpstreamIds } : {}),
      };
    }

    const restoredNodeIds = parseStoredList<NodeId>(graphId, 'the restored node list', raw[2]);
    const state = await this.getGraphState(graphId);
    const removeTargets = [nodeId, ...restoredNodeIds];
    await Promise.all(
      removeTargets.map((nid) =>
        this.removeNode(graphId, nid, state?.graph.nodes[nid] as GraphNode | undefined).catch(() => false)
      )
    );
    await this.drainOutbox(graphId);
    return {
      applied: true,
      graphStatus: 'running',
      nodeStatus: 'waiting',
      restoredNodeIds,
    };
  }

  /** Best-effort Pub/Sub terminal wakeup on `${keyPrefix}graph:events`; never throws. */
  private publishGraphEvent(graphId: string, status: GraphStatus): void {
    const raw = this.rawRedisClient as { publish?: (channel: string, message: string) => unknown };
    if (typeof raw.publish !== 'function') return;
    const payload = JSON.stringify({ graphId, status });
    try {
      void Promise.resolve(raw.publish(this.graphEventsChannel, payload)).catch(() => undefined);
    } catch {
      // Best-effort wakeup signal; fallback poll still guarantees delivery.
    }
  }

  /** Lazy per-instance subscriber used only when constructed with an explicit custom `redisClient`. */
  private subscribeLocalGraphEvent(graphId: string, cb: GraphEventListener): () => void {
    let listeners = this.localGraphListeners.get(graphId);
    if (!listeners) {
      listeners = new Set();
      this.localGraphListeners.set(graphId, listeners);
    }
    listeners.add(cb);
    this.ensureLocalSubClient();

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.localGraphListeners.get(graphId);
      if (current) {
        current.delete(cb);
        if (current.size === 0) {
          this.localGraphListeners.delete(graphId);
        }
      }
      if (this.localGraphListeners.size === 0) {
        this.detachLocalSubClient();
      }
    };
  }

  private ensureLocalSubClient(): void {
    const existingStatus = (this.localSubClient as { status?: string } | null)?.status;
    if (this.localSubClient && existingStatus !== 'end') return;
    if (typeof this.rawRedisClient.duplicate !== 'function') return;
    try {
      const sub = this.rawRedisClient.duplicate();
      this.localSubClient = sub;
      sub.on?.('error', () => undefined);
      const subscribeChannel = () => {
        if (this.localSubClient !== sub || this.localGraphListeners.size === 0) return;
        sub.subscribe(this.graphEventsChannel).catch(() => undefined);
      };
      sub.on?.('ready', subscribeChannel);
      sub.on('message', (channel: string, message: string) => {
        if (this.localSubClient !== sub || channel !== this.graphEventsChannel) return;
        let parsed: { graphId?: unknown; status?: unknown };
        try {
          parsed = JSON.parse(message) as { graphId?: unknown; status?: unknown };
        } catch {
          return;
        }
        if (typeof parsed.graphId !== 'string' || typeof parsed.status !== 'string') return;
        const listeners = this.localGraphListeners.get(parsed.graphId);
        if (!listeners || listeners.size === 0) return;
        const event: GraphTerminalEvent = { graphId: parsed.graphId, status: parsed.status };
        for (const fn of [...listeners]) {
          fn(event);
        }
      });
      const status = (sub as { status?: string }).status;
      if (status === 'wait' && typeof (sub as { connect?: unknown }).connect === 'function') {
        sub.connect().catch(() => undefined);
      } else if (status === 'ready' || status === undefined) {
        subscribeChannel();
      }
    } catch {
      this.localSubClient = null;
    }
  }

  private detachLocalSubClient(): void {
    const sub = this.localSubClient;
    this.localSubClient = null;
    if (!sub) return;
    const status = (sub as { status?: string }).status;
    if (status === 'ready' || status === undefined) {
      sub.unsubscribe(this.graphEventsChannel).catch(() => undefined);
    }
    if (typeof (sub as { disconnect?: unknown }).disconnect === 'function') {
      try {
        (sub as { disconnect: (reconnect?: boolean) => void }).disconnect(false);
      } catch {
        // Already closed.
      }
    }
  }
}

/** The input keys a script returned for an ended graph; a corrupt list is logged and none are released. */
function endedInputKeys(graphId: string, raw: string | undefined): string[] {
  try {
    return parseStoredList<string>(graphId, 'the input key list', raw ?? '[]');
  } catch (err) {
    console.error(`[GraphScheduler] Graph ${graphId} ended with a corrupt input key list, so the holds on its inputs end by themselves:`, err);
    return [];
  }
}

/**
 * The reservation of a completed graph settled to the units its script reports, or given back when the stored count cannot
 * be read, the corrupt count logged, since charging a guessed count would be worse.
 */
function reservationEnd(graphId: string, raw: unknown): ReservationEnd {
  try {
    return { kind: 'settle', units: parseStoredCount(graphId, 'the charged units', raw) };
  } catch (err) {
    console.error(`[GraphScheduler] Graph ${graphId} ended with a corrupt count of charged units, so its reservation is given back:`, err);
    return { kind: 'rollback' };
  }
}

/**
 * How the graph ended when the failure script of a call recorded its end: failed (fail_fast), which charges nothing, or
 * completed (continue, its last node failing), settled to the units its nodes charged. Undefined when the script recorded
 * no end.
 */
function recordedFailureEnd(graphId: string, raw: readonly unknown[], error: string): GraphEnd | undefined {
  if (Number(raw[0]) !== 1) return undefined;
  if (raw[1] === 'failed') {
    const reservation = raw[7] === '1' ? reservationEnd(graphId, raw[4]) : { kind: 'rollback' as const };
    return { outcome: { status: 'failed', error }, reservation };
  }
  if (raw[1] === 'completed') return { outcome: { status: 'completed' }, reservation: reservationEnd(graphId, raw[4]) };
  return undefined;
}

async function fanOutGraphCreatedSubscriptions(meta: GraphMetadata, graphId: string, createdAt: number): Promise<void> {
  if (!meta.ownerUserId) return;
  const { fanOutWebhookEventToSubscriptions } = await import('../../webhooks/dispatch');
  await fanOutWebhookEventToSubscriptions({
    ownerUserId: meta.ownerUserId,
    event: 'job.created',
    data: {
      jobId: graphId,
      graphId,
      status: 'running',
      createdAt,
      ...(meta.sourceFormat ? { sourceFormat: meta.sourceFormat } : {}),
      ...(meta.targetFormat ? { targetFormat: meta.targetFormat } : {}),
      ...(meta.originalFilename ? { originalFilename: meta.originalFilename } : {}),
      ...(meta.tag ? { tag: meta.tag } : {}),
    },
    sourceId: graphId,
  });
}
