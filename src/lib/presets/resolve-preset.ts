import type { JobGraph, TaskNode } from '../jobs/graph';
import type { NamedTask, NamedTaskMap } from '../jobs/named-tasks';
import type { ConversionOptions, PipelineTask } from '../types';
import { presetStore } from './preset-store';
import { PRESET_ID_PATTERN, type PresetRecord } from './types';

const MAX_MERGE_DEPTH = 8;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergePlainRecords(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
  depth: number
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    result[key] = isPlainObject(value) && depth < MAX_MERGE_DEPTH ? mergePlainRecords(value, {}, depth + 1) : structuredClone(value);
  }
  for (const [key, value] of Object.entries(override)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || value === undefined) continue;
    const baseVal = result[key];
    if (isPlainObject(baseVal) && isPlainObject(value) && depth < MAX_MERGE_DEPTH) {
      result[key] = mergePlainRecords(baseVal, value, depth + 1);
    } else {
      result[key] = isPlainObject(value) && depth < MAX_MERGE_DEPTH ? mergePlainRecords(value, {}, depth + 1) : structuredClone(value);
    }
  }
  return result;
}

/** Merges preset default options underneath per-request option overrides cleanly without mutating callers. */
export function deepMergePresetOptions(
  presetOptions: ConversionOptions | undefined,
  requestOptions: ConversionOptions | undefined
): ConversionOptions {
  const base = isPlainObject(presetOptions) ? presetOptions : {};
  const override = isPlainObject(requestOptions) ? requestOptions : {};
  return mergePlainRecords(base, override, 0) as ConversionOptions;
}

export interface JobPresetExportSpec {
  operation?: string;
  type?: string;
  credentialRef?: string;
  credentialId?: string;
  prefix?: string;
  directory?: string;
  url?: string;
  method?: 'PUT' | 'POST';
}

export interface JobPresetInputSpec {
  sourceUrl?: string;
  storageKey?: string;
  uploadId?: string;
  filename?: string;
  sourceFormat?: string;
  inputBufferBase64?: string;
  fileSize?: number;
}

export type ResolveConvertPresetResult =
  | {
      ok: true;
      preset: PresetRecord;
      targetFormat: string;
      options: ConversionOptions;
    }
  | {
      ok: false;
      status: number;
      title: string;
      detail: string;
    };

/** Loads a caller-owned `convert` preset and validates compatibility for `/api/v1/convert`. */
export async function resolveConvertPreset(params: {
  presetId: string;
  userId: string;
  callerTargetFormat?: string;
  callerSourceFormat?: string;
  callerOptions?: ConversionOptions;
}): Promise<ResolveConvertPresetResult> {
  if (!PRESET_ID_PATTERN.test(params.presetId)) {
    return { ok: false, status: 404, title: 'Not Found', detail: `Preset "${params.presetId}" not found.` };
  }
  const preset = await presetStore.get(params.presetId, params.userId);
  if (!preset) {
    return { ok: false, status: 404, title: 'Not Found', detail: `Preset "${params.presetId}" not found.` };
  }
  if (preset.kind !== 'convert' || !preset.targetFormat) {
    return {
      ok: false,
      status: 400,
      title: 'Bad Request',
      detail: `Preset "${params.presetId}" has kind "${preset.kind}"; /api/v1/convert requires a "convert" preset.`,
    };
  }
  if (preset.sourceFormat && params.callerSourceFormat && params.callerSourceFormat !== preset.sourceFormat) {
    return {
      ok: false,
      status: 400,
      title: 'Bad Request',
      detail: `Source format "${params.callerSourceFormat}" does not match preset source format "${preset.sourceFormat}".`,
    };
  }
  const targetFormat = params.callerTargetFormat?.trim() || preset.targetFormat;
  const options = deepMergePresetOptions(preset.options, params.callerOptions);
  return { ok: true, preset, targetFormat, options };
}

function isImportOrCaptureTask(op: string): boolean {
  return op.startsWith('import/') || op.startsWith('import.') || op === 'capture/website' || op === 'capture.website';
}

function applyDefaultsToPipelineTasks(
  tasks: PipelineTask[],
  preset: PresetRecord,
  callerOptions: ConversionOptions
): PipelineTask[] {
  const defaultOpts = deepMergePresetOptions(preset.options, callerOptions);
  return tasks.map((task) => {
    if (task.operation !== 'convert') return task;
    return {
      ...task,
      targetFormat: task.targetFormat || preset.targetFormat || '',
      options: deepMergePresetOptions(defaultOpts, task.options),
    };
  });
}

function applyDefaultsToNamedTasks(
  namedTasks: NamedTaskMap,
  preset: PresetRecord,
  callerOptions: ConversionOptions
): NamedTaskMap {
  const defaultOpts = deepMergePresetOptions(preset.options, callerOptions);
  const out: NamedTaskMap = {};
  for (const [name, task] of Object.entries(namedTasks)) {
    if (task.operation !== 'convert') {
      out[name] = task;
      continue;
    }
    out[name] = {
      ...task,
      output_format: task.output_format || preset.targetFormat,
      options: deepMergePresetOptions(defaultOpts, task.options),
    };
  }
  return out;
}

function applyDefaultsToGraph(graph: JobGraph, preset: PresetRecord, callerOptions: ConversionOptions): JobGraph {
  if (!graph.nodes) return graph;
  const defaultOpts = deepMergePresetOptions(preset.options, callerOptions);
  const nextNodes: Record<string, TaskNode> = {};
  for (const [nodeId, node] of Object.entries(graph.nodes)) {
    const op = node.op ?? node.operation;
    if (op !== 'convert') {
      nextNodes[nodeId] = node;
      continue;
    }
    nextNodes[nodeId] = {
      ...node,
      targetFormat: node.targetFormat || preset.targetFormat,
      options: deepMergePresetOptions(defaultOpts, node.options),
    };
  }
  return { ...graph, nodes: nextNodes };
}

/** Returns task names in `tasks` that are not consumed as `input` by any other task. */
export function terminalNamedTaskNames(tasks: NamedTaskMap): string[] {
  const referenced = new Set<string>();
  for (const task of Object.values(tasks)) {
    let inputs: string[] = [];
    if (Array.isArray(task.input)) {
      inputs = task.input;
    } else if (typeof task.input === 'string') {
      inputs = [task.input];
    }
    for (const inp of inputs) referenced.add(inp);
  }
  return Object.keys(tasks).filter((name) => !referenced.has(name));
}

function resolveExportOperationName(exportSpec: JobPresetExportSpec): string {
  if (exportSpec.operation) return exportSpec.operation;
  if (exportSpec.type) return `export/${exportSpec.type}`;
  if (exportSpec.url) return 'export/url';
  return '';
}

function buildExportNamedTask(
  exportSpec: JobPresetExportSpec,
  inputTaskName: string
): { ok: true; task: NamedTask } | { ok: false; detail: string } {
  const rawOp = resolveExportOperationName(exportSpec);
  if (!rawOp.startsWith('export/')) {
    return { ok: false, detail: 'Invalid "export" specification: specify a valid export "operation" or "type".' };
  }
  const credRef = exportSpec.credentialRef ?? exportSpec.credentialId;
  if (rawOp === 'export/url') {
    if (!exportSpec.url) return { ok: false, detail: 'Export "export/url" requires a destination "url".' };
    return {
      ok: true,
      task: {
        operation: 'export/url',
        input: inputTaskName,
        url: exportSpec.url,
        ...(exportSpec.method ? { method: exportSpec.method } : {}),
      },
    };
  }
  if (!credRef) {
    return { ok: false, detail: `Export operation "${rawOp}" requires "credentialRef" or "credentialId".` };
  }
  const isDirectoryStore = rawOp === 'export/sftp' || rawOp === 'export/webdav';
  return {
    ok: true,
    task: {
      operation: rawOp,
      input: inputTaskName,
      credential_ref: credRef,
      ...(isDirectoryStore
        ? { directory: exportSpec.directory ?? exportSpec.prefix ?? '' }
        : { prefix: exportSpec.prefix ?? '' }),
    },
  };
}

function resolvePresetUploadBinding(params: {
  storageKey?: string;
  uploadId?: string;
  callerHasInlinePayload: boolean;
}): Partial<NamedTask> {
  if (params.storageKey) return { storage_key: params.storageKey };
  if (params.uploadId) return { upload_id: params.uploadId };
  if (params.callerHasInlinePayload) return { storage_key: 'inline' };
  return {};
}

function rewirePresetTaskInput(next: NamedTask, importTaskName: string): void {
  if (next.input === undefined || next.input === 'import' || next.input === 'input') {
    next.input = importTaskName;
  } else if (Array.isArray(next.input)) {
    next.input = next.input.map((inp) => (inp === 'import' || inp === 'input' ? importTaskName : inp));
  }
}

function materializePresetTask(
  task: NamedTask,
  ctx: {
    hasExplicitImport: boolean;
    importTaskName: string;
    uploadBinding: Partial<NamedTask>;
    hasUploadBinding: boolean;
    sourceUrl?: string;
    mergedDefaultOptions: ConversionOptions;
  }
): { ok: true; task: NamedTask } | { ok: false; detail: string } {
  const next: NamedTask = structuredClone(task);
  if (task.operation === 'import/upload' && !task.upload_id && !task.storage_key) {
    if (!ctx.hasUploadBinding) {
      return {
        ok: false,
        detail: 'Missing input file data for preset import task: provide "file", "uploadId", "storageKey", or "inputBufferBase64".',
      };
    }
    Object.assign(next, ctx.uploadBinding);
  } else if (task.operation === 'import/url' && !task.url) {
    if (!ctx.sourceUrl) {
      return { ok: false, detail: 'Missing input URL for preset import task: provide "sourceUrl".' };
    }
    next.url = ctx.sourceUrl;
  } else if (!ctx.hasExplicitImport && !isImportOrCaptureTask(task.operation)) {
    rewirePresetTaskInput(next, ctx.importTaskName);
  }
  if (next.operation === 'convert' && Object.keys(ctx.mergedDefaultOptions).length > 0) {
    next.options = deepMergePresetOptions(ctx.mergedDefaultOptions, next.options);
  }
  return { ok: true, task: next };
}

function instantiatePresetTasks(params: {
  preset: PresetRecord;
  sourceUrl?: string;
  storageKey?: string;
  uploadId?: string;
  callerHasInlinePayload: boolean;
  callerOptions: ConversionOptions;
  exportSpec?: JobPresetExportSpec;
}): { ok: true; namedTasks: NamedTaskMap } | { ok: false; status: number; detail: string } {
  const template = params.preset.tasks;
  if (!template) {
    return { ok: false, status: 400, detail: 'Tasks preset has no saved task map.' };
  }

  const entries = Object.entries(template);
  const hasExplicitImport = entries.some(([, task]) => isImportOrCaptureTask(task.operation));
  const importTaskName = Object.hasOwn(template, 'import') ? 'preset_import' : 'import';
  const uploadBinding = resolvePresetUploadBinding(params);
  const hasUploadBinding = Boolean(uploadBinding.storage_key || uploadBinding.upload_id);

  const materialized: NamedTaskMap = {};
  if (!hasExplicitImport) {
    if (params.sourceUrl && !hasUploadBinding) {
      materialized[importTaskName] = { operation: 'import/url', url: params.sourceUrl };
    } else if (hasUploadBinding) {
      materialized[importTaskName] = { operation: 'import/upload', ...uploadBinding };
    } else {
      return {
        ok: false,
        status: 400,
        detail: 'Missing input file data for tasks preset: provide "file", "sourceUrl", "uploadId", "storageKey", or "inputBufferBase64".',
      };
    }
  }

  const mergedDefaultOptions = deepMergePresetOptions(params.preset.options, params.callerOptions);
  for (const [name, task] of entries) {
    const built = materializePresetTask(task, {
      hasExplicitImport,
      importTaskName,
      uploadBinding,
      hasUploadBinding,
      sourceUrl: params.sourceUrl,
      mergedDefaultOptions,
    });
    if (!built.ok) return { ok: false, status: 400, detail: built.detail };
    materialized[name] = built.task;
  }

  if (params.exportSpec) {
    const terminals = terminalNamedTaskNames(materialized);
    const leaf = terminals[terminals.length - 1];
    if (!leaf) {
      return { ok: false, status: 400, detail: 'Cannot attach export to preset tasks without a terminal node.' };
    }
    const builtExport = buildExportNamedTask(params.exportSpec, leaf);
    if (!builtExport.ok) {
      return { ok: false, status: 400, detail: builtExport.detail };
    }
    const exportName = Object.hasOwn(materialized, 'export') ? 'preset_export' : 'export';
    materialized[exportName] = builtExport.task;
  }

  return { ok: true, namedTasks: materialized };
}

export interface JobPresetResolutionInput {
  presetId: string | undefined;
  userId: string;
  targetFormat: string;
  sourceFormat: string | undefined;
  options: ConversionOptions;
  tasks: PipelineTask[] | undefined;
  namedTasks: NamedTaskMap | undefined;
  graph: JobGraph | undefined;
  sourceUrl?: string | undefined;
  storageKey: string | undefined;
  uploadId: string | undefined;
  hasInlinePayload: boolean;
  exportSpec: JobPresetExportSpec | undefined;
}

export type JobPresetResolutionResult =
  | {
      ok: true;
      targetFormat: string;
      sourceFormat: string | undefined;
      options: ConversionOptions;
      tasks: PipelineTask[] | undefined;
      namedTasks: NamedTaskMap | undefined;
      graph: JobGraph | undefined;
    }
  | {
      ok: false;
      status: number;
      title: string;
      detail: string;
    };

/** Resolves optional `presetId` on `POST /api/v1/jobs`, binding convert defaults or instantiating `tasks` templates. */
export async function resolveJobPreset(input: JobPresetResolutionInput): Promise<JobPresetResolutionResult> {
  if (!input.presetId) {
    return {
      ok: true,
      targetFormat: input.targetFormat,
      sourceFormat: input.sourceFormat,
      options: input.options,
      tasks: input.tasks,
      namedTasks: input.namedTasks,
      graph: input.graph,
    };
  }
  if (!PRESET_ID_PATTERN.test(input.presetId)) {
    return { ok: false, status: 404, title: 'Not Found', detail: `Preset "${input.presetId}" not found.` };
  }
  const preset = await presetStore.get(input.presetId, input.userId);
  if (!preset) {
    return { ok: false, status: 404, title: 'Not Found', detail: `Preset "${input.presetId}" not found.` };
  }

  if (preset.kind === 'convert') {
    const mergedOptions = deepMergePresetOptions(preset.options, input.options);
    const nextSourceFormat = input.sourceFormat || preset.sourceFormat;
    if (preset.sourceFormat && input.sourceFormat && input.sourceFormat !== preset.sourceFormat) {
      return {
        ok: false,
        status: 400,
        title: 'Bad Request',
        detail: `Source format "${input.sourceFormat}" does not match preset source format "${preset.sourceFormat}".`,
      };
    }
    return {
      ok: true,
      targetFormat: input.targetFormat || preset.targetFormat || '',
      sourceFormat: nextSourceFormat,
      options: mergedOptions,
      tasks: input.tasks ? applyDefaultsToPipelineTasks(input.tasks, preset, input.options) : undefined,
      namedTasks: input.namedTasks ? applyDefaultsToNamedTasks(input.namedTasks, preset, input.options) : undefined,
      graph: input.graph ? applyDefaultsToGraph(input.graph, preset, input.options) : undefined,
    };
  }

  if (input.tasks || input.namedTasks || input.graph) {
    return {
      ok: false,
      status: 400,
      title: 'Bad Request',
      detail: 'Cannot combine a "tasks" preset with inline "tasks" or "graph".',
    };
  }

  const instantiated = instantiatePresetTasks({
    preset,
    sourceUrl: input.sourceUrl,
    storageKey: input.storageKey,
    uploadId: input.uploadId,
    callerHasInlinePayload: input.hasInlinePayload,
    callerOptions: input.options,
    exportSpec: input.exportSpec,
  });
  if (!instantiated.ok) {
    return { ok: false, status: instantiated.status, title: 'Bad Request', detail: instantiated.detail };
  }
  return {
    ok: true,
    targetFormat: input.targetFormat || preset.targetFormat || '',
    sourceFormat: input.sourceFormat || preset.sourceFormat,
    options: deepMergePresetOptions(preset.options, input.options),
    tasks: undefined,
    namedTasks: instantiated.namedTasks,
    graph: undefined,
  };
}
