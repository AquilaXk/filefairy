import type { GraphNode, NodeId } from './types';
import { getNodeAllDependencies, getNodeDependsOn, getNodeInputs } from './validate-graph';
import type {
  CancelNodeResult,
  GraphExecutionState,
  GraphListOptions,
  GraphNodeState,
  GraphStatus,
  NodeExecutionStatus,
  RetryNodeResult,
} from './scheduler-types';
import type { ReservationEnd } from './graph-end';

/** Node states from which a node can still complete or fail. */
export const RUNNABLE_NODE_STATUSES: ReadonlySet<NodeExecutionStatus> = new Set<NodeExecutionStatus>([
  'waiting',
  'active',
]);

/** Node states that have not reached a terminal outcome. */
export const OPEN_NODE_STATUSES: ReadonlySet<NodeExecutionStatus> = new Set<NodeExecutionStatus>([
  'pending',
  'waiting',
  'active',
]);

/** Terminal node states. */
export const TERMINAL_NODE_STATUSES: ReadonlySet<NodeExecutionStatus> = new Set<NodeExecutionStatus>([
  'completed',
  'failed',
  'skipped',
  'cancelled',
]);

export interface SerializedGraphInitNode {
  id: NodeId;
  op: GraphNode['op'];
  inDegree: number;
  children: NodeId[];
  ignoreError?: boolean;
}

export interface GraphTopologyPlan {
  children: Map<NodeId, NodeId[]>;
  dataChildren: Map<NodeId, NodeId[]>;
  orderOnlyChildren: Map<NodeId, NodeId[]>;
  initialInDegrees: Map<NodeId, number>;
  initialNodeStates: Record<NodeId, GraphNodeState>;
  initialReadyNodeIds: NodeId[];
  serializedInitNodes: SerializedGraphInitNode[];
}

/**
 * Computes initial DAG adjacency, dependency counts, node states, and ready root IDs from a graph's
 * node definitions. Shared by both in-memory and Redis schedulers so initialization semantics stay identical.
 */
export function buildGraphTopology(nodes: Readonly<Record<NodeId, GraphNode>>): GraphTopologyPlan {
  const entries = Object.entries(nodes);
  const children = new Map<NodeId, NodeId[]>();
  const dataChildren = new Map<NodeId, NodeId[]>();
  const orderOnlyChildren = new Map<NodeId, NodeId[]>();
  const initialInDegrees = new Map<NodeId, number>();
  const initialNodeStates: Record<NodeId, GraphNodeState> = {};
  const initialReadyNodeIds: NodeId[] = [];

  for (const [nodeId, node] of entries) {
    children.set(nodeId, []);
    dataChildren.set(nodeId, []);
    orderOnlyChildren.set(nodeId, []);
    const deps = getNodeAllDependencies(node);
    const inDegree = deps.length;
    initialInDegrees.set(nodeId, inDegree);
    if (inDegree === 0) {
      initialReadyNodeIds.push(nodeId);
    }
    initialNodeStates[nodeId] = {
      id: nodeId,
      op: node.op,
      status: inDegree === 0 ? 'waiting' : 'pending',
      outputs: [],
      ...(node.ignoreError === true ? { ignoreError: true } : {}),
    };
  }

  for (const [nodeId, node] of entries) {
    const inputs = getNodeInputs(node);
    const inputSet = new Set(inputs);
    for (const depNodeId of inputs) {
      dataChildren.get(depNodeId)?.push(nodeId);
      children.get(depNodeId)?.push(nodeId);
    }
    for (const depNodeId of getNodeDependsOn(node)) {
      if (!inputSet.has(depNodeId)) {
        orderOnlyChildren.get(depNodeId)?.push(nodeId);
        children.get(depNodeId)?.push(nodeId);
      }
    }
  }

  const serializedInitNodes: SerializedGraphInitNode[] = entries.map(([id, node]) => ({
    id,
    op: node.op,
    inDegree: initialInDegrees.get(id) ?? 0,
    children: children.get(id) ?? [],
    ...(node.ignoreError === true ? { ignoreError: true } : {}),
  }));

  return {
    children,
    dataChildren,
    orderOnlyChildren,
    initialInDegrees,
    initialNodeStates,
    initialReadyNodeIds,
    serializedInitNodes,
  };
}

/** Builds initial `GraphNodeState` entries from a list of serialized init descriptors. */
export function buildInitialNodeStatesFromPlan(
  nodes: ReadonlyArray<Pick<SerializedGraphInitNode, 'id' | 'op' | 'inDegree' | 'ignoreError'>>
): Record<NodeId, GraphNodeState> {
  const initialNodes: Record<NodeId, GraphNodeState> = {};
  for (const node of nodes) {
    initialNodes[node.id] = {
      id: node.id,
      op: node.op,
      status: node.inDegree === 0 ? 'waiting' : 'pending',
      outputs: [],
      ...(node.ignoreError === true ? { ignoreError: true } : {}),
    };
  }
  return initialNodes;
}

/** Whether every node has reached a terminal state (`completed`, `failed`, `skipped`, or `cancelled`). */
export function allGraphNodesEnded(nodes: Readonly<Record<NodeId, Pick<GraphNodeState, 'status'>>>): boolean {
  return Object.values(nodes).every((n) => TERMINAL_NODE_STATUSES.has(n.status));
}

/** Whether any export node has already completed delivering its output. */
export function hasCompletedExportNode(nodes: Readonly<Record<NodeId, Pick<GraphNodeState, 'status' | 'op'>>>): boolean {
  return Object.values(nodes).some((n) => n.status === 'completed' && n.op.startsWith('export.'));
}

/** Resolves reservation settlement on graph failure or cancellation: settle accumulated units once an export completed, else rollback. */
export function resolveGraphReservationSettlement(
  nodes: Readonly<Record<NodeId, Pick<GraphNodeState, 'status' | 'op'>>>,
  accumulatedUnits: number
): ReservationEnd {
  return hasCompletedExportNode(nodes) ? { kind: 'settle', units: accumulatedUnits } : { kind: 'rollback' };
}

/** Terminal graph status when a per-node cancellation ends the last open node of a running graph. */
export function resolveCancelNodeTerminalStatus(completedNodes: number): Exclude<GraphStatus, 'running'> {
  return completedNodes >= 1 ? 'completed' : 'cancelled';
}

/** Validates whether a node of a graph can be cancelled individually. Returns null when eligible. */
export function validateNodeCancelEligibility(
  graphStatus: GraphStatus | undefined,
  nodeState: Pick<GraphNodeState, 'status'> | undefined
): Extract<CancelNodeResult, { applied: false }> | null {
  if (graphStatus === undefined) {
    return { applied: false, reason: 'graph_not_found' };
  }
  if (graphStatus !== 'running') {
    return { applied: false, reason: 'graph_not_running', graphStatus };
  }
  if (!nodeState) {
    return { applied: false, reason: 'node_not_found', graphStatus };
  }
  if (!OPEN_NODE_STATUSES.has(nodeState.status)) {
    return { applied: false, reason: 'node_not_cancellable', graphStatus, nodeStatus: nodeState.status };
  }
  return null;
}

/** Upstream dependencies that prevent `graphNode` from retrying (incomplete data inputs or still-open ordering dependencies). */
export function findIncompleteUpstream(
  state: Pick<GraphExecutionState, 'nodes'>,
  graphNode: GraphNode
): NodeId[] {
  const inputs = getNodeInputs(graphNode);
  const inputSet = new Set(inputs);
  const missing: NodeId[] = [];
  for (const dep of inputs) {
    if (state.nodes[dep]?.status !== 'completed') missing.push(dep);
  }
  for (const dep of getNodeDependsOn(graphNode)) {
    if (inputSet.has(dep)) continue;
    const status = state.nodes[dep]?.status;
    if (status && OPEN_NODE_STATUSES.has(status)) missing.push(dep);
  }
  return missing;
}

/** Validates whether a node of a graph can be retried individually. Returns null when eligible. */
export function validateNodeRetryEligibility(
  state: Pick<GraphExecutionState, 'status' | 'nodes' | 'graph'> | undefined,
  nodeId: NodeId
): Extract<RetryNodeResult, { applied: false }> | null {
  if (!state) {
    return { applied: false, reason: 'graph_not_found' };
  }
  if (state.status !== 'running') {
    return { applied: false, reason: 'graph_terminal', graphStatus: state.status };
  }
  const nodeState = state.nodes[nodeId];
  const graphNode = state.graph.nodes[nodeId];
  if (!nodeState || !graphNode) {
    return { applied: false, reason: 'node_not_found', graphStatus: state.status };
  }
  if (nodeState.status !== 'failed' && nodeState.status !== 'cancelled') {
    return { applied: false, reason: 'node_not_retryable', graphStatus: state.status, nodeStatus: nodeState.status };
  }
  const missingUpstream = findIncompleteUpstream(state, graphNode);
  if (missingUpstream.length > 0) {
    return {
      applied: false,
      reason: 'upstream_not_completed',
      graphStatus: state.status,
      nodeStatus: nodeState.status,
      missingUpstreamIds: missingUpstream,
    };
  }
  return null;
}

/** Computes the remaining unresolved upstream dependency count for `nodeId` under the current graph state. */
export function computeNodeInDegree(
  state: Pick<GraphExecutionState, 'nodes' | 'graph'>,
  nodeId: NodeId
): number {
  const graphNode = state.graph.nodes[nodeId];
  if (!graphNode) return 0;
  const inputs = getNodeInputs(graphNode);
  const inputSet = new Set(inputs);
  let deg = 0;
  for (const dep of inputs) {
    if (state.nodes[dep]?.status !== 'completed') deg++;
  }
  for (const dep of getNodeDependsOn(graphNode)) {
    if (inputSet.has(dep)) continue;
    const status = state.nodes[dep]?.status;
    if (status && OPEN_NODE_STATUSES.has(status)) deg++;
  }
  return deg;
}

/**
 * Traverses downstream descendants from `rootId` along `adjacency` and transitions eligible nodes to `skipped`.
 * When `setFinishedAt` is provided, stamps `finishedAt` on skipped nodes.
 */
export function skipDownstreamNodes(
  nodes: Record<NodeId, GraphNodeState>,
  adjacency: ReadonlyMap<NodeId, readonly NodeId[]>,
  rootId: NodeId,
  options: { includeActive: boolean; includeCancelled?: boolean; finishedAt?: number }
): NodeId[] {
  const skippedNodeIds: NodeId[] = [];
  const queue: NodeId[] = [rootId];
  const visited = new Set<NodeId>([rootId]);

  for (let head = 0; head < queue.length; head++) {
    const curr = queue[head];
    for (const childId of adjacency.get(curr) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      queue.push(childId);
      const childState = nodes[childId];
      if (!childState) continue;
      const canSkip =
        childState.status === 'pending' ||
        childState.status === 'waiting' ||
        (options.includeActive && childState.status === 'active') ||
        (options.includeCancelled === true && childState.status === 'cancelled');
      if (canSkip) {
        childState.status = 'skipped';
        if (options.finishedAt !== undefined) {
          childState.finishedAt = options.finishedAt;
        }
        skippedNodeIds.push(childId);
      }
    }
  }
  return skippedNodeIds;
}

/** Decrements remaining dependencies on ordering-only (`dependsOn`) children of `sources` and marks newly ready ones `waiting`. */
export function unblockOrderOnlyChildren(
  nodes: Record<NodeId, GraphNodeState>,
  remainingDeps: Map<NodeId, number>,
  orderOnlyChildren: ReadonlyMap<NodeId, readonly NodeId[]>,
  sources: readonly NodeId[]
): NodeId[] {
  const readyNodeIds: NodeId[] = [];
  for (const src of sources) {
    for (const childId of orderOnlyChildren.get(src) ?? []) {
      const childState = nodes[childId];
      if (!childState || childState.status !== 'pending') continue;
      const remaining = (remainingDeps.get(childId) ?? 0) - 1;
      remainingDeps.set(childId, remaining);
      if (remaining <= 0) {
        childState.status = 'waiting';
        readyNodeIds.push(childId);
      }
    }
  }
  return readyNodeIds;
}

/**
 * Restores `skipped` descendants of a retried node back to `pending` when none of their data inputs remain
 * failed/cancelled/skipped, then recomputes `remainingDeps` for restored and affected ordering-only pending nodes.
 */
export function restoreSkippedDescendants(
  state: Pick<GraphExecutionState, 'nodes' | 'graph'>,
  remainingDeps: Map<NodeId, number>,
  children: ReadonlyMap<NodeId, readonly NodeId[]>,
  orderOnlyChildren: ReadonlyMap<NodeId, readonly NodeId[]>,
  rootId: NodeId
): NodeId[] {
  const candidates: NodeId[] = [];
  const seen = new Set<NodeId>([rootId]);
  const queue: NodeId[] = [rootId];
  for (let head = 0; head < queue.length; head++) {
    const curr = queue[head];
    for (const childId of children.get(curr) ?? []) {
      if (seen.has(childId)) continue;
      seen.add(childId);
      queue.push(childId);
      if (state.nodes[childId]?.status === 'skipped') {
        candidates.push(childId);
      }
    }
  }

  const restored: NodeId[] = [];
  const restoredSet = new Set<NodeId>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const cid of candidates) {
      if (restoredSet.has(cid)) continue;
      const node = state.graph.nodes[cid];
      const inputs = node ? getNodeInputs(node) : [];
      const blocked = inputs.some((parentId) => {
        const ps = state.nodes[parentId]?.status;
        return !ps || ps === 'failed' || ps === 'cancelled' || ps === 'skipped';
      });
      if (blocked) continue;
      const cs = state.nodes[cid];
      if (!cs) continue;
      cs.status = 'pending';
      delete cs.error;
      delete cs.errorCode;
      delete cs.startedAt;
      delete cs.finishedAt;
      cs.outputs = [];
      restoredSet.add(cid);
      restored.push(cid);
      changed = true;
    }
  }

  for (const cid of restored) {
    remainingDeps.set(cid, computeNodeInDegree(state, cid));
  }

  const recomputedPending = new Set<NodeId>();
  for (const src of [rootId, ...restored]) {
    for (const childId of orderOnlyChildren.get(src) ?? []) {
      const cs = state.nodes[childId];
      if (cs?.status === 'pending' && !restoredSet.has(childId) && !recomputedPending.has(childId)) {
        recomputedPending.add(childId);
        remainingDeps.set(childId, computeNodeInDegree(state, childId));
      }
    }
  }
  return restored;
}

/** Shared filter predicate for per-user graph listings (status, owner, transient exclusion, tag, keyset cursor). */
export function matchesGraphListFilter(
  state: Pick<GraphExecutionState, 'graphId' | 'ownerUserId' | 'status' | 'createdAt' | 'tag' | 'transientSyncWait'>,
  userId: string,
  statuses?: readonly GraphStatus[],
  options?: GraphListOptions
): boolean {
  if (state.ownerUserId !== userId || state.transientSyncWait) return false;
  if (statuses && !statuses.includes(state.status)) return false;
  if (options?.tag !== undefined && state.tag !== options.tag) return false;
  const before = options?.before;
  if (before) {
    if (state.createdAt > before.createdAt) return false;
    if (state.createdAt === before.createdAt && state.graphId >= before.id) return false;
  }
  return true;
}

/** Descending `(createdAt DESC, graphId DESC)` comparator for per-user graph listings. */
export function compareGraphsDesc(
  a: Pick<GraphExecutionState, 'createdAt' | 'graphId'>,
  b: Pick<GraphExecutionState, 'createdAt' | 'graphId'>
): number {
  const dt = b.createdAt - a.createdAt;
  if (dt !== 0) return dt;
  if (b.graphId > a.graphId) return 1;
  if (b.graphId < a.graphId) return -1;
  return 0;
}
