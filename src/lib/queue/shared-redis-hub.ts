import type Redis from 'ioredis';
import { createConfiguredRedisClientForRole } from '../redis/client-factory';

export type QueueChannelMessageHandler = (message: string) => void;

export interface GraphTerminalEvent {
  graphId: string;
  status: string;
}

export type GraphEventListener = (event: GraphTerminalEvent) => void;

interface GraphEventChannelEntry {
  readonly byGraphId: Map<string, Set<GraphEventListener>>;
  readonly handle: SharedQueueRedisHandle;
  readonly handler: QueueChannelMessageHandler;
}

function parseGraphTerminalEvent(message: string): GraphTerminalEvent | null {
  try {
    const parsed = JSON.parse(message) as { graphId?: unknown; status?: unknown };
    if (typeof parsed.graphId !== 'string' || typeof parsed.status !== 'string') return null;
    return { graphId: parsed.graphId, status: parsed.status };
  } catch {
    return null;
  }
}

export interface SharedQueueRedisHandle {
  readonly client: Redis;
  subscribe(channel: string, handler: QueueChannelMessageHandler): void;
  unsubscribe(channel: string, handler: QueueChannelMessageHandler): void;
  release(): Promise<void>;
}

/**
 * Process-wide shared Redis command client + single multi-channel Pub/Sub subscriber for default-configured
 * queue adapters (`conversionQueue` + `resourceQueues.*`) and graph terminal event channels. Collapses
 * multi-queue and graph Pub/Sub sockets down to 2 TCP sockets while routing messages in O(1).
 */
export class SharedQueueRedisHub {
  private client: Redis | null = null;
  private subClient: Redis | null = null;
  private refCount = 0;
  private readonly channels = new Map<string, Set<QueueChannelMessageHandler>>();
  private readonly graphChannels = new Map<string, GraphEventChannelEntry>();
  private readonly createClient: () => Redis;

  constructor(createClient?: () => Redis) {
    this.createClient =
      createClient ??
      (() => createConfiguredRedisClientForRole('queue', { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1 }));
  }

  acquire(): SharedQueueRedisHandle {
    const existingStatus = (this.client as { status?: string } | null)?.status;
    if (!this.client || existingStatus === 'end') {
      const client = this.createClient();
      client.setMaxListeners?.(32);
      // Always keep a hub-level error listener so detaching adapter listeners or shutting down
      // never triggers Node/ioredis `Unhandled error event`.
      client.on?.('error', () => undefined);
      client.on?.('ready', () => {
        if (this.client === client && this.channels.size > 0) {
          this.ensureSubClient();
        }
      });
      if (typeof (client as { connect?: unknown }).connect === 'function') {
        const status = (client as { status?: string }).status;
        if (status === 'wait' || status === undefined) {
          client.connect().catch(() => undefined);
        }
      }
      this.client = client;
    }

    const acquiredClient = this.client;
    this.refCount += 1;
    let released = false;

    return {
      client: acquiredClient,
      subscribe: (channel, handler) => {
        if (released || this.client !== acquiredClient) return;
        let handlers = this.channels.get(channel);
        const isNewChannel = !handlers;
        if (!handlers) {
          handlers = new Set();
          this.channels.set(channel, handlers);
        }
        handlers.add(handler);
        const cmdStatus = (this.client as { status?: string }).status;
        if (cmdStatus !== 'ready' && cmdStatus !== undefined) {
          // Defer subscriber duplication until the command client reaches `ready`, then batch-subscribe all channels.
          return;
        }
        const subscribedAllOnCreate = this.ensureSubClient();
        if (!subscribedAllOnCreate && isNewChannel && this.subClient) {
          const status = (this.subClient as { status?: string }).status;
          if (status === 'ready' || status === undefined) {
            this.subClient.subscribe(channel).catch(() => undefined);
          }
        }
      },
      unsubscribe: (channel, handler) => {
        if (this.client !== acquiredClient) return;
        const handlers = this.channels.get(channel);
        if (!handlers) return;
        handlers.delete(handler);
        if (handlers.size === 0) {
          this.channels.delete(channel);
          const subStatus = (this.subClient as { status?: string } | null)?.status;
          if (this.subClient && (subStatus === 'ready' || subStatus === undefined)) {
            this.subClient.unsubscribe(channel).catch(() => undefined);
          }
        }
      },
      release: async () => {
        if (released) return;
        released = true;
        if (this.client !== acquiredClient) return;
        this.refCount = Math.max(0, this.refCount - 1);
        if (this.refCount === 0) {
          await this.shutdown();
        }
      },
    };
  }

  /** Returns true when a fresh subscriber client was created and immediately subscribed all registered channels. */
  private ensureSubClient(): boolean {
    const existingSubStatus = (this.subClient as { status?: string } | null)?.status;
    if (this.subClient && existingSubStatus !== 'end') return false;
    if (existingSubStatus === 'end') {
      this.subClient = null;
    }
    if (!this.client || typeof this.client.duplicate !== 'function') return false;
    try {
      const sub = this.client.duplicate();
      this.subClient = sub;
      sub.on?.('error', () => undefined);
      const subscribeAll = () => {
        if (this.subClient !== sub) return;
        const names = Array.from(this.channels.keys());
        if (names.length > 0) {
          sub.subscribe(...names).catch(() => undefined);
        }
      };
      sub.on?.('ready', subscribeAll);
      sub.on('message', (channel: string, message: string) => {
        if (this.subClient !== sub) return;
        const handlers = this.channels.get(channel);
        if (!handlers) return;
        for (const handler of handlers) {
          handler(message);
        }
      });
      const subStatus = (sub as { status?: string }).status;
      if (subStatus === 'wait' && typeof (sub as { connect?: unknown }).connect === 'function') {
        sub.connect().catch(() => undefined);
        return false;
      }
      if (subStatus === 'ready' || subStatus === undefined) {
        subscribeAll();
        return true;
      }
      return false;
    } catch {
      this.subClient = null;
      return false;
    }
  }

  private async closeClient(client: Redis | null): Promise<void> {
    if (!client) return;
    const status = (client as { status?: string }).status;
    if (status === 'ready' || status === 'connect' || status === undefined) {
      await client.quit().catch(() => undefined);
    }
    if (typeof (client as { disconnect?: unknown }).disconnect === 'function') {
      try {
        (client as { disconnect: (reconnect?: boolean) => void }).disconnect(false);
      } catch {
        // Already closed.
      }
    }
  }

  /**
   * Subscribes to terminal graph events on `channel` (e.g. `${keyPrefix}graph:events`) routed in O(1) by `graphId`,
   * reusing the single shared Pub/Sub socket (0 extra TCP connections). Attaches lazily on the first listener and
   * detaches + releases the shared handle when the last listener for `channel` unsubscribes.
   */
  subscribeGraphEvent(channel: string, graphId: string, listener: GraphEventListener): () => void {
    let entry = this.graphChannels.get(channel);
    if (!entry) {
      const byGraphId = new Map<string, Set<GraphEventListener>>();
      const handle = this.acquire();
      const handler: QueueChannelMessageHandler = (message) => {
        const event = parseGraphTerminalEvent(message);
        if (!event) return;
        const listeners = byGraphId.get(event.graphId);
        if (!listeners || listeners.size === 0) return;
        for (const fn of [...listeners]) {
          fn(event);
        }
      };
      entry = { byGraphId, handle, handler };
      this.graphChannels.set(channel, entry);
      handle.subscribe(channel, handler);
    }

    let listeners = entry.byGraphId.get(graphId);
    if (!listeners) {
      listeners = new Set();
      entry.byGraphId.set(graphId, listeners);
    }
    listeners.add(listener);

    let active = true;
    const capturedEntry = entry;
    return () => {
      if (!active) return;
      active = false;
      const current = capturedEntry.byGraphId.get(graphId);
      if (current) {
        current.delete(listener);
        if (current.size === 0) {
          capturedEntry.byGraphId.delete(graphId);
        }
      }
      if (capturedEntry.byGraphId.size === 0 && this.graphChannels.get(channel) === capturedEntry) {
        this.graphChannels.delete(channel);
        capturedEntry.handle.unsubscribe(channel, capturedEntry.handler);
        void capturedEntry.handle.release().catch(() => undefined);
      }
    };
  }

  private async shutdown(): Promise<void> {
    const sub = this.subClient;
    const cmd = this.client;
    this.subClient = null;
    this.client = null;
    this.channels.clear();
    this.graphChannels.clear();
    await this.closeClient(sub);
    await this.closeClient(cmd);
  }
}

const defaultSharedQueueRedisHub = new SharedQueueRedisHub();

export function acquireSharedQueueRedis(): SharedQueueRedisHandle {
  return defaultSharedQueueRedisHub.acquire();
}

export function subscribeSharedGraphEvents(
  channel: string,
  graphId: string,
  listener: GraphEventListener
): () => void {
  return defaultSharedQueueRedisHub.subscribeGraphEvent(channel, graphId, listener);
}
