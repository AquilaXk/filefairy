import { EventEmitter } from 'node:events';
import { publicConversionWarnings } from '../../api/conversion-warnings';
import type { NodeId } from './types';
import { getNodeInputs } from './validate-graph';
import {
  allGraphNodesEnded,
  buildGraphTopology,
  compareGraphsDesc,
  matchesGraphListFilter,
  resolveCancelNodeTerminalStatus,
  resolveGraphReservationSettlement,
  restoreSkippedDescendants,
  RUNNABLE_NODE_STATUSES,
  skipDownstreamNodes,
  unblockOrderOnlyChildren,
  validateNodeCancelEligibility,
  validateNodeRetryEligibility,
} from './graph-fsm';
import {
  normalizeNodeCompletionEngine,
  type CancelNodeResult,
  type GraphExecutionState,
  type GraphListOptions,
  type GraphMetadata,
  type GraphNodeJobMetadata,
  type GraphNodeState,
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
  assertSealedFor,
  cancelGraphNodeJobOrLog,
  enqueueGraphNodeJob,
  graphNodeJobId,
  graphNodeJobMetadata,
  queueReadyNodesOrCancel,
  removeGraphNodeJob,
  type StartingGraphScheduler,
} from './node-jobs';
import { leaseToHandedOffWork, type Recovery } from '../../api-keys/hand-off';
import { graphInputKeys } from './input-cleanup';
import { maskTaskRecords } from './sealed-nodes';
import { SOURCE_OPERATIONS } from '../../jobs/graph-operations';
import { maskServerText } from '../../security/server-paths';
import { emitJobCreatedWebhook } from '../../api-keys/webhook-outbox';
import { finishGraph, type EndedGraph, type GraphEnd } from './graph-end';

interface InternalGraphData {
  state: GraphExecutionState;
  remainingDeps: Map<NodeId, number>;
  children: Map<NodeId, NodeId[]>;
  dataChildren: Map<NodeId, NodeId[]>;
  orderOnlyChildren: Map<NodeId, NodeId[]>;
  accumulatedUnits: number;
}

export class InMemoryGraphScheduler implements IGraphScheduler, StartingGraphScheduler {
  private readonly graphs = new Map<string, InternalGraphData>();
  private readonly events = new EventEmitter();

  constructor() {
    this.events.setMaxListeners(0);
  }

  async initGraph(
    graphId: string,
    graph: SealedJobGraph,
    meta: GraphMetadata = {}
  ): Promise<GraphExecutionState> {
    assertSealedFor(graphId, graph);
    if (this.graphs.has(graphId)) {
      throw new Error(`Graph already exists: ${graphId}`);
    }

    const totalNodes = Object.keys(graph.nodes).length;
    const policy = graph.failurePolicy || 'fail_fast';
    const createdAt = meta.createdAt || Date.now();
    const topology = buildGraphTopology(graph.nodes);
    const {
      initialInDegrees: remainingDeps,
      children,
      dataChildren,
      orderOnlyChildren,
      initialNodeStates: nodesRecord,
    } = topology;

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

    this.graphs.set(graphId, { state, remainingDeps, children, dataChildren, orderOnlyChildren, accumulatedUnits: 0 });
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

    const graphCompleted = allGraphNodesEnded(data.state.nodes) && this.recordEndAndEmit(data.state, 'completed');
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

    if (nodeState.ignoreError === true) {
      return this.handleIgnoredNodeFailure(graphId, nodeId, data);
    }

    if (data.state.policy === 'fail_fast') {
      this.recordEndAndEmit(data.state, 'failed', error);
      const stopped = cancelUnended(data.state, ['completed', 'failed', 'cancelled']);
      const reservation = resolveGraphReservationSettlement(data.state.nodes, data.accumulatedUnits);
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
      const skippedNodeIds = skipDownstreamNodes(data.state.nodes, data.children, nodeId, {
        includeActive: true,
        includeCancelled: true,
      });
      for (const childId of skippedNodeIds) {
        await cancelGraphNodeJobOrLog(
          graphId,
          childId,
          data.state.graph.nodes[childId],
          `Skipped because upstream node ${nodeId} failed`,
          undefined,
          data.state.nodes[childId]?.resourceClass
        );
      }

      // The cancels above awaited, so another node may have ended the graph meanwhile: recordEnd acts only on a running graph.
      if (allGraphNodesEnded(data.state.nodes) && this.recordEndAndEmit(data.state, 'completed')) {
        await finishGraph(endedGraph(data), completedEnd(data));
      }

      return {
        graphFailed: false,
        graphStatus: data.state.status,
        cancelledJobIds: [],
        skippedNodeIds,
      };
    }
  }

  private async handleIgnoredNodeFailure(
    graphId: string,
    nodeId: NodeId,
    data: InternalGraphData
  ): Promise<NodeFailureResult> {
    const skippedNodeIds = skipDownstreamNodes(data.state.nodes, data.dataChildren, nodeId, {
      includeActive: false,
      finishedAt: Date.now(),
    });
    const readyNodeIds = unblockOrderOnlyChildren(
      data.state.nodes,
      data.remainingDeps,
      data.orderOnlyChildren,
      [nodeId, ...skippedNodeIds]
    );

    for (const sid of skippedNodeIds) {
      await cancelGraphNodeJobOrLog(
        graphId,
        sid,
        data.state.graph.nodes[sid],
        `Skipped because upstream node ${nodeId} failed`,
        undefined,
        data.state.nodes[sid]?.resourceClass
      );
    }
    for (const rid of readyNodeIds) {
      await this.enqueueNodeJob(graphId, rid, data.state.graph.nodes[rid], graphNodeJobMetadata(data.state));
    }

    if (allGraphNodesEnded(data.state.nodes) && this.recordEndAndEmit(data.state, 'completed')) {
      await finishGraph(endedGraph(data), completedEnd(data));
    }

    return {
      graphFailed: false,
      graphStatus: data.state.status,
      cancelledJobIds: [],
      skippedNodeIds,
      ...(readyNodeIds.length > 0 ? { readyNodeIds } : {}),
    };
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
    if (!data || !this.recordEndAndEmit(data.state, 'cancelled', reason)) return false;
    const stopped = cancelUnended(data.state, ['completed', 'failed', 'skipped']);
    const reservation = resolveGraphReservationSettlement(data.state.nodes, data.accumulatedUnits);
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
    const owned = [...this.graphs.values()]
      .map((data) => data.state)
      .filter((state) => matchesGraphListFilter(state, userId, statuses, options))
      .sort(compareGraphsDesc)
      .slice(0, Math.max(0, limit));
    return Promise.resolve(JSON.parse(JSON.stringify(owned)) as GraphExecutionState[]);
  }

  deleteGraph(graphId: string): Promise<boolean> {
    return Promise.resolve(this.graphs.delete(graphId));
  }

  subscribeToGraphEvents(graphId: string, cb: (event: GraphTerminalEvent) => void): () => void {
    const eventName = `graph:${graphId}`;
    this.events.on(eventName, cb);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.events.off(eventName, cb);
    };
  }

  async cancelGraphNode(graphId: string, nodeId: NodeId, reason: string = 'Cancelled by user'): Promise<CancelNodeResult> {
    const data = this.graphs.get(graphId);
    const rejected = validateNodeCancelEligibility(data?.state.status, data?.state.nodes[nodeId]);
    if (rejected || !data) {
      return rejected ?? { applied: false, reason: 'graph_not_found' };
    }
    const nodeState = data.state.nodes[nodeId]!;

    const now = Date.now();
    nodeState.status = 'cancelled';
    nodeState.finishedAt = now;
    const skippedNodeIds = skipDownstreamNodes(data.state.nodes, data.dataChildren, nodeId, {
      includeActive: true,
      finishedAt: now,
    });
    const readyNodeIds = unblockOrderOnlyChildren(
      data.state.nodes,
      data.remainingDeps,
      data.orderOnlyChildren,
      [nodeId, ...skippedNodeIds]
    );

    const cancelTargets = [nodeId, ...skippedNodeIds];
    const cancelJobs = async (): Promise<void> => {
      for (const nid of cancelTargets) {
        await cancelGraphNodeJobOrLog(
          graphId,
          nid,
          data.state.graph.nodes[nid],
          nid === nodeId ? reason : `Skipped because upstream node ${nodeId} was cancelled`,
          undefined,
          data.state.nodes[nid]?.resourceClass
        );
      }
    };

    let graphFinished = false;
    if (allGraphNodesEnded(data.state.nodes)) {
      const targetStatus = resolveCancelNodeTerminalStatus(data.state.completedNodes);
      if (this.recordEndAndEmit(data.state, targetStatus, targetStatus === 'cancelled' ? reason : undefined)) {
        graphFinished = true;
        const end: GraphEnd =
          targetStatus === 'completed'
            ? completedEnd(data)
            : { outcome: { status: 'cancelled' }, reservation: { kind: 'rollback' } };
        await finishGraph(endedGraph(data), end, cancelJobs);
      }
    } else {
      await cancelJobs();
      for (const rid of readyNodeIds) {
        await this.enqueueNodeJob(graphId, rid, data.state.graph.nodes[rid], graphNodeJobMetadata(data.state));
      }
    }

    return {
      applied: true,
      graphStatus: data.state.status,
      graphFinished,
      nodeStatus: 'cancelled',
      skippedNodeIds,
      readyNodeIds,
    };
  }

  async retryGraphNode(graphId: string, nodeId: NodeId): Promise<RetryNodeResult> {
    const data = this.graphs.get(graphId);
    const rejected = validateNodeRetryEligibility(data?.state, nodeId);
    if (rejected || !data) {
      return rejected ?? { applied: false, reason: 'graph_not_found' };
    }
    const nodeState = data.state.nodes[nodeId]!;
    const graphNode = data.state.graph.nodes[nodeId]!;

    if (nodeState.status === 'failed' && data.state.failedNodes > 0) {
      data.state.failedNodes--;
    }
    nodeState.status = 'waiting';
    delete nodeState.error;
    delete nodeState.errorCode;
    delete nodeState.startedAt;
    delete nodeState.finishedAt;
    nodeState.outputs = [];
    data.remainingDeps.set(nodeId, 0);

    const restoredNodeIds = restoreSkippedDescendants(
      data.state,
      data.remainingDeps,
      data.children,
      data.orderOnlyChildren,
      nodeId
    );
    for (const nid of [nodeId, ...restoredNodeIds]) {
      await removeGraphNodeJob(graphId, nid, data.state.graph.nodes[nid], data.state.nodes[nid]?.resourceClass).catch(() => false);
    }
    await this.enqueueNodeJob(graphId, nodeId, graphNode, graphNodeJobMetadata(data.state));

    return {
      applied: true,
      graphStatus: 'running',
      nodeStatus: 'waiting',
      restoredNodeIds,
    };
  }

  private recordEndAndEmit(
    state: GraphExecutionState,
    status: Exclude<GraphStatus, 'running'>,
    failedReason?: string
  ): boolean {
    if (!recordEnd(state, status, failedReason)) return false;
    this.events.emit(`graph:${state.graphId}`, { graphId: state.graphId, status });
    return true;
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
