import type { UserTier } from '../auth/types';
import { ConversionOptionsSchema, validateOrProblem } from '../api/contracts';
import { MAX_WEBHOOK_SECRET_LENGTH, MAX_WEBHOOK_URL_LENGTH } from '../api/field-limits';
import { canonicalGraphOperation, FIXED_OUTPUT_FORMATS, type GraphOperation } from '../jobs/graph-operations';
import type { NamedTask, NamedTaskMap } from '../jobs/named-tasks';
import { findForbiddenSecretPath, presetStore, PRESET_ID_PATTERN, terminalNamedTaskNames, type PresetRecord } from '../presets';
import { getFormatByExtension } from '../registry';
import { assertPublicOutboundUrl, OutboundRequestBlockedError } from '../security/safe-fetch';
import { UNAVAILABLE_STORAGE_PROVIDERS } from '../storage/adapters';
import { credentialsVault, CredentialsVaultPersistenceError } from '../storage/credentials-vault';
import { remotePathProblem } from '../storage/customer-storage-paths';
import type { ConversionOptions } from '../types';
import { isPlainRecord } from '../type-guards';
import {
  DEFAULT_POLL_INTERVAL_SECONDS,
  LISTABLE_STORAGE_PROVIDERS,
  MAX_INCLUDE_EXTENSIONS,
  MAX_POLL_INTERVAL_SECONDS,
  MAX_WATCH_NAME_LENGTH,
  MAX_WATCH_PREFIX_LENGTH,
  MIN_POLL_INTERVAL_SECONDS,
  type ListableStorageProvider,
  type PublicWatchedSourceRecord,
  type WatchedSourceAction,
  type WatchedSourceCreateInput,
  type WatchedSourceDestinationConfig,
  type WatchedSourceRecord,
  type WatchedSourceSourceConfig,
} from './types';

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const EXTENSION_TOKEN_PATTERN = /^[a-z0-9]+(?:\.[a-z0-9]+)?$/;
const MAX_EXTENSION_TOKEN_LENGTH = 16;
const CREDENTIAL_ID_PATTERN = /^cred_[a-f0-9]{32}$/;
const CREATE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'name',
  'enabled',
  'seedExisting',
  'source',
  'action',
  'destination',
  'pollIntervalSeconds',
  'webhookUrl',
  'webhookSecret',
]);

const SLASH_TO_GRAPH_OP: Readonly<Record<string, GraphOperation>> = {
  'archive/create': 'archive.create',
  'archive/extract': 'archive.extract',
  'metadata/write': 'metadata.write',
  'capture/website': 'capture.website',
};

const PDF_PRESERVING_OPS: ReadonlySet<string> = new Set<GraphOperation>([
  'watermark',
  'pdf.watermark',
  'pdf.protect',
  'pdf.unlock',
  'pdf.extract-pages',
  'pdf.delete-pages',
  'pdf.reorder-pages',
  'pdf.rotate-pages',
  'pdf.sign',
  'pdf.redact',
]);

const EXPLICIT_TARGET_OPS: ReadonlySet<string> = new Set<GraphOperation>([
  'convert',
  'merge',
  'archive.create',
  'capture.website',
]);

/** Strips internal encrypted `webhookSecret` and exposes `hasWebhookSecret` on API payloads. */
export function serializeWatchedSource(record: WatchedSourceRecord): PublicWatchedSourceRecord {
  const { webhookSecret, ...rest } = record;
  return {
    ...rest,
    hasWebhookSecret: Boolean(webhookSecret),
  };
}

export type WatchedSourceValidationResult =
  | { ok: true; data: WatchedSourceCreateInput }
  | { ok: false; status: number; title?: string; detail: string; code?: string };

export type WatchedSourceValidationFailure = Extract<WatchedSourceValidationResult, { ok: false }>;

function normalizeKeyPrefix(prefix: string): string {
  return prefix.replace(/^\/+/, '');
}

function normalizeDirPath(prefix: string): string {
  return prefix.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
}

function prefixContains(provider: ListableStorageProvider, parentPrefix: string, candidatePrefix: string): boolean {
  if (provider === 'sftp' || provider === 'webdav') {
    const parent = normalizeDirPath(parentPrefix);
    const candidate = normalizeDirPath(candidatePrefix);
    if (parent === '') return true;
    return candidate === parent || candidate.startsWith(`${parent}/`);
  }
  const parent = normalizeKeyPrefix(parentPrefix);
  const candidate = normalizeKeyPrefix(candidatePrefix);
  if (parent === '') return true;
  return candidate === parent || candidate.startsWith(parent);
}

function normalizedComparable(provider: ListableStorageProvider, prefix: string): string {
  return provider === 'sftp' || provider === 'webdav' ? normalizeDirPath(prefix) : normalizeKeyPrefix(prefix);
}

function expandTargetExtensions(targetFormat: string): string[] {
  const raw = targetFormat.trim().toLowerCase().replace(/^\./, '');
  const tokens = new Set<string>();
  const addWithTrailing = (candidate: string) => {
    const clean = candidate.trim().toLowerCase().replace(/^\./, '');
    if (!clean) return;
    tokens.add(clean);
    const dotIdx = clean.lastIndexOf('.');
    if (dotIdx !== -1 && dotIdx + 1 < clean.length) {
      tokens.add(clean.slice(dotIdx + 1));
    }
  };
  addWithTrailing(raw);
  const def = getFormatByExtension(raw);
  if (def) {
    addWithTrailing(def.id);
    addWithTrailing(def.extension);
  }
  return [...tokens];
}

/** Checks whether a watched source can feed its own converted output back into its input listing. */
export function hasWatchLoopRisk(params: {
  provider: ListableStorageProvider;
  sourceCredentialId: string;
  sourcePrefix: string;
  excludePrefix?: string;
  includeExtensions?: readonly string[];
  destinationCredentialId: string;
  destinationPrefix: string;
  targetFormat?: string;
}): boolean {
  if (params.destinationCredentialId !== params.sourceCredentialId) return false;
  if (!prefixContains(params.provider, params.sourcePrefix, params.destinationPrefix)) return false;

  if (
    params.excludePrefix &&
    prefixContains(params.provider, params.excludePrefix, params.destinationPrefix) &&
    normalizedComparable(params.provider, params.excludePrefix) !== normalizedComparable(params.provider, params.sourcePrefix)
  ) {
    return false;
  }

  if (params.targetFormat && params.includeExtensions && params.includeExtensions.length > 0) {
    const outputSuffixes = expandTargetExtensions(params.targetFormat);
    const overlapsIncludeFilter = outputSuffixes.some((ext) => params.includeExtensions!.includes(ext));
    if (!overlapsIncludeFilter) {
      return false;
    }
  }

  return true;
}

function canonicalTaskOp(rawOp: string): string {
  const mapped = SLASH_TO_GRAPH_OP[rawOp] ?? rawOp;
  return canonicalGraphOperation(mapped) ?? rawOp;
}

function inferTaskOutputFormat(
  taskName: string,
  tasks: NamedTaskMap,
  presetSourceFormat: string | undefined,
  visited: Set<string>
): string | undefined {
  if (visited.has(taskName)) return undefined;
  visited.add(taskName);
  const task: NamedTask | undefined = tasks[taskName];
  if (!task) return undefined;

  const op = canonicalTaskOp(task.operation);
  const fixed = (FIXED_OUTPUT_FORMATS as Readonly<Record<string, string | undefined>>)[op];
  if (fixed) return fixed;
  if (PDF_PRESERVING_OPS.has(op)) return 'pdf';

  if (EXPLICIT_TARGET_OPS.has(op)) {
    const rawFmt = task.output_format?.trim().toLowerCase().replace(/^\./, '');
    return rawFmt ? (getFormatByExtension(rawFmt)?.id ?? rawFmt) : undefined;
  }

  if (op === 'thumbnail') {
    const thumbRaw = task.output_format ?? task.options?.thumbnail?.format;
    if (typeof thumbRaw !== 'string') return undefined;
    const clean = thumbRaw.trim().toLowerCase().replace(/^\./, '');
    return clean ? (getFormatByExtension(clean)?.id ?? clean) : undefined;
  }

  if (op === 'optimize' || op === 'metadata.write') {
    const inp = Array.isArray(task.input) ? task.input[0] : task.input;
    if (typeof inp === 'string' && Object.hasOwn(tasks, inp) && tasks[inp]?.operation !== 'import/upload') {
      return inferTaskOutputFormat(inp, tasks, presetSourceFormat, visited);
    }
    if (presetSourceFormat) {
      const cleanSrc = presetSourceFormat.trim().toLowerCase().replace(/^\./, '');
      return getFormatByExtension(cleanSrc)?.id ?? cleanSrc;
    }
    return undefined;
  }

  return undefined;
}

/** Extracts single known final target format from a preset DAG terminal node, or undefined when unknown/multi-terminal. */
export function resolvePresetEffectiveTargetFormat(preset: PresetRecord): string | undefined {
  if (preset.kind === 'convert') {
    if (!preset.targetFormat) return undefined;
    const clean = preset.targetFormat.trim().toLowerCase().replace(/^\./, '');
    return getFormatByExtension(clean)?.id ?? clean;
  }
  if (!preset.tasks || Object.keys(preset.tasks).length === 0) {
    return preset.targetFormat ? (getFormatByExtension(preset.targetFormat.toLowerCase())?.id ?? preset.targetFormat) : undefined;
  }
  const terminals = terminalNamedTaskNames(preset.tasks);
  if (terminals.length !== 1) return undefined;
  return inferTaskOutputFormat(terminals[0]!, preset.tasks, preset.sourceFormat, new Set<string>());
}

/** Returns null when a preset can execute under a watched source, or a clear refusal message otherwise. */
export function watchPresetCompatibilityError(preset: PresetRecord): string | null {
  if (preset.kind === 'convert') {
    return preset.targetFormat ? null : `Preset "${preset.id}" has no targetFormat.`;
  }
  if (!preset.tasks || Object.keys(preset.tasks).length === 0) {
    return `Preset "${preset.id}" has no saved tasks.`;
  }
  for (const [taskName, task] of Object.entries(preset.tasks)) {
    const op = task.operation;
    if (op.startsWith('export/') || op.startsWith('export.')) {
      return `Preset "${preset.id}" contains export task "${taskName}" ("${op}"); watched sources manage export through destination.`;
    }
    if (op === 'capture/website' || op === 'capture.website') {
      return `Preset "${preset.id}" contains "${op}", which cannot run from a watched source.`;
    }
    if ((op.startsWith('import/') || op.startsWith('import.')) && op !== 'import/upload' && op !== 'import.upload') {
      return `Preset "${preset.id}" contains non-upload import "${op}" in task "${taskName}".`;
    }
  }
  return null;
}

/** Ensures a preset has no capture, external import, or export step overriding watched-source execution. */
export function isPresetCompatibleWithWatch(preset: PresetRecord): boolean {
  return watchPresetCompatibilityError(preset) === null;
}

function validatePrefixValue(
  raw: unknown,
  fieldName: string,
  allowEmpty = true
): { ok: true; value: string } | WatchedSourceValidationFailure {
  if (typeof raw !== 'string') {
    return { ok: false, status: 400, detail: `Invalid "${fieldName}": expected a string.` };
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_WATCH_PREFIX_LENGTH) {
    return { ok: false, status: 400, detail: `Invalid "${fieldName}": must be at most ${MAX_WATCH_PREFIX_LENGTH} characters.` };
  }
  const problem = remotePathProblem(trimmed, { allowEmpty });
  if (problem) {
    return { ok: false, status: 400, detail: `Invalid "${fieldName}" ${problem}.` };
  }
  return { ok: true, value: trimmed };
}

function validateIncludeExtensions(raw: unknown): { ok: true; value: string[] | undefined } | WatchedSourceValidationFailure {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) {
    return { ok: false, status: 400, detail: 'Invalid "source.includeExtensions": expected an array of extensions.' };
  }
  if (raw.length > MAX_INCLUDE_EXTENSIONS) {
    return { ok: false, status: 400, detail: `Invalid "source.includeExtensions": at most ${MAX_INCLUDE_EXTENSIONS} entries allowed.` };
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || item.length > MAX_EXTENSION_TOKEN_LENGTH || !EXTENSION_TOKEN_PATTERN.test(item)) {
      return {
        ok: false,
        status: 400,
        detail: 'Invalid "source.includeExtensions": each item must be a lowercase alphanumeric extension (or compound suffix like "tar.gz") without a leading dot.',
      };
    }
    if (!seen.has(item)) {
      seen.add(item);
      deduped.push(item);
    }
  }
  return { ok: true, value: deduped.length > 0 ? deduped : undefined };
}

async function resolveValidatedCredential(
  credentialId: unknown,
  userId: string,
  role: 'source' | 'destination'
): Promise<{ ok: true; id: string; type: ListableStorageProvider } | WatchedSourceValidationFailure> {
  if (typeof credentialId !== 'string' || !CREDENTIAL_ID_PATTERN.test(credentialId)) {
    return {
      ok: false,
      status: 400,
      code: 'storage_credential_not_found',
      detail: `Invalid "${role}.credentialId": expected a saved credential reference ("cred_...").`,
    };
  }
  let cred;
  try {
    cred = await credentialsVault.get(credentialId, userId);
  } catch (err) {
    if (err instanceof CredentialsVaultPersistenceError) {
      return { ok: false, status: 503, title: 'Service Unavailable', detail: err.message };
    }
    throw err;
  }
  if (!cred) {
    return {
      ok: false,
      status: 400,
      code: 'storage_credential_not_found',
      detail: `Credential "${credentialId}" for "${role}" was not found or has expired.`,
    };
  }
  if (UNAVAILABLE_STORAGE_PROVIDERS.has(cred.type)) {
    return {
      ok: false,
      status: 400,
      code: 'byos_provider_unavailable',
      detail: `Storage provider "${cred.type}" is currently unavailable.`,
    };
  }
  if (!LISTABLE_STORAGE_PROVIDERS.has(cred.type)) {
    return {
      ok: false,
      status: 400,
      code: 'unsupported_storage_provider',
      detail: `Storage provider "${cred.type}" cannot be used as a watched source ${role}.`,
    };
  }
  return { ok: true, id: credentialId, type: cred.type as ListableStorageProvider };
}

async function validateSourceConfig(
  rawSource: unknown,
  userId: string
): Promise<{ ok: true; value: WatchedSourceSourceConfig; provider: ListableStorageProvider } | WatchedSourceValidationFailure> {
  if (!isPlainRecord(rawSource)) {
    return { ok: false, status: 400, detail: 'Missing or invalid "source" object.' };
  }
  const cred = await resolveValidatedCredential(rawSource.credentialId, userId, 'source');
  if (!cred.ok) return cred;

  const prefixRes = validatePrefixValue(rawSource.prefix ?? '', 'source.prefix', cred.type !== 'sftp');
  if (!prefixRes.ok) {
    if (cred.type === 'sftp' && typeof rawSource.prefix === 'string' && rawSource.prefix.trim() === '') {
      return {
        ok: false,
        status: 400,
        detail: 'Invalid "source.prefix": SFTP watched sources require a non-empty directory path (for example "incoming").',
      };
    }
    return prefixRes;
  }

  let excludePrefix: string | undefined;
  if (rawSource.excludePrefix !== undefined && rawSource.excludePrefix !== null) {
    const excludeRes = validatePrefixValue(rawSource.excludePrefix, 'source.excludePrefix');
    if (!excludeRes.ok) return excludeRes;
    if (excludeRes.value.length > 0) excludePrefix = excludeRes.value;
  }

  const extRes = validateIncludeExtensions(rawSource.includeExtensions);
  if (!extRes.ok) return extRes;

  return {
    ok: true,
    provider: cred.type,
    value: {
      credentialId: cred.id,
      prefix: prefixRes.value,
      ...(extRes.value ? { includeExtensions: extRes.value } : {}),
      ...(excludePrefix !== undefined ? { excludePrefix } : {}),
    },
  };
}

async function validateDestinationConfig(
  rawDest: unknown,
  userId: string
): Promise<{ ok: true; value: WatchedSourceDestinationConfig; provider: ListableStorageProvider } | WatchedSourceValidationFailure> {
  if (!isPlainRecord(rawDest)) {
    return { ok: false, status: 400, detail: 'Missing or invalid "destination" object.' };
  }
  const cred = await resolveValidatedCredential(rawDest.credentialId, userId, 'destination');
  if (!cred.ok) return cred;

  const prefixRes = validatePrefixValue(rawDest.prefix ?? '', 'destination.prefix');
  if (!prefixRes.ok) return prefixRes;

  return {
    ok: true,
    provider: cred.type,
    value: {
      credentialId: cred.id,
      prefix: prefixRes.value,
    },
  };
}

async function validateActionConfig(
  rawAction: unknown,
  userId: string,
  instanceUri: string
): Promise<{ ok: true; value: WatchedSourceAction; targetFormat?: string } | WatchedSourceValidationFailure> {
  if (!isPlainRecord(rawAction)) {
    return { ok: false, status: 400, detail: 'Missing or invalid "action" object.' };
  }
  const secretPath = findForbiddenSecretPath(rawAction, 'action');
  if (secretPath) {
    return {
      ok: false,
      status: 400,
      code: 'watched_source_secret_forbidden',
      detail: `Watched source actions cannot embed secrets ("${secretPath}"); store credentials in the vault or reference a presetId.`,
    };
  }

  const hasPreset = rawAction.presetId !== undefined;
  const hasTarget = rawAction.targetFormat !== undefined;
  if (hasPreset && (hasTarget || rawAction.options !== undefined)) {
    return {
      ok: false,
      status: 400,
      detail: 'Specify either "action.presetId" OR "action.targetFormat", not both.',
    };
  }
  if (!hasPreset && !hasTarget) {
    return {
      ok: false,
      status: 400,
      detail: 'Watched source "action" must specify "presetId" or "targetFormat".',
    };
  }

  if (hasPreset) {
    if (typeof rawAction.presetId !== 'string' || !PRESET_ID_PATTERN.test(rawAction.presetId)) {
      return { ok: false, status: 400, code: 'preset_not_found', detail: 'Invalid "action.presetId".' };
    }
    const preset = await presetStore.get(rawAction.presetId, userId);
    if (!preset) {
      return { ok: false, status: 400, code: 'preset_not_found', detail: `Preset "${rawAction.presetId}" not found.` };
    }
    const compatError = watchPresetCompatibilityError(preset);
    if (compatError) {
      return {
        ok: false,
        status: 400,
        detail: compatError,
      };
    }
    return {
      ok: true,
      value: { presetId: preset.id },
      targetFormat: resolvePresetEffectiveTargetFormat(preset),
    };
  }

  if (typeof rawAction.targetFormat !== 'string' || !rawAction.targetFormat.trim()) {
    return { ok: false, status: 400, detail: 'Invalid "action.targetFormat": expected a non-empty format identifier.' };
  }
  const cleanedTarget = rawAction.targetFormat.trim().toLowerCase().replace(/^\./, '');
  const targetDef = getFormatByExtension(cleanedTarget);
  if (!targetDef) {
    return { ok: false, status: 400, detail: `Unsupported action.targetFormat "${rawAction.targetFormat}".` };
  }

  let validatedOptions: ConversionOptions | undefined;
  if (rawAction.options !== undefined && rawAction.options !== null) {
    if (!isPlainRecord(rawAction.options)) {
      return { ok: false, status: 400, detail: 'Invalid "action.options": expected a JSON object.' };
    }
    const schemaCheck = validateOrProblem(ConversionOptionsSchema, rawAction.options, instanceUri);
    if (!schemaCheck.ok) {
      return { ok: false, status: 400, detail: 'Invalid "action.options" conversion options.' };
    }
    if (Object.keys(rawAction.options).length > 0) {
      validatedOptions = rawAction.options as ConversionOptions;
    }
  }

  return {
    ok: true,
    value: {
      targetFormat: targetDef.id,
      ...(validatedOptions ? { options: validatedOptions } : {}),
    },
    targetFormat: targetDef.id,
  };
}

async function validateOptionalWebhookSettings(
  rawUrl: unknown,
  rawSecret: unknown,
  existingEncryptedSecret?: string
): Promise<
  | { ok: true; webhookUrl?: string; webhookSecret?: string; webhookSecretEncrypted?: string }
  | WatchedSourceValidationFailure
> {
  let plainSecret: string | undefined;
  if (rawSecret !== undefined) {
    if (typeof rawSecret !== 'string' || !rawSecret.trim()) {
      return { ok: false, status: 400, detail: 'Invalid "webhookSecret": expected a non-empty string.' };
    }
    plainSecret = rawSecret.trim();
    if (plainSecret.length > MAX_WEBHOOK_SECRET_LENGTH) {
      return {
        ok: false,
        status: 400,
        detail: `Invalid "webhookSecret": must be at most ${MAX_WEBHOOK_SECRET_LENGTH} characters long.`,
      };
    }
  }

  if (rawUrl === undefined) {
    if (plainSecret !== undefined) {
      return { ok: false, status: 400, detail: 'Cannot configure "webhookSecret" without "webhookUrl".' };
    }
    return { ok: true };
  }

  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, status: 400, detail: 'Invalid "webhookUrl": expected a public HTTP(S) URL string.' };
  }
  const trimmedUrl = rawUrl.trim();
  if (trimmedUrl.length > MAX_WEBHOOK_URL_LENGTH) {
    return { ok: false, status: 400, detail: `Invalid "webhookUrl": at most ${MAX_WEBHOOK_URL_LENGTH} characters allowed.` };
  }

  try {
    await assertPublicOutboundUrl(trimmedUrl);
  } catch (err) {
    const detail = err instanceof OutboundRequestBlockedError ? err.message : 'Invalid or restricted "webhookUrl".';
    return { ok: false, status: 400, code: 'watched_source_webhook_blocked', detail };
  }

  const effectiveEncrypted = plainSecret ? undefined : existingEncryptedSecret;
  if (!plainSecret && !effectiveEncrypted) {
    return { ok: false, status: 400, detail: 'webhookSecret is required when webhookUrl is provided.' };
  }

  return {
    ok: true,
    webhookUrl: trimmedUrl,
    ...(plainSecret ? { webhookSecret: plainSecret } : { webhookSecretEncrypted: effectiveEncrypted }),
  };
}

function validateScalarFields(record: Record<string, unknown>):
  | { ok: true; name: string; enabled: boolean; seedExisting: boolean; pollIntervalSeconds: number }
  | WatchedSourceValidationFailure {
  if (typeof record.name !== 'string') {
    return { ok: false, status: 400, detail: 'Missing or invalid "name": expected a non-empty string.' };
  }
  const name = record.name.trim();
  if (name.length === 0 || name.length > MAX_WATCH_NAME_LENGTH || CONTROL_CHAR_PATTERN.test(name)) {
    return { ok: false, status: 400, detail: `Invalid "name": must be 1 to ${MAX_WATCH_NAME_LENGTH} printable characters.` };
  }
  const enabled = record.enabled === undefined ? true : record.enabled;
  if (typeof enabled !== 'boolean') {
    return { ok: false, status: 400, detail: 'Invalid "enabled": expected a boolean.' };
  }
  const seedExisting = record.seedExisting === undefined ? true : record.seedExisting;
  if (typeof seedExisting !== 'boolean') {
    return { ok: false, status: 400, detail: 'Invalid "seedExisting": expected a boolean.' };
  }
  const interval = record.pollIntervalSeconds === undefined ? DEFAULT_POLL_INTERVAL_SECONDS : record.pollIntervalSeconds;
  if (
    typeof interval !== 'number' ||
    !Number.isInteger(interval) ||
    interval < MIN_POLL_INTERVAL_SECONDS ||
    interval > MAX_POLL_INTERVAL_SECONDS
  ) {
    return {
      ok: false,
      status: 400,
      detail: `Invalid "pollIntervalSeconds": must be an integer between ${MIN_POLL_INTERVAL_SECONDS} and ${MAX_POLL_INTERVAL_SECONDS}.`,
    };
  }
  return { ok: true, name, enabled, seedExisting, pollIntervalSeconds: interval };
}

/** Validates a watched-source payload including vault ownership, action schema, loop guard, and outbound SSRF guard. */
export async function validateWatchedSourceInput(
  rawBody: unknown,
  options: { userId: string; userTier?: UserTier; instanceUri: string; existingEncryptedWebhookSecret?: string }
): Promise<WatchedSourceValidationResult> {
  if (!isPlainRecord(rawBody)) {
    return { ok: false, status: 400, detail: 'Expected a JSON object request body.' };
  }
  for (const key of Object.keys(rawBody)) {
    if (!CREATE_ALLOWED_KEYS.has(key)) {
      return { ok: false, status: 400, detail: `Unknown watched source field "${key.slice(0, 64)}".` };
    }
  }
  const scalar = validateScalarFields(rawBody);
  if (!scalar.ok) return scalar;

  const webhookRes = await validateOptionalWebhookSettings(
    rawBody.webhookUrl,
    rawBody.webhookSecret,
    options.existingEncryptedWebhookSecret
  );
  if (!webhookRes.ok) return webhookRes;

  const sourceRes = await validateSourceConfig(rawBody.source, options.userId);
  if (!sourceRes.ok) return sourceRes;

  const destRes = await validateDestinationConfig(rawBody.destination, options.userId);
  if (!destRes.ok) return destRes;

  const actionRes = await validateActionConfig(rawBody.action, options.userId, options.instanceUri);
  if (!actionRes.ok) return actionRes;

  if (
    hasWatchLoopRisk({
      provider: sourceRes.provider,
      sourceCredentialId: sourceRes.value.credentialId,
      sourcePrefix: sourceRes.value.prefix,
      excludePrefix: sourceRes.value.excludePrefix,
      includeExtensions: sourceRes.value.includeExtensions,
      destinationCredentialId: destRes.value.credentialId,
      destinationPrefix: destRes.value.prefix,
      targetFormat: actionRes.targetFormat,
    })
  ) {
    return {
      ok: false,
      status: 400,
      code: 'watched_source_loop_detected',
      detail:
        'Destination prefix sits inside or equals the watched source prefix on the same credential, which risks an infinite conversion loop. Use another destination credential or prefix, set "source.excludePrefix", or filter "source.includeExtensions" to exclude the target format.',
    };
  }

  return {
    ok: true,
    data: {
      name: scalar.name,
      enabled: scalar.enabled,
      seedExisting: scalar.seedExisting,
      source: sourceRes.value,
      action: actionRes.value,
      destination: destRes.value,
      pollIntervalSeconds: scalar.pollIntervalSeconds,
      ...(webhookRes.webhookUrl ? { webhookUrl: webhookRes.webhookUrl } : {}),
      ...(webhookRes.webhookSecret ? { webhookSecret: webhookRes.webhookSecret } : {}),
      ...(webhookRes.webhookSecretEncrypted ? { webhookSecretEncrypted: webhookRes.webhookSecretEncrypted } : {}),
    },
  };
}

/** Merges a partial PATCH update onto an existing watched-source record and validates the result. */
export async function validateWatchedSourceUpdateInput(
  existing: WatchedSourceRecord,
  rawBody: unknown,
  options: { userId: string; userTier?: UserTier; instanceUri: string }
): Promise<WatchedSourceValidationResult> {
  if (!isPlainRecord(rawBody)) {
    return { ok: false, status: 400, detail: 'Expected a JSON object request body.' };
  }
  for (const key of Object.keys(rawBody)) {
    if (!CREATE_ALLOWED_KEYS.has(key)) {
      return { ok: false, status: 400, detail: `Unknown watched source field "${key.slice(0, 64)}".` };
    }
  }
  const has = (key: string) => Object.hasOwn(rawBody, key);
  const merged: Record<string, unknown> = {
    name: has('name') ? rawBody.name : existing.name,
    enabled: has('enabled') ? rawBody.enabled : existing.enabled,
    seedExisting: has('seedExisting') ? rawBody.seedExisting : existing.seedExisting,
    source: has('source') ? rawBody.source : existing.source,
    action: has('action') ? rawBody.action : existing.action,
    destination: has('destination') ? rawBody.destination : existing.destination,
    pollIntervalSeconds: has('pollIntervalSeconds') ? rawBody.pollIntervalSeconds : existing.pollIntervalSeconds,
  };
  let existingEncryptedWebhookSecret: string | undefined = existing.webhookSecret;
  if (has('webhookUrl')) {
    if (rawBody.webhookUrl === null) {
      existingEncryptedWebhookSecret = undefined;
    } else {
      merged.webhookUrl = rawBody.webhookUrl;
    }
  } else if (existing.webhookUrl !== undefined) {
    merged.webhookUrl = existing.webhookUrl;
  }
  if (has('webhookSecret')) {
    if (rawBody.webhookSecret === null) {
      existingEncryptedWebhookSecret = undefined;
    } else {
      merged.webhookSecret = rawBody.webhookSecret;
    }
  }
  return validateWatchedSourceInput(merged, { ...options, existingEncryptedWebhookSecret });
}
