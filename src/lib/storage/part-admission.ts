import crypto from 'node:crypto';
import type Redis from 'ioredis';
import { redisKeyStore } from '../api-keys/redis-key-store';
import { hasConfiguredRedis } from '../redis/client-factory';
import type { UploadedPart } from '../types';
import { PART_IN_FLIGHT_STATUS } from '../part-in-flight';
import type { MaybePromise } from './types';

/**
 * The parts of an upload session that are written at once (docs/policy-decisions.md, entries 137 & 322).
 *
 * A part is admitted only while the committed parts, the parts currently in flight, and its own length fit the
 * declared session size, and at most one attempt per part number may run at once (`503` with `Retry-After`).
 *
 * When backed by remote object storage (`storage.kind === 'remote'`), `committed` sizes and `inflight` reservations
 * live in two separate single-slot Redis hashes (`{mp:<digest>}:committed` and `{mp:<digest>}:inflight`) updated via
 * atomic Lua scripts so concurrent replicas never over-admit past `totalSize` and uncommitted reservations never
 * stick to `committed` after a smaller commit or failed stream.
 */

export interface PartStore {
  getUploadedParts(uploadId: string): MaybePromise<ReadonlyArray<{ partNumber: number; size: number }> | undefined>;
  uploadPartStream(
    uploadId: string,
    partNumber: number,
    stream: ReadableStream<Uint8Array>,
    maxPartBytes: number,
    maxTotalBytes: number,
    currentSessionBytes: number
  ): Promise<UploadedPart>;
}

interface SessionLedger {
  stored: Map<number, number>;
  storedTotal: number;
  seededToRedis: Set<number>;
  onTheWay: Map<number, number>;
  usedAt: number;
  loaded: Promise<void>;
}

const HTTP_PAYLOAD_TOO_LARGE = 413;
const IDLE_LEDGER_MS = 60 * 60 * 1000;
const LEDGER_SWEEP_INTERVAL_MS = 60 * 1000;
const DISTRIBUTED_PART_LOCK_TTL_MS = 10 * 60 * 1000;
const DISTRIBUTED_LEDGER_TTL_SECONDS = 86_400;
const PART_IN_FLIGHT_DETAIL = 'This part is still being received from an earlier request. Send it again once that request ends.';
const DISTRIBUTED_ADMISSION_UNAVAILABLE_DETAIL =
  'Upload coordination storage is temporarily unavailable. Retry this part shortly.';

/** Reserved hash field in `inflightKey` tracking O(1) aggregates (`commCount:infCount:committedTotal:boundTotal:minExpMs`). */
const INFLIGHT_META_FIELD = '__meta__';

/**
 * KEYS[1] = `{mp:<digest>}:committed` (Hash: partNumber -> bytes)
 * KEYS[2] = `{mp:<digest>}:inflight`  (Hash: partNumber -> "<token>:<maxBytes>:<expiresAtMs>", plus `__meta__`)
 * ARGV = [partNumber, hasDeclared("1"|"0"), declaredBytes, totalSize, maxPartBytes, token, nowMs, lockTtlMs, ledgerTtlSec]
 * Returns:
 *   { 1, maxBytes, otherStoredBytes } on admit
 *   { -503, 0, 0 } when partNumber is already in flight
 *   { -413, projectedOrZero, 0 } when budget is exceeded
 *
 * Steady-state admission is strictly O(1) and touches only the two declared `KEYS`: `__meta__` in `inflightKey`
 * tracks `committedTotal`, `boundTotal`, `commCount`, `infCount`, and `minExpMs`. As long as `nowMs < minExpMs` and
 * no out-of-band hash writes changed `HLEN`, neither `committedKey` nor `inflightKey` is scanned with `HGETALL`.
 */
const ADMIT_REMOTE_PART_LUA = `
local committedKey = KEYS[1]
local inflightKey = KEYS[2]
local META_FIELD = '${INFLIGHT_META_FIELD}'
local targetPart = ARGV[1]
local hasDeclared = ARGV[2] == '1'
local declaredBytes = tonumber(ARGV[3])
local totalSize = tonumber(ARGV[4])
local maxPartBytes = tonumber(ARGV[5])
local token = ARGV[6]
local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local lockTtlMs = tonumber(ARGV[8])
local ledgerTtlSec = tonumber(ARGV[9])

local function parseInflight(val)
  local sep1 = string.find(val, ':', 1, true)
  local sep2 = sep1 and string.find(val, ':', sep1 + 1, true) or nil
  if not sep1 or not sep2 then return 0, 0 end
  return tonumber(string.sub(val, sep1 + 1, sep2 - 1)) or 0, tonumber(string.sub(val, sep2 + 1)) or 0
end

local function parseMeta(raw)
  if not raw then return nil end
  local a, b, c, d, e = string.match(raw, '^(-?%d+):(-?%d+):(-?%d+):(-?%d+):(-?%d+)$')
  if not a then return nil end
  return tonumber(a), tonumber(b), tonumber(c), tonumber(d), tonumber(e)
end

local curTargetInf = redis.call('HGET', inflightKey, targetPart)
if curTargetInf then
  local _, exp = parseInflight(curTargetInf)
  if exp > nowMs then
    return { -503, 0, 0 }
  end
end

local commLen = redis.call('HLEN', committedKey)
local rawInfLen = redis.call('HLEN', inflightKey)
local metaRaw = redis.call('HGET', inflightKey, META_FIELD)
local hasMeta = metaRaw ~= false and metaRaw ~= nil
local infLen = hasMeta and math.max(0, rawInfLen - 1) or rawInfLen
local mCommCount, mInfCount, committedTotal, boundTotal, minExpMs = parseMeta(metaRaw)

local needFullSync = (mCommCount == nil)
  or (mCommCount ~= commLen)
  or (mInfCount ~= infLen)
  or (committedTotal < 0)
  or (boundTotal < committedTotal)
  or (infLen > 0 and minExpMs <= 0)
  or (infLen == 0 and boundTotal ~= committedTotal)
local needExpirySweep = (not needFullSync) and (infLen > 0) and (minExpMs > 0) and (nowMs >= minExpMs)
if curTargetInf and (not needFullSync) and (not needExpirySweep) then
  -- Expired targetPart existed while minExpMs was stale or 0 (out-of-band overwrite); resync cleanly.
  needFullSync = true
end

if needFullSync then
  committedTotal = 0
  boundTotal = 0
  minExpMs = 0
  local inflightByPart = {}
  local liveInf = 0
  if infLen > 0 then
    local inflightRaw = redis.call('HGETALL', inflightKey)
    for i = 1, #inflightRaw, 2 do
      local p, val = inflightRaw[i], inflightRaw[i + 1]
      if p ~= META_FIELD then
        local infBytes, exp = parseInflight(val)
        if exp > nowMs then
          inflightByPart[p] = infBytes
          liveInf = liveInf + 1
          if minExpMs == 0 or exp < minExpMs then minExpMs = exp end
        else
          redis.call('HDEL', inflightKey, p)
        end
      end
    end
  end
  infLen = liveInf

  local committedByPart = {}
  if commLen > 0 then
    local committedRaw = redis.call('HGETALL', committedKey)
    for i = 1, #committedRaw, 2 do
      local p = committedRaw[i]
      local sz = tonumber(committedRaw[i + 1]) or 0
      committedByPart[p] = sz
      committedTotal = committedTotal + sz
      boundTotal = boundTotal + math.max(sz, inflightByPart[p] or 0)
    end
  end
  for p, infBytes in pairs(inflightByPart) do
    if committedByPart[p] == nil then
      boundTotal = boundTotal + infBytes
    end
  end
elseif needExpirySweep then
  local nextMinExp = 0
  local inflightRaw = redis.call('HGETALL', inflightKey)
  for i = 1, #inflightRaw, 2 do
    local p, val = inflightRaw[i], inflightRaw[i + 1]
    if p ~= META_FIELD then
      local infBytes, exp = parseInflight(val)
      if exp <= nowMs then
        redis.call('HDEL', inflightKey, p)
        infLen = math.max(0, infLen - 1)
        local comm = tonumber(redis.call('HGET', committedKey, p) or '0') or 0
        boundTotal = math.max(0, boundTotal - (math.max(comm, infBytes) - comm))
      elseif nextMinExp == 0 or exp < nextMinExp then
        nextMinExp = exp
      end
    end
  end
  minExpMs = nextMinExp
end

local function persistMeta()
  redis.call('HSET', inflightKey, META_FIELD, tostring(commLen) .. ':' .. tostring(infLen) .. ':' .. tostring(committedTotal) .. ':' .. tostring(boundTotal) .. ':' .. tostring(minExpMs))
  redis.call('EXPIRE', inflightKey, ledgerTtlSec)
  if commLen > 0 then
    redis.call('EXPIRE', committedKey, ledgerTtlSec)
  end
end

local targetCommitted = tonumber(redis.call('HGET', committedKey, targetPart) or '0') or 0
local otherStoredBytes = math.max(0, committedTotal - targetCommitted)
local otherPartsBound = math.max(0, boundTotal - targetCommitted)

local bytes = hasDeclared and declaredBytes or math.min(maxPartBytes, totalSize - otherPartsBound)
if bytes <= 0 then
  persistMeta()
  return { -413, 0, 0 }
end
local projected = otherPartsBound + bytes
if projected > totalSize then
  persistMeta()
  return { -413, projected, 0 }
end

local expAt = nowMs + lockTtlMs
redis.call('HSET', inflightKey, targetPart, token .. ':' .. tostring(bytes) .. ':' .. tostring(expAt))
infLen = infLen + 1
boundTotal = otherPartsBound + math.max(targetCommitted, bytes)
if minExpMs == 0 or expAt < minExpMs then minExpMs = expAt end
persistMeta()
return { 1, bytes, otherStoredBytes }
`;

/**
 * KEYS[1] = `{mp:<digest>}:committed`
 * KEYS[2] = `{mp:<digest>}:inflight`
 * ARGV = [partNumber, token, hasCommitted("1"|"0"), committedBytes, ledgerTtlSec]
 */
const SETTLE_REMOTE_PART_LUA = `
local committedKey = KEYS[1]
local inflightKey = KEYS[2]
local META_FIELD = '${INFLIGHT_META_FIELD}'
local targetPart = ARGV[1]
local token = ARGV[2]
local hasCommitted = ARGV[3] == '1'
local committedBytes = ARGV[4]
local ledgerTtlSec = tonumber(ARGV[5])

local cur = redis.call('HGET', inflightKey, targetPart)
if cur and string.sub(cur, 1, #token + 1) == (token .. ':') then
  local sep1 = string.find(cur, ':', 1, true)
  local sep2 = sep1 and string.find(cur, ':', sep1 + 1, true) or nil
  local oldInfBytes = (sep1 and sep2) and (tonumber(string.sub(cur, sep1 + 1, sep2 - 1)) or 0) or 0
  local oldCommittedRaw = redis.call('HGET', committedKey, targetPart)
  local oldHadComm = oldCommittedRaw ~= false and oldCommittedRaw ~= nil
  local oldComm = oldHadComm and (tonumber(oldCommittedRaw) or 0) or 0
  local oldBound = math.max(oldComm, oldInfBytes)

  local metaRaw = redis.call('HGET', inflightKey, META_FIELD)
  local mCommCount, mInfCount, mCommTotal, mBoundTotal, mMinExp
  if metaRaw then
    local a, b, c, d, e = string.match(metaRaw, '^(-?%d+):(-?%d+):(-?%d+):(-?%d+):(-?%d+)$')
    if a then
      mCommCount, mInfCount, mCommTotal, mBoundTotal, mMinExp = tonumber(a), tonumber(b), tonumber(c), tonumber(d), tonumber(e)
    end
  end

  local preCommLen = redis.call('HLEN', committedKey)
  local rawInfLen = redis.call('HLEN', inflightKey)
  local preInfLen = (metaRaw ~= false and metaRaw ~= nil) and math.max(0, rawInfLen - 1) or rawInfLen
  local metaConsistent = mCommCount ~= nil
    and mCommCount == preCommLen
    and mInfCount == preInfLen
    and mCommTotal >= 0
    and mBoundTotal >= mCommTotal
    and mMinExp > 0

  redis.call('HDEL', inflightKey, targetPart)

  if hasCommitted then
    local newComm = tonumber(committedBytes) or 0
    redis.call('HSET', committedKey, targetPart, committedBytes)
    redis.call('EXPIRE', committedKey, ledgerTtlSec)
    if metaConsistent then
      if not oldHadComm then mCommCount = mCommCount + 1 end
      mInfCount = math.max(0, mInfCount - 1)
      mCommTotal = math.max(0, mCommTotal + (newComm - oldComm))
      mBoundTotal = math.max(0, mBoundTotal + (newComm - oldBound))
      if mInfCount == 0 then mMinExp = 0 end
      redis.call('HSET', inflightKey, META_FIELD, tostring(mCommCount) .. ':' .. tostring(mInfCount) .. ':' .. tostring(mCommTotal) .. ':' .. tostring(mBoundTotal) .. ':' .. tostring(mMinExp))
      redis.call('EXPIRE', inflightKey, ledgerTtlSec)
    elseif metaRaw then
      redis.call('HDEL', inflightKey, META_FIELD)
    end
  elseif metaConsistent then
    mInfCount = math.max(0, mInfCount - 1)
    mBoundTotal = math.max(0, mBoundTotal + (oldComm - oldBound))
    if mInfCount == 0 then mMinExp = 0 end
    redis.call('HSET', inflightKey, META_FIELD, tostring(mCommCount) .. ':' .. tostring(mInfCount) .. ':' .. tostring(mCommTotal) .. ':' .. tostring(mBoundTotal) .. ':' .. tostring(mMinExp))
    redis.call('EXPIRE', inflightKey, ledgerTtlSec)
  elseif metaRaw then
    redis.call('HDEL', inflightKey, META_FIELD)
  end
  return 1
end
return 0
`;

function uploadSessionDigest(uploadId: string): string {
  return crypto.createHash('sha256').update(uploadId).digest('hex').slice(0, 32);
}

function distributedKeysOf(prefix: string, uploadId: string): { committedKey: string; inflightKey: string } {
  const tag = `{mp:${uploadSessionDigest(uploadId)}}`;
  return {
    committedKey: `${prefix}${tag}:committed`,
    inflightKey: `${prefix}${tag}:inflight`,
  };
}

function resolveDistributedRedis(storage: PartStore, override?: Redis | null): Redis | null {
  if (override !== undefined) return override;
  if ((storage as { kind?: string }).kind !== 'remote') return null;
  const client = redisKeyStore.getRedisClient();
  const status = (client as { status?: string } | null)?.status;
  if (!client || (status !== undefined && status !== 'ready')) {
    if (client !== null || (hasConfiguredRedis() && !redisKeyStore.isRedisExplicitlyDisabled())) {
      throw new PartRefusedError(PART_IN_FLIGHT_STATUS, DISTRIBUTED_ADMISSION_UNAVAILABLE_DETAIL);
    }
    return null;
  }
  return client;
}

const ledgers = new Map<string, SessionLedger>();
let nextSweepAt = 0;

export class PartRefusedError extends Error {
  constructor(
    readonly statusCode: typeof HTTP_PAYLOAD_TOO_LARGE | typeof PART_IN_FLIGHT_STATUS,
    message: string
  ) {
    super(message);
  }
}

function sweepIdleLedgers(now: number): void {
  if (now < nextSweepAt) return;
  nextSweepAt = now + LEDGER_SWEEP_INTERVAL_MS;
  for (const [uploadId, ledger] of ledgers) {
    if (ledger.onTheWay.size === 0 && now - ledger.usedAt > IDLE_LEDGER_MS) ledgers.delete(uploadId);
  }
}

function setStoredPart(ledger: SessionLedger, partNumber: number, size: number): void {
  const prev = ledger.stored.get(partNumber) ?? 0;
  ledger.stored.set(partNumber, size);
  ledger.storedTotal += size - prev;
}

async function readStoredParts(storage: PartStore, uploadId: string, ledger: SessionLedger): Promise<void> {
  const parts = (await storage.getUploadedParts(uploadId)) ?? [];
  for (const part of parts) setStoredPart(ledger, part.partNumber, part.size);
}

function ledgerOf(storage: PartStore, uploadId: string): SessionLedger {
  const known = ledgers.get(uploadId);
  if (known) {
    known.usedAt = Date.now();
    return known;
  }
  const ledger: SessionLedger = {
    stored: new Map(),
    storedTotal: 0,
    seededToRedis: new Set(),
    onTheWay: new Map(),
    usedAt: Date.now(),
    loaded: Promise.resolve(),
  };
  ledger.loaded = readStoredParts(storage, uploadId, ledger).catch((error: unknown) => {
    if (ledgers.get(uploadId) === ledger) ledgers.delete(uploadId);
    throw error;
  });
  ledgers.set(uploadId, ledger);
  return ledger;
}

interface PartAdmission {
  maxBytes: number;
  otherStoredBytes: number;
}

function refusalForProjectedBytes(projectedBytes: number, totalSize: number): PartRefusedError {
  if (projectedBytes <= 0) {
    return new PartRefusedError(
      HTTP_PAYLOAD_TOO_LARGE,
      `The other parts of this upload already hold or are bringing the ${totalSize} bytes it declared.`
    );
  }
  return new PartRefusedError(
    HTTP_PAYLOAD_TOO_LARGE,
    `This part would bring the upload to ${projectedBytes} bytes, past the ${totalSize} bytes it declared.`
  );
}

function admitLocally(
  ledger: SessionLedger,
  partNumber: number,
  declaredBytes: number | undefined,
  totalSize: number,
  maxPartBytes: number
): PartAdmission | PartRefusedError {
  if (ledger.onTheWay.has(partNumber)) return new PartRefusedError(PART_IN_FLIGHT_STATUS, PART_IN_FLIGHT_DETAIL);
  const otherStoredBytes = ledger.storedTotal - (ledger.stored.get(partNumber) ?? 0);
  let otherPartsBound = otherStoredBytes;
  for (const [number, inflightBytes] of ledger.onTheWay) {
    if (number === partNumber) continue;
    const storedBytes = ledger.stored.get(number) ?? 0;
    if (inflightBytes > storedBytes) otherPartsBound += inflightBytes - storedBytes;
  }
  const bytes = declaredBytes ?? Math.min(maxPartBytes, totalSize - otherPartsBound);
  if (bytes <= 0) return refusalForProjectedBytes(0, totalSize);
  const projectedBytes = otherPartsBound + bytes;
  if (projectedBytes > totalSize) return refusalForProjectedBytes(projectedBytes, totalSize);
  return { maxBytes: bytes, otherStoredBytes };
}

export interface PartRequest {
  uploadId: string;
  partNumber: number;
  declaredBytes: number | undefined;
  totalSize: number;
  maxPartBytes: number;
  redisClient?: Redis | null;
}

async function seedRedisCommittedFromListParts(
  redis: Redis,
  committedKey: string,
  ledger: SessionLedger
): Promise<void> {
  if (ledger.stored.size === 0) return;
  const pending: Array<[number, number]> = [];
  for (const [pn, sz] of ledger.stored) {
    if (!ledger.seededToRedis.has(pn) && !ledger.onTheWay.has(pn)) pending.push([pn, sz]);
  }
  if (pending.length === 0) return;

  if (typeof (redis as { pipeline?: unknown }).pipeline === 'function') {
    const pipe = redis.pipeline();
    for (const [pn, sz] of pending) {
      pipe.hsetnx(committedKey, String(pn), String(sz));
    }
    pipe.expire(committedKey, DISTRIBUTED_LEDGER_TTL_SECONDS);
    const results = await pipe.exec().catch(() => null);
    if (Array.isArray(results)) {
      for (let i = 0; i < pending.length; i++) {
        const entry = results[i];
        if (Array.isArray(entry) && entry[0] == null) {
          ledger.seededToRedis.add(pending[i]![0]);
        }
      }
    }
    return;
  }

  if (typeof (redis as { hsetnx?: unknown }).hsetnx !== 'function') return;
  const seeded = await Promise.all(
    pending.map(([pn, sz]) =>
      redis
        .hsetnx(committedKey, String(pn), String(sz))
        .then(() => pn)
        .catch(() => null)
    )
  );
  if (typeof (redis as { expire?: unknown }).expire === 'function') {
    await redis.expire(committedKey, DISTRIBUTED_LEDGER_TTL_SECONDS).catch(() => 0);
  }
  for (const pn of seeded) {
    if (pn !== null) ledger.seededToRedis.add(pn);
  }
}

function partAdmissionPrefix(): string {
  return typeof redisKeyStore.getTenantPrefix === 'function'
    ? redisKeyStore.getTenantPrefix()
    : redisKeyStore.getPrefix();
}

export async function receivePart(storage: PartStore, request: PartRequest, body: ReadableStream<Uint8Array>): Promise<UploadedPart> {
  const { uploadId, partNumber, declaredBytes, totalSize, maxPartBytes } = request;
  const ledger = ledgerOf(storage, uploadId);
  await ledger.loaded;

  const redis = resolveDistributedRedis(storage, request.redisClient);
  if (redis && typeof (redis as { eval?: unknown }).eval === 'function') {
    if (ledger.onTheWay.has(partNumber)) throw new PartRefusedError(PART_IN_FLIGHT_STATUS, PART_IN_FLIGHT_DETAIL);
    const { committedKey, inflightKey } = distributedKeysOf(partAdmissionPrefix(), uploadId);
    await seedRedisCommittedFromListParts(redis, committedKey, ledger);

    const token = crypto.randomBytes(16).toString('hex');
    const rawReply = (await redis.eval(
      ADMIT_REMOTE_PART_LUA,
      2,
      committedKey,
      inflightKey,
      String(partNumber),
      declaredBytes === undefined ? '0' : '1',
      String(declaredBytes ?? 0),
      String(totalSize),
      String(maxPartBytes),
      token,
      String(Date.now()),
      String(DISTRIBUTED_PART_LOCK_TTL_MS),
      String(DISTRIBUTED_LEDGER_TTL_SECONDS)
    )) as [number, number, number];

    const [status, valueA, valueB] = rawReply;
    if (status === -503) throw new PartRefusedError(PART_IN_FLIGHT_STATUS, PART_IN_FLIGHT_DETAIL);
    if (status === -413) throw refusalForProjectedBytes(valueA, totalSize);

    const admission: PartAdmission = { maxBytes: Number(valueA), otherStoredBytes: Number(valueB) };
    ledger.onTheWay.set(partNumber, admission.maxBytes);
    let committedSize: number | undefined;
    try {
      const part = await storage.uploadPartStream(uploadId, partNumber, body, admission.maxBytes, totalSize, admission.otherStoredBytes);
      setStoredPart(ledger, partNumber, part.size);
      committedSize = part.size;
      return part;
    } finally {
      try {
        const settleResult = await redis
          .eval(
            SETTLE_REMOTE_PART_LUA,
            2,
            committedKey,
            inflightKey,
            String(partNumber),
            token,
            committedSize === undefined ? '0' : '1',
            String(committedSize ?? 0),
            String(DISTRIBUTED_LEDGER_TTL_SECONDS)
          )
          .catch(() => undefined);
        if (committedSize !== undefined && Number(settleResult) === 1) {
          ledger.seededToRedis.add(partNumber);
        }
      } finally {
        ledger.onTheWay.delete(partNumber);
        ledger.usedAt = Date.now();
        sweepIdleLedgers(ledger.usedAt);
      }
    }
  }

  const admission = admitLocally(ledger, partNumber, declaredBytes, totalSize, maxPartBytes);
  if (admission instanceof PartRefusedError) throw admission;
  ledger.onTheWay.set(partNumber, admission.maxBytes);
  try {
    const part = await storage.uploadPartStream(uploadId, partNumber, body, admission.maxBytes, totalSize, admission.otherStoredBytes);
    setStoredPart(ledger, partNumber, part.size);
    return part;
  } finally {
    ledger.onTheWay.delete(partNumber);
    ledger.usedAt = Date.now();
    sweepIdleLedgers(ledger.usedAt);
  }
}

export function forgetUploadParts(uploadId: string): void {
  ledgers.delete(uploadId);
  const redis = redisKeyStore.getRedisClient();
  const status = (redis as { status?: string } | null)?.status;
  if (redis && (status === undefined || status === 'ready') && typeof (redis as { del?: unknown }).del === 'function') {
    const { committedKey, inflightKey } = distributedKeysOf(partAdmissionPrefix(), uploadId);
    void redis.del(committedKey, inflightKey).catch(() => undefined);
  }
}
