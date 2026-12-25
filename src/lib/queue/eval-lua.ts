import crypto from 'node:crypto';
import type Redis from 'ioredis';
import type { ChainableCommander } from 'ioredis';
import { isClusterRedis } from '../redis/cluster-ops';
import { whenReady } from '../redis/when-ready';

const sha1ByScript = new Map<string, string>();
const loadedByClient = new WeakMap<object, Set<string>>();
const preloadedClusterMastersByClient = new WeakMap<object, Set<string>>();

type ClusterCapableRedis = Redis & {
  nodes?: (role: 'master' | 'slave' | 'all') => Redis[] | Promise<Redis[]>;
};

function supportsEvalsha(client: Redis): boolean {
  return typeof (client as Partial<Pick<Redis, 'evalsha'>>).evalsha === 'function';
}

function supportsScriptLoad(client: Redis): boolean {
  return typeof (client as Partial<Pick<Redis, 'script'>>).script === 'function';
}

function hasClusterNodes(client: ClusterCapableRedis): client is Redis & { nodes: (role: 'master' | 'slave' | 'all') => Redis[] | Promise<Redis[]> } {
  return typeof client.nodes === 'function';
}

/**
 * Returns the lowercase hex SHA-1 digest Redis assigns to `script` in its Lua script cache
 * (`src/eval.c` `sha1hex`), memoized per distinct script string.
 */
export function luaScriptSha1(script: string): string {
  const cached = sha1ByScript.get(script);
  if (cached) return cached;
  const digest = crypto.createHash('sha1').update(script, 'utf8').digest('hex'); // NOSONAR S4790: Redis EVALSHA script cache key (src/eval.c sha1hex), not a security control
  sha1ByScript.set(script, digest);
  return digest;
}

/** True when a Redis error reports a missing script cache entry (`NOSCRIPT`). */
export function isNoScriptError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('NOSCRIPT');
}

function hasLoadedSha(cache: WeakMap<object, Set<string>>, client: object, sha: string): boolean {
  return Boolean(cache.get(client)?.has(sha));
}

function markLoadedSha(cache: WeakMap<object, Set<string>>, client: object, sha: string): void {
  let loaded = cache.get(client);
  if (!loaded) {
    loaded = new Set<string>();
    cache.set(client, loaded);
  }
  loaded.add(sha);
}

function clearLoadedSha(client: object, sha: string): void {
  loadedByClient.get(client)?.delete(sha);
  preloadedClusterMastersByClient.get(client)?.delete(sha);
}

/**
 * Executes a queue Lua script via `EVALSHA` first and falls back to `EVAL` on `NOSCRIPT`
 * (populating Redis's script cache atomically for subsequent `EVALSHA` calls). Unit-test doubles
 * that stub only `eval` continue via `client.eval`.
 */
export async function evalQueueLua(
  client: Redis,
  script: string,
  numKeys: number,
  ...args: (string | number)[]
): Promise<unknown> {
  if (!supportsEvalsha(client)) {
    return client.eval(script, numKeys, ...args);
  }
  const sha = luaScriptSha1(script);
  try {
    const result = await client.evalsha(sha, numKeys, ...args);
    markLoadedSha(loadedByClient, client, sha);
    return result;
  } catch (err) {
    if (!isNoScriptError(err)) {
      throw err;
    }
    clearLoadedSha(client, sha);
    const result = await client.eval(script, numKeys, ...args);
    markLoadedSha(loadedByClient, client, sha);
    return result;
  }
}

/**
 * Ensures `script` has been loaded into Redis before a multi-command pipeline runs `EVALSHA`
 * batches, avoiding `N` parallel `NOSCRIPT` replies on a cold connection.
 */
export async function ensureQueueLuaLoaded(client: Redis, script: string): Promise<string> {
  const sha = luaScriptSha1(script);
  if (!supportsEvalsha(client)) {
    return sha;
  }
  if (isClusterRedis(client)) {
    if (hasLoadedSha(preloadedClusterMastersByClient, client, sha)) {
      return sha;
    }
    const c = client as { once?: unknown; off?: unknown; status?: unknown; connect?: unknown };
    if (
      typeof c.once === 'function' &&
      typeof c.off === 'function' &&
      typeof c.status === 'string' &&
      (c.status !== 'wait' || typeof c.connect === 'function')
    ) {
      await whenReady(client);
    }
    const clusterClient: ClusterCapableRedis = client;
    if (hasClusterNodes(clusterClient)) {
      const masters = await Promise.resolve(clusterClient.nodes('master'));
      const loaders = masters.filter((node) => supportsScriptLoad(node));
      if (loaders.length > 0) {
        await Promise.all(loaders.map((node) => node.script('LOAD', script)));
        markLoadedSha(preloadedClusterMastersByClient, client, sha);
      }
      return sha;
    }
  }
  if (!hasLoadedSha(loadedByClient, client, sha) && supportsScriptLoad(client)) {
    await client.script('LOAD', script);
    markLoadedSha(loadedByClient, client, sha);
  }
  return sha;
}

export interface PipelineLuaCall {
  numKeys: number;
  args: (string | number)[];
}

export interface PipelineEvalQueueLuaOptions {
  script: string;
  prefix?: (pipeline: ChainableCommander) => number;
  calls: readonly PipelineLuaCall[];
}

/**
 * Executes optional prefix commands plus a batch of identical-script Lua calls in one Redis
 * pipeline using `EVALSHA`, recovering automatically via `EVAL` if Redis flushed its
 * script cache between `SCRIPT LOAD` and pipeline execution.
 */
export async function execPipelineEvalQueueLua(
  client: Redis,
  options: PipelineEvalQueueLuaOptions
): Promise<unknown[]> {
  const { script, prefix, calls } = options;
  if (calls.length === 0 && !prefix) return [];

  const canEvalsha = supportsEvalsha(client);
  const sha = canEvalsha && calls.length > 0 ? await ensureQueueLuaLoaded(client, script) : '';

  const pipeline = client.pipeline();
  const prefixCount = prefix ? prefix(pipeline) : 0;
  for (const call of calls) {
    if (canEvalsha) {
      pipeline.evalsha(sha, call.numKeys, ...call.args);
    } else {
      pipeline.eval(script, call.numKeys, ...call.args);
    }
  }

  const raw = (await pipeline.exec()) ?? [];
  const expectedReplies = prefixCount + calls.length;
  if (raw.length !== expectedReplies) {
    throw new Error(`Redis EVALSHA pipeline returned ${raw.length} replies for ${expectedReplies} commands.`);
  }
  for (let i = 0; i < prefixCount; i++) {
    const [err] = raw[i] ?? [];
    if (err) throw err;
  }

  const answers: unknown[] = new Array(calls.length);
  const missedIndices: number[] = [];
  for (let i = 0; i < calls.length; i++) {
    const [err, reply] = raw[prefixCount + i] ?? [];
    if (err) {
      if (canEvalsha && isNoScriptError(err)) {
        missedIndices.push(i);
      } else {
        throw err;
      }
    } else {
      answers[i] = reply;
    }
  }

  if (missedIndices.length > 0) {
    clearLoadedSha(client, sha);
    const retry = client.pipeline();
    for (const callIdx of missedIndices) {
      const call = calls[callIdx];
      retry.eval(script, call.numKeys, ...call.args);
    }
    const retryRaw = (await retry.exec()) ?? [];
    if (retryRaw.length !== missedIndices.length) {
      throw new Error(`Redis EVALSHA retry pipeline returned ${retryRaw.length} replies for ${missedIndices.length} commands.`);
    }
    missedIndices.forEach((callIdx, pos) => {
      const [err, reply] = retryRaw[pos] ?? [];
      if (err) throw err;
      answers[callIdx] = reply;
    });
    if (!isClusterRedis(client)) {
      markLoadedSha(loadedByClient, client, sha);
    }
  }

  return answers;
}
