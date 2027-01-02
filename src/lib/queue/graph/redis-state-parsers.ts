import { GraphStateCorruptError } from '../../types';
import { toSchedulerJobGraph, type RawTaskNode } from '../../jobs/graph';
import { openWebhookSecretOrLog } from '../../security/sealed-webhook-secret';
import type { FailurePolicy, JobGraph } from './types';
import type { GraphExecutionState, GraphNodeState, GraphStatus, NodeExecutionStatus } from './scheduler-types';

/**
 * Parsers for the records the Redis graph scheduler persists (the graph hash and one JSON document
 * per node). A record that is missing a field or holds a value of the wrong type is corrupt: the
 * parser throws `GraphStateCorruptError` and never substitutes a default, so a damaged record
 * fails its graph instead of becoming an empty, running one. Error messages name the graph and
 * field only, never a value (a value can be a webhook secret).
 */

const GRAPH_STATUSES: ReadonlySet<string> = new Set<GraphStatus>(['running', 'completed', 'failed', 'cancelled']);
const GRAPH_POLICIES: ReadonlySet<string> = new Set<GraphExecutionState['policy']>(['fail_fast', 'continue']);
const NODE_STATUSES: ReadonlySet<string> = new Set<NodeExecutionStatus>([
  'pending',
  'waiting',
  'active',
  'completed',
  'failed',
  'cancelled',
  'skipped',
]);
const NON_NEGATIVE_INTEGER = /^\d+$/;

/**
 * Graph hash fields written by every graph submission. An empty string means "not provided"; an
 * absent field means the record is damaged.
 */
export const REQUIRED_META_FIELDS = [
  'owner',
  'reservationId',
  'webhookUrl',
  'webhookSecret',
  'originalFilename',
  'sourceStorageKey',
] as const;

function corrupt(graphId: string, what: string): GraphStateCorruptError {
  return new GraphStateCorruptError(`Graph ${graphId} has a corrupt scheduler record: ${what}.`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(graphId: string, record: Record<string, string | undefined>, field: string): string {
  const value = record[field];
  if (typeof value !== 'string' || value === '') {
    throw corrupt(graphId, `field "${field}" is missing`);
  }
  return value;
}

/** A field that is always written, where the empty string stands for "not provided". */
function optionalString(graphId: string, record: Record<string, string | undefined>, field: string): string | undefined {
  const value = record[field];
  if (typeof value !== 'string') {
    throw corrupt(graphId, `field "${field}" is missing`);
  }
  return value === '' ? undefined : value;
}

/** A field that older records may lack: absent or empty is "not provided". */
function echoString(record: Record<string, string | undefined>, field: string): string | undefined {
  const value = record[field];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function requireCount(graphId: string, record: Record<string, string | undefined>, field: string): number {
  const value = record[field];
  if (typeof value !== 'string' || !NON_NEGATIVE_INTEGER.test(value)) {
    throw corrupt(graphId, `field "${field}" is not a non-negative integer`);
  }
  const count = Number(value);
  if (!Number.isSafeInteger(count)) {
    throw corrupt(graphId, `field "${field}" is not a safe integer`);
  }
  return count;
}

/** `cjson` encodes an empty Lua table as `{}`, so an empty array may be stored as an empty object. */
function isEmptyObject(value: unknown): boolean {
  return isPlainObject(value) && Object.keys(value).length === 0;
}

function parseJson(graphId: string, what: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw corrupt(graphId, `${what} is not valid JSON`);
  }
}

/** A count a script reports (the units a graph charged); anything but a non-negative integer is corrupt, never 0. */
export function parseStoredCount(graphId: string, what: string, raw: unknown): number {
  const text = typeof raw === 'number' ? String(raw) : raw;
  if (typeof text !== 'string' || !NON_NEGATIVE_INTEGER.test(text) || !Number.isSafeInteger(Number(text))) {
    throw corrupt(graphId, `${what} is not a non-negative integer`);
  }
  return Number(text);
}

/** The status string a script or a hash reports; anything outside the known statuses is corrupt. */
export function parseGraphStatus(graphId: string, value: unknown): GraphStatus {
  if (typeof value !== 'string' || !GRAPH_STATUSES.has(value)) {
    throw corrupt(graphId, 'the graph status is missing or unknown');
  }
  return value as GraphStatus;
}

/** The inputs a node names: one node id or a list of them (`input` of the node types); absent for a node that reads none. */
function nodeInputs(graphId: string, nodeId: string, input: unknown): string[] {
  if (input === undefined) return [];
  const inputs = Array.isArray(input) ? input : [input];
  if (!inputs.every((id) => typeof id === 'string')) {
    throw corrupt(graphId, `graph node "${nodeId}" field "input" is not a node id or a list of them`);
  }
  return inputs;
}

/**
 * The stored graph definition: an object whose `nodes` is an object of objects that each name an `op` and whose `input`
 * (when it has one) names nodes of the graph, and whose `failurePolicy` (when it has one) is a known policy.
 */
export function parseGraphDefinition(graphId: string, text: string | undefined): JobGraph {
  if (typeof text !== 'string' || text === '') {
    throw corrupt(graphId, 'field "graph" is missing');
  }
  const parsed = parseJson(graphId, 'field "graph"', text);
  if (!isPlainObject(parsed) || !isPlainObject(parsed.nodes)) {
    throw corrupt(graphId, 'field "graph" has no "nodes" object');
  }
  if (parsed.failurePolicy !== undefined && !GRAPH_POLICIES.has(parsed.failurePolicy as string)) {
    throw corrupt(graphId, 'field "graph" has an unknown "failurePolicy"');
  }
  const rawNodes: Record<string, RawTaskNode> = {};
  for (const [nodeId, node] of Object.entries(parsed.nodes)) {
    if (!isPlainObject(node) || typeof node.op !== 'string') {
      throw corrupt(graphId, `graph node "${nodeId}" has no "op"`);
    }
    for (const input of nodeInputs(graphId, nodeId, node.input)) {
      if (!Object.hasOwn(parsed.nodes, input)) {
        throw corrupt(graphId, `graph node "${nodeId}" reads "${input}", which is not a node of the graph`);
      }
    }
    rawNodes[nodeId] = { ...node, id: typeof node.id === 'string' ? node.id : nodeId };
  }
  try {
    return toSchedulerJobGraph(rawNodes, parsed.failurePolicy as FailurePolicy | undefined);
  } catch (err) {
    throw corrupt(graphId, err instanceof Error ? err.message : 'graph contains an unknown node operation');
  }
}

/** A JSON list a script or the outputs hash returned (`{}` is how `cjson` encodes an empty list). */
export function parseStoredList<T>(graphId: string, what: string, raw: unknown): T[] {
  if (typeof raw !== 'string') {
    throw corrupt(graphId, `${what} is missing`);
  }
  const parsed = parseJson(graphId, what, raw);
  if (Array.isArray(parsed)) {
    return parsed as T[];
  }
  if (isEmptyObject(parsed)) {
    return [];
  }
  throw corrupt(graphId, `${what} is not a list`);
}

/** The legacy linear task list echoed by the job API; a stored value must be a JSON array. */
function parseTasks(graphId: string, text: string | undefined): unknown[] | undefined {
  if (text === undefined || text === '') {
    return undefined;
  }
  const parsed = parseJson(graphId, 'field "tasks"', text);
  if (!Array.isArray(parsed)) {
    throw corrupt(graphId, 'field "tasks" is not an array');
  }
  return parsed;
}

/**
 * The webhook secret of the graph, opened. A blob that cannot be opened (sealed under a key that is no longer configured) leaves
 * the graph readable without a secret, so its webhook is not signed rather than its whole state refused.
 */
function openedWebhookSecret(graphId: string, stored: string | undefined): string | undefined {
  return openWebhookSecretOrLog(stored, graphId, `graph ${graphId}`);
}

/** The graph hash without its node states (those are parsed one by one with `parseNodeState`). */
export type GraphMeta = Omit<GraphExecutionState, 'nodes'>;

/** Fields fetched via HMGET by `listGraphSummariesOfUser` to avoid transferring `graph`, `tasks`, `inputKeys` or decrypting `webhookSecret`. */
export const SUMMARY_META_FIELDS = [
  'graphId',
  'status',
  'policy',
  'owner',
  'reservationId',
  'webhookUrl',
  'webhookSecret',
  'originalFilename',
  'sourceStorageKey',
  'sourceFormat',
  'targetFormat',
  'namedTasks',
  'tag',
  'requestId',
  'apiKeyId',
  'createdAt',
  'finishedOn',
  'failedReason',
  'totalNodes',
  'completedNodes',
  'failedNodes',
] as const;

const EMPTY_SUMMARY_GRAPH: JobGraph = { nodes: {} };

/**
 * Validates scalar summary fields returned by `HMGET(k.graph, ...SUMMARY_META_FIELDS)`. Skips `webhookSecret` decryption
 * and `tasks` / `graph` JSON parsing unless `namedTasks === '1'` (in which case `rawGraphDef` is validated).
 */
export function parseGraphSummaryMeta(
  graphId: string,
  values: readonly (string | null)[],
  rawGraphDef?: string | null
): GraphMeta {
  const raw: Record<string, string | undefined> = {};
  SUMMARY_META_FIELDS.forEach((field, index) => {
    const val = values[index];
    if (typeof val === 'string') raw[field] = val;
  });

  const policy = requireString(graphId, raw, 'policy');
  if (!GRAPH_POLICIES.has(policy)) {
    throw corrupt(graphId, 'field "policy" is unknown');
  }
  const optional = Object.fromEntries(
    REQUIRED_META_FIELDS.map((field) => [field, optionalString(graphId, raw, field)])
  ) as Record<(typeof REQUIRED_META_FIELDS)[number], string | undefined>;
  const finishedOn = raw.finishedOn;
  if (finishedOn !== undefined && finishedOn !== '' && !NON_NEGATIVE_INTEGER.test(finishedOn)) {
    throw corrupt(graphId, 'field "finishedOn" is not a non-negative integer');
  }
  if (requireString(graphId, raw, 'graphId') !== graphId) {
    throw corrupt(graphId, 'field "graphId" names a different graph');
  }
  const namedTasks = echoString(raw, 'namedTasks') === '1';

  return {
    graphId,
    status: parseGraphStatus(graphId, raw.status),
    policy: policy as GraphExecutionState['policy'],
    ownerUserId: optional.owner,
    originalFilename: optional.originalFilename,
    sourceFormat: echoString(raw, 'sourceFormat'),
    targetFormat: echoString(raw, 'targetFormat'),
    ...(namedTasks ? { namedTasks: true } : {}),
    ...(echoString(raw, 'tag') ? { tag: echoString(raw, 'tag') } : {}),
    ...(echoString(raw, 'requestId') ? { requestId: echoString(raw, 'requestId') } : {}),
    ...(echoString(raw, 'apiKeyId') ? { apiKeyId: echoString(raw, 'apiKeyId') } : {}),
    createdAt: requireCount(graphId, raw, 'createdAt'),
    finishedAt: finishedOn ? Number(finishedOn) : undefined,
    failedReason: echoString(raw, 'failedReason'),
    totalNodes: requireCount(graphId, raw, 'totalNodes'),
    completedNodes: requireCount(graphId, raw, 'completedNodes'),
    failedNodes: requireCount(graphId, raw, 'failedNodes'),
    graph: namedTasks ? parseGraphDefinition(graphId, rawGraphDef ?? undefined) : EMPTY_SUMMARY_GRAPH,
  };
}

/**
 * Validates the graph hash. `sourceFormat`, `targetFormat` and `tasks` only echo the submission, so
 * records written before they existed stay readable; every other field must be present.
 */
export function parseGraphMeta(graphId: string, raw: Record<string, string | undefined>): GraphMeta {
  const policy = requireString(graphId, raw, 'policy');
  if (!GRAPH_POLICIES.has(policy)) {
    throw corrupt(graphId, 'field "policy" is unknown');
  }
  const optional = Object.fromEntries(
    REQUIRED_META_FIELDS.map((field) => [field, optionalString(graphId, raw, field)])
  ) as Record<(typeof REQUIRED_META_FIELDS)[number], string | undefined>;
  const finishedOn = raw.finishedOn;
  if (finishedOn !== undefined && finishedOn !== '' && !NON_NEGATIVE_INTEGER.test(finishedOn)) {
    throw corrupt(graphId, 'field "finishedOn" is not a non-negative integer');
  }

  if (requireString(graphId, raw, 'graphId') !== graphId) {
    throw corrupt(graphId, 'field "graphId" names a different graph');
  }

  return {
    graphId,
    status: parseGraphStatus(graphId, raw.status),
    policy: policy as GraphExecutionState['policy'],
    ownerUserId: optional.owner,
    reservationId: optional.reservationId,
    webhookUrl: optional.webhookUrl,
    webhookSecret: openedWebhookSecret(graphId, optional.webhookSecret),
    webhookKeyId: echoString(raw, 'webhookKeyId'),
    originalFilename: optional.originalFilename,
    sourceStorageKey: optional.sourceStorageKey,
    sourceFormat: echoString(raw, 'sourceFormat'),
    targetFormat: echoString(raw, 'targetFormat'),
    tasks: parseTasks(graphId, raw.tasks),
    ...(echoString(raw, 'namedTasks') === '1' ? { namedTasks: true } : {}),
    ...(echoString(raw, 'tag') ? { tag: echoString(raw, 'tag') } : {}),
    ...(echoString(raw, 'requestId') ? { requestId: echoString(raw, 'requestId') } : {}),
    ...(echoString(raw, 'apiKeyId') ? { apiKeyId: echoString(raw, 'apiKeyId') } : {}),
    ...(echoString(raw, 'sandbox') === '1' ? { sandbox: true } : {}),
    ...(echoString(raw, 'transientSyncWait') === '1' ? { transientSyncWait: true } : {}),
    createdAt: requireCount(graphId, raw, 'createdAt'),
    finishedAt: finishedOn ? Number(finishedOn) : undefined,
    failedReason: echoString(raw, 'failedReason'),
    totalNodes: requireCount(graphId, raw, 'totalNodes'),
    completedNodes: requireCount(graphId, raw, 'completedNodes'),
    failedNodes: requireCount(graphId, raw, 'failedNodes'),
    graph: parseGraphDefinition(graphId, raw.graph),
  };
}

function optionalTimestamp(graphId: string, nodeId: string, value: unknown, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw corrupt(graphId, `node "${nodeId}" field "${field}" is not a timestamp`);
  }
  return value;
}

/** A node's warnings field: an optional list of strings, never a malformed value. */
function parseNodeWarnings(graphId: string, nodeId: string, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.every((warning) => typeof warning === 'string')) return value as string[];
  if (isEmptyObject(value)) return [];
  throw corrupt(graphId, `node "${nodeId}" field "warnings" is not a list of strings`);
}

function parseNodeOutputs(graphId: string, nodeId: string, rawOutputs: unknown): string[] {
  if (Array.isArray(rawOutputs) && rawOutputs.every((o) => typeof o === 'string')) {
    return rawOutputs as string[];
  }
  if (isEmptyObject(rawOutputs)) {
    return [];
  }
  throw corrupt(graphId, `node "${nodeId}" field "outputs" is not a list of keys`);
}

function parseNodeEngineMeta(
  graphId: string,
  nodeId: string,
  parsed: Record<string, unknown>
): Pick<GraphNodeState, 'engine' | 'engineVersion'> {
  if (parsed.engine !== undefined && (typeof parsed.engine !== 'string' || parsed.engine.trim() === '')) {
    throw corrupt(graphId, `node "${nodeId}" field "engine" is not a non-empty string`);
  }
  if (parsed.engineVersion !== undefined && (typeof parsed.engineVersion !== 'string' || parsed.engineVersion.trim() === '')) {
    throw corrupt(graphId, `node "${nodeId}" field "engineVersion" is not a non-empty string`);
  }
  if (parsed.engineVersion !== undefined && parsed.engine === undefined) {
    throw corrupt(graphId, `node "${nodeId}" field "engineVersion" requires "engine"`);
  }
  return {
    ...(parsed.engine !== undefined ? { engine: parsed.engine } : {}),
    ...(parsed.engineVersion !== undefined ? { engineVersion: parsed.engineVersion } : {}),
  };
}

function parseNodeFailureMeta(
  graphId: string,
  nodeId: string,
  parsed: Record<string, unknown>
): Pick<GraphNodeState, 'error' | 'errorCode' | 'ignoreError'> {
  if (parsed.error !== undefined && typeof parsed.error !== 'string') {
    throw corrupt(graphId, `node "${nodeId}" field "error" is not a string`);
  }
  if (parsed.errorCode !== undefined && typeof parsed.errorCode !== 'string') {
    throw corrupt(graphId, `node "${nodeId}" field "errorCode" is not a string`);
  }
  if (parsed.ignoreError !== undefined && typeof parsed.ignoreError !== 'boolean') {
    throw corrupt(graphId, `node "${nodeId}" field "ignoreError" is not a boolean`);
  }
  return {
    error: parsed.error,
    ...(parsed.errorCode !== undefined ? { errorCode: parsed.errorCode } : {}),
    ...(parsed.ignoreError === true ? { ignoreError: true } : {}),
  };
}

/** Validates one node's JSON document; `nodeId` is the hash field it was stored under. */
export function parseNodeState(graphId: string, nodeId: string, text: string | undefined): GraphNodeState {
  if (typeof text !== 'string' || text === '') {
    throw corrupt(graphId, `node "${nodeId}" has no state`);
  }
  const parsed = parseJson(graphId, `node "${nodeId}"`, text);
  if (!isPlainObject(parsed)) {
    throw corrupt(graphId, `node "${nodeId}" state is not an object`);
  }
  if (parsed.id !== nodeId) {
    throw corrupt(graphId, `node "${nodeId}" state names a different node`);
  }
  if (typeof parsed.op !== 'string' || parsed.op === '') {
    throw corrupt(graphId, `node "${nodeId}" field "op" is missing`);
  }
  if (typeof parsed.status !== 'string' || !NODE_STATUSES.has(parsed.status)) {
    throw corrupt(graphId, `node "${nodeId}" field "status" is missing or unknown`);
  }
  const outputs = parseNodeOutputs(graphId, nodeId, parsed.outputs);
  const engineMeta = parseNodeEngineMeta(graphId, nodeId, parsed);
  const failureMeta = parseNodeFailureMeta(graphId, nodeId, parsed);
  const warnings = parseNodeWarnings(graphId, nodeId, parsed.warnings);

  return {
    id: nodeId,
    op: parsed.op as GraphNodeState['op'],
    status: parsed.status as NodeExecutionStatus,
    outputs,
    ...engineMeta,
    ...(warnings !== undefined && warnings.length > 0 ? { warnings } : {}),
    ...failureMeta,
    startedAt: optionalTimestamp(graphId, nodeId, parsed.startedAt, 'startedAt'),
    finishedAt: optionalTimestamp(graphId, nodeId, parsed.finishedAt, 'finishedAt'),
  };
}

/** Validates every node document of a graph and checks that none is missing. */
export function parseNodeStates(
  graphId: string,
  rawNodes: Record<string, string>,
  expectedCount: number
): Record<string, GraphNodeState> {
  const nodes: Record<string, GraphNodeState> = {};
  for (const [nodeId, text] of Object.entries(rawNodes)) {
    nodes[nodeId] = parseNodeState(graphId, nodeId, text);
  }
  if (Object.keys(nodes).length !== expectedCount) {
    throw corrupt(graphId, 'the node records do not match "totalNodes"');
  }
  return nodes;
}
