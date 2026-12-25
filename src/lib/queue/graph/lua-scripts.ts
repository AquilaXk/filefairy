/**
 * Atomic Lua scripts for job graph state.
 *
 * Every script touches only keys of one graph, which share the `{gid}` hash tag, so each EVAL
 * stays in one Redis Cluster slot. Scripts never write queue keys: nodes that become ready are
 * appended to the graph outbox (`graph:{gid}:outbox`), and the scheduler moves them onto the
 * resource-class queues through the queue engine afterwards (transactional outbox).
 *
 * Node transitions are guarded, so a repeated completion or failure of the same node is a no-op.
 */

export const INIT_GRAPH_LUA_SCRIPT = `
-- KEYS[1]: graphKey    KEYS[2]: depsKey    KEYS[3]: childrenKey
-- KEYS[4]: nodesKey    KEYS[5]: outputsKey KEYS[6]: outboxKey
-- ARGV[1]: gid
-- ARGV[2]: JSON graph fields to store on the graph hash
-- ARGV[3]: JSON nodes array [{ id, op, inDegree, children }]
-- ARGV[4]: createdAt timestamp ms
-- ARGV[5]: milliseconds a graph that never ends is kept: every key of the graph expires then unless the end of the graph
--          (FORGET_ENDED_GRAPH_LUA_SCRIPT) sets the shorter retention of an ended graph first
-- ARGV[6]: JSON webhook outbox record of the job.created event ('' when none); stored in <graphKey>:webhook_outbox in the same call

if redis.call('EXISTS', KEYS[1]) == 1 then
  return redis.error_reply('Graph already exists: ' .. ARGV[1])
end

local nodes = cjson.decode(ARGV[3])
local fields = cjson.decode(ARGV[2])
-- Decoded before the first write, so an unreadable record refuses the init instead of storing the graph without its event.
local createdRecord = nil
if ARGV[6] ~= '' then
  createdRecord = cjson.decode(ARGV[6])
end
for k, v in pairs(fields) do
  redis.call('HSET', KEYS[1], k, tostring(v))
end
redis.call('HSET', KEYS[1], 'graphId', ARGV[1], 'status', 'running', 'completedNodes', '0', 'failedNodes', '0', 'remainingNodes', tostring(#nodes), 'hasExported', '0')
if createdRecord and createdRecord.id then
  local webhookOutboxKey = KEYS[1] .. ':webhook_outbox'
  redis.call('HSET', webhookOutboxKey, createdRecord.id, ARGV[6])
  redis.call('PEXPIRE', webhookOutboxKey, ARGV[5])
end

local openKey = KEYS[1] .. ':open'
local ready = {}
for _, n in ipairs(nodes) do
  redis.call('HSET', KEYS[2], n.id, tostring(n.inDegree))
  redis.call('HSET', KEYS[3], n.id, cjson.encode(n.children or {}))
  local initialStatus = (n.inDegree == 0) and 'waiting' or 'pending'
  local nodeDoc = {
    id = n.id, op = n.op, status = initialStatus, outputs = {}, createdAt = tonumber(ARGV[4])
  }
  if n.ignoreError == true then
    nodeDoc.ignoreError = true
  end
  redis.call('HSET', KEYS[4], n.id, cjson.encode(nodeDoc))
  redis.call('SADD', openKey, n.id)
  if n.inDegree == 0 then
    redis.call('RPUSH', KEYS[6], n.id)
    table.insert(ready, n.id)
  end
end
for _, key in ipairs(KEYS) do
  redis.call('PEXPIRE', key, ARGV[5])
end
redis.call('PEXPIRE', openKey, ARGV[5])

return cjson.encode(ready)
`;

export const NODE_STARTED_LUA_SCRIPT = `
-- KEYS[1]: graphKey  KEYS[2]: nodesKey
-- ARGV[1]: nodeId    ARGV[2]: startedAt timestamp ms

if redis.call('HGET', KEYS[1], 'status') ~= 'running' then
  return 0
end
local rawNode = redis.call('HGET', KEYS[2], ARGV[1])
if not rawNode then
  return 0
end
local state = cjson.decode(rawNode)
if state.status ~= 'waiting' and state.status ~= 'active' then
  return 0
end
state.status = 'active'
state.startedAt = tonumber(ARGV[2])
redis.call('HSET', KEYS[2], ARGV[1], cjson.encode(state))
return 1
`;

/** Shared outbox write: stores a graph webhook marker in the same script that ends the graph. */
const GRAPH_WEBHOOK_OUTBOX_LUA = `
local function recordGraphWebhook(graphKey, event, nowMs)
  local url = redis.call('HGET', graphKey, 'webhookUrl')
  local secret = redis.call('HGET', graphKey, 'webhookSecret')
  if not url or url == '' or not secret or secret == '' then
    return 0
  end
  local gid = redis.call('HGET', graphKey, 'graphId')
  if not gid or gid == '' then
    return 0
  end
  local owner = redis.call('HGET', graphKey, 'owner') or ''
  local keyId = redis.call('HGET', graphKey, 'webhookKeyId') or ''
  local record = {
    id = 'outbox:graph:' .. gid .. ':' .. event,
    deliveryId = 'wh_graph_' .. gid .. '_' .. event,
    event = event,
    targetUrl = url,
    sealedSecret = secret,
    secretBinding = gid,
    source = 'graph',
    sourceId = gid,
    sourceKey = graphKey,
    createdAt = tonumber(nowMs),
    attempts = 0,
    nextAttemptAt = 0
  }
  if owner ~= '' then
    record.ownerUserId = owner
  end
  if keyId ~= '' then
    record.ownerKeyId = keyId
  end
  local outboxKey = graphKey .. ':webhook_outbox'
  redis.call('HSET', outboxKey, record.id, cjson.encode(record))
  local ttl = redis.call('PTTL', graphKey)
  if not ttl or ttl <= 0 then
    ttl = 604800000
  end
  redis.call('PEXPIRE', outboxKey, ttl)
  return 1
end
`;

export const PATCH_GRAPH_WEBHOOK_OUTBOX_LUA_SCRIPT = `
-- KEYS[1]: graph webhook outbox key
-- ARGV[1]: record id
-- ARGV[2]: expected raw JSON read before patching
-- ARGV[3]: patched JSON with payload attached
-- ARGV[4]: fallback TTL in ms when key has no TTL
-- Atomically attaches the payload to an existing graph outbox marker while preserving its deliveryId.
-- Returns 1 when still present (patched or already updated), 0 when already drained or deleted.
local current = redis.call('HGET', KEYS[1], ARGV[1])
if not current then
  return 0
end
if current == ARGV[2] then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
  local pttl = redis.call('PTTL', KEYS[1])
  if pttl < 0 then
    redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[4]) or 604800000)
  end
end
return 1
`;

/** Shared tail: marks the graph completed when no node can still run. */
const COMPLETE_WHEN_ALL_TERMINAL = `
local function allTerminal(nodesKey)
  local all = redis.call('HGETALL', nodesKey)
  for i = 2, #all, 2 do
    local s = cjson.decode(all[i]).status
    if s == 'pending' or s == 'waiting' or s == 'active' then
      return false
    end
  end
  return true
end
`;

/** Shared graph-edge decoder: separates data \`input\` edges from ordering-only \`dependsOn\` edges. */
const GRAPH_EDGE_HELPERS_LUA = `
local function pushUnique(list, seen, value)
  if type(value) ~= 'string' or value == '' or seen[value] then
    return
  end
  seen[value] = true
  table.insert(list, value)
end

local function collectIdField(field)
  local out = {}
  local seen = {}
  if type(field) == 'string' then
    pushUnique(out, seen, field)
  elseif type(field) == 'table' then
    for _, v in ipairs(field) do
      pushUnique(out, seen, v)
    end
  end
  return out, seen
end

local function loadGraphTopology(graphKey, childrenKey)
  local dataChildren = {}
  local orderOnlyChildren = {}
  local allChildren = {}
  local dataParents = {}
  local orderOnlyParents = {}
  local rawGraph = redis.call('HGET', graphKey, 'graph')
  if rawGraph and rawGraph ~= '' then
    local ok, decoded = pcall(cjson.decode, rawGraph)
    if ok and type(decoded) == 'table' and type(decoded.nodes) == 'table' then
      for nid, node in pairs(decoded.nodes) do
        dataChildren[nid] = dataChildren[nid] or {}
        orderOnlyChildren[nid] = orderOnlyChildren[nid] or {}
        allChildren[nid] = allChildren[nid] or {}
        local inputs, inputSet = collectIdField(node.input)
        local deps = collectIdField(node.dependsOn or node.depends_on)
        dataParents[nid] = inputs
        local orderOnly = {}
        local orderSeen = {}
        for _, p in ipairs(deps) do
          if not inputSet[p] then
            pushUnique(orderOnly, orderSeen, p)
          end
        end
        orderOnlyParents[nid] = orderOnly
        for _, p in ipairs(inputs) do
          dataChildren[p] = dataChildren[p] or {}
          allChildren[p] = allChildren[p] or {}
          table.insert(dataChildren[p], nid)
          table.insert(allChildren[p], nid)
        end
        for _, p in ipairs(orderOnly) do
          orderOnlyChildren[p] = orderOnlyChildren[p] or {}
          allChildren[p] = allChildren[p] or {}
          table.insert(orderOnlyChildren[p], nid)
          table.insert(allChildren[p], nid)
        end
      end
      return dataChildren, orderOnlyChildren, allChildren, dataParents, orderOnlyParents
    end
  end
  local rawChildren = redis.call('HGETALL', childrenKey)
  for i = 1, #rawChildren, 2 do
    local nid = rawChildren[i]
    local kids = cjson.decode(rawChildren[i + 1] or '[]')
    dataChildren[nid] = kids
    allChildren[nid] = kids
    orderOnlyChildren[nid] = {}
    for _, c in ipairs(kids) do
      dataParents[c] = dataParents[c] or {}
      table.insert(dataParents[c], nid)
      orderOnlyParents[c] = orderOnlyParents[c] or {}
    end
  end
  return dataChildren, orderOnlyChildren, allChildren, dataParents, orderOnlyParents
end
`;

export const NODE_COMPLETED_LUA_SCRIPT = `
-- KEYS[1]: graphKey    KEYS[2]: depsKey    KEYS[3]: childrenKey
-- KEYS[4]: nodesKey    KEYS[5]: outputsKey KEYS[6]: outboxKey
-- ARGV[1]: nodeId  ARGV[2]: outputs JSON array  ARGV[3]: finishedAt ms  ARGV[4]: units
-- ARGV[5]: engine id ('' for none)  ARGV[6]: engine version ('' for none)  ARGV[7]: warnings JSON array ('' for none)
-- Returns { applied(0|1), graphStatus, readyNodeIds JSON, accumulatedUnits, reservationId, inputKeys JSON }
${COMPLETE_WHEN_ALL_TERMINAL}
${GRAPH_WEBHOOK_OUTBOX_LUA}
local graphStatus = redis.call('HGET', KEYS[1], 'status')
if graphStatus ~= 'running' then
  return { 0, graphStatus or 'missing', '[]', '0' }
end
local rawNode = redis.call('HGET', KEYS[4], ARGV[1])
if not rawNode then
  return { 0, graphStatus, '[]', '0' }
end
local nodeState = cjson.decode(rawNode)
-- A node completes once: a repeated completion leaves counters and child in-degrees unchanged.
if nodeState.status ~= 'waiting' and nodeState.status ~= 'active' then
  return { 0, graphStatus, '[]', redis.call('HGET', KEYS[1], 'accumulatedUnits') or '0' }
end

nodeState.status = 'completed'
nodeState.finishedAt = tonumber(ARGV[3])
nodeState.outputs = cjson.decode(ARGV[2])
local engine = ARGV[5] and string.match(ARGV[5], '^%s*(.-)%s*$') or ''
if engine ~= '' then
  nodeState.engine = engine
  local engineVersion = ARGV[6] and string.match(ARGV[6], '^%s*(.-)%s*$') or ''
  if engineVersion ~= '' then
    nodeState.engineVersion = engineVersion
  end
end
local warningsRaw = ARGV[7] and string.match(ARGV[7], '^%s*(.-)%s*$') or ''
if warningsRaw ~= '' then
  nodeState.warnings = cjson.decode(warningsRaw)
end
redis.call('HSET', KEYS[4], ARGV[1], cjson.encode(nodeState))
redis.call('HSET', KEYS[5], ARGV[1], ARGV[2])
redis.call('SREM', KEYS[1] .. ':open', ARGV[1])
if type(nodeState.op) == 'string' and string.sub(nodeState.op, 1, 7) == 'export.' then
  redis.call('HSET', KEYS[1], 'hasExported', '1')
end
redis.call('HINCRBY', KEYS[1], 'completedNodes', 1)
local units = redis.call('HINCRBY', KEYS[1], 'accumulatedUnits', tonumber(ARGV[4]) or 1)

local ready = {}
for _, childId in ipairs(cjson.decode(redis.call('HGET', KEYS[3], ARGV[1]) or '[]')) do
  local childState = cjson.decode(redis.call('HGET', KEYS[4], childId))
  if childState.status == 'pending' then
    local remaining = redis.call('HINCRBY', KEYS[2], childId, -1)
    if remaining == 0 then
      childState.status = 'waiting'
      redis.call('HSET', KEYS[4], childId, cjson.encode(childState))
      redis.call('RPUSH', KEYS[6], childId)
      table.insert(ready, childId)
    end
  end
end

local status = 'running'
local terminal = false
if redis.call('HGET', KEYS[1], 'remainingNodes') then
  terminal = redis.call('HINCRBY', KEYS[1], 'remainingNodes', -1) <= 0
else
  terminal = allTerminal(KEYS[4])
end
if terminal then
  status = 'completed'
  redis.call('HSET', KEYS[1], 'status', status, 'finishedOn', ARGV[3])
  recordGraphWebhook(KEYS[1], 'graph.completed', ARGV[3])
end
return { 1, status, cjson.encode(ready), tostring(units), redis.call('HGET', KEYS[1], 'reservationId') or '', redis.call('HGET', KEYS[1], 'inputKeys') or '[]' }
`;

export const NODE_FAILED_LUA_SCRIPT = `
-- KEYS[1]: graphKey  KEYS[2]: childrenKey  KEYS[3]: nodesKey  KEYS[4]: outboxKey  [KEYS[5]: depsKey]
-- ARGV[1]: nodeId  ARGV[2]: error message  ARGV[3]: finishedAt ms  ARGV[4]: refusal code of the failure ('' for none)
-- Returns { applied(0|1), graphStatus, cancelledNodeIds JSON, skippedNodeIds JSON, accumulatedUnits, reservationId, inputKeys JSON, hasExported, readyNodeIds JSON }
${COMPLETE_WHEN_ALL_TERMINAL}
${GRAPH_WEBHOOK_OUTBOX_LUA}
${GRAPH_EDGE_HELPERS_LUA}
local graphStatus = redis.call('HGET', KEYS[1], 'status')
if graphStatus ~= 'running' then
  return { 0, graphStatus or 'missing', '[]', '[]' }
end
local rawNode = redis.call('HGET', KEYS[3], ARGV[1])
if not rawNode then
  return { 0, graphStatus, '[]', '[]' }
end
local nodeState = cjson.decode(rawNode)
if nodeState.status ~= 'waiting' and nodeState.status ~= 'active' then
  return { 0, graphStatus, '[]', '[]' }
end

nodeState.status = 'failed'
nodeState.error = ARGV[2]
if ARGV[4] ~= '' then
  nodeState.errorCode = ARGV[4]
end
nodeState.finishedAt = tonumber(ARGV[3])
redis.call('HSET', KEYS[3], ARGV[1], cjson.encode(nodeState))
local openKey = KEYS[1] .. ':open'
local depsKey = KEYS[5] or (KEYS[1] .. ':deps')
redis.call('SREM', openKey, ARGV[1])
redis.call('HINCRBY', KEYS[1], 'failedNodes', 1)

if nodeState.ignoreError == true then
  local dataChildren, orderOnlyChildren = loadGraphTopology(KEYS[1], KEYS[2])
  local skipped = {}
  local terminalDelta = 1
  local queue = { ARGV[1] }
  local visited = { [ARGV[1]] = true }
  local head = 1
  while head <= #queue do
    local curr = queue[head]
    head = head + 1
    for _, childId in ipairs(dataChildren[curr] or {}) do
      if not visited[childId] then
        visited[childId] = true
        table.insert(queue, childId)
        local rawChild = redis.call('HGET', KEYS[3], childId)
        if rawChild then
          local s = cjson.decode(rawChild)
          if s.status == 'pending' or s.status == 'waiting' then
            s.status = 'skipped'
            s.finishedAt = tonumber(ARGV[3])
            redis.call('HSET', KEYS[3], childId, cjson.encode(s))
            redis.call('SREM', openKey, childId)
            redis.call('LREM', KEYS[4], 0, childId)
            table.insert(skipped, childId)
            terminalDelta = terminalDelta + 1
          end
        end
      end
    end
  end

  local ready = {}
  local sources = { ARGV[1] }
  for _, sid in ipairs(skipped) do
    table.insert(sources, sid)
  end
  for _, src in ipairs(sources) do
    for _, childId in ipairs(orderOnlyChildren[src] or {}) do
      local rawChild = redis.call('HGET', KEYS[3], childId)
      if rawChild then
        local childState = cjson.decode(rawChild)
        if childState.status == 'pending' then
          local remaining = redis.call('HINCRBY', depsKey, childId, -1)
          if remaining <= 0 then
            childState.status = 'waiting'
            redis.call('HSET', KEYS[3], childId, cjson.encode(childState))
            redis.call('RPUSH', KEYS[4], childId)
            table.insert(ready, childId)
          end
        end
      end
    end
  end

  local status = 'running'
  local terminal = false
  if redis.call('HGET', KEYS[1], 'remainingNodes') then
    terminal = redis.call('HINCRBY', KEYS[1], 'remainingNodes', -terminalDelta) <= 0
  else
    terminal = allTerminal(KEYS[3])
  end
  if terminal then
    status = 'completed'
    redis.call('HSET', KEYS[1], 'status', status, 'finishedOn', ARGV[3])
    recordGraphWebhook(KEYS[1], 'graph.completed', ARGV[3])
  end
  return { 1, status, '[]', cjson.encode(skipped), redis.call('HGET', KEYS[1], 'accumulatedUnits') or '0', redis.call('HGET', KEYS[1], 'reservationId') or '', redis.call('HGET', KEYS[1], 'inputKeys') or '[]', '0', cjson.encode(ready) }
end

if (redis.call('HGET', KEYS[1], 'policy') or 'fail_fast') == 'fail_fast' then
  redis.call('HSET', KEYS[1], 'status', 'failed', 'failedReason', ARGV[2], 'finishedOn', ARGV[3], 'remainingNodes', '0')
  recordGraphWebhook(KEYS[1], 'graph.failed', ARGV[3])
  local cancelled = {}
  local exported = false
  local hasExportedField = redis.call('HGET', KEYS[1], 'hasExported')
  if hasExportedField ~= false then
    exported = (hasExportedField == '1')
    local openIds = redis.call('SMEMBERS', openKey)
    if #openIds > 0 then
      for i = 1, #openIds, 500 do
        local stop = math.min(i + 499, #openIds)
        local raws = redis.call('HMGET', KEYS[3], unpack(openIds, i, stop))
        for j = 1, #raws do
          local rawItem = raws[j]
          if rawItem then
            local s = cjson.decode(rawItem)
            if s.status == 'pending' or s.status == 'waiting' or s.status == 'active' then
              local nid = openIds[i + j - 1]
              s.status = 'cancelled'
              redis.call('HSET', KEYS[3], nid, cjson.encode(s))
              redis.call('LREM', KEYS[4], 0, nid)
              table.insert(cancelled, nid)
            end
          end
        end
      end
    end
    redis.call('DEL', openKey)
  else
    local all = redis.call('HGETALL', KEYS[3])
    for i = 1, #all, 2 do
      local s = cjson.decode(all[i + 1])
      if s.status == 'completed' and type(s.op) == 'string' and string.sub(s.op, 1, 7) == 'export.' then
        exported = true
      elseif s.status == 'pending' or s.status == 'waiting' or s.status == 'active' then
        s.status = 'cancelled'
        redis.call('HSET', KEYS[3], all[i], cjson.encode(s))
        redis.call('LREM', KEYS[4], 0, all[i])
        table.insert(cancelled, all[i])
      end
    end
  end
  local units = exported and (redis.call('HGET', KEYS[1], 'accumulatedUnits') or '0') or '0'
  return { 1, 'failed', cjson.encode(cancelled), '[]', units, redis.call('HGET', KEYS[1], 'reservationId') or '', redis.call('HGET', KEYS[1], 'inputKeys') or '[]', exported and '1' or '0', '[]' }
end

-- continue policy: skip every descendant that has not run yet.
local skipped = {}
local terminalDelta = 1
local queue = { ARGV[1] }
local visited = { [ARGV[1]] = true }
local head = 1
while head <= #queue do
  local curr = queue[head]
  head = head + 1
  for _, childId in ipairs(cjson.decode(redis.call('HGET', KEYS[2], curr) or '[]')) do
    if not visited[childId] then
      visited[childId] = true
      table.insert(queue, childId)
      local s = cjson.decode(redis.call('HGET', KEYS[3], childId))
      if s.status == 'pending' or s.status == 'waiting' then
        s.status = 'skipped'
        redis.call('HSET', KEYS[3], childId, cjson.encode(s))
        redis.call('SREM', openKey, childId)
        redis.call('LREM', KEYS[4], 0, childId)
        table.insert(skipped, childId)
        terminalDelta = terminalDelta + 1
      end
    end
  end
end

local status = 'running'
local terminal = false
if redis.call('HGET', KEYS[1], 'remainingNodes') then
  terminal = redis.call('HINCRBY', KEYS[1], 'remainingNodes', -terminalDelta) <= 0
else
  terminal = allTerminal(KEYS[3])
end
if terminal then
  status = 'completed'
  redis.call('HSET', KEYS[1], 'status', status, 'finishedOn', ARGV[3])
  recordGraphWebhook(KEYS[1], 'graph.completed', ARGV[3])
end
return { 1, status, '[]', cjson.encode(skipped), redis.call('HGET', KEYS[1], 'accumulatedUnits') or '0', redis.call('HGET', KEYS[1], 'reservationId') or '', redis.call('HGET', KEYS[1], 'inputKeys') or '[]', '0', '[]' }
`;

export const CANCEL_NODE_LUA_SCRIPT = `
-- KEYS[1]: graphKey  KEYS[2]: depsKey  KEYS[3]: childrenKey  KEYS[4]: nodesKey  KEYS[5]: outboxKey  KEYS[6]: openKey
-- ARGV[1]: nodeId  ARGV[2]: reason  ARGV[3]: nowMs
-- Returns:
--   on refusal: { 0, reasonCode, graphStatus, nodeStatus }
--   on success: { 1, finalGraphStatus, skippedNodeIds JSON, readyNodeIds JSON, accumulatedUnits, reservationId, inputKeys JSON, hasExported }
${COMPLETE_WHEN_ALL_TERMINAL}
${GRAPH_WEBHOOK_OUTBOX_LUA}
${GRAPH_EDGE_HELPERS_LUA}
local graphStatus = redis.call('HGET', KEYS[1], 'status')
if not graphStatus then
  return { 0, 'graph_not_found', '', '' }
end
if graphStatus ~= 'running' then
  return { 0, 'graph_not_running', graphStatus, '' }
end
local rawNode = redis.call('HGET', KEYS[4], ARGV[1])
if not rawNode then
  return { 0, 'node_not_found', graphStatus, '' }
end
local nodeState = cjson.decode(rawNode)
if nodeState.status ~= 'pending' and nodeState.status ~= 'waiting' and nodeState.status ~= 'active' then
  return { 0, 'node_not_cancellable', graphStatus, nodeState.status }
end

nodeState.status = 'cancelled'
nodeState.finishedAt = tonumber(ARGV[3])
redis.call('HSET', KEYS[4], ARGV[1], cjson.encode(nodeState))
redis.call('SREM', KEYS[6], ARGV[1])
redis.call('LREM', KEYS[5], 0, ARGV[1])

local dataChildren, orderOnlyChildren = loadGraphTopology(KEYS[1], KEYS[3])
local skipped = {}
local terminalDelta = 1
local queue = { ARGV[1] }
local visited = { [ARGV[1]] = true }
local head = 1
while head <= #queue do
  local curr = queue[head]
  head = head + 1
  for _, childId in ipairs(dataChildren[curr] or {}) do
    if not visited[childId] then
      visited[childId] = true
      table.insert(queue, childId)
      local rawChild = redis.call('HGET', KEYS[4], childId)
      if rawChild then
        local s = cjson.decode(rawChild)
        if s.status == 'pending' or s.status == 'waiting' or s.status == 'active' then
          s.status = 'skipped'
          s.finishedAt = tonumber(ARGV[3])
          redis.call('HSET', KEYS[4], childId, cjson.encode(s))
          redis.call('SREM', KEYS[6], childId)
          redis.call('LREM', KEYS[5], 0, childId)
          table.insert(skipped, childId)
          terminalDelta = terminalDelta + 1
        end
      end
    end
  end
end

local ready = {}
local sources = { ARGV[1] }
for _, sid in ipairs(skipped) do
  table.insert(sources, sid)
end
for _, src in ipairs(sources) do
  for _, childId in ipairs(orderOnlyChildren[src] or {}) do
    local rawChild = redis.call('HGET', KEYS[4], childId)
    if rawChild then
      local childState = cjson.decode(rawChild)
      if childState.status == 'pending' then
        local remaining = redis.call('HINCRBY', KEYS[2], childId, -1)
        if remaining <= 0 then
          childState.status = 'waiting'
          redis.call('HSET', KEYS[4], childId, cjson.encode(childState))
          redis.call('RPUSH', KEYS[5], childId)
          table.insert(ready, childId)
        end
      end
    end
  end
end

local finalStatus = 'running'
local terminal = false
if redis.call('HGET', KEYS[1], 'remainingNodes') then
  terminal = redis.call('HINCRBY', KEYS[1], 'remainingNodes', -terminalDelta) <= 0
else
  terminal = allTerminal(KEYS[4])
end
if terminal then
  local completedNodes = tonumber(redis.call('HGET', KEYS[1], 'completedNodes') or '0')
  if completedNodes >= 1 then
    finalStatus = 'completed'
    redis.call('HSET', KEYS[1], 'status', 'completed', 'finishedOn', ARGV[3])
    recordGraphWebhook(KEYS[1], 'graph.completed', ARGV[3])
  else
    finalStatus = 'cancelled'
    redis.call('HSET', KEYS[1], 'status', 'cancelled', 'failedReason', ARGV[2], 'finishedOn', ARGV[3])
  end
end
return {
  1,
  finalStatus,
  cjson.encode(skipped),
  cjson.encode(ready),
  redis.call('HGET', KEYS[1], 'accumulatedUnits') or '0',
  redis.call('HGET', KEYS[1], 'reservationId') or '',
  redis.call('HGET', KEYS[1], 'inputKeys') or '[]',
  redis.call('HGET', KEYS[1], 'hasExported') or '0'
}
`;

export const RETRY_NODE_LUA_SCRIPT = `
-- KEYS[1]: graphKey  KEYS[2]: depsKey  KEYS[3]: childrenKey  KEYS[4]: nodesKey  KEYS[5]: outboxKey  KEYS[6]: openKey
-- ARGV[1]: nodeId  ARGV[2]: nowMs
-- Returns:
--   on refusal: { 0, reasonCode, graphStatus, nodeStatus, extraJson }
--   on success: { 1, 'running', restoredNodeIds JSON }
${GRAPH_EDGE_HELPERS_LUA}
local graphStatus = redis.call('HGET', KEYS[1], 'status')
if not graphStatus then
  return { 0, 'graph_not_found', '', '', '[]' }
end
if graphStatus ~= 'running' then
  return { 0, 'graph_terminal', graphStatus, '', '[]' }
end
local rawNode = redis.call('HGET', KEYS[4], ARGV[1])
if not rawNode then
  return { 0, 'node_not_found', graphStatus, '', '[]' }
end
local nodeState = cjson.decode(rawNode)
if nodeState.status ~= 'failed' and nodeState.status ~= 'cancelled' then
  return { 0, 'node_not_retryable', graphStatus, nodeState.status, '[]' }
end

local _, orderOnlyChildren, allChildren, dataParents, orderOnlyParents = loadGraphTopology(KEYS[1], KEYS[3])
local allRaw = redis.call('HGETALL', KEYS[4])
local states = {}
for i = 1, #allRaw, 2 do
  states[allRaw[i]] = cjson.decode(allRaw[i + 1])
end

local missingUpstream = {}
for _, p in ipairs(dataParents[ARGV[1]] or {}) do
  local ps = states[p]
  if not ps or ps.status ~= 'completed' then
    table.insert(missingUpstream, p)
  end
end
for _, p in ipairs(orderOnlyParents[ARGV[1]] or {}) do
  local ps = states[p]
  if ps and (ps.status == 'pending' or ps.status == 'waiting' or ps.status == 'active') then
    table.insert(missingUpstream, p)
  end
end
if #missingUpstream > 0 then
  return { 0, 'upstream_not_completed', graphStatus, nodeState.status, cjson.encode(missingUpstream) }
end

if nodeState.status == 'failed' then
  local failedCount = tonumber(redis.call('HGET', KEYS[1], 'failedNodes') or '0')
  if failedCount > 0 then
    redis.call('HSET', KEYS[1], 'failedNodes', tostring(failedCount - 1))
  end
end

nodeState.status = 'waiting'
nodeState.error = nil
nodeState.errorCode = nil
nodeState.startedAt = nil
nodeState.finishedAt = nil
nodeState.outputs = {}
states[ARGV[1]] = nodeState
redis.call('HSET', KEYS[4], ARGV[1], cjson.encode(nodeState))
redis.call('HSET', KEYS[2], ARGV[1], '0')
redis.call('SADD', KEYS[6], ARGV[1])
redis.call('LREM', KEYS[5], 0, ARGV[1])
redis.call('RPUSH', KEYS[5], ARGV[1])
local reopenedDelta = 1

-- Collect skipped descendants reachable from ARGV[1].
local skippedCandidates = {}
local seen = { [ARGV[1]] = true }
local queue = { ARGV[1] }
local head = 1
while head <= #queue do
  local curr = queue[head]
  head = head + 1
  for _, childId in ipairs(allChildren[curr] or {}) do
    if not seen[childId] then
      seen[childId] = true
      table.insert(queue, childId)
      local cs = states[childId]
      if cs and cs.status == 'skipped' then
        table.insert(skippedCandidates, childId)
      end
    end
  end
end

-- Restore skipped descendants whose data inputs are all completed or reopened (not failed/cancelled/skipped).
local restored = {}
local restoredSet = {}
local changed = true
while changed do
  changed = false
  for _, cid in ipairs(skippedCandidates) do
    if not restoredSet[cid] then
      local canRestore = true
      for _, p in ipairs(dataParents[cid] or {}) do
        local ps = states[p]
        if not ps or ps.status == 'failed' or ps.status == 'cancelled' or ps.status == 'skipped' then
          canRestore = false
          break
        end
      end
      if canRestore then
        local cs = states[cid]
        cs.status = 'pending'
        cs.error = nil
        cs.errorCode = nil
        cs.startedAt = nil
        cs.finishedAt = nil
        cs.outputs = {}
        restoredSet[cid] = true
        table.insert(restored, cid)
        reopenedDelta = reopenedDelta + 1
        changed = true
      end
    end
  end
end

local function computeInDegree(nid)
  local deg = 0
  for _, p in ipairs(dataParents[nid] or {}) do
    local ps = states[p]
    if not ps or ps.status ~= 'completed' then
      deg = deg + 1
    end
  end
  for _, p in ipairs(orderOnlyParents[nid] or {}) do
    local ps = states[p]
    if ps and (ps.status == 'pending' or ps.status == 'waiting' or ps.status == 'active') then
      deg = deg + 1
    end
  end
  return deg
end

for _, cid in ipairs(restored) do
  local deg = computeInDegree(cid)
  redis.call('HSET', KEYS[4], cid, cjson.encode(states[cid]))
  redis.call('HSET', KEYS[2], cid, tostring(deg))
  redis.call('SADD', KEYS[6], cid)
end

-- Recompute inDegree for still-pending ordering-only children of reopened nodes so they wait cleanly.
local reopenedList = { ARGV[1] }
for _, cid in ipairs(restored) do
  table.insert(reopenedList, cid)
end
local recomputedPending = {}
for _, src in ipairs(reopenedList) do
  for _, childId in ipairs(orderOnlyChildren[src] or {}) do
    local cs = states[childId]
    if cs and cs.status == 'pending' and not restoredSet[childId] and not recomputedPending[childId] then
      recomputedPending[childId] = true
      redis.call('HSET', KEYS[2], childId, tostring(computeInDegree(childId)))
    end
  end
end

if redis.call('HGET', KEYS[1], 'remainingNodes') then
  redis.call('HINCRBY', KEYS[1], 'remainingNodes', reopenedDelta)
end
return { 1, 'running', cjson.encode(restored) }
`;

export const CANCEL_GRAPH_LUA_SCRIPT = `
-- KEYS[1]: graphKey  KEYS[2]: nodesKey  KEYS[3]: outboxKey
-- ARGV[1]: reason  ARGV[2]: finishedAt ms
-- Returns { applied(0|1), graphStatus, cancelledNodeIds JSON, reservationId, inputKeys JSON }

local status = redis.call('HGET', KEYS[1], 'status')
if status ~= 'running' then
  return { 0, status or 'missing', '[]' }
end
redis.call('HSET', KEYS[1], 'status', 'cancelled', 'failedReason', ARGV[1], 'finishedOn', ARGV[2], 'remainingNodes', '0')
redis.call('DEL', KEYS[3])
local cancelled = {}
local exported = false
local openKey = KEYS[1] .. ':open'
local hasExportedField = redis.call('HGET', KEYS[1], 'hasExported')
if hasExportedField ~= false then
  exported = (hasExportedField == '1')
  local openIds = redis.call('SMEMBERS', openKey)
  if #openIds > 0 then
    for i = 1, #openIds, 500 do
      local stop = math.min(i + 499, #openIds)
      local raws = redis.call('HMGET', KEYS[2], unpack(openIds, i, stop))
      for j = 1, #raws do
        local rawItem = raws[j]
        if rawItem then
          local s = cjson.decode(rawItem)
          if s.status == 'pending' or s.status == 'waiting' or s.status == 'active' then
            local nid = openIds[i + j - 1]
            s.status = 'cancelled'
            redis.call('HSET', KEYS[2], nid, cjson.encode(s))
            table.insert(cancelled, nid)
          end
        end
      end
    end
  end
  redis.call('DEL', openKey)
else
  local all = redis.call('HGETALL', KEYS[2])
  for i = 1, #all, 2 do
    local s = cjson.decode(all[i + 1])
    if s.status == 'completed' and type(s.op) == 'string' and string.sub(s.op, 1, 7) == 'export.' then
      exported = true
    elseif s.status == 'pending' or s.status == 'waiting' or s.status == 'active' then
      s.status = 'cancelled'
      redis.call('HSET', KEYS[2], all[i], cjson.encode(s))
      table.insert(cancelled, all[i])
    end
  end
end
return { 1, 'cancelled', cjson.encode(cancelled), redis.call('HGET', KEYS[1], 'reservationId') or '', redis.call('HGET', KEYS[1], 'inputKeys') or '[]', redis.call('HGET', KEYS[1], 'accumulatedUnits') or '0', exported and '1' or '0' }
`;

export const FORGET_ENDED_GRAPH_LUA_SCRIPT = `
-- KEYS: every key of one ended graph, its state hash first
-- ARGV[1]: milliseconds the ended graph is kept
-- The webhook secret is emptied, not removed, since the state always carries the field. Returns 1.
if redis.call('EXISTS', KEYS[1]) == 1 then
  redis.call('HSET', KEYS[1], 'webhookSecret', '')
end
for _, key in ipairs(KEYS) do
  redis.call('PEXPIRE', key, ARGV[1])
end
redis.call('PEXPIRE', KEYS[1] .. ':open', ARGV[1])
return 1
`;

export const INDEX_USER_GRAPH_LUA_SCRIPT = `
-- KEYS[1]: the sorted set of the graphs of one user, scored by creation time (the {userId} tag keeps it in one slot)
-- ARGV[1]: gid  ARGV[2]: createdAt ms  ARGV[3]: now ms  ARGV[4]: ms a graph's state can live  ARGV[5]: most graphs kept
-- Adds the graph (a repeat keeps its first score), drops the graphs whose state has expired and those beyond the cap, and keeps
-- the set as long as the graph just added can live. Returns the number of graphs in the set.
redis.call('ZADD', KEYS[1], 'NX', ARGV[2], ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', '(' .. (tonumber(ARGV[3]) - tonumber(ARGV[4])))
local over = redis.call('ZCARD', KEYS[1]) - tonumber(ARGV[5])
if over > 0 then
  redis.call('ZREMRANGEBYRANK', KEYS[1], 0, over - 1)
end
if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[4]) then
  redis.call('PEXPIRE', KEYS[1], ARGV[4])
end
return redis.call('ZCARD', KEYS[1])
`;
