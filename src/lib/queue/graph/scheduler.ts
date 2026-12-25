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
type BoundMethodEntry = { raw: (...args: unknown[]) => unknown; bound: (...args: unknown[]) => unknown };
const boundMethodCache = new WeakMap<IGraphScheduler, Map<PropertyKey, BoundMethodEntry>>();

function getBoundPrototypeMethod(
  instance: IGraphScheduler,
  prop: PropertyKey,
  fn: (...args: unknown[]) => unknown
): (...args: unknown[]) => unknown {
  let methods = boundMethodCache.get(instance);
  if (!methods) {
    methods = new Map();
    boundMethodCache.set(instance, methods);
  }
  const cached = methods.get(prop);
  if (cached && cached.raw === fn) {
    return cached.bound;
  }
  const bound = fn.bind(instance) as (...args: unknown[]) => unknown;
  methods.set(prop, { raw: fn, bound });
  return bound;
}

/**
 * Returns the process-wide default graph scheduler, constructing it lazily on first access.
 *
 * Lazy construction breaks the module initialization cycle
 * (`redis-scheduler.ts` -> `node-jobs.ts` -> `conversion-queue.ts` -> `node-executor.ts` -> `scheduler.ts`)
 * that otherwise throws `TypeError: RedisGraphScheduler is not a constructor` when a caller imports
 * `redis-scheduler.ts` before `scheduler.ts` while Redis is configured.
 */
export function getGraphScheduler(): IGraphScheduler {
  if (!defaultGraphScheduler) {
    defaultGraphScheduler = createGraphScheduler();
  }
  return defaultGraphScheduler;
}

export const graphScheduler: IGraphScheduler = new Proxy({} as IGraphScheduler, {
  get(_target, prop) {
    const instance = getGraphScheduler();
    const value = Reflect.get(instance, prop, instance);
    if (typeof value === 'function' && !Object.prototype.hasOwnProperty.call(instance, prop)) {
      return getBoundPrototypeMethod(instance, prop, value as (...args: unknown[]) => unknown);
    }
    return value;
  },
  set(_target, prop, value) {
    const instance = getGraphScheduler();
    return Reflect.set(instance, prop, value, instance);
  },
  has(_target, prop) {
    return Reflect.has(getGraphScheduler(), prop);
  },
  ownKeys() {
    return Reflect.ownKeys(getGraphScheduler());
  },
  getOwnPropertyDescriptor(target, prop) {
    const descriptor = Reflect.getOwnPropertyDescriptor(getGraphScheduler(), prop);
    if (descriptor && !descriptor.configurable && !Object.prototype.hasOwnProperty.call(target, prop) && Object.isExtensible(target)) {
      Reflect.defineProperty(target, prop, descriptor);
    }
    return descriptor;
  },
  defineProperty(target, prop, descriptor) {
    const ok = Reflect.defineProperty(getGraphScheduler(), prop, descriptor);
    if (ok && descriptor.configurable === false && Object.isExtensible(target)) {
      Reflect.defineProperty(target, prop, descriptor);
    }
    return ok;
  },
  deleteProperty(target, prop) {
    const ok = Reflect.deleteProperty(getGraphScheduler(), prop);
    if (ok && Object.prototype.hasOwnProperty.call(target, prop)) {
      Reflect.deleteProperty(target, prop);
    }
    return ok;
  },
  getPrototypeOf() {
    return Reflect.getPrototypeOf(getGraphScheduler());
  },
});
