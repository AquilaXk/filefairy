import crypto from 'node:crypto';
import { redisKeyStore } from './redis-key-store';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_FAILURE_WINDOW_MS = 5 * 60_000;
const CIRCUIT_BASE_COOLDOWN_MS = 60_000;
const CIRCUIT_MAX_COOLDOWN_MS = 15 * 60_000;
const CIRCUIT_REDIS_TTL_MS = CIRCUIT_MAX_COOLDOWN_MS + CIRCUIT_FAILURE_WINDOW_MS;
const CIRCUIT_MAX_ENDPOINTS = 5_000;

export const RECORD_CIRCUIT_FAILURE_LUA = `
local now = tonumber(ARGV[1])
local threshold = tonumber(ARGV[2])
local windowMs = tonumber(ARGV[3])
local baseCooldown = tonumber(ARGV[4])
local maxCooldown = tonumber(ARGV[5])
local ttlMs = tonumber(ARGV[6])

local raw = redis.call('GET', KEYS[1])
local prev = nil
if raw then
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' then
    prev = decoded
  end
end

local prevWindowStart = prev ~= nil and (tonumber(prev.windowStartedAt) or 0) or 0
local prevConsecutive = prev ~= nil and (tonumber(prev.consecutiveFailures) or 0) or 0
local prevTripCount = prev ~= nil and (tonumber(prev.tripCount) or 0) or 0
local prevOpenUntil = prev ~= nil and (tonumber(prev.openUntil) or 0) or 0

local inWindow = prev ~= nil and (now - prevWindowStart) <= windowMs
local isCurrentlyOpen = prev ~= nil and prevOpenUntil > now
local isHalfOpenReTrip = prev ~= nil and prevTripCount > 0 and prevOpenUntil <= now and (now - prevOpenUntil) <= windowMs

local consecutiveFailures = (inWindow or isCurrentlyOpen) and (prevConsecutive + 1) or 1
local tripCount = (isCurrentlyOpen or isHalfOpenReTrip or inWindow) and prevTripCount or 0
local openUntil = (isCurrentlyOpen or inWindow) and prevOpenUntil or 0
local windowStartedAt = inWindow and prevWindowStart or now

if (isHalfOpenReTrip or consecutiveFailures >= threshold) and openUntil <= now then
  tripCount = tripCount + 1
  local shift = math.min(tripCount - 1, 4)
  local cooldown = math.min(maxCooldown, baseCooldown * (2 ^ shift))
  openUntil = now + cooldown
  windowStartedAt = now
end

local nextState = cjson.encode({
  consecutiveFailures = consecutiveFailures,
  windowStartedAt = windowStartedAt,
  openUntil = openUntil,
  tripCount = tripCount,
})
redis.call('SET', KEYS[1], nextState, 'PX', ttlMs)
return nextState
`;

export interface EndpointCircuitState {
  consecutiveFailures: number;
  windowStartedAt: number;
  openUntil: number;
  tripCount: number;
}

function isExpiredCircuitState(state: EndpointCircuitState, now: number): boolean {
  if (state.openUntil > now) return false;
  if (state.tripCount > 0) {
    return now - state.openUntil > CIRCUIT_FAILURE_WINDOW_MS;
  }
  return now - state.windowStartedAt > CIRCUIT_FAILURE_WINDOW_MS;
}

export function normalizeCircuitEndpoint(targetUrl: string): string {
  try {
    const parsed = new URL(targetUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return targetUrl.split('?')[0];
  }
}

export function circuitRedisKey(endpointKey: string): string {
  const hash = crypto.createHash('sha256').update(endpointKey).digest('hex').slice(0, 24);
  return `${redisKeyStore.getPrefix()}wh:cb:${hash}`;
}

/**
 * Distributed per-endpoint circuit breaker backed by atomic Redis Lua transitions,
 * with a bounded in-memory fallback when Redis is unavailable.
 */
export class WebhookCircuitBreaker {
  private readonly localStates = new Map<string, EndpointCircuitState>();

  private touchMemory(endpointKey: string, state: EndpointCircuitState): void {
    this.localStates.delete(endpointKey);
    if (this.localStates.size >= CIRCUIT_MAX_ENDPOINTS) {
      const oldestKey = this.localStates.keys().next().value;
      if (oldestKey !== undefined) this.localStates.delete(oldestKey);
    }
    this.localStates.set(endpointKey, state);
  }

  private readLocal(endpointKey: string, now: number): EndpointCircuitState | null {
    const local = this.localStates.get(endpointKey);
    if (!local) return null;
    if (isExpiredCircuitState(local, now)) {
      this.localStates.delete(endpointKey);
      return null;
    }
    this.touchMemory(endpointKey, local);
    return local;
  }

  public async readState(endpointKey: string, now: number = Date.now()): Promise<EndpointCircuitState | null> {
    const redis = redisKeyStore.getRedisClient();
    if (redis && typeof redis.get === 'function') {
      try {
        const raw = await redis.get(circuitRedisKey(endpointKey));
        if (!raw) {
          this.localStates.delete(endpointKey);
          return null;
        }
        const parsed = JSON.parse(raw) as EndpointCircuitState;
        if (isExpiredCircuitState(parsed, now)) {
          this.localStates.delete(endpointKey);
          return null;
        }
        return parsed;
      } catch {
        return this.readLocal(endpointKey, now);
      }
    }
    return this.readLocal(endpointKey, now);
  }

  public async getOpenRemainingMs(endpointKey: string, now: number = Date.now()): Promise<number> {
    const state = await this.readState(endpointKey, now);
    if (!state || state.openUntil <= now) return 0;
    return state.openUntil - now;
  }

  public async recordSuccess(endpointKey: string): Promise<void> {
    this.localStates.delete(endpointKey);
    const redis = redisKeyStore.getRedisClient();
    if (redis && typeof redis.del === 'function') {
      await redis.del(circuitRedisKey(endpointKey)).catch(() => undefined);
    }
  }

  private computeNext(prev: EndpointCircuitState | null, now: number): EndpointCircuitState {
    const inWindow = prev !== null && now - prev.windowStartedAt <= CIRCUIT_FAILURE_WINDOW_MS;
    const isCurrentlyOpen = prev !== null && prev.openUntil > now;
    const isHalfOpenReTrip =
      prev !== null &&
      prev.tripCount > 0 &&
      prev.openUntil <= now &&
      now - prev.openUntil <= CIRCUIT_FAILURE_WINDOW_MS;
    const consecutiveFailures = inWindow || isCurrentlyOpen ? prev.consecutiveFailures + 1 : 1;
    let tripCount = isCurrentlyOpen || isHalfOpenReTrip || inWindow ? prev.tripCount : 0;
    let openUntil = isCurrentlyOpen || inWindow ? prev.openUntil : 0;
    let windowStartedAt = inWindow ? prev.windowStartedAt : now;
    if ((isHalfOpenReTrip || consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) && openUntil <= now) {
      tripCount += 1;
      const cooldown = Math.min(
        CIRCUIT_MAX_COOLDOWN_MS,
        CIRCUIT_BASE_COOLDOWN_MS * (2 ** Math.min(tripCount - 1, 4))
      );
      openUntil = now + cooldown;
      windowStartedAt = now;
    }
    return {
      consecutiveFailures,
      windowStartedAt,
      openUntil,
      tripCount,
    };
  }

  public async recordFailure(endpointKey: string, now: number = Date.now()): Promise<void> {
    const redis = redisKeyStore.getRedisClient();
    if (redis && typeof redis.eval === 'function') {
      try {
        const raw = await redis.eval(
          RECORD_CIRCUIT_FAILURE_LUA,
          1,
          circuitRedisKey(endpointKey),
          String(now),
          String(CIRCUIT_FAILURE_THRESHOLD),
          String(CIRCUIT_FAILURE_WINDOW_MS),
          String(CIRCUIT_BASE_COOLDOWN_MS),
          String(CIRCUIT_MAX_COOLDOWN_MS),
          String(CIRCUIT_REDIS_TTL_MS)
        );
        if (typeof raw === 'string') {
          this.touchMemory(endpointKey, JSON.parse(raw) as EndpointCircuitState);
        }
        return;
      } catch {
        // Fall back to in-memory state when Redis eval fails.
      }
    }
    const prev = await this.readState(endpointKey, now);
    const next = this.computeNext(prev, now);
    this.touchMemory(endpointKey, next);
    if (redis && typeof redis.set === 'function') {
      await redis.set(circuitRedisKey(endpointKey), JSON.stringify(next), 'PX', CIRCUIT_REDIS_TTL_MS).catch(() => undefined);
    }
  }
}
