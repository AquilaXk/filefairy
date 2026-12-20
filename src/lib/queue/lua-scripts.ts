/**
 * Atomic Lua scripts for the job hashes, bounded log lists, and time/state indices of a Redis queue
 * (src/lib/queue/bullmq-engine.ts). Each script takes its keys in KEYS and its values in ARGV, as the comment at its top lists them.
 *
 * `KEEP_NEWEST_ENDED_LUA_SCRIPT`, `REMOVE_AGED_ENDED_LUA_SCRIPT`, and `APPEND_JOB_LOG_LUA_SCRIPT` enforce bounded
 * sorted-set retention (`ZREMRANGEBYRANK`/`ZREMRANGEBYSCORE`) and bounded list log writes (`RPUSH` + `LTRIM`).
 */

const USER_STATE_INDEX_LUA_FUNCTIONS = `
local function queuePrefixFromSuffixKey(key, suffix)
  local at = #key - #suffix + 1
  if at >= 1 and string.sub(key, at) == suffix then
    return string.sub(key, 1, at - 1)
  end
  return nil
end

local function byStateOwnerAndScore(jobKey, queuePrefix, jobId)
  if not queuePrefix then return nil, nil end
  local uid = redis.call('HGET', jobKey, 'userId')
  if uid == false then
    local raw = redis.call('HGET', jobKey, 'data')
    if not raw or raw == '' then return nil, nil end
    local ok, decoded = pcall(cjson.decode, raw)
    if not ok or type(decoded) ~= 'table' then return nil, nil end
    uid = decoded.userId
  end
  if type(uid) ~= 'string' or uid == '' then return nil, nil end
  local score = tonumber(redis.call('ZSCORE', queuePrefix .. ':user_jobs:' .. uid, jobId))
  if not score then
    score = tonumber(redis.call('HGET', jobKey, 'timestamp')) or 0
  end
  return uid, score
end

local function syncByState(queuePrefix, jobKey, jobId, oldState, newState)
  local uid, score = byStateOwnerAndScore(jobKey, queuePrefix, jobId)
  if not uid then return end
  if oldState then
    redis.call('ZREM', queuePrefix .. ':by_state:' .. uid .. ':' .. oldState, jobId)
  end
  if newState then
    redis.call('ZADD', queuePrefix .. ':by_state:' .. uid .. ':' .. newState, score, jobId)
  end
end

-- The caller passes the job's user index (<queuePrefix>:user_jobs:<uid>), so the owner is read from its name and the job hash is not read.
local function removeFromAllByState(queuePrefix, userIndexKey, jobId)
  if not queuePrefix then return end
  local owned = queuePrefix .. ':user_jobs:'
  if string.sub(userIndexKey, 1, #owned) ~= owned then return end
  local uid = string.sub(userIndexKey, #owned + 1)
  if uid == '' then return end
  for _, st in ipairs({ 'waiting', 'delayed', 'active', 'completed', 'failed', 'cancelled' }) do
    redis.call('ZREM', queuePrefix .. ':by_state:' .. uid .. ':' .. st, jobId)
  end
end
`;

// Per-tenant waiting subqueues (<queuePrefix>:fair_wait:<tenantKey>), active tenant index
// (<queuePrefix>:fair_tenants, scored by each tenant's lowest waiting score), and round-robin
// turn counters (<queuePrefix>:fair_turn, <queuePrefix>:fair_seq). All keys share the queue's
// {queue} hash tag for Redis Cluster slot affinity.
const FAIR_WAIT_LUA_HELPERS = `
local function tenantKeyOfJob(jobKey)
  local uid = redis.call('HGET', jobKey, 'userId')
  if uid == false then
    local raw = redis.call('HGET', jobKey, 'data')
    if raw and raw ~= '' then
      local okData, decoded = pcall(cjson.decode, raw)
      uid = (okData and type(decoded) == 'table' and type(decoded.userId) == 'string') and decoded.userId or ''
    else
      uid = ''
    end
  end
  if type(uid) == 'string' and uid ~= '' then
    return 'u:' .. uid
  end
  return 'a'
end

local function refreshFairTenantHead(queuePrefix, tenantKey)
  if not queuePrefix or not tenantKey then return end
  local subKey = queuePrefix .. ':fair_wait:' .. tenantKey
  local tenantsKey = queuePrefix .. ':fair_tenants'
  local head = redis.call('ZRANGE', subKey, 0, 0, 'WITHSCORES')
  if head and #head >= 2 then
    redis.call('ZADD', tenantsKey, tonumber(head[2]), tenantKey)
  else
    redis.call('ZREM', tenantsKey, tenantKey)
    if redis.call('ZCARD', tenantsKey) == 0 then
      redis.call('DEL', queuePrefix .. ':fair_turn', queuePrefix .. ':fair_seq')
    end
  end
end

local function addFairWaiting(queuePrefix, jobKey, score, jobId)
  if not queuePrefix then return end
  local tenantKey = tenantKeyOfJob(jobKey)
  local subKey = queuePrefix .. ':fair_wait:' .. tenantKey
  redis.call('ZADD', subKey, score, jobId)
  local head = redis.call('ZRANGE', subKey, 0, 0, 'WITHSCORES')
  if head and #head >= 2 then
    redis.call('ZADD', queuePrefix .. ':fair_tenants', tonumber(head[2]), tenantKey)
  end
end

local function removeFairWaiting(queuePrefix, jobKey, jobId)
  if not queuePrefix then return end
  local tenantKey = tenantKeyOfJob(jobKey)
  local subKey = queuePrefix .. ':fair_wait:' .. tenantKey
  if redis.call('ZREM', subKey, jobId) > 0 then
    refreshFairTenantHead(queuePrefix, tenantKey)
  end
end
`;

export const ADD_JOB_LUA_SCRIPT = `
-- KEYS[1]: job hash key
-- KEYS[2]: waitingKey (ZSET)
-- KEYS[3]: delayedKey (ZSET)
-- KEYS[4]: userJobsKey (ZSET, or placeholder if none)
-- ARGV[1]: jobId
-- ARGV[2]: isDelayed ('1' or '0')
-- ARGV[3]: delayUntil timestamp in ms
-- ARGV[4]: priorityScore (score for waiting ZSET)
-- ARGV[5]: timestamp in ms (score for userJobsKey)
-- ARGV[6]: userId (empty string if none)
-- ARGV[7]: eventsChannel ({queue}:events)
-- ARGV[8]: jobEventsChannel ({queue}:job:{id}:events)
-- ARGV[9]: JSON webhook outbox record of the job.created event ('' when none); stored in the same call as the job
-- ARGV[10..N]: flat key-value pairs for HSET
${USER_STATE_INDEX_LUA_FUNCTIONS}
${FAIR_WAIT_LUA_HELPERS}
if redis.call('EXISTS', KEYS[1]) == 1 then
  return { 0, redis.call('HGETALL', KEYS[1]) }
end

-- Decoded before the first write, so a record that cannot be read refuses the add instead of storing the job without its event.
local outboxRecord = nil
if ARGV[9] ~= '' then
  outboxRecord = cjson.decode(ARGV[9])
end

for i = 10, #ARGV, 64 do
  local last = math.min(#ARGV, i + 63)
  if (last - i + 1) % 2 == 1 then
    last = last - 1
  end
  if last >= i then
    redis.call('HSET', KEYS[1], unpack(ARGV, i, last))
  end
end

if outboxRecord and outboxRecord.id then
  local outboxKey = KEYS[1] .. ':webhook_outbox'
  redis.call('HSET', outboxKey, outboxRecord.id, ARGV[9])
  redis.call('PEXPIRE', outboxKey, 604800000)
  if string.sub(KEYS[2], -8) == ':waiting' then
    local queuePrefix = string.sub(KEYS[2], 1, #KEYS[2] - 8)
    redis.call('SADD', queuePrefix .. ':webhook_outbox:pending', outboxKey)
  end
end

local queuePrefix = queuePrefixFromSuffixKey(KEYS[2], ':waiting')

if ARGV[2] == '1' then
  redis.call('ZADD', KEYS[3], tonumber(ARGV[3]), ARGV[1])
else
  local t = redis.call('TYPE', KEYS[2])
  local typeName = (type(t) == 'table' and t.ok) or t
  if typeName == 'list' then
    local items = redis.call('LRANGE', KEYS[2], 0, -1)
    redis.call('DEL', KEYS[2])
    local jobPrefix = queuePrefix and (queuePrefix .. ':job:') or nil
    for idx, itemId in ipairs(items) do
      local migratedScore = 1000000000000000 + idx
      redis.call('ZADD', KEYS[2], migratedScore, itemId)
      if jobPrefix then
        addFairWaiting(queuePrefix, jobPrefix .. itemId, migratedScore, itemId)
      end
    end
  end
  local score = tonumber(ARGV[4])
  redis.call('ZADD', KEYS[2], score, ARGV[1])
  addFairWaiting(queuePrefix, KEYS[1], score, ARGV[1])
  local waitingPayload = cjson.encode({ event = 'waiting', jobId = ARGV[1] })
  redis.call('PUBLISH', ARGV[7], waitingPayload)
  redis.call('PUBLISH', ARGV[8], waitingPayload)
end

if ARGV[6] ~= '' and KEYS[4] ~= '' then
  redis.call('ZADD', KEYS[4], tonumber(ARGV[5]), ARGV[1])
  local prefix = string.match(KEYS[4], '^(.*):user_jobs:')
  if prefix then
    local initialState = ARGV[2] == '1' and 'delayed' or 'waiting'
    redis.call('ZADD', prefix .. ':by_state:' .. ARGV[6] .. ':' .. initialState, tonumber(ARGV[5]), ARGV[1])
  end
end

return { 1 }
`;

const WAITING_AND_DELAYED_LUA_HELPERS = `
local function parsePriorityRank(rawOpts)
  if rawOpts and rawOpts ~= '' then
    local ok, opts = pcall(cjson.decode, rawOpts)
    if ok and type(opts) == 'table' and tonumber(opts.priority) and tonumber(opts.priority) > 0 then
      return math.max(1, math.min(8191, math.floor(tonumber(opts.priority))))
    end
  end
  return 1000
end

local function migrateWaitingListToZset(waitingKey, jobPrefix, fallbackTs, queuePrefix)
  local t = redis.call('TYPE', waitingKey)
  local typeName = (type(t) == 'table' and t.ok) or t
  if typeName ~= 'list' then return end
  local items = redis.call('LRANGE', waitingKey, 0, -1)
  redis.call('DEL', waitingKey)
  for _, itemId in ipairs(items) do
    local prioRank = parsePriorityRank(redis.call('HGET', jobPrefix .. itemId, 'opts'))
    local ts = tonumber(redis.call('HGET', jobPrefix .. itemId, 'timestamp')) or tonumber(fallbackTs)
    local score = prioRank * 1000000000000 + (ts % 1000000000000)
    redis.call('ZADD', waitingKey, score, itemId)
    addFairWaiting(queuePrefix, jobPrefix .. itemId, score, itemId)
  end
end

local function promoteDueDelayed(delayedKey, waitingKey, jobPrefix, queuePrefix, nowRaw, batchRaw, eventsChannel)
  local due = redis.call('ZRANGEBYSCORE', delayedKey, 0, nowRaw, 'LIMIT', 0, tonumber(batchRaw or 50))
  if not due or #due == 0 then
    return 0
  end
  migrateWaitingListToZset(waitingKey, jobPrefix, nowRaw, queuePrefix)
  local promoted = 0
  local nowNum = tonumber(nowRaw)
  for _, id in ipairs(due) do
    if redis.call('ZREM', delayedKey, id) > 0 then
      local prioRank = parsePriorityRank(redis.call('HGET', jobPrefix .. id, 'opts'))
      local score = prioRank * 1000000000000 + (nowNum % 1000000000000)
      redis.call('ZADD', waitingKey, score, id)
      addFairWaiting(queuePrefix, jobPrefix .. id, score, id)
      redis.call('HSET', jobPrefix .. id, 'state', 'waiting')
      syncByState(queuePrefix, jobPrefix .. id, id, 'delayed', 'waiting')
      promoted = promoted + 1
      if eventsChannel and eventsChannel ~= '' then
        redis.call('PUBLISH', eventsChannel, cjson.encode({ event = 'waiting', jobId = id }))
      end
    end
  end
  return promoted
end
`;

export const PROMOTE_DELAYED_JOBS_LUA_SCRIPT = `
-- KEYS[1]: delayedKey
-- KEYS[2]: waitingKey
-- KEYS[3]: jobPrefix (e.g. prefix:job:)
-- ARGV[1]: current timestamp in milliseconds
-- ARGV[2]: max batch size
-- ARGV[3]: eventsChannel (optional)
${USER_STATE_INDEX_LUA_FUNCTIONS}
${FAIR_WAIT_LUA_HELPERS}
${WAITING_AND_DELAYED_LUA_HELPERS}
local queuePrefix = queuePrefixFromSuffixKey(KEYS[1], ':delayed')
migrateWaitingListToZset(KEYS[2], KEYS[3], ARGV[1], queuePrefix)
return promoteDueDelayed(KEYS[1], KEYS[2], KEYS[3], queuePrefix, ARGV[1], ARGV[2], ARGV[3])
`;

// Per-tenant O(1)-per-tenant fairness with round-robin turn tracking (src/lib/queue/tenant-fairness.ts;
// the in-memory twin is Queue._popNextWaiting). Each tenant's waiting jobs live in
// <queuePrefix>:fair_wait:<tenantKey>, and <queuePrefix>:fair_tenants indexes each waiting tenant by
// its head job's priority score. Capped or blocked tenants are skipped in one step regardless of
// backlog depth, and <queuePrefix>:fair_turn ensures round-robin alternation even for single-slot
// workers (concurrency = 1) where all tenants have active == 0 between jobs.
const TENANT_FAIR_PICK_LUA_FUNCTIONS = `
local function hydrateFairWaitingFromWaitingSet(waitingKey, jobPrefix, queuePrefix, limit)
  local entries = redis.call('ZRANGE', waitingKey, 0, limit - 1, 'WITHSCORES')
  local staleRemoved = 0
  for i = 1, #entries, 2 do
    local id = entries[i]
    local score = tonumber(entries[i + 1])
    local jobKey = jobPrefix .. id
    if redis.call('HGET', jobKey, 'state') ~= 'waiting' then
      redis.call('ZREM', waitingKey, id)
      staleRemoved = staleRemoved + 1
    else
      addFairWaiting(queuePrefix, jobKey, score, id)
    end
  end
  return staleRemoved
end

local function peekLiveTenantHead(queuePrefix, waitingKey, jobPrefix, tenantKey)
  local subKey = queuePrefix .. ':fair_wait:' .. tenantKey
  local staleCount = 0
  while true do
    local head = redis.call('ZRANGE', subKey, 0, 0, 'WITHSCORES')
    if not head or #head < 2 then
      return nil, nil, staleCount
    end
    local id = head[1]
    local score = tonumber(head[2])
    if redis.call('HGET', jobPrefix .. id, 'state') == 'waiting' then
      return id, score, staleCount
    end
    redis.call('ZREM', subKey, id)
    redis.call('ZREM', waitingKey, id)
    staleCount = staleCount + 1
  end
end

local function isBetterCandidate(band, active, turn, score, bestBand, bestActive, bestTurn, bestScore)
  if band ~= bestBand then return band < bestBand end
  if active ~= bestActive then return active < bestActive end
  if turn ~= bestTurn then return turn < bestTurn end
  return score < bestScore
end

local function pickLegacyHeadJob(waitingKey, jobPrefix, window)
  local stale = {}
  local bestId = nil
  local entries = redis.call('ZRANGE', waitingKey, 0, window - 1)
  for _, id in ipairs(entries) do
    if redis.call('HGET', jobPrefix .. id, 'state') ~= 'waiting' then
      stale[#stale + 1] = id
    else
      bestId = id
      break
    end
  end
  for _, id in ipairs(stale) do
    redis.call('ZREM', waitingKey, id)
  end
  return bestId, nil, #stale
end

local function pickFairWaitingJob(waitingKey, jobPrefix, queuePrefix, window, limit, tenantCap, blocked, fairnessEnabled)
  if not fairnessEnabled or not queuePrefix then
    return pickLegacyHeadJob(waitingKey, jobPrefix, math.max(1, window))
  end

  local tenantsKey = queuePrefix .. ':fair_tenants'
  local staleTotal = 0
  if redis.call('ZCARD', tenantsKey) == 0 and redis.call('ZCARD', waitingKey) > 0 then
    staleTotal = hydrateFairWaitingFromWaitingSet(waitingKey, jobPrefix, queuePrefix, limit)
  end

  local fairTurnKey = queuePrefix .. ':fair_turn'
  local bestId, bestTenantKey, bestBand, bestActive, bestTurn, bestScore
  local tenantDrops = {}
  local tenantReindex = {}
  local offset = 0
  local done = false

  while not done and offset < limit do
    local entries = redis.call('ZRANGE', tenantsKey, offset, offset + window - 1, 'WITHSCORES')
    local lastListedScore = nil
    for i = 1, #entries, 2 do
      local tenantKey = entries[i]
      local listedScore = tonumber(entries[i + 1])
      lastListedScore = listedScore
      local listedBand = math.floor(listedScore / 1000000000000)
      if bestId and (listedBand > bestBand or (bestActive == 0 and bestTurn == 0 and listedScore >= bestScore)) then
        done = true
        break
      end
      local active = 0
      local turn = 0
      local eligible = true
      if tenantKey ~= 'a' then
        local tenant = string.sub(tenantKey, 3)
        if blocked[tenant] then
          eligible = false
        else
          active = redis.call('ZCARD', queuePrefix .. ':by_state:' .. tenant .. ':active')
          if tenantCap > 0 and active >= tenantCap then
            eligible = false
          end
        end
      end
      if eligible then
        turn = tonumber(redis.call('HGET', fairTurnKey, tenantKey)) or 0
      end

      if eligible then
        local couldBeat = (not bestId) or isBetterCandidate(listedBand, active, turn, listedScore, bestBand, bestActive, bestTurn, bestScore)
        if couldBeat then
          local liveId, liveScore, sCount = peekLiveTenantHead(queuePrefix, waitingKey, jobPrefix, tenantKey)
          staleTotal = staleTotal + sCount
          if not liveId then
            tenantDrops[#tenantDrops + 1] = tenantKey
          else
            if liveScore ~= listedScore then
              tenantReindex[tenantKey] = liveScore
            end
            local liveBand = math.floor(liveScore / 1000000000000)
            if (not bestId) or isBetterCandidate(liveBand, active, turn, liveScore, bestBand, bestActive, bestTurn, bestScore) then
              bestId, bestTenantKey, bestBand, bestActive, bestTurn, bestScore = liveId, tenantKey, liveBand, active, turn, liveScore
              if bestActive == 0 and bestTurn == 0 and liveScore <= listedScore then
                done = true
                break
              end
            end
          end
        end
      end
    end
    if #entries < window * 2 or (bestId and lastListedScore and bestScore <= lastListedScore) then
      done = true
    end
    offset = offset + window
  end

  for _, tk in ipairs(tenantDrops) do
    redis.call('ZREM', tenantsKey, tk)
  end
  for tk, newScore in pairs(tenantReindex) do
    redis.call('ZADD', tenantsKey, newScore, tk)
  end
  if not bestId and redis.call('ZCARD', tenantsKey) == 0 then
    redis.call('DEL', fairTurnKey, queuePrefix .. ':fair_seq')
  end
  return bestId, bestTenantKey, staleTotal
end
`;

export const POP_NEXT_WAITING_JOB_LUA_SCRIPT = `
-- KEYS[1]: waitingKey
-- KEYS[2]: activeKey
-- KEYS[3]: job key prefix (e.g. prefix:{queue}:job:)
-- KEYS[4]: heartbeat key prefix (e.g. prefix:{queue}:heartbeat:)
-- KEYS[5]: delayedKey (optional: promotes due delayed jobs in the same round trip)
-- ARGV[1]: processedOn timestamp in milliseconds
-- ARGV[2]: heartbeat TTL in milliseconds
-- ARGV[3]: attempt token of the new attempt
-- ARGV[4]: delayed promotion batch size (optional, defaults to 50)
-- ARGV[5]: eventsChannel (optional, may be empty)
-- ARGV[6]: fairness window: distinct waiting tenants inspected per page (optional, defaults to 1: legacy head pop)
-- ARGV[7]: max distinct waiting tenants scanned when all tenants in the first page are capped/blocked (optional)
-- ARGV[8]: most running jobs of one owner in this queue, 0 for no cap (optional)
-- ARGV[9..N]: owners the caller does not take a job of now (optional)
${USER_STATE_INDEX_LUA_FUNCTIONS}
${FAIR_WAIT_LUA_HELPERS}
${WAITING_AND_DELAYED_LUA_HELPERS}
${TENANT_FAIR_PICK_LUA_FUNCTIONS}
local queuePrefix = queuePrefixFromSuffixKey(KEYS[2], ':active')

migrateWaitingListToZset(KEYS[1], KEYS[3], ARGV[1], queuePrefix)

if KEYS[5] and KEYS[5] ~= '' then
  promoteDueDelayed(KEYS[5], KEYS[1], KEYS[3], queuePrefix, ARGV[1], ARGV[4], ARGV[5])
end

local fairnessEnabled = (ARGV[6] ~= nil and ARGV[6] ~= '')
local window = math.max(1, tonumber(ARGV[6]) or 1)
local limit = math.max(window, tonumber(ARGV[7]) or window)
local tenantCap = tonumber(ARGV[8]) or 0
local blocked = {}
for i = 9, #ARGV do
  blocked[ARGV[i]] = true
end

while true do
  local jobId, bestTenantKey, staleCount = pickFairWaitingJob(KEYS[1], KEYS[3], queuePrefix, window, limit, tenantCap, blocked, fairnessEnabled)
  if jobId then
    local jobKey = KEYS[3] .. jobId
    redis.call('ZREM', KEYS[1], jobId)
    if queuePrefix then
      local tk = bestTenantKey or tenantKeyOfJob(jobKey)
      redis.call('ZREM', queuePrefix .. ':fair_wait:' .. tk, jobId)
      if fairnessEnabled then
        local seq = redis.call('INCR', queuePrefix .. ':fair_seq')
        redis.call('HSET', queuePrefix .. ':fair_turn', tk, seq)
      end
      refreshFairTenantHead(queuePrefix, tk)
    end
    redis.call('SADD', KEYS[2], jobId)
    redis.call('HSET', jobKey, 'state', 'active', 'processedOn', ARGV[1], 'attemptToken', ARGV[3])
    redis.call('SET', KEYS[4] .. jobId, ARGV[1], 'PX', ARGV[2])
    syncByState(queuePrefix, jobKey, jobId, 'waiting', 'active')
    return redis.call('HGETALL', jobKey)
  end
  if staleCount == 0 then
    return false
  end
end
`;

export const CANCEL_JOB_LUA_SCRIPT = `
-- KEYS[1]: job hash key
-- KEYS[2]: waitingKey
-- KEYS[3]: delayedKey
-- KEYS[4]: activeKey
-- KEYS[5]: cancelledKey
-- KEYS[6]: heartbeat key
-- ARGV[1]: job id
-- ARGV[2]: cancellation reason
-- ARGV[3]: finishedOn timestamp in milliseconds
-- ARGV[4]: log line to append
-- Returns 0 unless the job is waiting, delayed, or active; otherwise { previousState, job hash }.
${USER_STATE_INDEX_LUA_FUNCTIONS}
${FAIR_WAIT_LUA_HELPERS}
local state = redis.call('HGET', KEYS[1], 'state')
if state ~= 'waiting' and state ~= 'delayed' and state ~= 'active' then
  return 0
end
local queuePrefix = queuePrefixFromSuffixKey(KEYS[2], ':waiting')
local t = redis.call('TYPE', KEYS[2])
local typeName = (type(t) == 'table' and t.ok) or t
if typeName == 'list' then
  redis.call('LREM', KEYS[2], 0, ARGV[1])
else
  redis.call('ZREM', KEYS[2], ARGV[1])
end
if state == 'waiting' then
  removeFairWaiting(queuePrefix, KEYS[1], ARGV[1])
end
redis.call('ZREM', KEYS[3], ARGV[1])
redis.call('SREM', KEYS[4], ARGV[1])
redis.call('DEL', KEYS[6])
redis.call('SADD', KEYS[5], ARGV[1])
redis.call('ZADD', KEYS[5] .. ':by_time', tonumber(ARGV[3]) or 0, ARGV[1])
local logsKey = KEYS[1] .. ':logs'
redis.call('RPUSH', logsKey, ARGV[4])
redis.call('LTRIM', logsKey, -1000, -1)
redis.call('HSET', KEYS[1], 'state', 'cancelled', 'failedReason', ARGV[2], 'finishedOn', ARGV[3])
syncByState(queuePrefix, KEYS[1], ARGV[1], state, 'cancelled')
return { state, redis.call('HGETALL', KEYS[1]), redis.call('LRANGE', logsKey, 0, -1) }
`;

export const REQUEUE_JOB_LUA_SCRIPT = `
-- KEYS[1]: job hash key
-- KEYS[2]: activeKey
-- KEYS[3]: waitingKey
-- KEYS[4]: delayedKey
-- KEYS[5]: heartbeat key
-- ARGV[1]: job id
-- ARGV[2]: attemptsMade
-- ARGV[3]: failedReason of the attempt
-- ARGV[4]: retry delay in milliseconds
-- ARGV[5]: current timestamp in milliseconds
-- ARGV[6]: attempt token of the caller
-- ARGV[7]: priorityScore (score for waiting ZSET)
-- Returns 1 after moving the job from active to waiting/delayed, or 0 when it is no longer active
-- or another attempt owns it.
${USER_STATE_INDEX_LUA_FUNCTIONS}
${FAIR_WAIT_LUA_HELPERS}
local queuePrefix = queuePrefixFromSuffixKey(KEYS[2], ':active')
if redis.call('HGET', KEYS[1], 'state') ~= 'active' or redis.call('HGET', KEYS[1], 'attemptToken') ~= ARGV[6] then
  return 0
end
redis.call('SREM', KEYS[2], ARGV[1])
redis.call('DEL', KEYS[5])
local delayMs = tonumber(ARGV[4])
if delayMs > 0 then
  redis.call('ZADD', KEYS[4], tonumber(ARGV[5]) + delayMs, ARGV[1])
  redis.call('HSET', KEYS[1], 'state', 'delayed', 'attemptsMade', ARGV[2], 'failedReason', ARGV[3])
  syncByState(queuePrefix, KEYS[1], ARGV[1], 'active', 'delayed')
else
  local t = redis.call('TYPE', KEYS[3])
  local typeName = (type(t) == 'table' and t.ok) or t
  if typeName == 'list' then
    local items = redis.call('LRANGE', KEYS[3], 0, -1)
    redis.call('DEL', KEYS[3])
    local jobPrefix = queuePrefix and (queuePrefix .. ':job:') or nil
    for idx, itemId in ipairs(items) do
      local migratedScore = 1000000000000000 + idx
      redis.call('ZADD', KEYS[3], migratedScore, itemId)
      if jobPrefix then
        addFairWaiting(queuePrefix, jobPrefix .. itemId, migratedScore, itemId)
      end
    end
  end
  local score = tonumber(ARGV[7]) or 1000000000000000
  redis.call('ZADD', KEYS[3], score, ARGV[1])
  addFairWaiting(queuePrefix, KEYS[1], score, ARGV[1])
  redis.call('HSET', KEYS[1], 'state', 'waiting', 'attemptsMade', ARGV[2], 'failedReason', ARGV[3])
  syncByState(queuePrefix, KEYS[1], ARGV[1], 'active', 'waiting')
end
return 1
`;

export const CLAIM_DEADLINE_LUA_SCRIPT = `
-- KEYS[1]: job hash key
-- ARGV[1]: candidate deadline (absolute time in milliseconds)
-- Records the deadline on an existing job hash only if none is recorded, and returns the recorded one. A job hash
-- that does not exist is never created (HSETNX alone would write a hash holding only this field): returns -1.
if redis.call('EXISTS', KEYS[1]) == 0 then
  return -1
end
redis.call('HSETNX', KEYS[1], 'deadlineAt', ARGV[1])
return redis.call('HGET', KEYS[1], 'deadlineAt')
`;

export const COMPLETE_JOB_LUA_SCRIPT = `
-- KEYS[1]: job hash key
-- KEYS[2]: activeKey
-- KEYS[3]: completedKey
-- KEYS[4]: heartbeat key
-- KEYS[5]: optional short-lived completion receipt key (for removeOnComplete=0 lost-reply idempotency)
-- ARGV[1]: job id
-- ARGV[2]: finishedOn timestamp in milliseconds
-- ARGV[3]: JSON return value ('' when undefined)
-- ARGV[4]: attemptsMade
-- ARGV[5]: '1' to delete the job hash (removeOnComplete)
-- ARGV[6]: attempt token of the caller
-- ARGV[7]: JSON webhook outbox record for the completion ('' when none)
-- Returns 1 after moving the job from active to completed, or 0 when it is no longer active
-- or another attempt owns it. A retry by the attempt that already completed the job also
-- returns 1, so a commit whose reply was lost is not reported as refused.
${USER_STATE_INDEX_LUA_FUNCTIONS}
local state = redis.call('HGET', KEYS[1], 'state')
if not state and KEYS[5] and KEYS[5] ~= '' and ARGV[6] and ARGV[6] ~= '' and redis.call('GET', KEYS[5]) == ARGV[6] then
  return 1
end
local ownsAttempt = redis.call('HGET', KEYS[1], 'attemptToken') == ARGV[6]
if state == 'completed' and ownsAttempt then
  return 1
end
if state ~= 'active' or not ownsAttempt then
  return 0
end
local queuePrefix = queuePrefixFromSuffixKey(KEYS[2], ':active')
redis.call('SREM', KEYS[2], ARGV[1])
redis.call('DEL', KEYS[4])
if ARGV[7] and ARGV[7] ~= '' then
  local outboxRecord = cjson.decode(ARGV[7])
  if outboxRecord and outboxRecord.id then
    local outboxKey = KEYS[1] .. ':webhook_outbox'
    redis.call('HSET', outboxKey, outboxRecord.id, ARGV[7])
    redis.call('PEXPIRE', outboxKey, 604800000)
    if queuePrefix then
      redis.call('SADD', queuePrefix .. ':webhook_outbox:pending', outboxKey)
    end
  end
end
if ARGV[5] == '1' then
  syncByState(queuePrefix, KEYS[1], ARGV[1], 'active', nil)
  redis.call('ZREM', KEYS[3] .. ':by_time', ARGV[1])
  redis.call('DEL', KEYS[1], KEYS[1] .. ':logs')
  if KEYS[5] and KEYS[5] ~= '' and ARGV[6] and ARGV[6] ~= '' then
    redis.call('SET', KEYS[5], ARGV[6], 'PX', 30000)
  end
else
  redis.call('SADD', KEYS[3], ARGV[1])
  redis.call('ZADD', KEYS[3] .. ':by_time', tonumber(ARGV[2]) or 0, ARGV[1])
  redis.call('HSET', KEYS[1], 'state', 'completed', 'finishedOn', ARGV[2], 'progress', '100', 'returnvalue', ARGV[3], 'attemptsMade', ARGV[4])
  syncByState(queuePrefix, KEYS[1], ARGV[1], 'active', 'completed')
end
return 1
`;

export const FAIL_JOB_LUA_SCRIPT = `
-- KEYS[1]: job hash key
-- KEYS[2]: activeKey
-- KEYS[3]: failedKey
-- KEYS[4]: heartbeat key
-- KEYS[5]: optional short-lived failure receipt key (for removeOnFail=0 lost-reply idempotency)
-- ARGV[1]: job id
-- ARGV[2]: finishedOn timestamp in milliseconds
-- ARGV[3]: failedReason
-- ARGV[4]: JSON stacktrace
-- ARGV[5]: attemptsMade
-- ARGV[6]: '1' to delete the job hash (removeOnFail)
-- ARGV[7]: attempt token of the caller
-- ARGV[8]: error class of a typed failure, or '' for an untyped one
-- ARGV[9]: HTTP status of a typed failure, or ''
-- ARGV[10]: refusal code of the failure's error class, or '' (absent from a caller older than the field)
-- ARGV[11]: JSON webhook outbox record for the failure ('' when none)
-- Returns 1 after moving the job from active to failed, or 0 when it is no longer active
-- or another attempt owns it. A retry by the attempt that already failed the job also returns 1.
${USER_STATE_INDEX_LUA_FUNCTIONS}
local state = redis.call('HGET', KEYS[1], 'state')
if not state and KEYS[5] and KEYS[5] ~= '' and ARGV[7] and ARGV[7] ~= '' and redis.call('GET', KEYS[5]) == ARGV[7] then
  return 1
end
local ownsAttempt = redis.call('HGET', KEYS[1], 'attemptToken') == ARGV[7]
if state == 'failed' and ownsAttempt then
  return 1
end
if state ~= 'active' or not ownsAttempt then
  return 0
end
local queuePrefix = queuePrefixFromSuffixKey(KEYS[2], ':active')
redis.call('SREM', KEYS[2], ARGV[1])
redis.call('DEL', KEYS[4])
if ARGV[11] and ARGV[11] ~= '' then
  local outboxRecord = cjson.decode(ARGV[11])
  if outboxRecord and outboxRecord.id then
    local outboxKey = KEYS[1] .. ':webhook_outbox'
    redis.call('HSET', outboxKey, outboxRecord.id, ARGV[11])
    redis.call('PEXPIRE', outboxKey, 604800000)
    if queuePrefix then
      redis.call('SADD', queuePrefix .. ':webhook_outbox:pending', outboxKey)
    end
  end
end
if ARGV[6] == '1' then
  syncByState(queuePrefix, KEYS[1], ARGV[1], 'active', nil)
  redis.call('ZREM', KEYS[3] .. ':by_time', ARGV[1])
  redis.call('DEL', KEYS[1], KEYS[1] .. ':logs')
  if KEYS[5] and KEYS[5] ~= '' and ARGV[7] and ARGV[7] ~= '' then
    redis.call('SET', KEYS[5], ARGV[7], 'PX', 30000)
  end
else
  redis.call('SADD', KEYS[3], ARGV[1])
  redis.call('ZADD', KEYS[3] .. ':by_time', tonumber(ARGV[2]) or 0, ARGV[1])
  local fields = { 'state', 'failed', 'finishedOn', ARGV[2], 'failedReason', ARGV[3], 'stacktrace', ARGV[4], 'attemptsMade', ARGV[5] }
  if ARGV[8] ~= '' then
    table.insert(fields, 'failedCode')
    table.insert(fields, ARGV[8])
    table.insert(fields, 'failedStatus')
    table.insert(fields, ARGV[9])
  end
  if ARGV[10] and ARGV[10] ~= '' then
    table.insert(fields, 'failedRefusalCode')
    table.insert(fields, ARGV[10])
  end
  redis.call('HSET', KEYS[1], unpack(fields))
  syncByState(queuePrefix, KEYS[1], ARGV[1], 'active', 'failed')
end
return 1
`;

export const REFRESH_HEARTBEAT_LUA_SCRIPT = `
-- KEYS[1]: job hash key
-- KEYS[2]: heartbeat key
-- ARGV[1]: current timestamp in milliseconds
-- ARGV[2]: heartbeat TTL in milliseconds
-- ARGV[3]: attempt token of the caller
-- Returns { 'refreshed', '' } after refreshing the heartbeat of the caller's own active attempt,
-- { 'cancelled', failedReason } when the job was cancelled, or { 'lost', state } when the caller
-- no longer owns the job. Only the owning attempt refreshes the heartbeat.
local state = redis.call('HGET', KEYS[1], 'state')
if state == 'cancelled' then
  return { 'cancelled', redis.call('HGET', KEYS[1], 'failedReason') or '' }
end
if state ~= 'active' or redis.call('HGET', KEYS[1], 'attemptToken') ~= ARGV[3] then
  return { 'lost', state or '' }
end
redis.call('SET', KEYS[2], ARGV[1], 'PX', ARGV[2])
return { 'refreshed', '' }
`;

export const UPDATE_ATTEMPT_PROGRESS_LUA_SCRIPT = `
-- KEYS[1]: job hash key
-- ARGV[1]: attempt token of the caller
-- ARGV[2]: progress
-- ARGV[3]: optional JSON logs (legacy callers)
-- Returns 1 after writing progress for the owning active attempt, or 0 otherwise.
if redis.call('HGET', KEYS[1], 'state') ~= 'active' or redis.call('HGET', KEYS[1], 'attemptToken') ~= ARGV[1] then
  return 0
end
if ARGV[3] and ARGV[3] ~= '' then
  redis.call('HSET', KEYS[1], 'progress', ARGV[2], 'logs', ARGV[3])
else
  redis.call('HSET', KEYS[1], 'progress', ARGV[2])
end
return 1
`;

/**
 * Appends one log line to a dedicated Redis LIST (<jobKey>:logs) with bounded LTRIM retention,
 * eliminating O(L^2) JSON re-serialization inside the job hash (adapted from BullMQ addLog-2.lua, MIT).
 */
export const APPEND_JOB_LOG_LUA_SCRIPT = `
-- KEYS[1]: job hash key
-- KEYS[2]: job logs list key (<jobKey>:logs)
-- ARGV[1]: attempt token of the caller ('' when called outside an active attempt)
-- ARGV[2]: log line
-- ARGV[3]: keepLogs cap (default 1000)
if redis.call('EXISTS', KEYS[1]) == 0 then
  return -1
end
if ARGV[1] ~= '' then
  if redis.call('HGET', KEYS[1], 'state') ~= 'active' or redis.call('HGET', KEYS[1], 'attemptToken') ~= ARGV[1] then
    return 0
  end
end
local count = redis.call('RPUSH', KEYS[2], ARGV[2])
local keepLogs = tonumber(ARGV[3]) or 1000
if keepLogs > 0 then
  redis.call('LTRIM', KEYS[2], -keepLogs, -1)
end
return count
`;

export const RECOVER_STALLED_JOBS_LUA_SCRIPT = `
-- KEYS[1]: activeKey
-- KEYS[2]: waitingKey
-- KEYS[3]: failedKey
-- KEYS[4]: job key prefix (e.g. prefix:{queue}:job:)
-- KEYS[5]: heartbeat key prefix (e.g. prefix:{queue}:heartbeat:)
-- ARGV[1]: current timestamp in milliseconds
-- ARGV[2]: stalled failure reason
-- Active jobs without a live heartbeat lost their worker. The stalled attempt counts as made:
-- the job returns to waiting while attempts remain, otherwise it fails.
-- Returns { requeued ids, failed ids }.
-- A job that fails here is recorded for its webhook in the same call: the job.failed record goes to <jobKey>:webhook_outbox,
-- the hash the completion and failure scripts write, so a sweeper that dies right after this call leaves the event to the relay.
${USER_STATE_INDEX_LUA_FUNCTIONS}
${FAIR_WAIT_LUA_HELPERS}
local function stringOrNil(value)
  if type(value) == 'string' then return value end
  return nil
end

-- The JSON outbox record of the job.failed webhook of a stalled job, or nil when its data names no webhook URL. The payload
-- holds the raw fields; the relay masks it before delivery. The secret in the data is already sealed for the job id.
local function stalledFailureRecord(jobKey, jobId, reason, finishedOn)
  local rawData = redis.call('HGET', jobKey, 'data')
  if not rawData or not string.find(rawData, '"webhookUrl"', 1, true) then return nil end
  local ok, data = pcall(cjson.decode, rawData)
  if not ok or type(data) ~= 'table' then return nil end
  local targetUrl = stringOrNil(data.webhookUrl)
  if not targetUrl or targetUrl == '' then return nil end
  local createdAt = tonumber(finishedOn) or 0
  return cjson.encode({
    id = 'outbox:job:' .. jobId .. ':job.failed',
    deliveryId = 'wh_' .. finishedOn .. '_' .. jobId,
    event = 'job.failed',
    targetUrl = targetUrl,
    payload = { jobId = jobId, error = reason, originalFilename = stringOrNil(data.originalFilename) },
    sealedSecret = stringOrNil(data.webhookSecret) or '',
    secretBinding = jobId,
    ownerUserId = stringOrNil(data.userId),
    ownerKeyId = stringOrNil(data.webhookKeyId),
    source = 'job',
    sourceId = jobId,
    createdAt = createdAt,
    attempts = 0,
    nextAttemptAt = 0
  })
end
local queuePrefix = queuePrefixFromSuffixKey(KEYS[1], ':active')
local requeued = {}
local failed = {}

local t = redis.call('TYPE', KEYS[2])
local typeName = (type(t) == 'table' and t.ok) or t
if typeName == 'list' then
  local items = redis.call('LRANGE', KEYS[2], 0, -1)
  redis.call('DEL', KEYS[2])
  for _, itemId in ipairs(items) do
    redis.call('ZADD', KEYS[2], 1000000000000000, itemId)
    addFairWaiting(queuePrefix, KEYS[4] .. itemId, 1000000000000000, itemId)
  end
end

local activeIds = redis.call('SMEMBERS', KEYS[1])
for _, jobId in ipairs(activeIds) do
  if redis.call('EXISTS', KEYS[5] .. jobId) == 0 then
    local jobKey = KEYS[4] .. jobId
    redis.call('SREM', KEYS[1], jobId)
    if redis.call('HGET', jobKey, 'state') == 'active' then
      local attemptsMade = (tonumber(redis.call('HGET', jobKey, 'attemptsMade')) or 0) + 1
      local maxAttempts = 1
      local rawOpts = redis.call('HGET', jobKey, 'opts')
      local prioRank = 1000
      if rawOpts then
        local ok, opts = pcall(cjson.decode, rawOpts)
        if ok and type(opts) == 'table' then
          if tonumber(opts.attempts) and tonumber(opts.attempts) > 0 then
            maxAttempts = tonumber(opts.attempts)
          end
          if tonumber(opts.priority) and tonumber(opts.priority) > 0 then
            prioRank = math.max(1, math.min(8191, math.floor(tonumber(opts.priority))))
          end
        end
      end
      -- The stalled attempt loses ownership: clearing its token fences any write it still tries.
      redis.call('HDEL', jobKey, 'attemptToken')
      if attemptsMade < maxAttempts then
        redis.call('HSET', jobKey, 'state', 'waiting', 'attemptsMade', attemptsMade, 'failedReason', ARGV[2])
        local rawTs = redis.call('HGET', jobKey, 'timestamp')
        local ts = tonumber(rawTs) or tonumber(ARGV[1])
        local score = prioRank * 1000000000000 + (ts % 1000000000000)
        redis.call('ZADD', KEYS[2], score, jobId)
        addFairWaiting(queuePrefix, jobKey, score, jobId)
        syncByState(queuePrefix, jobKey, jobId, 'active', 'waiting')
        table.insert(requeued, jobId)
      else
        redis.call('HSET', jobKey, 'state', 'failed', 'attemptsMade', attemptsMade, 'failedReason', ARGV[2], 'finishedOn', ARGV[1])
        redis.call('SADD', KEYS[3], jobId)
        redis.call('ZADD', KEYS[3] .. ':by_time', tonumber(ARGV[1]) or 0, jobId)
        syncByState(queuePrefix, jobKey, jobId, 'active', 'failed')
        local outboxRecord = stalledFailureRecord(jobKey, jobId, ARGV[2], ARGV[1])
        if outboxRecord then
          local outboxKey = jobKey .. ':webhook_outbox'
          redis.call('HSET', outboxKey, 'outbox:job:' .. jobId .. ':job.failed', outboxRecord)
          redis.call('PEXPIRE', outboxKey, 604800000)
          if queuePrefix then
            redis.call('SADD', queuePrefix .. ':webhook_outbox:pending', outboxKey)
          end
        end
        table.insert(failed, jobId)
      end
    end
  end
end
return { requeued, failed }
`;

/**
 * Lua functions that keep the dead letters, shared by the scripts that add a letter or take one out (BullMQ shares its removal steps the
 * same way: `includes/removeJob.lua` and `includes/removeJobKeys.lua` are included in the scripts that remove jobs). A letter is a hash
 * of its own, as BullMQ keeps a job (`<key>:letter:<id>`: `raw`, and `job` and `user` when something can look it up), under an id from a
 * counter (`<key>:seq`, written zero-padded so letters of one millisecond keep their order), in a sorted set scored by the time of the
 * letter (`<key>:order`, as BullMQ's completed and failed sets are scored by finish time), and in a set of ids per job
 * (`<key>:by-job:<jobId>`) and per user (`<key>:by-user:<userId>`). Removing a letter by id is `DEL`, `ZREM` and two `SREM`s. The job
 * and the user of a letter come from the process (`dead-letters.ts` reads them with the same parser as the erasure), so no script
 * decodes a letter and a letter that Lua's `cjson` cannot read (a lone surrogate escape, nesting past a thousand levels) is indexed
 * like any other. The list `<key>` itself is the store of the letters written before this layout: a script reads it only while it holds
 * letters, and the migration empties it.
 */
const DEAD_LETTER_LUA_FUNCTIONS = `
local function letterKey(base, id)
  return base .. ':letter:' .. id
end

-- Stores a letter. A letter with neither a job id nor a user has nothing to look it up by and is only in the order set. A letter that
-- names a user but no job is indexed under the empty job id, as the erasure found it before.
local function addLetter(base, raw, timestamp, jobId, userId)
  local id = string.format('%016d', redis.call('INCR', base .. ':seq'))
  local key = letterKey(base, id)
  if jobId == '' and userId == '' then
    redis.call('HSET', key, 'raw', raw)
  else
    redis.call('HSET', key, 'raw', raw, 'job', jobId)
    redis.call('SADD', base .. ':by-job:' .. jobId, id)
    if userId ~= '' then
      redis.call('HSET', key, 'user', userId)
      redis.call('SADD', base .. ':by-user:' .. userId, id)
    end
  end
  redis.call('ZADD', base .. ':order', timestamp, id)
end

-- Takes a letter out of its hash, the order set and the sets of its job and user (a hash that is gone leaves only the order entry).
local function removeLetter(base, id)
  local key = letterKey(base, id)
  local owners = redis.call('HMGET', key, 'job', 'user')
  redis.call('DEL', key)
  redis.call('ZREM', base .. ':order', id)
  if owners[1] then
    redis.call('SREM', base .. ':by-job:' .. owners[1], id)
    if owners[2] then
      redis.call('SREM', base .. ':by-user:' .. owners[2], id)
    end
  end
end

-- Removes every letter of a job, and the set of the job with them (an id of a lost hash goes with it).
local function removeLettersOfJob(base, jobId)
  local setKey = base .. ':by-job:' .. jobId
  for _, id in ipairs(redis.call('SMEMBERS', setKey)) do
    removeLetter(base, id)
  end
  redis.call('DEL', setKey)
end

-- Removes the letters of a job that are still in the list of the earlier layout. Nothing to read when the list is empty, which is all that the migration leaves.
local function removeListedLettersOfJob(base, jobId)
  if redis.call('LLEN', base) == 0 then
    return
  end
  for _, raw in ipairs(redis.call('LRANGE', base, 0, -1)) do
    local ok, letter = pcall(cjson.decode, raw)
    if ok and type(letter) == 'table' and letter.jobId == jobId then
      redis.call('LREM', base, 0, raw)
    end
  end
end
`;

/** Stores a dead letter in one step. */
export const ADD_DEAD_LETTER_LUA_SCRIPT = `
-- KEYS[1]: dead-letter key (the list of the earlier layout; the other keys are derived from it)
-- ARGV[1]: the letter, as JSON
-- ARGV[2]: the time of the letter, in milliseconds
-- ARGV[3]: the job id of the letter ('' when it has none)
-- ARGV[4]: the user id of the letter ('' when it has none)
${DEAD_LETTER_LUA_FUNCTIONS}
addLetter(KEYS[1], ARGV[1], ARGV[2], ARGV[3], ARGV[4])
return 1
`;

/**
 * Removes dead letters of both layouts. When ARGV[1] (step limit) is given, removes at most that many entries and returns
 * { removed, remaining } so large DLQs never block Redis's single-threaded loop; when omitted, purges all and returns count.
 */
export const PURGE_DEAD_LETTERS_LUA_SCRIPT = `
-- KEYS[1]: dead-letter key
-- ARGV[1]: optional step limit
${DEAD_LETTER_LUA_FUNCTIONS}
local stepLimit = tonumber(ARGV[1])
if not stepLimit or stepLimit <= 0 then
  local count = redis.call('LLEN', KEYS[1])
  redis.call('DEL', KEYS[1])
  for _, id in ipairs(redis.call('ZRANGE', KEYS[1] .. ':order', 0, -1)) do
    removeLetter(KEYS[1], id)
    count = count + 1
  end
  redis.call('DEL', KEYS[1] .. ':seq')
  return count
end
local removed = 0
local listLen = redis.call('LLEN', KEYS[1])
if listLen > 0 then
  if listLen <= stepLimit then
    redis.call('DEL', KEYS[1])
    removed = listLen
  else
    redis.call('LTRIM', KEYS[1], stepLimit, -1)
    removed = stepLimit
  end
end
if removed < stepLimit then
  local batchIds = redis.call('ZRANGE', KEYS[1] .. ':order', 0, stepLimit - removed - 1)
  for _, id in ipairs(batchIds) do
    removeLetter(KEYS[1], id)
    removed = removed + 1
  end
end
local remaining = redis.call('LLEN', KEYS[1]) + redis.call('ZCARD', KEYS[1] .. ':order')
if remaining == 0 then
  redis.call('DEL', KEYS[1] .. ':seq')
end
return { removed, remaining }
`;

/** Removes the letters with the ids in ARGV, and answers how many it was given. A damaged index (an id whose hash is gone) leaves the order set too. */
export const REMOVE_DEAD_LETTERS_LUA_SCRIPT = `
-- KEYS[1]: dead-letter key
-- ARGV[1..N]: letter ids
${DEAD_LETTER_LUA_FUNCTIONS}
for _, id in ipairs(ARGV) do
  removeLetter(KEYS[1], id)
end
return #ARGV
`;

/** Removes every letter of the jobs in ARGV, in one step per call, so a letter added to a job meanwhile is removed or kept whole. */
export const REMOVE_JOB_DEAD_LETTERS_LUA_SCRIPT = `
-- KEYS[1]: dead-letter key
-- ARGV[1..N]: job ids
${DEAD_LETTER_LUA_FUNCTIONS}
for _, jobId in ipairs(ARGV) do
  removeLettersOfJob(KEYS[1], jobId)
end
return #ARGV
`;

/**
 * Moves a batch of letters from the list of the earlier layout to the new one, one step per batch. Each letter leaves the list with
 * `LREM` and is stored in the same step, so a letter another process removes between the read of the batch and this step is not stored
 * again, and one that is moved is never in both. Answers how many it moved.
 */
export const MIGRATE_DEAD_LETTERS_LUA_SCRIPT = `
-- KEYS[1]: dead-letter key (the list is the source)
-- ARGV: groups of four: the letter, its time in milliseconds, its job id and its user id ('' for none), as ADD_DEAD_LETTER_LUA_SCRIPT takes them
${DEAD_LETTER_LUA_FUNCTIONS}
local moved = 0
for at = 1, #ARGV, 4 do
  if redis.call('LREM', KEYS[1], 1, ARGV[at]) == 1 then
    addLetter(KEYS[1], ARGV[at], ARGV[at + 1], ARGV[at + 2], ARGV[at + 3])
    moved = moved + 1
  end
end
return moved
`;

/** Gives an ended job the data it keeps (`removeDataOnFinish`), checking inside the step that the job is still there and ended. */
export const REPLACE_ENDED_JOB_DATA_LUA_SCRIPT = `
-- KEYS[1]: job hash key
-- ARGV[1]: JSON data the ended job keeps
-- Returns 1 after replacing the data, or 0 when the job is gone or has not ended, so no hash is ever created here.
local state = redis.call('HGET', KEYS[1], 'state')
if state ~= 'completed' and state ~= 'failed' and state ~= 'cancelled' then
  return 0
end
redis.call('HSET', KEYS[1], 'data', ARGV[1])
return 1
`;

/**
 * Removes up to ARGV[2] dead letters recorded at or before a time, with their index, and answers how many it removed (a caller that got
 * the limit asks again, so one step never holds Redis for long). The sorted set is read by score, as BullMQ's cleanJobsInSet reads a
 * state set by finish time; the list of the earlier layout is trimmed from its head as it was.
 */
export const TRIM_DEAD_LETTERS_LUA_SCRIPT = `
-- KEYS[1]: dead-letter key
-- ARGV[1]: time in milliseconds
-- ARGV[2]: the most letters to remove in this step
-- A letter of the list that is not readable counts as the oldest.
${DEAD_LETTER_LUA_FUNCTIONS}
local cutoff = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local removed = 0
for _, id in ipairs(redis.call('ZRANGEBYSCORE', KEYS[1] .. ':order', '-inf', ARGV[1], 'LIMIT', 0, limit)) do
  removeLetter(KEYS[1], id)
  removed = removed + 1
end
while removed < limit do
  local head = redis.call('LINDEX', KEYS[1], 0)
  if not head then
    return removed
  end
  local ok, letter = pcall(cjson.decode, head)
  local recordedAt = 0
  if ok and type(letter) == 'table' then
    recordedAt = tonumber(letter.timestamp) or 0
  end
  if recordedAt > cutoff then
    return removed
  end
  redis.call('LPOP', KEYS[1])
  removed = removed + 1
end
return removed
`;

const ENDED_RETENTION_LUA_HELPERS = `
local ENDED_ALL_STATES = { 'waiting', 'delayed', 'active', 'completed', 'failed', 'cancelled' }

local function ownerOfEndedJobHash(jobKey)
  local uid = redis.call('HGET', jobKey, 'userId')
  if uid ~= false then
    if uid ~= '' then return uid end
    return nil
  end
  local raw = redis.call('HGET', jobKey, 'data')
  if not raw or raw == '' then return nil end
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' and type(decoded.userId) == 'string' and decoded.userId ~= '' then
    return decoded.userId
  end
  return nil
end

local function removeEndedJobRecord(stateKey, byTimeKey, jobKeyPrefix, queuePrefix, id)
  local jobKey = jobKeyPrefix .. id
  local outboxKey = jobKey .. ':webhook_outbox'
  local uid = ownerOfEndedJobHash(jobKey)
  redis.call('SREM', stateKey, id)
  redis.call('ZREM', byTimeKey, id)
  redis.call('DEL', jobKey, jobKey .. ':logs', outboxKey, outboxKey .. ':claim')
  if queuePrefix ~= '' then
    redis.call('SREM', queuePrefix .. ':webhook_outbox:pending', outboxKey)
  end
  if uid and queuePrefix ~= '' then
    redis.call('ZREM', queuePrefix .. ':user_jobs:' .. uid, id)
    for _, st in ipairs(ENDED_ALL_STATES) do
      redis.call('ZREM', queuePrefix .. ':by_state:' .. uid .. ':' .. st, id)
    end
  end
end
`;

/**
 * Keeps at most ARGV[1] newest ended jobs in KEYS[1] using its companion finish-time ZSET KEYS[2] (<stateKey>:by_time),
 * adapted from BullMQ removeJobsByMaxCount.lua (MIT). Returns -1 when KEYS[2] is out of sync with KEYS[1] (e.g. legacy/raw SADD).
 */
export const KEEP_NEWEST_ENDED_LUA_SCRIPT = `
-- KEYS[1]: stateKey (completed or failed SET)
-- KEYS[2]: byTimeKey (<stateKey>:by_time ZSET)
-- ARGV[1]: maxCount to keep
-- ARGV[2]: jobKeyPrefix (<prefix>{<queue>}:job:)
-- ARGV[3]: queuePrefix (<prefix>{<queue>})
${ENDED_RETENTION_LUA_HELPERS}
local setCount = redis.call('SCARD', KEYS[1])
local maxCount = tonumber(ARGV[1]) or 0
if setCount <= maxCount then
  return 0
end
local zCount = redis.call('ZCARD', KEYS[2])
if zCount ~= setCount then
  return -1
end
local excess = redis.call('ZREVRANGE', KEYS[2], maxCount, -1)
for _, id in ipairs(excess) do
  removeEndedJobRecord(KEYS[1], KEYS[2], ARGV[2], ARGV[3], id)
end
return #excess
`;

/**
 * Removes up to ARGV[2] ended jobs whose finish-time score in KEYS[2] (<stateKey>:by_time) is <= ARGV[1],
 * adapted from BullMQ removeJobsByMaxAge.lua (MIT). Returns false when KEYS[2] is out of sync with KEYS[1] so callers fall back to SSCAN.
 */
export const REMOVE_AGED_ENDED_LUA_SCRIPT = `
-- KEYS[1]: stateKey (completed, failed, or cancelled SET)
-- KEYS[2]: byTimeKey (<stateKey>:by_time ZSET)
-- ARGV[1]: threshold timestamp in ms
-- ARGV[2]: step limit
-- ARGV[3]: jobKeyPrefix (<prefix>{<queue>}:job:)
-- ARGV[4]: queuePrefix (<prefix>{<queue>})
${ENDED_RETENTION_LUA_HELPERS}
local setCount = redis.call('SCARD', KEYS[1])
if setCount == 0 then
  return { {}, 'inf' }
end
local zCount = redis.call('ZCARD', KEYS[2])
if zCount ~= setCount then
  return false
end
local function syncSample(sample)
  for i = 1, #sample, 2 do
    local member = sample[i]
    local score = tonumber(sample[i + 1]) or 0
    local jobKey = ARGV[3] .. member
    local hFinRaw = redis.call('HGET', jobKey, 'finishedOn')
    if hFinRaw == false then
      if redis.call('EXISTS', jobKey) == 0 then
        redis.call('SREM', KEYS[1], member)
        redis.call('ZREM', KEYS[2], member)
      end
    else
      local hFin = tonumber(hFinRaw)
      if hFin and hFin ~= score then
        redis.call('ZADD', KEYS[2], hFin, member)
      end
    end
  end
end
if zCount <= 256 then
  syncSample(redis.call('ZRANGE', KEYS[2], 0, -1, 'WITHSCORES'))
else
  syncSample(redis.call('ZRANGE', KEYS[2], 0, 15, 'WITHSCORES'))
  syncSample(redis.call('ZRANGE', KEYS[2], -16, -1, 'WITHSCORES'))
end
local limit = tonumber(ARGV[2]) or 1000
local threshold = tonumber(ARGV[1]) or 0
local due = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, limit)
for _, id in ipairs(due) do
  removeEndedJobRecord(KEYS[1], KEYS[2], ARGV[3], ARGV[4], id)
end
local oldest = redis.call('ZRANGE', KEYS[2], 0, 0, 'WITHSCORES')
if not oldest or #oldest < 2 then
  return { due, 'inf' }
end
local oldestScore = tonumber(oldest[2]) or 0
if #due >= limit and oldestScore <= threshold then
  return { due, '' }
end
return { due, tostring(oldestScore) }
`;

/**
 * Removes a job that is not active from every state it can be in, as BullMQ's removeJob-2.lua does, and with the dead-letter key
 * (KEYS[9]) the letters of the job.
 */
export const REMOVE_JOB_LUA_SCRIPT = `
-- KEYS[1]: job hash key
-- KEYS[2..7]: waiting, delayed, active, completed, failed and cancelled keys
-- KEYS[8]: the index of the job's user (a placeholder key when it has none)
-- KEYS[9]: dead-letter key (optional)
-- ARGV[1]: job id
-- Returns 1 after removing the job, 0 when it is active (its attempt is still running) or unknown.
${DEAD_LETTER_LUA_FUNCTIONS}
${USER_STATE_INDEX_LUA_FUNCTIONS}
${FAIR_WAIT_LUA_HELPERS}
local state = redis.call('HGET', KEYS[1], 'state')
if state == 'active' then
  return 0
end
if KEYS[9] and KEYS[9] ~= '' then
  removeLettersOfJob(KEYS[9], ARGV[1])
  removeListedLettersOfJob(KEYS[9], ARGV[1])
end
local outboxKey = KEYS[1] .. ':webhook_outbox'
redis.call('DEL', KEYS[1] .. ':logs', outboxKey, outboxKey .. ':claim')
local queuePrefix = queuePrefixFromSuffixKey(KEYS[2], ':waiting')
if queuePrefix then
  redis.call('SREM', queuePrefix .. ':webhook_outbox:pending', outboxKey)
end
for i = 5, 7 do
  redis.call('ZREM', KEYS[i] .. ':by_time', ARGV[1])
end
if not state then
  return 0
end
local t = redis.call('TYPE', KEYS[2])
local typeName = (type(t) == 'table' and t.ok) or t
if typeName == 'list' then
  redis.call('LREM', KEYS[2], 0, ARGV[1])
else
  redis.call('ZREM', KEYS[2], ARGV[1])
end
if state == 'waiting' then
  removeFairWaiting(queuePrefix, KEYS[1], ARGV[1])
end
redis.call('ZREM', KEYS[3], ARGV[1])
for i = 4, 7 do
  redis.call('SREM', KEYS[i], ARGV[1])
end
redis.call('ZREM', KEYS[8], ARGV[1])
removeFromAllByState(queuePrefix, KEYS[8], ARGV[1])
redis.call('DEL', KEYS[1])
return 1
`;

export const OLDEST_WAITING_SINCE_LUA_SCRIPT = `
-- KEYS[1]: waitingKey
-- ARGV[1]: now ms
-- ARGV[2]: PRIORITY_SCORE_BAND (1000000000000)
-- ARGV[3]: MAX_WAITING_BANDS (10)
-- Returns oldest wait duration in ms, or nil when no job waits.
local t = redis.call('TYPE', KEYS[1])
local typeName = (type(t) == 'table' and t.ok) or t
if typeName ~= 'zset' then
  return nil
end
local now = tonumber(ARGV[1])
local bandSize = tonumber(ARGV[2])
local maxBands = tonumber(ARGV[3])
local from = '-inf'
local longestWait = nil
for _ = 1, maxBands do
  local head = redis.call('ZRANGEBYSCORE', KEYS[1], from, '+inf', 'WITHSCORES', 'LIMIT', 0, 1)
  if not head or #head < 2 then
    break
  end
  local score = tonumber(head[2])
  local rawDiff = (now % bandSize) - (score % bandSize)
  local wait
  if rawDiff < 0 and rawDiff >= -60000 then
    wait = 0
  else
    wait = (rawDiff + bandSize) % bandSize
  end
  if longestWait == nil or wait > longestWait then
    longestWait = wait
  end
  from = tostring((math.floor(score / bandSize) + 1) * bandSize)
end
return longestWait
`;
