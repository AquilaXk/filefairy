import type { GraphNode, NodeId } from './types';

// Graph validation has one implementation, shared by the API and the queue scheduler.
export {
  validateJobGraph as validateGraph,
  assertValidJobGraph as assertValidGraph,
  JobGraphValidationError as GraphValidationError,
} from '@/lib/jobs/graph';

export function getNodeInputs(node: GraphNode): NodeId[] {
  if ('input' in node && node.input) {
    if (Array.isArray(node.input)) {
      return node.input;
    }
    return [node.input];
  }
  return [];
}

/** Ordering-only upstream node IDs from `dependsOn` / `depends_on`. */
export function getNodeDependsOn(node: GraphNode): NodeId[] {
  const raw = (node as { dependsOn?: unknown; depends_on?: unknown }).dependsOn ?? (node as { depends_on?: unknown }).depends_on;
  if (typeof raw === 'string' && raw.length > 0) return [raw];
  if (Array.isArray(raw)) return raw.filter((v): v is NodeId => typeof v === 'string' && v.length > 0);
  return [];
}

/** Distinct upstream node IDs that must complete before `node` can start (`input` union `dependsOn`). */
export function getNodeAllDependencies(node: GraphNode): NodeId[] {
  const seen = new Set<NodeId>();
  const all: NodeId[] = [];
  for (const id of [...getNodeInputs(node), ...getNodeDependsOn(node)]) {
    if (!seen.has(id)) {
      seen.add(id);
      all.push(id);
    }
  }
  return all;
}
