import path from 'node:path';
import {
  normalizeNodeCompletionEngine,
  type GraphExecutionState,
  type GraphNodeState,
  type NodeExecutionStatus,
} from '@/lib/queue/graph/scheduler-types';
import { maskServerText } from '@/lib/security/server-paths';
import { publicConversionWarnings } from '@/lib/api/conversion-warnings';
import { STORAGE_EXPORT_OPERATIONS } from './graph-operations';
import { exportDestination, exportedFileNames } from './storage-export-names';
import { publicOperationName } from './named-tasks';

/** What a task is doing, as the job reports it by name. */
export type TaskStatus = 'waiting' | 'active' | 'completed' | 'failed' | 'cancelled';

/** The `error.code` of a task that failed on its own without a more specific cause. */
export const TASK_FAILED_CODE = 'task_failed';
/** The `error.code` of a task that did not run because a task it reads failed. */
export const DEPENDENCY_FAILED_CODE = 'dependency_failed';

/** Most files one task lists in its result; `fileCount` is the number it made. */
export const MAX_TASK_RESULT_FILES = 100;

export interface TaskReport {
  operation: string;
  status: TaskStatus;
  /** Derived wait reason when `status` is `waiting`: blocked on upstream tasks (`dependencies`) or queued for a worker (`queue`). */
  waiting_reason?: 'dependencies' | 'queue';
  /** Incomplete upstream task names blocking this task when `waiting_reason` is `dependencies`. */
  waiting_on?: string[];
  /** The names of the tasks it reads. */
  input?: string[];
  /** Id of the engine that ran the task's conversions when all ran on one engine (as `GET /api/formats` lists it). */
  engine?: string;
  /** Installed version of that engine; absent when the program reports none. */
  engineVersion?: string;
  /** What the task's conversions left out, one line each; absent when nothing was. */
  warnings?: string[];
  startedAt?: number;
  finishedAt?: number;
  /** The files an export task keeps for download (`downloadUrl`), or wrote to the customer's store (`destination`). */
  result?: { files: Array<{ filename: string; downloadUrl?: string; destination?: string }>; fileCount: number };
  error?: { code: string; message: string; task?: string };
}

const STATUS_OF_NODE: Readonly<Record<NodeExecutionStatus, TaskStatus>> = {
  pending: 'waiting',
  waiting: 'waiting',
  active: 'active',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
  skipped: 'cancelled',
};

/** The names a node reads, from its `input`. */
function inputNames(node: GraphExecutionState['graph']['nodes'][string]): string[] {
  const input = 'input' in node ? node.input : undefined;
  if (input === undefined) return [];
  return Array.isArray(input) ? input : [input];
}

/** All upstream task names a node waits on (`input` plus `dependsOn`). */
function dependencyNames(node: GraphExecutionState['graph']['nodes'][string]): string[] {
  const deps = [...inputNames(node)];
  const dependsOn = 'dependsOn' in node ? node.dependsOn : undefined;
  if (typeof dependsOn === 'string' && !deps.includes(dependsOn)) deps.push(dependsOn);
  else if (Array.isArray(dependsOn)) {
    for (const id of dependsOn) {
      if (typeof id === 'string' && !deps.includes(id)) deps.push(id);
    }
  }
  return deps;
}

/** The files an export task kept: its outputs under `results/<graphId>/`, which a caller may download. */
function keptFiles(
  state: GraphExecutionState,
  node: GraphNodeState,
  graphNode: GraphExecutionState['graph']['nodes'][string],
): TaskReport['result'] {
  const keys = node.outputs.filter((key) => key.startsWith(`results/${state.graphId}/`));
  const inlineSuffix = graphNode.op === 'export.internal' && graphNode.inline === true ? '?inline=1' : '';
  return {
    files: keys.slice(0, MAX_TASK_RESULT_FILES).map((key) => ({
      filename: path.posix.basename(key),
      downloadUrl: `/api/storage/file/${encodeURIComponent(key)}${inlineSuffix}`,
    })),
    fileCount: keys.length,
  };
}

/** The files an `export/s3` or `export/sftp` task wrote: each input under the name and place the node gave it. */
function writtenFiles(node: GraphNodeState, graphNode: GraphExecutionState['graph']['nodes'][string]): TaskReport['result'] {
  const destination = (graphNode as { prefix?: string; directory?: string }).prefix ?? (graphNode as { directory?: string }).directory;
  const names = exportedFileNames(node.outputs.map((key) => path.posix.basename(key)));
  return {
    files: names.slice(0, MAX_TASK_RESULT_FILES).map((name) => ({ filename: name, destination: exportDestination(graphNode.op, destination, name) })),
    fileCount: names.length,
  };
}

const OPEN_NODE_STATUSES: ReadonlySet<NodeExecutionStatus> = new Set(['pending', 'waiting', 'active']);

export interface DerivedWaitingFields {
  waiting_reason?: 'dependencies' | 'queue';
  waiting_on?: string[];
}

/** Derives `waiting_reason` and `waiting_on` from graph topology and node states without extra Redis writes. */
export function deriveNodeWaitingFields(state: GraphExecutionState, nodeId: string): DerivedWaitingFields {
  const nodeState = state.nodes[nodeId];
  if (!nodeState) return {};
  if (nodeState.status === 'waiting') {
    return { waiting_reason: 'queue' };
  }
  if (nodeState.status !== 'pending') {
    return {};
  }
  const graphNode = state.graph?.nodes?.[nodeId];
  if (!graphNode) {
    return { waiting_reason: 'dependencies', waiting_on: [] };
  }
  const inputs = new Set(inputNames(graphNode));
  const waitingOn: string[] = [];
  for (const dep of dependencyNames(graphNode)) {
    const depStatus = state.nodes[dep]?.status;
    if (!depStatus) continue;
    if (inputs.has(dep)) {
      if (depStatus !== 'completed') waitingOn.push(dep);
    } else if (OPEN_NODE_STATUSES.has(depStatus)) {
      waitingOn.push(dep);
    }
  }
  return { waiting_reason: 'dependencies', waiting_on: waitingOn };
}

/**
 * The tasks of a job that was submitted as named tasks, by name: what each is doing, the files an export task kept (with their
 * download URLs), and for a task that did not complete why. A task that did not run because a task it reads failed (directly or
 * through the tasks between) is `failed` with the code `dependency_failed` and the name of that task in `error.task`; a task
 * the failure merely stopped, that reads none that failed, is `cancelled`.
 */
export function namedTaskReports(state: GraphExecutionState): Record<string, TaskReport> {
  const failedUpstream = new Map<string, string | undefined>();
  /** The nearest failed task that `name` reads, directly or through tasks that did not complete; undefined when there is none. */
  const failedInputOf = (name: string): string | undefined => {
    if (failedUpstream.has(name)) return failedUpstream.get(name);
    failedUpstream.set(name, undefined);
    const graphNode = state.graph.nodes[name];
    const inputs = new Set(inputNames(graphNode));
    let found: string | undefined;
    for (const dep of dependencyNames(graphNode)) {
      const status = state.nodes[dep]?.status;
      if (!inputs.has(dep) && state.graph.nodes[dep]?.ignoreError === true) continue;
      if (status === 'failed') found ??= dep;
      else if (status !== 'completed') found ??= failedInputOf(dep);
    }
    failedUpstream.set(name, found);
    return found;
  };

  const reports: Record<string, TaskReport> = {};
  for (const [name, graphNode] of Object.entries(state.graph.nodes)) {
    const node = state.nodes[name];
    const inputs = inputNames(graphNode);
    const waitingFields = deriveNodeWaitingFields(state, name);
    const report: TaskReport = {
      operation: publicOperationName(graphNode.op),
      status: STATUS_OF_NODE[node.status],
      ...waitingFields,
    };
    if (inputs.length > 0) report.input = inputs;
    const engine = normalizeNodeCompletionEngine(node);
    if (engine) {
      report.engine = engine.engine;
      if (engine.engineVersion) report.engineVersion = engine.engineVersion;
    }
    const warnings = publicConversionWarnings(node.warnings);
    if (warnings.length > 0) report.warnings = warnings;
    if (node.startedAt !== undefined) report.startedAt = node.startedAt;
    if (node.finishedAt !== undefined) report.finishedAt = node.finishedAt;
    if (node.status === 'completed' && graphNode.op === 'export.internal') report.result = keptFiles(state, node, graphNode);
    if (node.status === 'completed' && STORAGE_EXPORT_OPERATIONS.has(graphNode.op)) report.result = writtenFiles(node, graphNode);
    if (node.status === 'failed') {
      report.error = { code: node.errorCode ?? TASK_FAILED_CODE, message: maskServerText(node.error ?? '') };
    } else if (node.status === 'skipped' || node.status === 'cancelled') {
      const failed = failedInputOf(name);
      if (failed) {
        report.status = 'failed';
        report.error = { code: DEPENDENCY_FAILED_CODE, message: `Task "${failed}" failed, so this task did not run.`, task: failed };
      }
    }
    reports[name] = report;
  }
  return reports;
}

/** The name of the task that failed the job, if one did. */
export function failedTaskName(state: GraphExecutionState): string | undefined {
  if (state.status !== 'failed') return undefined;
  return (
    Object.values(state.nodes).find((node) => node.status === 'failed' && !state.graph.nodes[node.id]?.ignoreError)?.id ??
    Object.values(state.nodes).find((node) => node.status === 'failed')?.id
  );
}

/** The fields of a named-task job the job API, the list and the webhooks add to what any graph job answers. */
export function namedJobFields(state: GraphExecutionState): { tasks: Record<string, TaskReport>; failedTask?: string } {
  const failedTask = failedTaskName(state);
  return { tasks: namedTaskReports(state), ...(failedTask ? { failedTask } : {}) };
}
