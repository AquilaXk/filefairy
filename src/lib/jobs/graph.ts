import path from 'node:path';
import { getFormatByExtension, unsupportedPairGuidance } from '@/lib/registry';
import { compoundFormatExtensionOf } from '@/lib/uploaded-source-format';
import { canConvertPair, resolveTaskDrivenTargetDef } from '@/lib/conversions/route-formats';
import { isInlineInputKey } from '@/lib/storage/key-namespace';
import { assertAllowedLibreOfficeFilter } from '@/lib/conversions/pdf-export-options';
import { validatePdfProtectOptions } from '@/lib/conversions/pdf-postprocess/protect';
import { pickPdfOpOptions, validatePdfRedactOptions, validatePdfSignOptions } from '@/lib/conversions/pdf-postprocess';
import type { UserTier } from '@/lib/auth/types';
import type { ConversionOptions, PipelineTask } from '@/lib/types';
import type { FailurePolicy, GraphNode, JobGraph as SchedulerJobGraph } from '@/lib/queue/graph/types';
import { captureUrlProblem } from './capture-url';
import { validateCaptureOptions } from '../capture-options';
import { OPTIMIZABLE_FORMATS, hasOptimizer, optimizeUnavailableMessage } from './optimize-formats';
import {
  GRAPH_OPERATION_SET,
  SOURCE_OPERATIONS,
  STORAGE_IMPORT_OPERATIONS,
  EXPORT_OPERATIONS,
  TARGET_FORMAT_REQUIRED_OPERATIONS,
  RESTRICTED_OUTPUT_FORMATS,
  MERGE_FORMATS,
  MIN_MERGE_INPUTS,
  METADATA_WRITE_FORMATS,
  FIXED_OUTPUT_FORMATS,
  LEGACY_TASK_OPERATIONS,
  canonicalGraphOperation,
  requestedTargetFormat,
  type GraphOperation,
} from './graph-operations';

export { LEGACY_TASK_OPERATIONS };
import { storageImportFileName, storageNodeProblems } from './storage-node-validation';
import { isInlineImportOp, validateInlineImportFields } from './inline-import';

/** The scheduler's own policy: `fail_fast` ends the job as failed when a task fails, `continue` skips what depends on it. */
export type GraphFailurePolicy = FailurePolicy;

export interface TaskDependency {
  taskId: string;
  outputIndex?: number;
  asName?: string;
}

/** Untrusted, pre-validation task node shape accepted from API requests and legacy callers. */
export interface RawTaskNode {
  id: string;
  /** Canonical operation after normalization (see graph-operations). */
  op?: string;
  /** Legacy field name for `op`; removed by normalization. */
  operation?: string;
  dependencies?: (string | TaskDependency)[];
  input?: string | string[];
  inputs?: string[];
  targetFormat?: string;
  options?: ConversionOptions;
  storageKey?: string;
  url?: string;
  headers?: Record<string, string>;
  method?: 'PUT' | 'POST';
  entries?: string[];
  file?: string;
  filename?: string;
  inputFormat?: string;
  dependsOn?: string | string[];
  inline?: boolean;
  archiveMultipleFiles?: boolean;
  ignoreError?: boolean;
  credentialRef?: string;
  credentials?: unknown;
  sealed?: string;
  key?: string;
  prefix?: string;
  path?: string;
  directory?: string;
  maxObjects?: number;
}

/** Backwards-compatible alias for pre-validation task node inputs. */
export type TaskNode = RawTaskNode;

/** A validated, canonical `GraphNode` carrying its normalized node `id`. */
export type NormalizedGraphNode = GraphNode & { id: string };

export interface JobGraph {
  nodes?: Record<string, RawTaskNode>;
  tasks?: Record<string, RawTaskNode> | RawTaskNode[];
  failurePolicy?: GraphFailurePolicy;
  [key: string]: unknown;
}

/** Type guard verifying that a normalized node carries a canonical GraphNode operation. */
export function isGraphNode(node: RawTaskNode): node is NormalizedGraphNode {
  return typeof node.op === 'string' && GRAPH_OPERATION_SET.has(node.op);
}

/** Narrows a validated/normalized node map to typed `GraphNode` records. */
export function toGraphNodes(nodes: Readonly<Record<string, RawTaskNode>>): Record<string, NormalizedGraphNode> {
  const typed: Record<string, NormalizedGraphNode> = {};
  for (const [id, node] of Object.entries(nodes)) {
    if (!isGraphNode(node)) {
      throw new Error(`Node "${id}" has non-canonical operation "${String(node.op ?? '')}".`);
    }
    typed[id] = node;
  }
  return typed;
}

/** Converts normalized nodes and failure policy into a typed scheduler `JobGraph`. */
export function toSchedulerJobGraph(
  nodes: Readonly<Record<string, RawTaskNode>>,
  failurePolicy?: FailurePolicy
): SchedulerJobGraph {
  return {
    nodes: toGraphNodes(nodes),
    ...(failurePolicy !== undefined ? { failurePolicy } : {}),
  };
}

/** Graph shapes accepted for validation: raw API submissions and typed scheduler graphs. */
export type SubmittedJobGraph = JobGraph | { nodes: Record<string, object>; failurePolicy?: string };

export interface GraphValidationOptions {
  userTier?: UserTier;
  sourceFormat?: string;
  sourceFilename?: string;
  maxNodes?: number;
  maxFanIn?: number;
  maxFanOut?: number;
  maxDepth?: number;
}

export interface GraphValidationErrorDetail {
  path: string;
  message: string;
  code: string;
}

export interface GraphValidationResult {
  valid: boolean;
  errors: GraphValidationErrorDetail[];
  topologicalOrder?: string[];
  depth?: number;
  inferredOutputFormats?: Record<string, string>;
  /** Nodes with canonical `op` names narrowed to `GraphNode`, as they must be stored and executed. Set when valid. */
  normalizedNodes?: Record<string, NormalizedGraphNode>;
}

export class JobGraphValidationError extends Error {
  readonly errors: GraphValidationErrorDetail[];

  constructor(message: string, errors: GraphValidationErrorDetail[]) {
    super(message);
    this.name = 'JobGraphValidationError';
    this.errors = errors;
  }
}

// Backwards compatibility alias
export { JobGraphValidationError as GraphValidationError };

/** Canonical operations a graph node may use after normalization. */
export const SUPPORTED_GRAPH_OPERATIONS: ReadonlySet<string> = GRAPH_OPERATION_SET;

const NODE_ID_REGEX = /^[a-z][a-z0-9_-]{0,63}$/;

/** Whether `id` is a node id a graph (and so a named task) may carry. */
export function isValidNodeId(id: string): boolean {
  return NODE_ID_REGEX.test(id);
}
/** Inferred format of a node whose source format could not be determined at submission. */
const UNKNOWN_FORMAT = 'unknown';
/** Inferred format resolved only at run time (URL imports without an extension, extracted entries). */
const DYNAMIC_FORMAT = 'dynamic';

const TIER_NODE_LIMITS: Record<string, number> = {
  free: 8,
  paid: 32,
};

/** Most nodes a graph of a caller on `tier` may hold; a tier this table does not know gets the hard ceiling. */
export function maxGraphNodesForTier(tier: string | undefined): number {
  return TIER_NODE_LIMITS[tier ?? 'paid'] || MAX_NODES_HARD_CEILING;
}

const DEFAULT_MAX_FAN_IN = 16;
const DEFAULT_MAX_FAN_OUT = 16;
const DEFAULT_MAX_DEPTH = 8;
const MAX_NODES_HARD_CEILING = 32;

const HTTP_URL_PREFIX = /^https?:\/\//i;

function extractExtension(target: string | undefined): string | undefined {
  if (!target) return undefined;
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  let clean: string;
  if (HTTP_URL_PREFIX.test(trimmed)) {
    try {
      const { pathname } = new URL(trimmed);
      if (pathname.endsWith('/')) return undefined;
      clean = pathname;
    } catch {
      return undefined;
    }
  } else {
    clean = trimmed.split('?')[0].split('#')[0];
  }
  const compound = compoundFormatExtensionOf(clean);
  if (compound) return compound;
  const ext = path.extname(clean).replace(/^\./, '').toLowerCase().trim();
  return ext || undefined;
}

/** The link, key or path an import node reads from, whose extension is the format of the file. */
function importedName(node: TaskNode): string | undefined {
  return node.op === 'import.url' ? node.url : storageImportFileName(node);
}

/** The format of an upload node: its own stored key first, then the request's filename and declared format. */
function uploadNodeFormat(storageKey: string | undefined, options: GraphValidationOptions): string {
  return (
    (storageKey && !isInlineInputKey(storageKey) ? extractExtension(storageKey) : undefined) ||
    extractExtension(options.sourceFilename) ||
    extractExtension(storageKey) ||
    options.sourceFormat?.toLowerCase() ||
    UNKNOWN_FORMAT
  );
}

/**
 * Normalizes any variation of JobGraph (nodes record, tasks record, or tasks array)
 * into a canonical Record<string, TaskNode>.
 */
/**
 * Rewrites a raw node to its canonical form: `op` holds the canonical operation and the legacy
 * `operation` field is dropped. Unknown names are kept as written so validation can report them;
 * a node without any operation keeps `op` undefined.
 */
function normalizeNodeEntry(id: string, raw: Record<string, unknown>): TaskNode {
  const { operation, input_format, depends_on, archive_multiple_files, ignore_error, ...rest } = raw;
  let named: string | undefined;
  if (typeof raw.op === 'string') named = raw.op;
  else if (typeof operation === 'string') named = operation;
  const rawInputFormat = raw.inputFormat ?? input_format;
  const inputFormat = (
    typeof rawInputFormat === 'string' ? rawInputFormat.trim().replace(/^\./, '').toLowerCase() : rawInputFormat
  ) as TaskNode['inputFormat'];
  const dependsOn = (raw.dependsOn ?? depends_on) as TaskNode['dependsOn'];
  const archiveMultipleFiles = (raw.archiveMultipleFiles ?? archive_multiple_files) as TaskNode['archiveMultipleFiles'];
  const ignoreError = (raw.ignoreError ?? ignore_error) as TaskNode['ignoreError'];
  let input = raw.input as string | string[] | undefined;
  if (input === undefined && raw.inputs !== undefined) {
    if (Array.isArray(raw.inputs)) {
      const normalizedInputs = raw.inputs.filter((inp: unknown): inp is string => typeof inp === 'string');
      input = normalizedInputs.length === 1 ? normalizedInputs[0] : normalizedInputs;
    } else if (typeof raw.inputs === 'string') {
      input = raw.inputs;
    }
  } else if (input === undefined && Array.isArray(raw.dependencies)) {
    const normalizedDeps: string[] = [];
    for (const d of raw.dependencies) {
      if (typeof d === 'string') {
        normalizedDeps.push(d);
      } else if (d && typeof d === 'object' && 'taskId' in d && typeof (d as { taskId?: unknown }).taskId === 'string') {
        normalizedDeps.push((d as { taskId: string }).taskId);
      }
    }
    if (normalizedDeps.length > 0) {
      input = normalizedDeps.length === 1 ? normalizedDeps[0] : normalizedDeps;
    }
  }
  return {
    ...rest,
    ...(input !== undefined ? { input } : {}),
    ...(inputFormat !== undefined ? { inputFormat } : {}),
    ...(dependsOn !== undefined ? { dependsOn } : {}),
    ...(archiveMultipleFiles !== undefined ? { archiveMultipleFiles } : {}),
    ...(ignoreError !== undefined ? { ignoreError } : {}),
    id,
    op: canonicalGraphOperation(named) ?? named,
  };
}

/** Raw node objects keyed by id, from either `nodes`/`tasks` maps or a `tasks` array. */
function rawGraphNodeEntries(graph: JobGraph): Array<[string, Record<string, unknown>]> {
  if (!graph || typeof graph !== 'object') return [];
  const rawMap = graph.nodes || (!Array.isArray(graph.tasks) ? graph.tasks : undefined);
  if (rawMap && typeof rawMap === 'object') {
    return Object.entries(rawMap as Record<string, unknown>).filter(
      (entry): entry is [string, Record<string, unknown>] => Boolean(entry[1] && typeof entry[1] === 'object')
    );
  }
  if (Array.isArray(graph.tasks)) {
    return graph.tasks
      .map((task, i): [string, unknown] => [task?.id || `task_${i + 1}`, task])
      .filter((entry): entry is [string, Record<string, unknown>] => Boolean(entry[1] && typeof entry[1] === 'object'));
  }
  return [];
}

export function normalizeGraphNodes(graph: JobGraph): Record<string, TaskNode> {
  const result: Record<string, TaskNode> = {};
  for (const [id, rawNode] of rawGraphNodeEntries(graph)) {
    result[id] = normalizeNodeEntry(id, rawNode);
  }
  return result;
}

/**
 * The distinct node IDs named in `input`: the artifacts an executor actually receives.
 * Ordering-only `dependencies` are excluded.
 */
function distinctNodeInputs(node: TaskNode): Set<string> {
  const raw = Array.isArray(node.input) ? node.input : [node.input];
  return new Set(raw.filter((inp): inp is string => typeof inp === 'string'));
}

/**
 * Extracts normalized dependency IDs for a given TaskNode.
 */
export function getTaskDependencies(node: TaskNode): string[] {
  const deps: string[] = [];

  if (Array.isArray(node.dependencies)) {
    for (const d of node.dependencies) {
      if (typeof d === 'string') {
        deps.push(d);
      } else if (d && typeof d === 'object' && typeof d.taskId === 'string') {
        deps.push(d.taskId);
      }
    }
  }

  if (Array.isArray(node.inputs)) {
    for (const inp of node.inputs) {
      if (typeof inp === 'string' && !deps.includes(inp)) {
        deps.push(inp);
      }
    }
  }

  if (node.input) {
    if (Array.isArray(node.input)) {
      for (const inp of node.input) {
        if (typeof inp === 'string' && !deps.includes(inp)) {
          deps.push(inp);
        }
      }
    } else if (typeof node.input === 'string' && !deps.includes(node.input)) {
      deps.push(node.input);
    }
  }

  return deps;
}

export const getNodeDependencies = getTaskDependencies;

/** Extracts normalized ordering-only dependency IDs (`dependsOn`) for a TaskNode. */
export function getTaskOrderingDependencies(node: TaskNode): string[] {
  const raw = node.dependsOn;
  if (typeof raw === 'string') return raw ? [raw] : [];
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === 'string' && item && !out.includes(item)) out.push(item);
    }
    return out;
  }
  return [];
}

function commonNodeProblems(nodeId: string, node: TaskNode): GraphValidationErrorDetail[] {
  const errors: GraphValidationErrorDetail[] = [];
  if (node.filename !== undefined) {
    if (typeof node.filename !== 'string' || node.filename.trim().length === 0) {
      errors.push({
        path: `nodes.${nodeId}.filename`,
        message: `Node "${nodeId}" filename must be a non-empty string.`,
        code: 'INVALID_NODE_OPTIONS',
      });
    } else if (node.filename.length > 255 || /[\x00-\x1f\x7f]/.test(node.filename)) {
      errors.push({
        path: `nodes.${nodeId}.filename`,
        message: `Node "${nodeId}" filename must be at most 255 characters and contain no control characters.`,
        code: 'INVALID_NODE_OPTIONS',
      });
    }
  }
  if (node.inputFormat !== undefined) {
    if (typeof node.inputFormat !== 'string' || !node.inputFormat || !getFormatByExtension(node.inputFormat)) {
      errors.push({
        path: `nodes.${nodeId}.inputFormat`,
        message: `Node "${nodeId}" specifies unsupported inputFormat "${String(node.inputFormat)}".`,
        code: 'INVALID_NODE_OPTIONS',
      });
    }
  }
  if (node.dependsOn !== undefined) {
    const validString = typeof node.dependsOn === 'string' && node.dependsOn.length > 0;
    const validArray =
      Array.isArray(node.dependsOn) &&
      node.dependsOn.every((item) => typeof item === 'string' && item.length > 0);
    if (!validString && !validArray) {
      errors.push({
        path: `nodes.${nodeId}.dependsOn`,
        message: `Node "${nodeId}" dependsOn must be a non-empty task ID or list of task IDs.`,
        code: 'INVALID_NODE_OPTIONS',
      });
    }
  }
  if (node.inline !== undefined && typeof node.inline !== 'boolean') {
    errors.push({
      path: `nodes.${nodeId}.inline`,
      message: `Node "${nodeId}" inline must be a boolean.`,
      code: 'INVALID_NODE_OPTIONS',
    });
  }
  if (node.archiveMultipleFiles !== undefined && typeof node.archiveMultipleFiles !== 'boolean') {
    errors.push({
      path: `nodes.${nodeId}.archiveMultipleFiles`,
      message: `Node "${nodeId}" archiveMultipleFiles must be a boolean.`,
      code: 'INVALID_NODE_OPTIONS',
    });
  }
  if (node.ignoreError !== undefined && typeof node.ignoreError !== 'boolean') {
    errors.push({
      path: `nodes.${nodeId}.ignoreError`,
      message: `Node "${nodeId}" ignoreError must be a boolean.`,
      code: 'INVALID_NODE_OPTIONS',
    });
  }
  return errors;
}

/**
 * Traces a cycle path in a directed graph using DFS on cyclic candidate vertices.
 */
function findCyclePath(
  adjacency: Map<string, string[]>,
  candidateNodes: Set<string>
): string[] | null {
  const visited = new Set<string>();
  const recStack: string[] = [];

  function dfs(current: string): string[] | null {
    visited.add(current);
    recStack.push(current);

    const neighbors = adjacency.get(current) || [];
    for (const next of neighbors) {
      if (!candidateNodes.has(next)) continue;

      const cycleIndex = recStack.indexOf(next);
      if (cycleIndex !== -1) {
        return [...recStack.slice(cycleIndex), next];
      }

      if (!visited.has(next)) {
        const found = dfs(next);
        if (found) return found;
      }
    }

    recStack.pop();
    return null;
  }

  for (const node of candidateNodes) {
    if (!visited.has(node)) {
      const cycle = dfs(node);
      if (cycle) return cycle;
    }
  }

  return null;
}

interface GraphEdges {
  /** u -> [v]: u is a dependency of v. */
  adjacency: Map<string, string[]>;
  /** v -> [u]: v depends on u. */
  incoming: Map<string, string[]>;
}

/** Checks the inputs of every node (a node that needs one, a reference to a node that exists, a cycle on itself, an export used as input) and the fan-in and fan-out limits, and records the edges. */
function checkDependencies(
  nodes: Record<string, TaskNode>,
  nodeEntries: ReadonlyArray<[string, TaskNode]>,
  edges: GraphEdges,
  options: GraphValidationOptions,
  errors: GraphValidationErrorDetail[]
): void {
  const { adjacency, incoming } = edges;
  const maxFanIn = options.maxFanIn ?? DEFAULT_MAX_FAN_IN;
  const maxFanOut = options.maxFanOut ?? DEFAULT_MAX_FAN_OUT;

  for (const [nodeId, node] of nodeEntries) {
    const inputDeps = getTaskDependencies(node);
    const inputDepSet = new Set(inputDeps);
    const orderDeps = getTaskOrderingDependencies(node);
    const allDeps = [...new Set([...inputDeps, ...orderDeps])];
    const op = node.op ?? '';
    const isImport = SOURCE_OPERATIONS.has(op as GraphOperation);

    if (!isImport && inputDeps.length === 0) {
      errors.push({
        path: `nodes.${nodeId}.input`,
        message: `Node "${nodeId}" of operation "${op}" requires at least one input node.`,
        code: 'MISSING_NODE_INPUT',
      });
    }

    // Fan-in check
    if (allDeps.length > maxFanIn) {
      errors.push({
        path: `nodes.${nodeId}`,
        message: `Single task fan-in exceeds limit of ${maxFanIn} (task "${nodeId}" has ${allDeps.length} incoming dependencies).`,
        code: 'FAN_IN_LIMIT_EXCEEDED',
      });
    }

    for (const depId of allDeps) {
      const depField = inputDepSet.has(depId) ? 'input' : 'dependsOn';
      if (!nodes[depId]) {
        errors.push({
          path: `nodes.${nodeId}.${depField}`,
          message: `Node "${nodeId}" references non-existent ${depField === 'input' ? 'input' : 'dependency'} node "${depId}".`,
          code: 'NON_EXISTENT_INPUT',
        });
        continue;
      }

      if (depId === nodeId) {
        errors.push({
          path: `nodes.${nodeId}.${depField}`,
          message: `Cycle detected: ${nodeId} -> ${nodeId}`,
          code: 'SELF_CYCLE_DETECTED',
        });
        continue;
      }

      const depNode = nodes[depId];
      if (inputDepSet.has(depId) && EXPORT_OPERATIONS.has(depNode.op as GraphOperation)) {
        errors.push({
          path: `nodes.${nodeId}.input`,
          message: `Node "${nodeId}" cannot use terminal export node "${depId}" as an input.`,
          code: 'EXPORT_USED_AS_INPUT',
        });
      }

      adjacency.get(depId)?.push(nodeId);
      incoming.get(nodeId)?.push(depId);
    }
  }

  // Fan-out verification: max outgoing connections per node
  for (const [nodeId, outgoingList] of adjacency.entries()) {
    if (outgoingList.length > maxFanOut) {
      errors.push({
        path: `nodes.${nodeId}`,
        message: `Single node fan-out exceeds limit of ${maxFanOut} (node "${nodeId}" has ${outgoingList.length} outgoing connections).`,
        code: 'FAN_OUT_LIMIT_EXCEEDED',
      });
    }
  }
}

/** What is wrong with a merge node (other operations have none): too few inputs, a password list that does not match them, and an input that is not in the output format. */
function mergeNodeProblems(nodeId: string, node: TaskNode, target: string | undefined, inferredFormats: Record<string, string>): GraphValidationErrorDetail[] {
  const errors: GraphValidationErrorDetail[] = [];
  const op = node.op;
  const mergeInputCount = op === 'merge' ? distinctNodeInputs(node).size : 0;
  if (op === 'merge' && mergeInputCount < MIN_MERGE_INPUTS) {
    errors.push({
      path: `nodes.${nodeId}.input`,
      message: `Merge node "${nodeId}" needs at least ${MIN_MERGE_INPUTS} distinct inputs; found ${mergeInputCount}.`,
      code: 'MERGE_INPUTS_INSUFFICIENT',
    });
  }
  const mergePasswords = op === 'merge' ? (node as { options?: { passwords?: unknown } }).options?.passwords : undefined;
  if (mergePasswords !== undefined && (!Array.isArray(mergePasswords) || mergePasswords.length !== mergeInputListed(node))) {
    errors.push({
      path: `nodes.${nodeId}.options.passwords`,
      message: `Merge node "${nodeId}" needs one password entry (null for none) per input, in input order; found ${Array.isArray(mergePasswords) ? mergePasswords.length : 'no list'} for ${mergeInputListed(node)} input(s).`,
      code: 'MERGE_PASSWORDS_MISMATCH',
    });
  }
  if (op === 'merge' && target && MERGE_FORMATS.has(target)) {
    for (const inputId of getTaskDependencies(node)) {
      const inputFormat = inferredFormats[inputId];
      if (inputFormat === UNKNOWN_FORMAT) {
        errors.push({
          path: `nodes.${nodeId}.input`,
          message: `Cannot determine the format of input "${inputId}" for merge node "${nodeId}"; provide a filename extension or sourceFormat.`,
          code: 'SOURCE_FORMAT_UNKNOWN',
        });
      } else if (inputFormat && inputFormat !== DYNAMIC_FORMAT && inputFormat !== target) {
        const convertibleToPdf = target === 'pdf' && canConvertPair(inputFormat, 'pdf');
        if (!convertibleToPdf) {
          errors.push({
            path: `nodes.${nodeId}.input`,
            message:
              target === 'pdf'
                ? `Merge node "${nodeId}" produces "pdf", and input "${inputId}" ("${inputFormat}") cannot be converted to PDF.`
                : `Merge node "${nodeId}" produces "${target}" but input "${inputId}" is "${inputFormat}".`,
            code: 'INCOMPATIBLE_MERGE_INPUT',
          });
        }
      }
    }
  }
  return errors;
}

function checkConflictingOperations(graph: JobGraph, errors: GraphValidationErrorDetail[]): void {
  for (const [nodeId, raw] of rawGraphNodeEntries(graph)) {
    if (raw.op !== undefined && raw.operation !== undefined) {
      const rawOp = typeof raw.op === 'string' ? raw.op : String(raw.op);
      const rawOperation = typeof raw.operation === 'string' ? raw.operation : String(raw.operation);
      const fromOp = canonicalGraphOperation(rawOp) ?? rawOp;
      const fromOperation = canonicalGraphOperation(rawOperation) ?? rawOperation;
      if (fromOp !== fromOperation) {
        errors.push({
          path: `nodes.${nodeId}`,
          message: `Node "${nodeId}" names two operations: op "${rawOp}" and operation "${rawOperation}".`,
          code: 'CONFLICTING_OPERATION',
        });
      }
    }
  }
}

function categorizeAndCheckNodeOps(
  nodeEntries: ReadonlyArray<[string, TaskNode]>,
  edges: GraphEdges,
  errors: GraphValidationErrorDetail[]
): void {
  let importCount = 0;
  let exportCount = 0;

  for (const [nodeId, node] of nodeEntries) {
    if (!NODE_ID_REGEX.test(nodeId)) {
      errors.push({
        path: `nodes.${nodeId}`,
        message: `Invalid nodeId "${nodeId}". Must match ^[a-z][a-z0-9_-]{0,63}$.`,
        code: 'INVALID_NODE_ID',
      });
    }
    edges.adjacency.set(nodeId, []);
    edges.incoming.set(nodeId, []);

    const op = node.op ?? '';
    if (!op) {
      errors.push({
        path: `nodes.${nodeId}.op`,
        message: `Node "${nodeId}" does not name an operation.`,
        code: 'MISSING_OPERATION',
      });
    } else if (!SUPPORTED_GRAPH_OPERATIONS.has(op)) {
      errors.push({
        path: `nodes.${nodeId}`,
        message: `Unsupported task operation "${op}" in node "${nodeId}".`,
        code: 'UNSUPPORTED_OPERATION',
      });
    }

    if (SOURCE_OPERATIONS.has(op as GraphOperation)) {
      importCount++;
      if (getTaskDependencies(node).length > 0) {
        errors.push({
          path: `nodes.${nodeId}.input`,
          message: `Node "${nodeId}" brings its files in itself and cannot specify an input dependency.`,
          code: 'IMPORT_NODE_HAS_INPUT',
        });
      }
      if (isInlineImportOp(op)) {
        const inlineResult = validateInlineImportFields(nodeId, op, node, 'nodes');
        errors.push(...inlineResult.errors);
        if (inlineResult.sanitizedFilename !== undefined) {
          node.filename = inlineResult.sanitizedFilename;
        }
      }
    } else if (EXPORT_OPERATIONS.has(op as GraphOperation)) {
      exportCount++;
    }
  }

  if (importCount === 0) {
    errors.push({
      path: 'nodes',
      message: 'Graph must contain at least one import node (import.upload, import.url, import.base64, import.raw, import.s3, import.gcs, import.azure-blob, import.sftp, import.webdav or import.swift) or a capture.website node.',
      code: 'MISSING_IMPORT_NODE',
    });
  }
  if (exportCount === 0) {
    errors.push({
      path: 'nodes',
      message: 'Graph must contain at least one export node (export.url, export.s3, export.gcs, export.azure-blob, export.sftp, export.webdav, export.swift or export.internal).',
      code: 'MISSING_EXPORT_NODE',
    });
  }
}

function topologicalSortGraph(
  nodeEntries: ReadonlyArray<[string, TaskNode]>,
  edges: GraphEdges,
  errors: GraphValidationErrorDetail[]
): string[] | null {
  const inDegree = new Map<string, number>();
  const queue: string[] = [];
  for (const [nodeId] of nodeEntries) {
    const deg = edges.incoming.get(nodeId)?.length || 0;
    inDegree.set(nodeId, deg);
    if (deg === 0) queue.push(nodeId);
  }

  const topologicalOrder: string[] = [];
  for (let queueHead = 0; queueHead < queue.length; queueHead++) {
    const current = queue[queueHead];
    topologicalOrder.push(current);
    for (const next of edges.adjacency.get(current) || []) {
      const remaining = (inDegree.get(next) || 0) - 1;
      inDegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }

  if (topologicalOrder.length < nodeEntries.length) {
    const cyclicCandidates = new Set<string>();
    for (const [nodeId, deg] of inDegree.entries()) {
      if (deg > 0) cyclicCandidates.add(nodeId);
    }
    const cyclePath = findCyclePath(edges.adjacency, cyclicCandidates);
    const cycleStr = cyclePath ? cyclePath.join(' -> ') : Array.from(cyclicCandidates).join(', ');
    errors.push({
      path: 'nodes',
      message: `Cycle detected in job graph: ${cycleStr}`,
      code: 'CYCLE_DETECTED',
    });
    return null;
  }
  return topologicalOrder;
}

function computeGraphDepth(
  topologicalOrder: readonly string[],
  incoming: ReadonlyMap<string, string[]>,
  maxAllowedDepth: number,
  errors: GraphValidationErrorDetail[]
): number {
  const nodeDepths = new Map<string, number>();
  let computedMaxDepth = 1;
  for (const nodeId of topologicalOrder) {
    const inputs = incoming.get(nodeId) || [];
    const currentDepth = inputs.length === 0 ? 1 : Math.max(...inputs.map((inp) => nodeDepths.get(inp) || 1)) + 1;
    nodeDepths.set(nodeId, currentDepth);
    if (currentDepth > computedMaxDepth) computedMaxDepth = currentDepth;
  }
  if (computedMaxDepth > maxAllowedDepth) {
    errors.push({
      path: 'nodes',
      message: `Graph depth exceeds limit of ${maxAllowedDepth} (found depth ${computedMaxDepth}).`,
      code: 'DEPTH_LIMIT_EXCEEDED',
    });
  }
  return computedMaxDepth;
}

function checkCaptureWebsiteNode(
  nodeId: string,
  node: TaskNode,
  errors: GraphValidationErrorDetail[]
): void {
  const problem = captureUrlProblem(node.url);
  if (problem !== undefined) {
    errors.push({ path: `nodes.${nodeId}.url`, message: `Node "${nodeId}" (capture.website): ${problem}`, code: 'INVALID_NODE_OPTIONS' });
  }
  try {
    validateCaptureOptions(node.options?.capture, typeof node.url === 'string' ? node.url : undefined);
  } catch (err) {
    errors.push({
      path: `nodes.${nodeId}.options.capture`,
      message: err instanceof Error ? err.message : 'Invalid capture.website options.',
      code: 'INVALID_NODE_OPTIONS',
    });
  }
}

function resolveNodeInputFormats(
  node: TaskNode,
  inferredFormats: Record<string, string>
): { overrideFmt: string | undefined; nodeInputFormats: Record<string, string> } {
  const overrideFmt =
    typeof node.inputFormat === 'string' && node.inputFormat.length > 0 && getFormatByExtension(node.inputFormat)
      ? node.inputFormat
      : undefined;
  const nodeInputFormats: Record<string, string> = overrideFmt
    ? {
        ...inferredFormats,
        ...Object.fromEntries(getTaskDependencies(node).map((depId) => [depId, overrideFmt])),
      }
    : inferredFormats;
  return { overrideFmt, nodeInputFormats };
}

function checkNodeTargetFormat(
  nodeId: string,
  op: GraphOperation,
  target: string | undefined,
  errors: GraphValidationErrorDetail[]
): void {
  if (TARGET_FORMAT_REQUIRED_OPERATIONS.has(op) && !target) {
    errors.push({
      path: `nodes.${nodeId}.targetFormat`,
      message: `Operation "${op}" in node "${nodeId}" requires a targetFormat.`,
      code: 'MISSING_TARGET_FORMAT',
    });
  }
  const allowedTargets = RESTRICTED_OUTPUT_FORMATS[op];
  if (target && allowedTargets && !allowedTargets.has(target)) {
    errors.push({
      path: `nodes.${nodeId}.targetFormat`,
      message: `Operation "${op}" in node "${nodeId}" cannot produce "${target}"; supported: ${[...allowedTargets].join(', ')}.`,
      code: 'UNSUPPORTED_OUTPUT_FORMAT',
    });
  }
}

function inferNodeOutputFormat(
  nodeId: string,
  node: TaskNode,
  nodeInputFormats: Record<string, string>,
  overrideFmt: string | undefined,
  options: GraphValidationOptions,
  errors: GraphValidationErrorDetail[]
): string {
  const op = node.op as GraphOperation;
  const target = requestedTargetFormat(node);
  const firstInputFormat = (): string => {
    const inputId = getTaskDependencies(node)[0];
    return (inputId && nodeInputFormats[inputId]) || UNKNOWN_FORMAT;
  };

  if (op === 'import.url' || (op !== undefined && STORAGE_IMPORT_OPERATIONS.has(op))) {
    return overrideFmt || extractExtension(importedName(node)) || DYNAMIC_FORMAT;
  }
  switch (op) {
    case 'import.upload':
      return overrideFmt || uploadNodeFormat(node.storageKey, options);
    case 'import.base64':
    case 'import.raw':
      return overrideFmt || extractExtension(node.filename) || UNKNOWN_FORMAT;
    case 'capture.website':
      checkCaptureWebsiteNode(nodeId, node, errors);
      return target ?? UNKNOWN_FORMAT;
    case 'archive.extract':
      return DYNAMIC_FORMAT;
    case 'convert':
      checkConvertNode(nodeId, node, getTaskDependencies(node), nodeInputFormats, target, errors);
      return target ?? UNKNOWN_FORMAT;
    case 'ocr':
      return checkOcrNode(nodeId, node, getTaskDependencies(node), nodeInputFormats, errors);
    case 'metadata':
      return FIXED_OUTPUT_FORMATS.metadata as string;
    case 'media.package':
      return FIXED_OUTPUT_FORMATS['media.package'] as string;
    case 'pdf.split-pages':
      checkPdfRequiredInputs(nodeId, op, getTaskDependencies(node), nodeInputFormats, errors);
      return FIXED_OUTPUT_FORMATS['pdf.split-pages'] as string;
    case 'thumbnail':
    case 'merge':
    case 'archive.create':
      return target ?? UNKNOWN_FORMAT;
    case 'optimize': {
      const srcFmt = overrideFmt || firstInputFormat();
      checkOptimizeNode(nodeId, getTaskDependencies(node), nodeInputFormats, srcFmt, errors);
      return srcFmt;
    }
    case 'pdf.protect':
      checkPdfProtectNode(nodeId, node, getTaskDependencies(node), nodeInputFormats, errors);
      return overrideFmt || firstInputFormat();
    default:
      checkPassThroughNode(nodeId, node, op, getTaskDependencies(node), nodeInputFormats, errors);
      return overrideFmt || firstInputFormat();
  }
}

function validateNodeFormatTransitions(
  topologicalOrder: readonly string[],
  nodes: Record<string, TaskNode>,
  options: GraphValidationOptions,
  errors: GraphValidationErrorDetail[]
): Record<string, string> {
  const inferredFormats: Record<string, string> = {};
  for (const nodeId of topologicalOrder) {
    const node = nodes[nodeId];
    const op = node.op as GraphOperation;
    const target = requestedTargetFormat(node);

    checkNodeTargetFormat(nodeId, op, target, errors);
    errors.push(...commonNodeProblems(nodeId, node));
    const { overrideFmt, nodeInputFormats } = resolveNodeInputFormats(node, inferredFormats);
    errors.push(...mergeNodeProblems(nodeId, node, target, nodeInputFormats));
    errors.push(...storageNodeProblems(`nodes.${nodeId}`, op, node));
    inferredFormats[nodeId] = inferNodeOutputFormat(nodeId, node, nodeInputFormats, overrideFmt, options, errors);
  }
  return inferredFormats;
}

/**
 * Validates a DAG JobGraph using Kahn's topological sort algorithm,
 * enforcing cycle detection, dangling reference rejection, fan-in/fan-out caps,
 * depth limits, and format transition compatibility.
 */
export function validateJobGraph(
  submitted: SubmittedJobGraph,
  options: GraphValidationOptions = {}
): GraphValidationResult {
  const errors: GraphValidationErrorDetail[] = [];
  const graph = submitted as JobGraph;

  if (!graph || typeof graph !== 'object') {
    return {
      valid: false,
      errors: [{ path: 'graph', message: 'JobGraph must be a valid object.', code: 'GRAPH_INVALID_STRUCTURE' }],
    };
  }

  const nodes = normalizeGraphNodes(graph);
  const nodeEntries = Object.entries(nodes);
  checkConflictingOperations(graph, errors);

  const totalNodes = nodeEntries.length;
  if (totalNodes === 0) {
    errors.push({
      path: 'nodes',
      message: 'JobGraph must contain at least two nodes (at least 1 import and 1 export).',
      code: 'GRAPH_EMPTY',
    });
    return { valid: false, errors };
  }

  const userTier = options.userTier || 'paid';
  const tierLimit = options.maxNodes ?? maxGraphNodesForTier(userTier);
  if (totalNodes > tierLimit) {
    errors.push({
      path: 'nodes',
      message: `Graph node count (${totalNodes}) exceeds the allowed limit of ${tierLimit} for tier "${userTier}".`,
      code: 'GRAPH_NODE_LIMIT_EXCEEDED',
    });
  }

  const edges: GraphEdges = { adjacency: new Map(), incoming: new Map() };
  categorizeAndCheckNodeOps(nodeEntries, edges, errors);
  checkDependencies(nodes, nodeEntries, edges, options, errors);

  if (errors.some((e) => e.code === 'NON_EXISTENT_INPUT' || e.code === 'SELF_CYCLE_DETECTED')) {
    return { valid: false, errors };
  }

  const topologicalOrder = topologicalSortGraph(nodeEntries, edges, errors);
  if (topologicalOrder === null) {
    return { valid: false, errors };
  }

  const computedMaxDepth = computeGraphDepth(topologicalOrder, edges.incoming, options.maxDepth ?? DEFAULT_MAX_DEPTH, errors);
  const inferredFormats = validateNodeFormatTransitions(topologicalOrder, nodes, options, errors);

  const isValid = errors.length === 0;
  return {
    valid: isValid,
    errors,
    topologicalOrder: isValid ? topologicalOrder : undefined,
    depth: computedMaxDepth,
    inferredOutputFormats: inferredFormats,
    normalizedNodes: isValid ? toGraphNodes(nodes) : undefined,
  };
}

export const WATERMARK_SUPPORTED_FORMATS: ReadonlySet<string> = new Set([
  'pdf',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'tiff',
  'mp4',
  'webm',
  'mov',
  'mkv',
]);

const PDF_INPUT_REQUIRED_OPS: ReadonlySet<GraphOperation> = new Set<GraphOperation>([
  'pdf.watermark',
  'pdf.protect',
  'pdf.unlock',
  'pdf.split-pages',
  'pdf.extract-pages',
  'pdf.delete-pages',
  'pdf.reorder-pages',
  'pdf.rotate-pages',
  'pdf.sign',
  'pdf.redact',
]);

function checkWatermarkInputs(
  nodeId: string,
  deps: readonly string[],
  inferredFormats: Record<string, string>,
  errors: GraphValidationErrorDetail[]
): void {
  for (const depId of deps) {
    const depFmt = inferredFormats[depId] || UNKNOWN_FORMAT;
    if (depFmt !== UNKNOWN_FORMAT && depFmt !== DYNAMIC_FORMAT && !WATERMARK_SUPPORTED_FORMATS.has(depFmt)) {
      errors.push({
        path: `nodes.${nodeId}.input`,
        message: `Operation "watermark" in node "${nodeId}" supports ${[...WATERMARK_SUPPORTED_FORMATS].join(', ')}, but input "${depId}" produces "${depFmt}".`,
        code: 'INCOMPATIBLE_FORMAT_CONVERSION',
      });
    }
  }
}

function checkPdfRequiredInputs(
  nodeId: string,
  op: GraphOperation,
  deps: readonly string[],
  inferredFormats: Record<string, string>,
  errors: GraphValidationErrorDetail[]
): void {
  if (!PDF_INPUT_REQUIRED_OPS.has(op)) return;
  for (const depId of deps) {
    const depFmt = inferredFormats[depId] || UNKNOWN_FORMAT;
    if (depFmt !== UNKNOWN_FORMAT && depFmt !== DYNAMIC_FORMAT && depFmt !== 'pdf') {
      errors.push({
        path: `nodes.${nodeId}.input`,
        message: `Operation "${op}" in node "${nodeId}" requires PDF input, but input "${depId}" produces "${depFmt}".`,
        code: 'INCOMPATIBLE_FORMAT_CONVERSION',
      });
    }
  }
}

function checkOptimizeSingleInput(
  nodeId: string,
  inputId: string | undefined,
  srcFmt: string,
  errors: GraphValidationErrorDetail[]
): void {
  if (srcFmt === UNKNOWN_FORMAT) {
    errors.push({
      path: `nodes.${nodeId}`,
      message: `Cannot determine the source format of node "${inputId}" for optimize node "${nodeId}"; provide a filename extension or sourceFormat.`,
      code: 'SOURCE_FORMAT_UNKNOWN',
    });
  } else if (srcFmt === DYNAMIC_FORMAT) {
    if (OPTIMIZABLE_FORMATS.length === 0) {
      errors.push({
        path: `nodes.${nodeId}`,
        message: optimizeUnavailableMessage('a source whose format is only known at run time'),
        code: 'UNSUPPORTED_TARGET_FORMAT',
      });
    }
  } else if (!hasOptimizer(srcFmt)) {
    errors.push({
      path: `nodes.${nodeId}`,
      message: optimizeUnavailableMessage(srcFmt),
      code: 'UNSUPPORTED_TARGET_FORMAT',
    });
  }
}

function checkOptimizeNode(
  nodeId: string,
  deps: readonly string[],
  inferredFormats: Record<string, string>,
  srcFmt: string,
  errors: GraphValidationErrorDetail[]
): void {
  if (deps.length === 0) {
    checkOptimizeSingleInput(nodeId, undefined, srcFmt, errors);
    return;
  }
  for (const depId of deps) {
    checkOptimizeSingleInput(nodeId, depId, inferredFormats[depId] || UNKNOWN_FORMAT, errors);
  }
}

/** The checks of an operation that keeps the format of its input: the PDF operations need PDF, metadata.write a format it can write. */
function checkPassThroughNode(
  nodeId: string,
  node: TaskNode,
  op: GraphOperation,
  deps: readonly string[],
  inferredFormats: Record<string, string>,
  errors: GraphValidationErrorDetail[]
): void {
  if (op === 'metadata.write') checkMetadataWriteNode(nodeId, node, deps, inferredFormats, errors);
  else if (op === 'watermark') checkWatermarkInputs(nodeId, deps, inferredFormats, errors);
  else if (op === 'pdf.sign') checkPdfSignNode(nodeId, node, deps, inferredFormats, errors);
  else if (op === 'pdf.redact') checkPdfRedactNode(nodeId, node, deps, inferredFormats, errors);
  else checkPdfRequiredInputs(nodeId, op, deps, inferredFormats, errors);
}

function checkMetadataWriteNode(
  nodeId: string,
  node: TaskNode,
  deps: readonly string[],
  inferredFormats: Record<string, string>,
  errors: GraphValidationErrorDetail[]
): void {
  const set = node.options?.metadata?.set;
  if (typeof set !== 'object' || set === null || Array.isArray(set) || Object.keys(set).length === 0) {
    errors.push({ path: `nodes.${nodeId}.options.metadata.set`, message: `Node "${nodeId}" (metadata.write) needs "options.metadata.set" with at least one field.`, code: 'INVALID_NODE_OPTIONS' });
  }
  for (const depId of deps) {
    const depFmt = inferredFormats[depId] || UNKNOWN_FORMAT;
    if (depFmt !== UNKNOWN_FORMAT && depFmt !== DYNAMIC_FORMAT && !METADATA_WRITE_FORMATS.includes(depFmt)) {
      errors.push({
        path: `nodes.${nodeId}.input`,
        message: `Operation "metadata.write" in node "${nodeId}" writes into ${METADATA_WRITE_FORMATS.join(', ')} files, but input "${depId}" produces "${depFmt}".`,
        code: 'UNSUPPORTED_TARGET_FORMAT',
      });
    }
  }
}

function checkPdfProtectNode(
  nodeId: string,
  node: TaskNode,
  deps: readonly string[],
  inferredFormats: Record<string, string>,
  errors: GraphValidationErrorDetail[]
): void {
  checkPdfRequiredInputs(nodeId, 'pdf.protect', deps, inferredFormats, errors);
  const rawProtect = node.options?.protect ?? node.options ?? {};
  try {
    validatePdfProtectOptions(rawProtect);
  } catch (err) {
    errors.push({
      path: `nodes.${nodeId}.options`,
      message: err instanceof Error ? err.message : 'Invalid pdf.protect options.',
      code: 'INVALID_NODE_OPTIONS',
    });
  }
}

function checkPdfSignNode(
  nodeId: string,
  node: TaskNode,
  deps: readonly string[],
  inferredFormats: Record<string, string>,
  errors: GraphValidationErrorDetail[]
): void {
  checkPdfRequiredInputs(nodeId, 'pdf.sign', deps, inferredFormats, errors);
  try {
    validatePdfSignOptions(pickPdfOpOptions(node.options, 'sign'));
  } catch (err) {
    errors.push({
      path: `nodes.${nodeId}.options`,
      message: err instanceof Error ? err.message : 'Invalid pdf.sign options.',
      code: 'INVALID_NODE_OPTIONS',
    });
  }
}

function checkPdfRedactNode(
  nodeId: string,
  node: TaskNode,
  deps: readonly string[],
  inferredFormats: Record<string, string>,
  errors: GraphValidationErrorDetail[]
): void {
  checkPdfRequiredInputs(nodeId, 'pdf.redact', deps, inferredFormats, errors);
  try {
    validatePdfRedactOptions(pickPdfOpOptions(node.options, 'redact'));
  } catch (err) {
    errors.push({
      path: `nodes.${nodeId}.options`,
      message: err instanceof Error ? err.message : 'Invalid pdf.redact options.',
      code: 'INVALID_NODE_OPTIONS',
    });
  }
}

function checkConvertNode(
  nodeId: string,
  node: TaskNode,
  deps: readonly string[],
  inferredFormats: Record<string, string>,
  target: string | undefined,
  errors: GraphValidationErrorDetail[]
): void {
  if (target) {
    const nodeOptions = node.options as ConversionOptions | undefined;
    if (deps.length === 0) {
      checkConversion(nodeId, undefined, UNKNOWN_FORMAT, target, errors, nodeOptions);
    } else {
      for (const depId of deps) {
        checkConversion(nodeId, depId, inferredFormats[depId] || UNKNOWN_FORMAT, target, errors, nodeOptions);
      }
    }
  }
  checkPdfAndOfficeNodeOptions(nodeId, node, target, errors);
}

function checkOcrNode(
  nodeId: string,
  node: TaskNode,
  deps: readonly string[],
  inferredFormats: Record<string, string>,
  errors: GraphValidationErrorDetail[]
): string {
  const fixed = FIXED_OUTPUT_FORMATS.ocr as string;
  const nodeOptions: (ConversionOptions & { ocrFormat?: unknown }) | undefined = node.options;
  const requested = nodeOptions?.ocrFormat;
  if (requested !== undefined && requested !== fixed) {
    errors.push({
      path: `nodes.${nodeId}.options.ocrFormat`,
      message: `OCR node "${nodeId}" produces "${fixed}"; ocrFormat "${requested}" is not supported.`,
      code: 'UNSUPPORTED_OUTPUT_FORMAT',
    });
  }
  for (const depId of deps) {
    const depFmt = inferredFormats[depId] || UNKNOWN_FORMAT;
    if (depFmt !== UNKNOWN_FORMAT && depFmt !== DYNAMIC_FORMAT) {
      checkConversion(nodeId, depId, depFmt, fixed, errors);
    }
  }
  checkPdfAndOfficeNodeOptions(nodeId, node, fixed, errors);
  return fixed;
}

function checkPdfAndOfficeNodeOptions(
  nodeId: string,
  node: TaskNode,
  target: string | undefined,
  errors: GraphValidationErrorDetail[]
): void {
  if (node.options?.protect !== undefined) {
    try {
      validatePdfProtectOptions(node.options.protect);
    } catch (err) {
      errors.push({
        path: `nodes.${nodeId}.options.protect`,
        message: err instanceof Error ? err.message : 'Invalid pdf.protect options.',
        code: 'INVALID_NODE_OPTIONS',
      });
    }
  }
  const filter = node.options?.libreOfficeFilter;
  if (filter !== undefined && filter !== '' && target) {
    try {
      assertAllowedLibreOfficeFilter(target, filter);
    } catch (err) {
      errors.push({
        path: `nodes.${nodeId}.options.libreOfficeFilter`,
        message: err instanceof Error ? err.message : 'Invalid libreOfficeFilter option.',
        code: 'INVALID_NODE_OPTIONS',
      });
    }
  }
}

/** Inputs a node lists in `input`, counting a repeated one each time. */
function mergeInputListed(node: { input?: unknown }): number {
  if (Array.isArray(node.input)) return node.input.length;
  return node.input ? 1 : 0;
}

/** Records why a convert node cannot run on its input format, if it cannot. */
function checkConversion(
  nodeId: string,
  inputId: string | undefined,
  sourceFmt: string,
  target: string,
  errors: GraphValidationErrorDetail[],
  nodeOptions?: ConversionOptions
): void {
  const targetDef = getFormatByExtension(target) ?? resolveTaskDrivenTargetDef(target, nodeOptions);
  if (!targetDef) {
    errors.push({
      path: `nodes.${nodeId}`,
      message: `Unknown or unsupported target format "${target}" in convert node "${nodeId}".`,
      code: 'UNKNOWN_TARGET_FORMAT',
    });
  }
  if (sourceFmt === DYNAMIC_FORMAT) {
    return;
  }
  if (sourceFmt === UNKNOWN_FORMAT) {
    errors.push({
      path: `nodes.${nodeId}`,
      message: `Cannot determine the source format of node "${inputId}" for convert node "${nodeId}"; provide a filename extension or sourceFormat.`,
      code: 'SOURCE_FORMAT_UNKNOWN',
    });
    return;
  }
  const sourceDef = getFormatByExtension(sourceFmt);
  if (!sourceDef) {
    errors.push({
      path: `nodes.${nodeId}`,
      message: `Unknown source format "${sourceFmt}" from node "${inputId}" for convert node "${nodeId}".`,
      code: 'UNKNOWN_SOURCE_FORMAT',
    });
    return;
  }
  const isSupported =
    sourceDef.targetFormats.includes(target) ||
    sourceDef.targetFormats.includes(target.toUpperCase()) ||
    sourceDef.id === target ||
    canConvertPair(sourceDef.id, target, nodeOptions);
  if (!isSupported) {
    errors.push({
      path: `nodes.${nodeId}`,
      message: `Incompatible conversion from "${sourceFmt}" to "${target}" between node "${inputId}" and node "${nodeId}".${unsupportedPairGuidance(sourceDef, target)}`,
      code: 'INCOMPATIBLE_FORMAT_CONVERSION',
    });
  }
}

// Backwards-compatible alias for existing callers
export const validateGraph = validateJobGraph;

/**
 * Asserts that a JobGraph is strictly valid, throwing JobGraphValidationError on failure.
 */
export function assertValidJobGraph(
  graph: SubmittedJobGraph,
  options: GraphValidationOptions = {}
): asserts graph is JobGraph {
  const result = validateJobGraph(graph, options);
  if (!result.valid) {
    const summary = result.errors.map((e) => `[${e.code}] ${e.message}`).join('; ');
    throw new JobGraphValidationError(`JobGraph validation failed: ${summary}`, result.errors);
  }
}

export const assertValidGraph = assertValidJobGraph;

export interface LinearSourceOptions {
  storageKey?: string;
  url?: string;
  sourceFormat?: string;
  filename?: string;
}

/**
 * Transforms a linear legacy tasks array into a formal DAG JobGraph.
 * Guarantees that Kahn's topological sort reproduces the exact original sequential order.
 */
/** Storage-provider exports: the graph executor has no node for them, so pipelines reject them. */
const LEGACY_PROVIDER_EXPORTS: ReadonlySet<string> = new Set([
  'export/s3',
  'export/gcs',
  'export/azure',
  'export/azure-blob',
  'export/sftp',
  'export/webdav',
  'export/swift',
]);

/** Legacy operations whose output format must be given explicitly. */
const LEGACY_TARGET_REQUIRED: ReadonlySet<string> = new Set([
  'convert',
  'archive',
  'archive/create',
  'archive.create',
  'thumbnail',
  'media.thumbnail',
]);

/** Operations `linearTasksToJobGraph` translates. */
/**
 * Rejects legacy tasks that would otherwise need an invented value: a destination URL, a target
 * format, or a different operation. Throws JobGraphValidationError listing every problem.
 */
export function assertValidLegacyTasks(tasks: PipelineTask[], supported: ReadonlySet<string>): void {
  const errors: GraphValidationErrorDetail[] = [];
  tasks.forEach((task, i) => {
    const path = `tasks[${i}]`;
    const op = String(task?.operation ?? '');
    if (LEGACY_PROVIDER_EXPORTS.has(op)) {
      errors.push({
        path,
        code: 'BYOS_OPERATION_UNSUPPORTED',
        message: `Operation "${op}" cannot run in a pipeline; use export/url with a signed destination URL, or send a graph with an export.s3 or export.sftp node.`,
      });
    } else if (op === 'merge') {
      errors.push({
        path,
        code: 'LEGACY_TASK_MERGE_SINGLE_INPUT',
        message: `A merge task receives only the previous stage, and merge needs at least ${MIN_MERGE_INPUTS} inputs; submit a graph whose merge node names every input.`,
      });
    } else if (!supported.has(op)) {
      errors.push({ path, code: 'UNSUPPORTED_OPERATION', message: `Unsupported pipeline operation "${op}".` });
    } else if (op === 'export/url' && !task.url) {
      errors.push({ path: `${path}.url`, code: 'MISSING_EXPORT_URL', message: 'export/url requires a destination export URL.' });
    } else if (LEGACY_TARGET_REQUIRED.has(op) && !task.targetFormat) {
      errors.push({
        path: `${path}.targetFormat`,
        code: 'MISSING_TARGET_FORMAT',
        message: `Operation "${op}" requires a targetFormat.`,
      });
    }
  });
  if (errors.length > 0) {
    throw new JobGraphValidationError(`Invalid pipeline tasks: ${errors.map((e) => e.message).join(' ')}`, errors);
  }
}

export function linearTasksToJobGraph(
  source: LinearSourceOptions,
  tasks: PipelineTask[]
): JobGraph {
  assertValidLegacyTasks(tasks, LEGACY_TASK_OPERATIONS);
  const nodes: Record<string, TaskNode> = {};

  const importId = 'import_source';
  if (source.url) {
    nodes[importId] = {
      id: importId,
      operation: 'import.url',
      op: 'import.url',
      url: source.url,
      ...(source.filename ? { filename: source.filename } : {}),
      ...(source.sourceFormat ? { inputFormat: source.sourceFormat } : {}),
    };
  } else {
    nodes[importId] = {
      id: importId,
      operation: 'import.upload',
      op: 'import.upload',
      storageKey: source.storageKey || (source.filename ? `inline:${source.filename}` : 'inline'),
    };
  }

  let currentInput = importId;
  let lastWasExport = false;

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const cleanOpName = task.operation.replace(/[^a-z0-9_-]/gi, '_').toLowerCase();
    const nodeId = `task_${i + 1}_${cleanOpName}`;

    const base = { id: nodeId, input: currentInput, dependencies: [currentInput] };
    lastWasExport = false;
    switch (task.operation as string) {
      case 'ocr':
        nodes[nodeId] = { ...base, operation: 'ocr', op: 'ocr', options: task.options };
        break;
      case 'optimize':
        nodes[nodeId] = { ...base, operation: 'optimize', op: 'optimize', options: task.options };
        break;
      case 'thumbnail':
      case 'media.thumbnail':
        nodes[nodeId] = { ...base, operation: 'thumbnail', op: 'thumbnail', targetFormat: task.targetFormat as string, options: task.options };
        break;
      case 'archive':
      case 'archive/create':
      case 'archive.create':
        nodes[nodeId] = { ...base, operation: 'archive/create', op: 'archive.create', input: [currentInput], targetFormat: task.targetFormat as string, options: task.options };
        break;
      case 'metadata':
        nodes[nodeId] = { ...base, operation: 'metadata', op: 'metadata', options: task.options };
        break;
      case 'export/url':
        nodes[nodeId] = { ...base, operation: 'export.url', op: 'export.url', url: task.url as string, method: 'PUT' };
        lastWasExport = true;
        break;
      case 'convert':
        nodes[nodeId] = { ...base, operation: 'convert', op: 'convert', targetFormat: task.targetFormat as string, options: task.options };
        break;
      default:
        // Unreachable: assertValidLegacyTasks rejects every other operation.
        throw new JobGraphValidationError(`Unsupported pipeline operation "${task.operation}".`, []);
    }

    currentInput = nodeId;
  }

  // Ensure graph contains at least one export node
  if (!lastWasExport) {
    const terminalExportId = 'export_terminal';
    nodes[terminalExportId] = {
      id: terminalExportId,
      operation: 'export.internal',
      op: 'export.internal',
      input: currentInput,
      dependencies: [currentInput],
    };
  }

  return {
    nodes,
    failurePolicy: 'fail_fast',
  };
}

export const linearTasksToGraph = linearTasksToJobGraph;

/**
 * The output format of a validated linear graph: the format inferred for its last node in
 * topological order, which carries the final task's output. Undefined when the graph is not
 * valid or the format is only known at run time.
 */
export function linearGraphOutputFormat(result: GraphValidationResult): string | undefined {
  const order = result.topologicalOrder;
  if (!result.valid || !order || order.length === 0) {
    return undefined;
  }
  const format = result.inferredOutputFormats?.[order[order.length - 1]];
  if (!format || format === UNKNOWN_FORMAT || format === DYNAMIC_FORMAT) {
    return undefined;
  }
  return format;
}
