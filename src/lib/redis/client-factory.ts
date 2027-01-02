import Redis, { type RedisOptions } from 'ioredis';
import { readConfigVar } from '../config';

/**
 * Unified Redis connection factory supporting Standalone, Sentinel, and Cluster topologies.
 *
 * Distributed Valkey/Redis deployments require explicit `standalone | sentinel | cluster` mode
 * selection with fail-closed endpoint validation before constructing `ioredis` clients
 * (`Redis` with `{ sentinels, name }` for Sentinel, `new Redis.Cluster(seedNodes, { redisOptions })` for Cluster).
 */

export type RedisTopologyMode = 'standalone' | 'sentinel' | 'cluster';
export type RedisRole = 'state' | 'queue';

export interface HostPortEndpoint {
  host: string;
  port: number;
}

type Env = Readonly<Record<string, string | undefined>>;

const HOST_PORT_PATTERN = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/;

export function parseHostPortEndpoints(raw: string, variableName: string): HostPortEndpoint[] {
  const tokens = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error(`${variableName} must contain at least one host:port endpoint.`);
  }
  return tokens.map((token) => {
    const match = HOST_PORT_PATTERN.exec(token);
    if (!match) {
      throw new Error(`Invalid endpoint "${token}" in ${variableName}; expected host:port.`);
    }
    const rawHost = match[1];
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`Invalid TCP port in ${variableName}: "${token}".`);
    }
    return { host, port };
  });
}

export function resolveRedisMode(env: Env = process.env): RedisTopologyMode {
  const raw = env.REDIS_MODE?.trim();
  if (!raw || raw === 'standalone') return 'standalone';
  if (raw === 'sentinel' || raw === 'cluster') return raw;
  throw new Error(`Unsupported REDIS_MODE "${raw}"; expected standalone, sentinel, or cluster.`);
}

export function resolveRedisUrlForRole(role: RedisRole, env: Env = process.env): string | undefined {
  const roleSpecific = role === 'state' ? env.REDIS_STATE_URL?.trim() : env.REDIS_QUEUE_URL?.trim();
  return roleSpecific || env.REDIS_URL?.trim() || undefined;
}

export function hasConfiguredRedisForRole(role: RedisRole, env: Env = process.env): boolean {
  const mode = resolveRedisMode(env);
  if (mode === 'sentinel' || mode === 'cluster') return true;
  return Boolean(resolveRedisUrlForRole(role, env) || env.REDIS_HOST?.trim());
}

export function hasConfiguredRedis(env: Env = process.env): boolean {
  const mode = resolveRedisMode(env);
  if (mode === 'sentinel' || mode === 'cluster') return true;
  return Boolean(
    env.REDIS_STATE_URL?.trim() ||
      env.REDIS_QUEUE_URL?.trim() ||
      env.REDIS_URL?.trim() ||
      env.REDIS_HOST?.trim()
  );
}

/**
 * Returns true when `state` and `queue` resolve to distinct standalone endpoints (for example
 * `REDIS_STATE_URL` and `REDIS_QUEUE_URL` differ, or one is set alongside a different `REDIS_URL`/`REDIS_HOST`).
 */
export function hasDistinctRedisRoles(env: Env = process.env): boolean {
  const mode = resolveRedisMode(env);
  if (mode !== 'standalone') return false;
  const stateUrl = resolveRedisUrlForRole('state', env);
  const queueUrl = resolveRedisUrlForRole('queue', env);
  if (stateUrl && queueUrl) return stateUrl !== queueUrl;
  return Boolean((stateUrl || queueUrl) && env.REDIS_HOST?.trim());
}

function createSentinelRedisClient(
  baseOptions: RedisOptions,
  env: Env,
  password: string | undefined,
  tlsEnabled: boolean
): Redis {
  const sentinelsRaw = env.REDIS_SENTINELS?.trim();
  const sentinelName = env.REDIS_SENTINEL_NAME?.trim();
  if (!sentinelsRaw) {
    throw new Error('REDIS_SENTINELS is required when REDIS_MODE is sentinel.');
  }
  if (!sentinelName) {
    throw new Error('REDIS_SENTINEL_NAME is required when REDIS_MODE is sentinel.');
  }
  const sentinels = parseHostPortEndpoints(sentinelsRaw, 'REDIS_SENTINELS');
  const sentinelPassword = env.REDIS_SENTINEL_PASSWORD?.trim() || undefined;
  return new Redis({
    ...baseOptions,
    sentinels,
    name: sentinelName,
    ...(password !== undefined ? { password } : {}),
    ...(sentinelPassword !== undefined ? { sentinelPassword } : {}),
    ...(tlsEnabled ? { tls: {}, sentinelTLS: {} } : {}),
  });
}

function createClusterRedisClient(
  baseOptions: RedisOptions,
  env: Env,
  password: string | undefined,
  tlsEnabled: boolean
): Redis {
  const clusterRaw = env.REDIS_CLUSTER_NODES?.trim();
  if (!clusterRaw) {
    throw new Error('REDIS_CLUSTER_NODES is required when REDIS_MODE is cluster.');
  }
  const nodes = parseHostPortEndpoints(clusterRaw, 'REDIS_CLUSTER_NODES');
  const ClusterCtor = Redis.Cluster;
  if (typeof ClusterCtor !== 'function') {
    throw new Error('ioredis Cluster constructor is unavailable in this runtime.');
  }
  // ioredis Cluster implements the command surface of Redis without extending the Redis class type.
  return new ClusterCtor(nodes, {
    lazyConnect: baseOptions.lazyConnect ?? false,
    enableReadyCheck: baseOptions.enableReadyCheck ?? true,
    enableOfflineQueue: baseOptions.enableOfflineQueue ?? false,
    ...(baseOptions.retryStrategy ? { clusterRetryStrategy: baseOptions.retryStrategy } : {}),
    redisOptions: {
      ...baseOptions,
      ...(password !== undefined ? { password } : {}),
      ...(tlsEnabled ? { tls: {} } : {}),
    },
  }) as unknown as Redis;
}

/** Resolves and validates `REDIS_PORT` through the unified configuration schema (default 6379, fail-closed on malformed input). */
export function resolveRedisPort(env: Env = process.env): number {
  return readConfigVar('REDIS_PORT', env) ?? 6379;
}

function createRedisClientWithUrl(
  url: string | undefined,
  baseOptions: RedisOptions,
  env: Env
): Redis {
  const mode = resolveRedisMode(env);
  const password = env.REDIS_PASSWORD?.trim() || undefined;
  const tlsEnabled = readConfigVar('REDIS_TLS', env) ?? false;

  if (mode === 'sentinel') return createSentinelRedisClient(baseOptions, env, password, tlsEnabled);
  if (mode === 'cluster') return createClusterRedisClient(baseOptions, env, password, tlsEnabled);

  if (url) {
    return new Redis(url, baseOptions);
  }

  const host = env.REDIS_HOST?.trim() || '127.0.0.1';
  const port = resolveRedisPort(env);
  return new Redis({
    ...baseOptions,
    host,
    port,
    ...(password !== undefined ? { password } : {}),
    ...(tlsEnabled ? { tls: {} } : {}),
  });
}

export function createConfiguredRedisClientForRole(
  role: RedisRole,
  baseOptions: RedisOptions = {},
  env: Env = process.env
): Redis {
  return createRedisClientWithUrl(resolveRedisUrlForRole(role, env), baseOptions, env);
}

export function createConfiguredRedisClient(baseOptions: RedisOptions = {}, env: Env = process.env): Redis {
  return createRedisClientWithUrl(env.REDIS_URL?.trim(), baseOptions, env);
}
