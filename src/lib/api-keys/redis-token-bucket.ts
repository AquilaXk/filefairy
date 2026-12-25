import type Redis from 'ioredis';
import { TOKEN_BUCKET_RATE_LIMIT_LUA_SCRIPT } from './quota-lua-scripts';
import { createLogger } from '../logger';

const log = createLogger('api-keys/redis-token-bucket');

/** How long a request burst counter lives after the last request it counted, unless the caller sets `ttlSeconds`. */
export const TOKEN_BUCKET_TTL_SECONDS = 3600;
const MAX_TOKEN_BUCKETS = 50_000;
const TOKEN_BUCKET_SWEEP_INTERVAL_MS = 60_000;

export interface TokenBucketOptions {
  capacity?: number;
  refillRate?: number;
  cost?: number;
  ttlSeconds?: number;
}

export interface TokenBucketResult {
  allowed: boolean;
  remainingTokens: number;
  retryAfterMs: number;
  serviceUnavailable?: boolean;
  error?: string;
}

export interface TokenBucketState {
  tokens: number;
  lastRefill: number;
}

/**
 * Evaluates a Redis-backed token bucket (single-key Lua script) and falls back to the provided
 * bounded in-memory map when Redis is not configured. Non-`apikey:` identifiers use `tenantPrefix`
 * so Redis Cluster distributes burst rate limits across slots rather than pinning them to `{keys}`.
 */
export async function evaluateTokenBucketRateLimit(params: {
  redisClient: Redis | null;
  keyPrefix: string;
  tenantPrefix: string;
  identifier: string;
  options: TokenBucketOptions;
  tokenBuckets: Map<string, TokenBucketState>;
  nextSweepAt: number;
  setNextSweepAt: (next: number) => void;
}): Promise<TokenBucketResult> {
  const { redisClient, keyPrefix, tenantPrefix, identifier, options, tokenBuckets } = params;
  const capacity = options.capacity ?? 50;
  const refillRate = options.refillRate ?? 10;
  const cost = options.cost ?? 1;
  const ttl = options.ttlSeconds ?? TOKEN_BUCKET_TTL_SECONDS;
  const now = Date.now();

  if (redisClient) {
    try {
      // `rate:apikey:<id>` must remain in the same slot as `apikeys:<id>` for DELETE_API_KEY_LUA_SCRIPT;
      // other rate buckets (user/ip/anon) are single-key and shard cleanly across cluster slots.
      const prefix = identifier.startsWith('apikey:') ? keyPrefix : tenantPrefix;
      const key = `${prefix}rate:${identifier}`;
      const res = (await redisClient.eval(
        TOKEN_BUCKET_RATE_LIMIT_LUA_SCRIPT,
        1,
        key,
        capacity.toString(),
        refillRate.toString(),
        cost.toString(),
        ttl.toString(),
        now.toString()
      )) as [number, number, number];

      return {
        allowed: res[0] === 1,
        remainingTokens: Number(res[1]),
        retryAfterMs: Number(res[2]),
      };
    } catch (err) {
      log.error('[RedisKeyStore] Redis rate limit Lua failed:', { error: err });
      return {
        allowed: false,
        remainingTokens: 0,
        retryAfterMs: 5000,
        serviceUnavailable: true,
        error: 'Distributed rate limit service is temporarily unavailable',
      };
    }
  }

  const ttlMs = ttl * 1000;
  let state = tokenBuckets.get(identifier);
  if (!state) {
    sweepOrEvictTokenBuckets(tokenBuckets, now, ttlMs, true, params.nextSweepAt, params.setNextSweepAt);
    state = { tokens: capacity, lastRefill: now };
  } else {
    sweepOrEvictTokenBuckets(tokenBuckets, now, ttlMs, false, params.nextSweepAt, params.setNextSweepAt);
    const elapsed = Math.max(0, now - state.lastRefill);
    const replenished = refillRate > 0 ? (elapsed / 1000) * refillRate : 0;
    state.tokens = Math.min(capacity, state.tokens + replenished);
    state.lastRefill = now;
    tokenBuckets.delete(identifier);
  }

  if (state.tokens >= cost) {
    state.tokens -= cost;
    tokenBuckets.set(identifier, state);
    return {
      allowed: true,
      remainingTokens: Math.floor(state.tokens),
      retryAfterMs: 0,
    };
  }
  const needed = cost - state.tokens;
  const retryAfterMs = refillRate > 0 ? Math.ceil((needed / refillRate) * 1000) : ttl * 1000;
  tokenBuckets.set(identifier, state);
  return {
    allowed: false,
    remainingTokens: Math.floor(state.tokens),
    retryAfterMs,
  };
}

function sweepOrEvictTokenBuckets(
  tokenBuckets: Map<string, TokenBucketState>,
  now: number,
  ttlMs: number,
  ensureSlot: boolean,
  nextSweepAt: number,
  setNextSweepAt: (next: number) => void
): void {
  if (now >= nextSweepAt || (ensureSlot && tokenBuckets.size >= MAX_TOKEN_BUCKETS)) {
    setNextSweepAt(now + TOKEN_BUCKET_SWEEP_INTERVAL_MS);
    for (const [k, entry] of tokenBuckets.entries()) {
      if (now - entry.lastRefill > ttlMs) {
        tokenBuckets.delete(k);
      }
    }
  }
  while (ensureSlot && tokenBuckets.size >= MAX_TOKEN_BUCKETS) {
    const oldestKey = tokenBuckets.keys().next().value;
    if (oldestKey === undefined) break;
    tokenBuckets.delete(oldestKey);
  }
}
