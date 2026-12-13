import { PROBLEM_TYPE_BASE } from '@/lib/refusal-codes';
import type { ConversionOptions } from '@/lib/types';
import { GRAPH_OPERATIONS, type GraphOperation } from './graph-operations';
import { isInlineImportOp, validateInlineImportFields } from './inline-import';
import { isValidNodeId, maxGraphNodesForTier, type GraphValidationErrorDetail, type JobGraph, type TaskNode } from './graph';

/**
 * Named tasks: one job made of tasks the caller names, each reading the tasks it names in `input`. The job runs on the graph
 * engine, so a task is a graph node whose id is its name, and the request is rewritten to the graph before anything else
 * reads it (`namedTasksToJobGraph`). The operation names are the graph's own, but an import, an archive and an export take the
 * slash spelling, so a name answers back as it was sent (`publicOperationName`).
 */

/** The spelling of the operations whose graph name has a dot, as a task names them. */
const SLASH_OPERATIONS = {
  'import/url': 'import.url',
  'import/upload': 'import.upload',
  'import/base64': 'import.base64',
  'import/raw': 'import.raw',
  'archive/create': 'archive.create',
  'archive/extract': 'archive.extract',
  'import/s3': 'import.s3',
  'import/gcs': 'import.gcs',
  'import/azure-blob': 'import.azure-blob',
  'import/sftp': 'import.sftp',
  'import/webdav': 'import.webdav',
  'import/swift': 'import.swift',
  'export/s3': 'export.s3',
  'export/gcs': 'export.gcs',
  'export/azure-blob': 'export.azure-blob',
  'export/sftp': 'export.sftp',
  'export/webdav': 'export.webdav',
  'export/swift': 'export.swift',
  'metadata/write': 'metadata.write',
  'capture/website': 'capture.website',
} as const satisfies Record<string, GraphOperation>;

/** The graph operations a task cannot name directly: its imports, archives and exports take the slash spelling. */
const SLASH_ONLY: ReadonlySet<string> = new Set<GraphOperation>([
  'import.url',
  'import.upload',
  'import.base64',
  'import.raw',
  'import.s3',
  'import.gcs',
  'import.azure-blob',
  'import.sftp',
  'import.webdav',
  'import.swift',
  'archive.create',
  'archive.extract',
  'metadata.write',
  'capture.website',
  'export.url',
  'export.s3',
  'export.gcs',
  'export.azure-blob',
  'export.sftp',
  'export.webdav',
  'export.swift',
  'export.internal',
]);

/** Every `operation` a named task accepts. */
export const NAMED_TASK_OPERATIONS: readonly string[] = [
  ...Object.keys(SLASH_OPERATIONS),
  ...GRAPH_OPERATIONS.filter((op) => !SLASH_ONLY.has(op)),
  'export/url',
];

/** The task `operation` of a graph operation: the spelling the caller sent it under. */
export function publicOperationName(op: string): string {
  const slash = Object.entries(SLASH_OPERATIONS).find(([, graphOp]) => graphOp === op)?.[0];
  if (slash) return slash;
  return op === 'export.url' || op === 'export.internal' ? 'export/url' : op;
}

/** One task of the request, as the schema (`NamedTaskSchema`) states it. */
export interface NamedTask {
  operation: string;
  input?: string | string[];
  output_format?: string;
  options?: ConversionOptions;
  url?: string;
  headers?: Record<string, string>;
  method?: 'PUT' | 'POST';
  upload_id?: string;
  storage_key?: string;
  /** `import/base64` and `import/raw`: inline payload string (`base64` bytes or `raw` UTF-8 text). */
  file?: string;
  entries?: string[];
  /** `import/s3`, `export/s3`, `import/sftp` and `export/sftp`: a saved credential of the caller, or the credentials sent with the task (sealed, never returned). */
  credential_ref?: string;
  credentials?: Record<string, unknown>;
  /** `import/s3`: one object (`key`) or the objects under a `prefix`; `export/s3`: the `prefix` put before each file name. */
  key?: string;
  prefix?: string;
  /** `import/sftp`: one file (`path`) or the files of a `directory`; `export/sftp`: the `directory` written into. */
  path?: string;
  directory?: string;
  /** The most files an import takes from a prefix or directory. */
  max_objects?: number;
  /** Optional sanitized output filename override for the task. */
  filename?: string;
  /** Optional input format override (extension without dot). */
  input_format?: string;
  /** Optional ordering-only upstream task dependencies (no artifact forwarding). */
  depends_on?: string | string[];
  /** `export/url`: request inline Content-Disposition on kept download URLs when MIME type is safe. */
  inline?: boolean;
  /** `export/url`: bundle multiple input files into a single ZIP archive before exporting. */
  archive_multiple_files?: boolean;
}

export type NamedTaskMap = Record<string, NamedTask>;

/** Whether the `tasks` of a request is the map of named tasks rather than the array of a pipeline. */
export function isNamedTaskMap(tasks: unknown): tasks is NamedTaskMap {
  return typeof tasks === 'object' && tasks !== null && !Array.isArray(tasks);
}

/** The operations that read from or write to the customer's own store. */
const STORAGE_OPERATIONS: ReadonlySet<string> = new Set([
  'import/s3',
  'import/gcs',
  'import/azure-blob',
  'import/sftp',
  'import/webdav',
  'import/swift',
  'export/s3',
  'export/gcs',
  'export/azure-blob',
  'export/sftp',
  'export/webdav',
  'export/swift',
]);
const TARGET_OPERATIONS: ReadonlySet<string> = new Set(['convert', 'thumbnail', 'merge', 'archive/create', 'capture/website']);
const INPUT_FIELDS = ['operation', 'input', 'depends_on', 'input_format'] as const;
const URL_FIELDS = ['url', 'headers'] as const;
const STORAGE_FIELDS = ['credential_ref', 'credentials'] as const;

/** The fields each operation takes beside `operation`; a field of another operation is refused, so a misplaced one is not ignored. */
function allowedFields(operation: string): ReadonlySet<string> {
  switch (operation) {
    case 'import/url':
      return new Set(['operation', ...URL_FIELDS, 'filename', 'input_format', 'depends_on']);
    case 'capture/website':
      return new Set(['operation', 'url', 'options', 'output_format', 'filename', 'depends_on']);
    case 'import/upload':
      return new Set(['operation', 'upload_id', 'storage_key', 'filename', 'input_format', 'depends_on']);
    case 'import/base64':
    case 'import/raw':
      return new Set(['operation', 'file', 'filename', 'input_format', 'depends_on']);
    case 'export/url':
      return new Set([...INPUT_FIELDS, ...URL_FIELDS, 'method', 'filename', 'inline', 'archive_multiple_files']);
    case 'archive/extract':
      return new Set([...INPUT_FIELDS, 'entries', 'options']);
    case 'import/s3':
    case 'import/gcs':
    case 'import/azure-blob':
    case 'import/swift':
      return new Set(['operation', ...STORAGE_FIELDS, 'key', 'prefix', 'max_objects', 'input_format', 'depends_on']);
    case 'import/sftp':
    case 'import/webdav':
      return new Set(['operation', ...STORAGE_FIELDS, 'path', 'directory', 'max_objects', 'input_format', 'depends_on']);
    case 'export/s3':
    case 'export/gcs':
    case 'export/azure-blob':
    case 'export/swift':
      return new Set([...INPUT_FIELDS, ...STORAGE_FIELDS, 'prefix']);
    case 'export/sftp':
    case 'export/webdav':
      return new Set([...INPUT_FIELDS, ...STORAGE_FIELDS, 'directory']);
    default:
      return new Set([...INPUT_FIELDS, 'options', 'filename', ...(TARGET_OPERATIONS.has(operation) ? ['output_format'] : [])]);
  }
}

/** The fields of a storage task as its graph node names them: the two spelled with an underscore in a task are camel case in the node. */
function storageNodeFields(task: NamedTask): Partial<TaskNode> {
  const { credential_ref: credentialRef, max_objects: maxObjects, credentials, key, prefix, path, directory } = task;
  return Object.fromEntries(Object.entries({ credentialRef, maxObjects, credentials, key, prefix, path, directory }).filter(([, value]) => value !== undefined));
}

function applyCommonTaskFields(node: TaskNode, task: NamedTask): void {
  if (task.input !== undefined) node.input = task.input;
  if (task.output_format !== undefined) node.targetFormat = task.output_format;
  if (task.options !== undefined) node.options = task.options;
  if (task.entries !== undefined) node.entries = task.entries;
  if (task.filename !== undefined) node.filename = task.filename;
  if (task.input_format !== undefined) node.inputFormat = task.input_format;
  if (task.depends_on !== undefined) node.dependsOn = task.depends_on;
  if (task.inline !== undefined) node.inline = task.inline;
  if (task.archive_multiple_files !== undefined) node.archiveMultipleFiles = task.archive_multiple_files;
}

/** The graph node of a task, or the errors that say why the task is not one. */
function taskNode(name: string, task: NamedTask, uploadKeys: Readonly<Record<string, string>>, errors: GraphValidationErrorDetail[]): TaskNode {
  const at = `tasks.${name}`;
  const refuse = (code: string, field: string, message: string) => errors.push({ path: `${at}.${field}`, message, code });
  const taken = allowedFields(task.operation);
  for (const field of Object.keys(task)) {
    if (!taken.has(field)) refuse('INVALID_TASK_FIELD', field, `Task "${name}" of operation "${task.operation}" does not take "${field}".`);
  }

  const slash = (SLASH_OPERATIONS as Record<string, GraphOperation>)[task.operation];
  const node: TaskNode = { id: name, op: slash ?? task.operation };
  applyCommonTaskFields(node, task);

  if (task.operation === 'capture/website') {
    if (!task.url) refuse('MISSING_TASK_FIELD', 'url', `Task "${name}" captures a page and needs "url".`);
    node.url = task.url;
  } else if (task.operation === 'import/url') {
    if (!task.url) refuse('MISSING_TASK_FIELD', 'url', `Task "${name}" imports from a URL and needs "url".`);
    node.url = task.url;
    if (task.headers) node.headers = task.headers;
  } else if (task.operation === 'import/upload') {
    const key = task.storage_key ?? (task.upload_id === undefined ? undefined : uploadKeys[task.upload_id]);
    if (task.storage_key !== undefined && task.upload_id !== undefined) refuse('INVALID_TASK_FIELD', 'upload_id', `Task "${name}" names its upload by "upload_id" or by "storage_key", not both.`);
    else if (!key) refuse('MISSING_TASK_FIELD', 'upload_id', `Task "${name}" imports an upload and needs "upload_id" or "storage_key".`);
    node.storageKey = key;
  } else if (isInlineImportOp(node.op)) {
    const validated = validateInlineImportFields(name, node.op, { file: task.file, filename: task.filename }, 'tasks');
    errors.push(...validated.errors);
    if (task.file !== undefined) node.file = task.file;
    if (validated.sanitizedFilename !== undefined) node.filename = validated.sanitizedFilename;
  } else if (STORAGE_OPERATIONS.has(task.operation)) {
    Object.assign(node, storageNodeFields(task));
  } else if (task.operation === 'export/url') {
    // With a destination the files are sent there; without one they are kept for the caller to download.
    node.op = task.url ? 'export.url' : 'export.internal';
    if (task.url) {
      node.url = task.url;
      node.method = task.method ?? 'PUT';
    } else if (task.method !== undefined || task.headers !== undefined) {
      refuse('INVALID_TASK_FIELD', task.method !== undefined ? 'method' : 'headers', `Task "${name}" has no "url" to send to, so "method" and "headers" do not apply; its files are kept for download.`);
    }
    if (task.url && task.headers) node.headers = task.headers;
  }
  return node;
}

/**
 * The refusals of the names of a request's tasks, before anything reads the tasks themselves: a count over what the plan allows
 * (alone, so a huge request is not walked), then a name used twice (`duplicates`, found in the request text by `duplicateKeys`)
 * and a name that is not a graph node id.
 */
export function namedTaskNameErrors(names: readonly string[], tier: string | undefined, duplicates: readonly string[] = []): GraphValidationErrorDetail[] {
  const limit = maxGraphNodesForTier(tier);
  if (names.length > limit) {
    return [{ path: 'tasks', code: 'GRAPH_NODE_LIMIT_EXCEEDED', message: `The job has ${names.length} tasks; the most a "${tier ?? 'paid'}" account allows is ${limit}.` }];
  }
  return [
    ...duplicates.map((name) => ({ path: `tasks.${name}`, code: 'DUPLICATE_TASK_NAME', message: `Task name "${name}" is used by more than one task.` })),
    ...names
      .filter((name) => !isValidNodeId(name))
      .map((name) => ({ path: `tasks.${name}`, code: 'INVALID_NODE_ID', message: `Invalid task name "${name}". A name starts with a lowercase letter and holds lowercase letters, digits, "-" and "_", up to 64 characters.` })),
  ];
}

/** The camelCase graph node fields mapped back to snake_case task fields. */
function taskFieldNames(text: string): string {
  return text
    .replaceAll('credentialRef', 'credential_ref')
    .replaceAll('maxObjects', 'max_objects')
    .replaceAll('inputFormat', 'input_format')
    .replaceAll('dependsOn', 'depends_on')
    .replaceAll('archiveMultipleFiles', 'archive_multiple_files');
}

export type NamedTaskTranslation = { ok: true; graph: JobGraph } | { ok: false; errors: GraphValidationErrorDetail[] };

/**
 * The graph of the named tasks of a request, whose names `namedTaskNameErrors` passed. `uploadKeys` holds the storage key of each
 * `upload_id` the tasks name, which the route resolved. The tasks run under `fail_fast`, so a failed task ends the job as failed
 * and the tasks that did not end are stopped: a job reports one outcome. What a graph is checked for (inputs, cycles, formats)
 * is left to `validateJobGraph` on the result, whose errors `namedTaskRefusal` words by task.
 */
export function namedTasksToJobGraph(tasks: NamedTaskMap, uploadKeys: Readonly<Record<string, string>> = {}): NamedTaskTranslation {
  const errors: GraphValidationErrorDetail[] = [];
  const nodes: Record<string, TaskNode> = {};
  for (const [name, task] of Object.entries(tasks)) nodes[name] = taskNode(name, task, uploadKeys, errors);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, graph: { nodes, failurePolicy: 'fail_fast' } };
}

const TASK_NAME_INVALID = `${PROBLEM_TYPE_BASE}task-name-invalid`;
const TASK_NAME_DUPLICATE = `${PROBLEM_TYPE_BASE}task-name-duplicate`;
const TASK_COUNT_EXCEEDED = `${PROBLEM_TYPE_BASE}task-count-exceeded`;
const TASK_INPUT_UNKNOWN = `${PROBLEM_TYPE_BASE}task-input-unknown`;
const TASK_GRAPH_CYCLE = `${PROBLEM_TYPE_BASE}task-graph-cycle`;
const GENERIC_PROBLEM = `${PROBLEM_TYPE_BASE}unprocessable-entity`;

/** The problem `type` each error code of a named-task refusal answers with; a code not listed here is the generic 422. */
const CODED_PROBLEMS: Readonly<Record<string, string>> = {
  INVALID_NODE_ID: TASK_NAME_INVALID,
  DUPLICATE_TASK_NAME: TASK_NAME_DUPLICATE,
  GRAPH_NODE_LIMIT_EXCEEDED: TASK_COUNT_EXCEEDED,
  NON_EXISTENT_INPUT: TASK_INPUT_UNKNOWN,
  CYCLE_DETECTED: TASK_GRAPH_CYCLE,
  SELF_CYCLE_DETECTED: TASK_GRAPH_CYCLE,
};

/** What names a refusal first when several causes are present: a task that cannot be named or found cannot be read further. */
const PROBLEM_PRIORITY = [TASK_COUNT_EXCEEDED, TASK_NAME_DUPLICATE, TASK_NAME_INVALID, TASK_INPUT_UNKNOWN, TASK_GRAPH_CYCLE];

export interface NamedTaskRefusal {
  /** The problem `type`: one of `CODED_PROBLEMS`, else the generic 422. */
  type: string;
  detail: string;
  invalidParams: Array<{ name: string; reason: string }>;
}

/** The refusal of `errors` (those of the name checks, of `namedTasksToJobGraph`, or of `validateJobGraph` on its graph), by task. */
export function namedTaskRefusal(errors: readonly GraphValidationErrorDetail[]): NamedTaskRefusal {
  const named = errors.map((e) => ({ ...e, path: taskFieldNames(e.path.replace(/^nodes(?=\.|$)/, 'tasks')), message: taskFieldNames(e.message), problem: CODED_PROBLEMS[e.code] ?? GENERIC_PROBLEM }));
  return {
    type: PROBLEM_PRIORITY.find((candidate) => named.some((e) => e.problem === candidate)) ?? GENERIC_PROBLEM,
    detail: `Task validation failed: ${named.map((e) => e.message).join(' ')}`,
    invalidParams: named.map((e) => ({ name: e.path, reason: e.message })),
  };
}
