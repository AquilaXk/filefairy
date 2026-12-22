import { publicConversionWarnings } from '../../api/conversion-warnings';
import type { NodeId } from './types';
import { getNodeAllDependencies, getNodeInputs } from './validate-graph';
import {
  normalizeNodeCompletionEngine,
  type GraphExecutionState,
  type GraphListOptions,
  type GraphMetadata,
  type GraphNodeJobMetadata,
  type GraphNodeState,
  type GraphStatus,
  type GraphWaitSnapshot,
  type IGraphScheduler,
  type NodeCompletionMetadata,
  type NodeCompletionResult,
  type NodeExecutionStatus,
  type NodeFailureResult,
  type SealedJobGraph,
} from './scheduler-types';
import { assertSealedFor, cancelGraphNodeJobOrLog, enqueueGraphNodeJob, graphNodeJobId, graphNodeJobMetadata, queueReadyNodesOrCancel, type StartingGraphScheduler } from './node-jobs';
import { leaseToHandedOffWork, type Recovery } from '../../api-keys/hand-off';
import { graphInputKeys } from './input-cleanup';
import { maskTaskRecords } from './sealed-nodes';
import { SOURCE_OPERATIONS } from '../../jobs/graph-operations';
import { maskServerText } from '../../security/server-paths';
import { emitJobCreatedWebhook } from '../../api-keys/webhook-outbox';
import { finishGraph, type EndedGraph, type GraphEnd } from './graph-end';

/** Node states from which a node can still complete or fail. */
const RUNNABLE_NODE_STATUSES: ReadonlySet<NodeExecutionStatus> = new Set<NodeExecutionStatus>(['waiting', 'active']);

interface InternalGraphData {
  state: GraphExecutionState;
  remainingDeps: Map<NodeId, number>;
  children: Map<NodeId, NodeId[]>;
  accumulatedUnits: number;
}

export class InMemoryGraphScheduler implements IGraphScheduler, StartingGraphScheduler {
  private readonly graphs = new Map<string, InternalGraphData>();

  async initGraph(
    graphId: string,
    graph: SealedJobGraph,
    meta: GraphMetadata = {}
  ): Promise<GraphExecutionState> {
    assertSealedFor(graphId, graph);
    if (this.graphs.has(graphId)) {
      throw new Error(`Graph already exists: ${graphId}`);
    }

    const nodeEntries = Object.entries(graph.nodes);
    const totalNodes = nodeEntries.length;
    const policy = graph.failurePolicy || 'fail_fast';
    const createdAt = meta.createdAt || Date.now();

    const remainingDeps = new Map<NodeId, number>();
    const children = new Map<NodeId, NodeId[]>();
    const nodesRecord: Record<NodeId, GraphNodeState> = {};

    for (const [nodeId, node] of nodeEntries) {
      children.set(nodeId, []);
      const deps = getNodeAllDependencies(node);
      remainingDeps.set(nodeId, deps.length);

      const initialStatus = deps.length === 0 ? 'waiting' : 'pending';
      nodesRecord[nodeId] = {
        id: nodeId,
        op: node.op,
        status: initialStatus,
        outputs: [],
      };
    }

    // Build children mappings
    for (const [nodeId, node] of nodeEntries) {
      const deps = getNodeAllDependencies(node);
      for (const depNodeId of deps) {
        children.get(depNodeId)?.push(nodeId);
      }
    }

    const state: GraphExecutionState = {
      graphId,
      status: 'running',
      policy,
      ownerUserId: meta.ownerUserId,
      reservationId: meta.reservationId,
      webhookUrl: meta.webhookUrl,
      webhookSecret: meta.webhookSecret,
      webhookKeyId: meta.webhookKeyId,
      originalFilename: meta.originalFilename,
      sourceFormat: meta.sourceFormat,
      targetFormat: meta.targetFormat,
      tasks: maskTaskRecords(meta.tasks),
      ...(meta.namedTasks ? { namedTasks: true } : {}),
      ...(meta.tag ? { tag: meta.tag } : {}),
      ...(meta.requestId ? { requestId: meta.requestId } : {}),
      ...(meta.apiKeyId ? { apiKeyId: meta.apiKeyId } : {}),
      ...(meta.sandbox ? { sandbox: true } : {}),
      ...(meta.transientSyncWait ? { transientSyncWait: true } : {}),
      createdAt,
      totalNodes,
      completedNodes: 0,
      failedNodes: 0,
      nodes: nodesRecord,
      graph,
    };

    this.graphs.set(graphId, { state, remainingDeps, children, accumulatedUnits: 0 });
    // The caller gets the graph as created; queued node jobs may mark ready nodes active before this returns.
    const initialState = structuredClone(state);
    await this.queueReadyNodes(graphId);
    if (meta.reservationId) await leaseToHandedOffWork(meta.reservationId);
    if (meta.webhookUrl) {
      await emitJobCreatedWebhook({
        jobId: graphId,
        graphId,
        status: state.status,
        sourceFormat: meta.sourceFormat,
        targetFormat: meta.targetFormat,
        originalFilename: meta.originalFilename,
        createdAt,
        tag: meta.tag,
        webhookUrl: meta.webhookUrl,
        webhookSecret: meta.webhookSecret,
        ownerUserId: meta.ownerUserId,
        ownerKeyId: meta.webhookKeyId,
      });
    }
    if (meta.ownerUserId) {
      const { fanOutWebhookEventToSubscriptions } = await import('../../webhooks/dispatch');
      await fanOutWebhookEventToSubscriptions({
        ownerUserId: meta.ownerUserId,
        event: 'job.created',
        data: {
          jobId: graphId,
          graphId,
          status: state.status,
          createdAt,
          ...(meta.sourceFormat ? { sourceFormat: meta.sourceFormat } : {}),
          ...(meta.targetFormat ? { targetFormat: meta.targetFormat } : {}),
          ...(meta.originalFilename ? { originalFilename: meta.originalFilename } : {}),
          ...(meta.tag ? { tag: meta.tag } : {}),
        },
        sourceId: graphId,
      });
    }
    return initialState;
  }

  /** Queues the job of every node of graph `graphId` that waits for one; the queue keeps one job per id, so a repeat adds none. */
  async queueReadyNodes(graphId: string): Promise<void> {
    const state = this.graphs.get(graphId)?.state;
    if (!state) return;
    for (const nodeState of Object.values(state.nodes)) {
      if (nodeState.status === 'waiting') {
        await this.enqueueNodeJob(graphId, nodeState.id, state.graph.nodes[nodeState.id], graphNodeJobMetadata(state));
      }
    }
  }

  async recoverStart(graphId: string): Promise<Recovery<GraphExecutionState>> {
    const state = await this.getGraphState(graphId);
    // In this process no write lands after its start returned or threw, so a graph that is not here never started.
    if (!state) return { status: 'not-started' };
    return queueReadyNodesOrCancel(state, this);
  }

  async onNodeStarted(graphId: string, nodeId: NodeId): Promise<boolean> {
    const data = this.graphs.get(graphId);
    const nodeState = data?.state.nodes[nodeId];
    if (!data || data.state.status !== 'running' || !nodeState || !RUNNABLE_NODE_STATUSES.has(nodeState.status)) return false;
    if (nodeState.status === 'waiting') {
      nodeState.status = 'active';
      nodeState.startedAt = Date.now();
    }
    return true;
  }

  async onNodeCompleted(
    graphId: string,
    nodeId: NodeId,
    outputs: string[],
    actualUnits: number = 1,
    metadata?: NodeCompletionMetadata
  ): Promise<NodeCompletionResult> {
    const data = this.graphs.get(graphId);
    if (!data || data.state.status !== 'running') {
      return {
        graphCompleted: false,
        graphStatus: data?.state.status || 'failed',
        readyNodeIds: [],
      };
    }

    const nodeState = data.state.nodes[nodeId];
    // A node completes once: a repeated completion leaves counters and child in-degrees unchanged.
    if (!nodeState || !RUNNABLE_NODE_STATUSES.has(nodeState.status)) {
      return {
        graphCompleted: false,
        graphStatus: data.state.status,
        readyNodeIds: [],
      };
    }

    nodeState.status = 'completed';
    nodeState.finishedAt = Date.now();
    nodeState.outputs = [...outputs];
    const normalizedEngine = normalizeNodeCompletionEngine(metadata);
    if (normalizedEngine) {
      nodeState.engine = normalizedEngine.engine;
      if (normalizedEngine.engineVersion) nodeState.engineVersion = normalizedEngine.engineVersion;
    }
    const warnings = publicConversionWarnings(metadata?.warnings);
    if (warnings.length > 0) nodeState.warnings = warnings;
    data.state.completedNodes++;
    data.accumulatedUnits += actualUnits;

    const readyNodeIds: NodeId[] = [];
    const childList = data.children.get(nodeId) || [];

    for (const childId of childList) {
      const current = (data.remainingDeps.get(childId) || 0) - 1;
      data.remainingDeps.set(childId, current);

      if (current === 0) {
        const childState = data.state.nodes[childId];
        if (childState && childState.status === 'pending') {
          childState.status = 'waiting';
          readyNodeIds.push(childId);
          const childNode = data.state.graph.nodes[childId];
          await this.enqueueNodeJob(graphId, childId, childNode, graphNodeJobMetadata(data.state));
        }
      }
    }

    const graphCompleted = allNodesEnded(data.state) && recordEnd(data.state, 'completed');
    if (graphCompleted) await finishGraph(endedGraph(data), completedEnd(data));

    return {
      graphCompleted,
      graphStatus: data.state.status,
      readyNodeIds,
    };
  }

  async onNodeFailed(
    graphId: string,
    nodeId: NodeId,
    reportedError: string,
    errorCode?: string
  ): Promise<NodeFailureResult> {
    // The reason is stored, returned by the job API and sent in webhooks: credentials and server paths are masked here, on write.
    const error = maskServerText(reportedError);
    const data = this.graphs.get(graphId);
    const nodeState = data?.state.nodes[nodeId];
    if (!data || data.state.status !== 'running' || !nodeState || !RUNNABLE_NODE_STATUSES.has(nodeState.status)) {
      return {
        graphFailed: false,
        graphStatus: data?.state.status || 'failed',
        cancelledJobIds: [],
        skippedNodeIds: [],
      };
    }

    nodeState.status = 'failed';
    nodeState.error = error;
    if (errorCode) nodeState.errorCode = errorCode;
    nodeState.finishedAt = Date.now();
    data.state.failedNodes++;

    if (data.state.policy === 'fail_fast') {
      recordEnd(data.state, 'failed', error);
      const stopped = cancelUnended(data.state, ['completed', 'failed', 'cancelled']);
      const reservation = hasCompletedExport(data.state) ? { kind: 'settle' as const, units: data.accumulatedUnits } : { kind: 'rollback' as const };
      const cancelledJobIds = await finishGraph(endedGraph(data), { outcome: { status: 'failed', error }, reservation }, async () => {
        const cancelled: string[] = [];
        for (const nid of stopped) {
          if (
            await cancelGraphNodeJobOrLog(
              graphId,
              nid,
              data.state.graph.nodes[nid],
              `Graph failed due to node ${nodeId}`,
              undefined,
              data.state.nodes[nid]?.resourceClass
            )
          ) {
            cancelled.push(graphNodeJobId(graphId, nid));
          }
        }
        return cancelled;
      });

      return {
        graphFailed: true,
        graphStatus: 'failed',
        cancelledJobIds: cancelledJobIds ?? [],
        skippedNodeIds: [],
      };
    } else {
      // Continue policy: cascade skip downstream descendants of failed node
      const skippedNodeIds: NodeId[] = [];
      const queue: NodeId[] = [nodeId];
      const visited = new Set<NodeId>([nodeId]);

      let queueHead = 0;
      while (queueHead < queue.length) {
        const curr = queue[queueHead++];
        const children = data.children.get(curr) || [];
        for (const childId of children) {
          if (!visited.has(childId)) {
            visited.add(childId);
            queue.push(childId);

            const childState = data.state.nodes[childId];
            if (
              childState &&
              childState.status !== 'completed' &&
              childState.status !== 'failed' &&
              childState.status !== 'skipped'
            ) {
              childState.status = 'skipped';
              skippedNodeIds.push(childId);
              await cancelGraphNodeJobOrLog(
                graphId,
                childId,
                data.state.graph.nodes[childId],
                `Skipped because upstream node ${nodeId} failed`,
                undefined,
                childState.resourceClass
              );
            }
          }
        }
      }

      // The cancels above awaited, so another node may have ended the graph meanwhile: recordEnd acts only on a running graph.
      if (allNodesEnded(data.state) && recordEnd(data.state, 'completed')) await finishGraph(endedGraph(data), completedEnd(data));

      return {
        graphFailed: false,
        graphStatus: data.state.status,
        cancelledJobIds: [],
        skippedNodeIds,
      };
    }
  }

  async getGraphState(graphId: string): Promise<GraphExecutionState | undefined> {
    const data = this.graphs.get(graphId);
    if (!data) return undefined;
    return JSON.parse(JSON.stringify(data.state));
  }

  async getGraphWaitSnapshot(graphId: string): Promise<GraphWaitSnapshot | undefined> {
    const data = this.graphs.get(graphId);
    if (!data) return undefined;
    return { status: data.state.status, ownerUserId: data.state.ownerUserId };
  }

  forgetEndedGraph(graphId: string): Promise<void> {
    const data = this.graphs.get(graphId);
    if (data) forgetWebhookSecret(data.state);
    return Promise.resolve();
  }

  async cancelGraph(graphId: string, reason: string = 'Cancelled by user'): Promise<boolean> {
    const data = this.graphs.get(graphId);
    if (!data || !recordEnd(data.state, 'cancelled', reason)) return false;
    const stopped = cancelUnended(data.state, ['completed', 'failed', 'skipped']);
    const reservation = hasCompletedExport(data.state) ? { kind: 'settle' as const, units: data.accumulatedUnits } : { kind: 'rollback' as const };
    await finishGraph(endedGraph(data), { outcome: { status: 'cancelled' }, reservation }, async () => {
      for (const nid of stopped) {
        await cancelGraphNodeJobOrLog(
          graphId,
          nid,
          data.state.graph.nodes[nid],
          reason,
          undefined,
          data.state.nodes[nid]?.resourceClass
        );
      }
    });
    return true;
  }

  async getNodeOutputs(graphId: string, nodeIds: NodeId | NodeId[]): Promise<string[]> {
    const data = this.graphs.get(graphId);
    if (!data) return [];

    const targetIds = Array.isArray(nodeIds) ? nodeIds : [nodeIds];
    return [...new Set(targetIds.flatMap((id) => data.state.nodes[id]?.outputs ?? []))];
  }

  graphsOfUser(userId: string, _options?: { preferIndex?: boolean }): Promise<string[]> {
    return Promise.resolve(
      [...this.graphs.values()]
        .filter((data) => data.state.ownerUserId === userId)
        .map((data) => data.state.graphId)
        .sort((a, b) => a.localeCompare(b))
    );
  }

  listGraphsOfUser(
    userId: string,
    limit: number,
    statuses?: readonly GraphStatus[],
    options?: GraphListOptions
  ): Promise<GraphExecutionState[]> {
    const before = options?.before;
    const tag = options?.tag;
    const owned = [...this.graphs.values()]
      .map((data) => data.state)
      .filter((state) => {
        if (state.ownerUserId !== userId || state.transientSyncWait) return false;
        if (statuses && !statuses.includes(state.status)) return false;
        if (tag !== undefined && state.tag !== tag) return false;
        if (before) {
          if (state.createdAt > before.createdAt) return false;
          if (state.createdAt === before.createdAt && state.graphId >= before.id) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const dt = b.createdAt - a.createdAt;
        if (dt !== 0) return dt;
        if (b.graphId > a.graphId) return 1;
        if (b.graphId < a.graphId) return -1;
        return 0;
      })
      .slice(0, Math.max(0, limit));
    return Promise.resolve(JSON.parse(JSON.stringify(owned)) as GraphExecutionState[]);
  }

  listGraphSummariesOfUser(
    userId: string,
    limit: number,
    statuses?: readonly GraphStatus[],
    options?: GraphListOptions
  ): Promise<GraphExecutionState[]> {
    return this.listGraphsOfUser(userId, limit, statuses, options);
  }

  deleteGraph(graphId: string): Promise<boolean> {
    return Promise.resolve(this.graphs.delete(graphId));
  }

  private async enqueueNodeJob(
    graphId: string,
    nodeId: NodeId,
    node: Parameters<typeof enqueueGraphNodeJob>[2],
    meta: GraphNodeJobMetadata
  ): Promise<void> {
    const depIds = getNodeInputs(node);
    const inputArtifacts = await this.getNodeOutputs(graphId, depIds);
    const state = this.graphs.get(graphId)?.state;
    let resourceClass;
    if (meta.sandbox) {
      const derivedIds = depIds.filter((depId) => {
        const upstream = state?.graph.nodes[depId];
        return upstream !== undefined && !SOURCE_OPERATIONS.has(upstream.op);
      });
      const derivedArtifacts = derivedIds.length > 0 ? await this.getNodeOutputs(graphId, derivedIds) : [];
      resourceClass = await enqueueGraphNodeJob(graphId, nodeId, node, meta, inputArtifacts, {
        sandboxDerivedArtifacts: derivedArtifacts,
      });
    } else {
      resourceClass = await enqueueGraphNodeJob(graphId, nodeId, node, meta, inputArtifacts);
    }
    if (state?.nodes[nodeId]) {
      state.nodes[nodeId].resourceClass = resourceClass;
    }
  }
}

/** The graph of `data` whose end its scheduler recorded. */
function endedGraph(data: InternalGraphData): EndedGraph {
  return {
    graphId: data.state.graphId,
    reservationId: data.state.reservationId,
    inputKeys: graphInputKeys(data.state.graph.nodes),
    readState: () => Promise.resolve(data.state),
    forget: () => {
      forgetWebhookSecret(data.state);
      return Promise.resolve();
    },
  };
}

function forgetWebhookSecret(state: GraphExecutionState): void {
  delete state.webhookSecret;
}

/** Marks every node of the ended `state` whose status is not in `ended` cancelled, and answers their ids. */
function cancelUnended(state: GraphExecutionState, ended: readonly NodeExecutionStatus[]): NodeId[] {
  const stopped = Object.values(state.nodes).filter((node) => !ended.includes(node.status));
  for (const node of stopped) node.status = 'cancelled';
  return stopped.map((node) => node.id);
}

/** The end of the completed graph of `data`, settled to the units its nodes charged. */
function completedEnd(data: InternalGraphData): GraphEnd {
  return { outcome: { status: 'completed' }, reservation: { kind: 'settle', units: data.accumulatedUnits } };
}

/** Whether any export node of `state` already finished delivering its output. */
function hasCompletedExport(state: GraphExecutionState): boolean {
  return Object.values(state.nodes).some((n) => n.status === 'completed' && n.op.startsWith('export.'));
}

/** Whether every node of `state` ended, by completing, failing or being skipped. */
function allNodesEnded(state: GraphExecutionState): boolean {
  return Object.values(state.nodes).every((n) => n.status === 'completed' || n.status === 'failed' || n.status === 'skipped');
}

/**
 * Moves a running graph to the terminal `status`, before any await of the caller, and answers whether it did: a graph that
 * already ended is left alone, so of two nodes that end it at once, only the first settles its reservation.
 */
function recordEnd(state: GraphExecutionState, status: Exclude<GraphStatus, 'running'>, failedReason?: string): boolean {
  if (state.status !== 'running') return false;
  state.status = status;
  state.finishedAt = Date.now();
  if (failedReason !== undefined) state.failedReason = failedReason;
  return true;
}
