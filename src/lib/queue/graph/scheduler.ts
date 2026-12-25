import type Redis from 'ioredis';
import { createConfiguredRedisClientForRole, hasConfiguredRedisForRole } from '../../redis/client-factory';
import type { IGraphScheduler } from './scheduler-types';
import { InMemoryGraphScheduler } from './in-memory-scheduler';
import { RedisGraphScheduler } from './redis-scheduler';

export * from './scheduler-types';
export * from './in-memory-scheduler';
export * from './redis-scheduler';
export * from './lua-scripts';

/** The client of the configured Redis (Standalone, Sentinel, or Cluster). */
function connectFromEnvironment(): Redis {
  return createConfiguredRedisClientForRole('queue', { maxRetriesPerRequest: 1, lazyConnect: true });
}

export function createGraphScheduler(options?: {
  distributed?: boolean;
  redisClient?: Redis;
  keyPrefix?: string;
}): IGraphScheduler {
  const shouldUseDistributed =
    options?.distributed ??
    Boolean(options?.redisClient || hasConfiguredRedisForRole('queue'));

  if (shouldUseDistributed) {
    return new RedisGraphScheduler({
      redisClient: options?.redisClient || connectFromEnvironment(),
      keyPrefix: options?.keyPrefix,
      useSharedPubSub: !options?.redisClient,
    });
  }

  return new InMemoryGraphScheduler();
}

let defaultGraphScheduler: IGraphScheduler | null = null;

/**
 * Returns the process-wide default graph scheduler, constructing it lazily on first access so
 * runtime Redis configuration changes in tests or process bootstrap are respected.
 */
export function getGraphScheduler(): IGraphScheduler {
  if (!defaultGraphScheduler) {
    defaultGraphScheduler = createGraphScheduler();
  }
  return defaultGraphScheduler;
}

/**
 * Plain forwarding facade over `getGraphScheduler()`.
 * Avoids `Proxy`/`Reflect` traps while keeping `vi.spyOn(graphScheduler, ...)` test compatibility.
 */
export const graphScheduler: Required<IGraphScheduler> = {
  initGraph(graphId, graph, meta) {
    return getGraphScheduler().initGraph(graphId, graph, meta);
  },
  onNodeStarted(graphId, nodeId) {
    return getGraphScheduler().onNodeStarted(graphId, nodeId);
  },
  queueReadyNodes(graphId) {
    return getGraphScheduler().queueReadyNodes(graphId);
  },
  onNodeCompleted(graphId, nodeId, outputs, actualUnits, metadata) {
    return getGraphScheduler().onNodeCompleted(graphId, nodeId, outputs, actualUnits, metadata);
  },
  onNodeFailed(graphId, nodeId, error, errorCode) {
    return getGraphScheduler().onNodeFailed(graphId, nodeId, error, errorCode);
  },
  getGraphState(graphId) {
    return getGraphScheduler().getGraphState(graphId);
  },
  getGraphWaitSnapshot(graphId) {
    const scheduler = getGraphScheduler();
    if (scheduler.getGraphWaitSnapshot) {
      return scheduler.getGraphWaitSnapshot(graphId);
    }
    return graphScheduler.getGraphState(graphId).then((state) =>
      state ? { status: state.status, ownerUserId: state.ownerUserId } : undefined
    );
  },
  recoverStart(graphId) {
    return getGraphScheduler().recoverStart(graphId);
  },
  cancelGraph(graphId, reason) {
    return getGraphScheduler().cancelGraph(graphId, reason);
  },
  getNodeOutputs(graphId, nodeIds) {
    return getGraphScheduler().getNodeOutputs(graphId, nodeIds);
  },
  graphsOfUser(userId, options) {
    return getGraphScheduler().graphsOfUser(userId, options);
  },
  listGraphsOfUser(userId, limit, statuses, options) {
    return getGraphScheduler().listGraphsOfUser(userId, limit, statuses, options);
  },
  listGraphSummariesOfUser(userId, limit, statuses, options) {
    const scheduler = getGraphScheduler();
    if (scheduler.listGraphSummariesOfUser) {
      return scheduler.listGraphSummariesOfUser(userId, limit, statuses, options);
    }
    return graphScheduler.listGraphsOfUser(userId, limit, statuses, options);
  },
  deleteGraph(graphId) {
    return getGraphScheduler().deleteGraph(graphId);
  },
  subscribeToGraphEvents(graphId, cb) {
    const scheduler = getGraphScheduler();
    return scheduler.subscribeToGraphEvents ? scheduler.subscribeToGraphEvents(graphId, cb) : () => {};
  },
  cancelGraphNode(graphId, nodeId, reason) {
    const scheduler = getGraphScheduler();
    if (!scheduler.cancelGraphNode) {
      throw new Error('Graph node cancellation is not supported by the active scheduler.');
    }
    return scheduler.cancelGraphNode(graphId, nodeId, reason);
  },
  retryGraphNode(graphId, nodeId) {
    const scheduler = getGraphScheduler();
    if (!scheduler.retryGraphNode) {
      throw new Error('Graph node retry is not supported by the active scheduler.');
    }
    return scheduler.retryGraphNode(graphId, nodeId);
  },
};
