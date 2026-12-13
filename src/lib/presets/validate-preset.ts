import type { UserTier } from '../auth/types';
import { SERVER_ONLY_OPTION_KEYS } from '../api/contracts/server-only-options';
import { ConversionOptionsSchema, NamedTaskMapSchema, validateOrProblem } from '../api/contracts';
import { isNamedTaskMap, namedTaskNameErrors, namedTaskRefusal, namedTasksToJobGraph, type NamedTask, type NamedTaskMap } from '../jobs/named-tasks';
import { normalizeGraphNodes, validateJobGraph, type GraphValidationErrorDetail } from '../jobs/graph';
import { graphReservationUnits } from '../jobs/graph-operations';
import { getFormatByExtension, unsupportedPairGuidance } from '../registry';
import { isSecretKey } from '../security/redact';
import type { ConversionOptions } from '../types';
import { isPlainRecord } from '../type-guards';
import { terminalNamedTaskNames } from './resolve-preset';
import {
  MAX_PRESET_DESCRIPTION_LENGTH,
  MAX_PRESET_JSON_BYTES,
  MAX_PRESET_NAME_LENGTH,
  type PresetCreateInput,
  type PresetKind,
  type PresetRecord,
  type PresetUpdateInput,
} from './types';

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const MAX_SECRET_WALK_DEPTH = 32;
const MAX_SECRET_WALK_NODES = 10_000;

const SERVER_ONLY_KEY_SET: ReadonlySet<string> = new Set(
  SERVER_ONLY_OPTION_KEYS.map((key) => key.toLowerCase())
);
const EXTRA_FORBIDDEN_SECRET_KEYS: ReadonlySet<string> = new Set([
  'accesskeyid',
  'userpassword',
  'ownerpassword',
  'p12base64',
  'pfxbase64',
  'privatekeypem',
  'passwords',
  'password',
  'passphrase',
  'secretaccesskey',
  'webhooksecret',
  'headers',
  'credentials',
  'credential',
  'creds',
  'bearertoken',
  'sastoken',
  'accountkey',
  'connectionstring',
  'privatekey',
  'serviceaccountkeyjson',
  'sessiontoken',
  'apikey',
  'secret',
  'signingkey',
]);

const CREATE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'kind',
  'sourceFormat',
  'targetFormat',
  'options',
  'tasks',
]);

export interface PresetValidationErrorDetail {
  name: string;
  reason: string;
}

export type PresetValidationResult =
  | { ok: true; data: PresetCreateInput }
  | { ok: false; status: number; detail: string; code?: string; invalidParams?: PresetValidationErrorDetail[] };

export type PresetValidationFailure = Extract<PresetValidationResult, { ok: false }>;

function isForbiddenSecretKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  const normalized = lower.replace(/[_\-. ]/g, '');
  if (SERVER_ONLY_KEY_SET.has(lower) || SERVER_ONLY_KEY_SET.has(normalized)) return true;
  if (EXTRA_FORBIDDEN_SECRET_KEYS.has(normalized)) return true;
  return isSecretKey(key);
}

/** Walks `value` iteratively to reject inline credentials, private keys, or server-only option keys. */
export function findForbiddenSecretPath(value: unknown, rootLabel = 'options'): string | null {
  if (value === undefined || value === null || typeof value !== 'object') return null;
  const stack: Array<{ node: unknown; path: string; depth: number }> = [{ node: value, path: rootLabel, depth: 0 }];
  let visited = 0;

  while (stack.length > 0) {
    const current = stack.pop()!;
    visited += 1;
    if (current.depth > MAX_SECRET_WALK_DEPTH || visited > MAX_SECRET_WALK_NODES) {
      return `${current.path} (nesting or size exceeded scan budget)`;
    }
    const node = current.node;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        if (typeof node[i] === 'object' && node[i] !== null) {
          stack.push({ node: node[i], path: `${current.path}[${i}]`, depth: current.depth + 1 });
        }
      }
      continue;
    }
    if (!isPlainRecord(node)) continue;
    if (Object.hasOwn(node, '__proto__') || Object.hasOwn(node, 'constructor')) {
      const ctor = Object.hasOwn(node, 'constructor') ? node.constructor : undefined;
      if (Object.hasOwn(node, '__proto__') || (isPlainRecord(ctor) && Object.hasOwn(ctor, 'prototype'))) {
        return `${current.path}.prototype`;
      }
    }
    for (const [key, child] of Object.entries(node)) {
      const nextPath = `${current.path}.${key}`;
      if (isForbiddenSecretKeyName(key)) {
        return nextPath;
      }
      if (typeof child === 'object' && child !== null) {
        stack.push({ node: child, path: nextPath, depth: current.depth + 1 });
      }
    }
  }
  return null;
}

function validateNameField(rawName: unknown): { ok: true; value: string } | PresetValidationFailure {
  if (typeof rawName !== 'string') {
    return { ok: false, status: 400, detail: 'Missing or invalid "name" parameter: expected a non-empty string.' };
  }
  const trimmed = rawName.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PRESET_NAME_LENGTH || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return {
      ok: false,
      status: 400,
      detail: `Invalid "name": must be 1 to ${MAX_PRESET_NAME_LENGTH} printable characters.`,
    };
  }
  return { ok: true, value: trimmed };
}

function validateDescriptionField(rawDescription: unknown): { ok: true; value: string | undefined } | PresetValidationFailure {
  if (rawDescription === undefined) return { ok: true, value: undefined };
  if (typeof rawDescription !== 'string') {
    return { ok: false, status: 400, detail: 'Invalid "description": expected a string.' };
  }
  const trimmed = rawDescription.trim();
  if (trimmed.length > MAX_PRESET_DESCRIPTION_LENGTH || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return {
      ok: false,
      status: 400,
      detail: `Invalid "description": must be at most ${MAX_PRESET_DESCRIPTION_LENGTH} printable characters.`,
    };
  }
  return { ok: true, value: trimmed.length > 0 ? trimmed : undefined };
}

function validateFormatField(
  rawFormat: unknown,
  field: 'sourceFormat' | 'targetFormat',
  required: boolean
): { ok: true; value: string | undefined } | PresetValidationFailure {
  if (rawFormat === undefined) {
    if (!required) return { ok: true, value: undefined };
    return { ok: false, status: 400, detail: `Missing required "${field}" parameter for convert preset.` };
  }
  if (typeof rawFormat !== 'string' || !rawFormat.trim()) {
    return { ok: false, status: 400, detail: `Invalid "${field}": expected a non-empty format identifier.` };
  }
  const cleaned = rawFormat.trim().toLowerCase().replace(/^\./, '');
  const def = getFormatByExtension(cleaned);
  if (!def) {
    return { ok: false, status: 400, detail: `Unsupported ${field} "${rawFormat.trim()}".` };
  }
  return { ok: true, value: def.id };
}

function validateOptionsObject(
  rawOptions: unknown,
  instanceUri: string
): { ok: true; value: ConversionOptions | undefined } | PresetValidationFailure {
  if (rawOptions === undefined) return { ok: true, value: undefined };
  if (!isPlainRecord(rawOptions)) {
    return { ok: false, status: 400, detail: 'Invalid "options": expected a plain JSON object.' };
  }
  const forbiddenPath = findForbiddenSecretPath(rawOptions, 'options');
  if (forbiddenPath) {
    return {
      ok: false,
      status: 400,
      code: 'preset_secret_forbidden',
      detail: `Presets must be secret-free templates; inline secret or server-only field "${forbiddenPath}" is forbidden.`,
    };
  }
  const schemaCheck = validateOrProblem(ConversionOptionsSchema, rawOptions, instanceUri);
  if (!schemaCheck.ok) {
    return {
      ok: false,
      status: 400,
      detail: 'Invalid "options" payload in preset.',
    };
  }
  return { ok: true, value: Object.keys(rawOptions).length > 0 ? (rawOptions as ConversionOptions) : undefined };
}

function isTemplateImportOrCaptureOp(operation: string): boolean {
  return operation.startsWith('import/') || operation.startsWith('import.') || operation === 'capture/website' || operation === 'capture.website';
}

function isTemplatePlaceholderInput(input: unknown): boolean {
  return input === 'import' || input === 'input';
}

function isTemplateExportOp(operation: string): boolean {
  return operation.startsWith('export/') || operation.startsWith('export.');
}

function uniqueSyntheticNodeId(tasks: Record<string, unknown>, base: string): string {
  if (!Object.hasOwn(tasks, base)) return base;
  for (let i = 0; ; i += 1) {
    const candidate = `${base}_${i}`;
    if (!Object.hasOwn(tasks, candidate)) return candidate;
  }
}

function buildTemplateValidationTasks(tasks: NamedTaskMap, sourceFormat: string | undefined): NamedTaskMap {
  const entries = Object.entries(tasks);
  const hasExplicitImport = entries.some(([, task]) => isTemplateImportOrCaptureOp(task.operation));
  const hasExplicitExport = entries.some(([, task]) => isTemplateExportOp(task.operation));
  const syntheticImportId = uniqueSyntheticNodeId(tasks, 'preset_tpl_import');
  const placeholderKey = sourceFormat ? `__template__/input.${sourceFormat}` : '__template__/input';
  const prepared: NamedTaskMap = {};

  if (!hasExplicitImport) {
    prepared[syntheticImportId] = {
      operation: 'import/upload',
      storage_key: placeholderKey,
    };
  }

  for (const [name, task] of entries) {
    const clone: NamedTask = { ...task };
    if (task.operation === 'import/upload' && !task.upload_id && !task.storage_key) {
      clone.storage_key = placeholderKey;
    } else if (!hasExplicitImport && !isTemplateImportOrCaptureOp(task.operation)) {
      if (clone.input === undefined || isTemplatePlaceholderInput(clone.input)) {
        clone.input = syntheticImportId;
      } else if (Array.isArray(clone.input)) {
        clone.input = clone.input.map((item) => (isTemplatePlaceholderInput(item) ? syntheticImportId : item));
      }
    }
    prepared[name] = clone;
  }

  if (!hasExplicitExport) {
    const terminals = terminalNamedTaskNames(prepared).filter((name) => name !== syntheticImportId);
    const targets = terminals.length > 0 ? terminals : [entries[0]![0]];
    targets.forEach((leafName, idx) => {
      const exportId = uniqueSyntheticNodeId(prepared, `preset_tpl_export_${idx}`);
      prepared[exportId] = {
        operation: 'export/url',
        input: leafName,
      };
    });
  }
  return prepared;
}

/** Validates a named-task template object without requiring bound upload keys when source inputs use template placeholders. */
export function validatePresetTasksTemplate(
  rawTasks: unknown,
  options: { userTier?: UserTier; sourceFormat?: string; instanceUri: string }
): { ok: true; value: NamedTaskMap } | PresetValidationFailure {
  if (!isNamedTaskMap(rawTasks)) {
    return { ok: false, status: 400, detail: 'A "tasks" preset requires an object map of named tasks.' };
  }
  const taskKeys = Object.keys(rawTasks);
  if (taskKeys.length === 0) {
    return { ok: false, status: 400, detail: 'A "tasks" preset must define at least one task.' };
  }

  const forbiddenPath = findForbiddenSecretPath(rawTasks, 'tasks');
  if (forbiddenPath) {
    return {
      ok: false,
      status: 400,
      code: 'preset_secret_forbidden',
      detail: `Presets must be secret-free templates; inline secret field "${forbiddenPath}" is forbidden.`,
    };
  }

  const schemaCheck = validateOrProblem(NamedTaskMapSchema, rawTasks, options.instanceUri);
  if (!schemaCheck.ok) {
    return { ok: false, status: 400, detail: 'Invalid "tasks" template definition.' };
  }

  const nameErrors = namedTaskNameErrors(taskKeys, options.userTier);
  if (nameErrors.length > 0) {
    const refusal = namedTaskRefusal(nameErrors);
    return { ok: false, status: 400, detail: refusal.detail, invalidParams: refusal.invalidParams };
  }

  const prepared = buildTemplateValidationTasks(rawTasks, options.sourceFormat);
  const translated = namedTasksToJobGraph(prepared);
  if (!translated.ok) {
    const refusal = namedTaskRefusal(translated.errors);
    return { ok: false, status: 400, detail: refusal.detail, invalidParams: refusal.invalidParams };
  }

  const graphValidation = validateJobGraph(translated.graph, { userTier: options.userTier, sourceFormat: options.sourceFormat });
  const effectiveErrors: GraphValidationErrorDetail[] = options.sourceFormat
    ? graphValidation.errors
    : graphValidation.errors.filter((err) => err.code !== 'SOURCE_FORMAT_UNKNOWN');

  if (effectiveErrors.length > 0) {
    const refusal = namedTaskRefusal(effectiveErrors);
    return { ok: false, status: 400, detail: refusal.detail, invalidParams: refusal.invalidParams };
  }

  if (graphReservationUnits(normalizeGraphNodes(translated.graph)) <= 0) {
    return {
      ok: false,
      status: 400,
      detail: 'A "tasks" preset must include at least one conversion or processing operation.',
    };
  }

  return { ok: true, value: rawTasks };
}

function rejectUnknownCreateKeys(record: Record<string, unknown>): PresetValidationFailure | null {
  for (const key of Object.keys(record)) {
    if (!CREATE_ALLOWED_KEYS.has(key)) {
      return { ok: false, status: 400, detail: `Unknown preset field "${key.slice(0, 64)}".` };
    }
  }
  return null;
}

/** Validates and normalizes a complete preset payload for creation or post-merge update. */
export function validatePresetCreateInput(
  rawBody: unknown,
  options: { userTier?: UserTier; instanceUri: string }
): PresetValidationResult {
  if (!isPlainRecord(rawBody)) {
    return { ok: false, status: 400, detail: 'Expected a JSON object request body.' };
  }
  const secretTopPath = findForbiddenSecretPath(rawBody, 'preset');
  if (secretTopPath) {
    return {
      ok: false,
      status: 400,
      code: 'preset_secret_forbidden',
      detail: `Presets must be secret-free templates; inline secret field "${secretTopPath}" is forbidden.`,
    };
  }
  const unknownKeyError = rejectUnknownCreateKeys(rawBody);
  if (unknownKeyError) return unknownKeyError;

  let serialized: string;
  try {
    serialized = JSON.stringify(rawBody);
  } catch {
    return { ok: false, status: 400, detail: 'Preset payload could not be serialized.' };
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PRESET_JSON_BYTES) {
    return {
      ok: false,
      status: 400,
      code: 'preset_too_large',
      detail: `Preset JSON exceeds the maximum allowed size of ${MAX_PRESET_JSON_BYTES} bytes.`,
    };
  }

  const nameRes = validateNameField(rawBody.name);
  if (!nameRes.ok) return nameRes;
  const descRes = validateDescriptionField(rawBody.description);
  if (!descRes.ok) return descRes;

  const kind = rawBody.kind;
  if (kind !== 'convert' && kind !== 'tasks') {
    return { ok: false, status: 400, detail: 'Invalid "kind": expected "convert" or "tasks".' };
  }

  const sourceRes = validateFormatField(rawBody.sourceFormat, 'sourceFormat', false);
  if (!sourceRes.ok) return sourceRes;
  const optionsRes = validateOptionsObject(rawBody.options, options.instanceUri);
  if (!optionsRes.ok) return optionsRes;

  if (kind === 'convert') {
    if (rawBody.tasks !== undefined) {
      return { ok: false, status: 400, detail: 'A "convert" preset cannot include "tasks".' };
    }
    const targetRes = validateFormatField(rawBody.targetFormat, 'targetFormat', true);
    if (!targetRes.ok) return targetRes;
    if (sourceRes.value && targetRes.value) {
      const sourceDef = getFormatByExtension(sourceRes.value);
      if (sourceDef && !sourceDef.targetFormats.includes(targetRes.value)) {
        return {
          ok: false,
          status: 400,
          detail: `Conversion from ${sourceDef.id.toUpperCase()} to ${targetRes.value.toUpperCase()} is not supported.${unsupportedPairGuidance(sourceDef, targetRes.value)}`,
        };
      }
    }
    return {
      ok: true,
      data: {
        name: nameRes.value,
        description: descRes.value,
        kind,
        sourceFormat: sourceRes.value,
        targetFormat: targetRes.value,
        options: optionsRes.value,
      },
    };
  }

  const targetRes = validateFormatField(rawBody.targetFormat, 'targetFormat', false);
  if (!targetRes.ok) return targetRes;
  const tasksRes = validatePresetTasksTemplate(rawBody.tasks, {
    userTier: options.userTier,
    sourceFormat: sourceRes.value,
    instanceUri: options.instanceUri,
  });
  if (!tasksRes.ok) return tasksRes;

  return {
    ok: true,
    data: {
      name: nameRes.value,
      description: descRes.value,
      kind,
      sourceFormat: sourceRes.value,
      targetFormat: targetRes.value,
      options: optionsRes.value,
      tasks: tasksRes.value,
    },
  };
}

function mergePatchField<T>(hasField: boolean, rawValue: unknown, currentValue: T | undefined): T | undefined {
  if (!hasField) return currentValue;
  return rawValue === null ? undefined : (rawValue as T);
}

/** Merges a partial PATCH body onto an existing preset record and validates the resulting preset. */
export function validatePresetUpdateInput(
  existing: PresetRecord,
  rawBody: unknown,
  options: { userTier?: UserTier; instanceUri: string }
): PresetValidationResult {
  if (!isPlainRecord(rawBody)) {
    return { ok: false, status: 400, detail: 'Expected a JSON object request body.' };
  }
  const secretPath = findForbiddenSecretPath(rawBody, 'preset');
  if (secretPath) {
    return {
      ok: false,
      status: 400,
      code: 'preset_secret_forbidden',
      detail: `Presets must be secret-free templates; inline secret field "${secretPath}" is forbidden.`,
    };
  }
  const unknownKeyError = rejectUnknownCreateKeys(rawBody);
  if (unknownKeyError) return unknownKeyError;

  const has = (key: string) => Object.hasOwn(rawBody, key);
  const nextKind = has('kind') ? (rawBody.kind as PresetKind) : existing.kind;
  const keepExistingTarget = nextKind === 'convert' || !has('kind');
  const mergedCandidate: Record<string, unknown> = {
    name: has('name') ? rawBody.name : existing.name,
    description: mergePatchField(has('description'), rawBody.description, existing.description),
    kind: nextKind,
    sourceFormat: mergePatchField(has('sourceFormat'), rawBody.sourceFormat, existing.sourceFormat),
    targetFormat: mergePatchField(
      has('targetFormat'),
      rawBody.targetFormat,
      keepExistingTarget ? existing.targetFormat : undefined
    ),
    options: mergePatchField(has('options'), rawBody.options, existing.options),
    tasks: mergePatchField(
      has('tasks'),
      rawBody.tasks,
      nextKind === 'tasks' ? existing.tasks : undefined
    ),
  };

  return validatePresetCreateInput(mergedCandidate, options);
}
