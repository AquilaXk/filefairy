import fs from 'node:fs';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import type { User } from '@/lib/auth/types';
import { isBillingConfigured } from '@/lib/billing/config';
import { baseCredits } from '@/lib/billing/credits';
import { mayUseStorageKeyAsJobInput, STORAGE_OBJECT_NOT_FOUND } from '@/lib/api-keys/owner-access';
import { collectCustomFontStorageKeys, CustomFontError } from '@/lib/conversions/custom-fonts';
import { graphInputKeys } from '@/lib/queue/graph/input-cleanup';
import { sanitizeNodeOutputFilename } from '@/lib/queue/graph/node-jobs';
import { resolveJobPreset, type JobPresetExportSpec, type JobPresetInputSpec } from '@/lib/presets';
import { storageProvider as s3Storage } from '@/lib/storage';
import { CredentialsVaultPersistenceError } from '@/lib/storage/credentials-vault';
import { OBJECT_HEADER_BYTES, readObjectRange } from '@/lib/storage/object-header';
import { isInlineInputKey } from '@/lib/storage/key-namespace';
import { tusEngine } from '@/lib/storage/tus-engine';
import { getFormatByExtension, unsupportedPairGuidance } from '@/lib/registry';
import { canConvertPair, resolveTaskDrivenTargetDef } from '@/lib/conversions/route-formats';
import { detectUploadedSourceFormat } from '@/lib/uploaded-source-format';
import { ALTO_SNIFF_BYTES, promoteAltoXmlSource } from '@/lib/conversions/ocr-alto-sniff';
import { assertNotSpoofedFile, assertNotSpoofedFilePath, assertNotSpoofedObject, spoofCheckRefusal } from '@/lib/security/file-guard';
import { checkSubmittedEngineChoices } from '@/lib/api/engine-choice-check';
import { assertGraphCaptureAllowed } from '@/lib/capture/capture-enabled';
import { typedFailureProblem } from '@/lib/api/typed-failure-response';
import {
  validateJobGraph,
  linearTasksToJobGraph,
  linearGraphOutputFormat,
  normalizeGraphNodes,
  JobGraphValidationError,
} from '@/lib/jobs';
import { graphReservationUnits } from '@/lib/jobs/graph-operations';
import { hasRemoteImport, remoteImportPath, storageImportFileName } from '@/lib/jobs/storage-node-validation';
import { missingStorageCredentials } from '@/lib/jobs/storage-credential-check';
import { duplicateKeys } from '@/lib/jobs/duplicate-keys';
import { isNamedTaskMap, namedTaskNameErrors, namedTasksToJobGraph, type NamedTask, type NamedTaskMap } from '@/lib/jobs/named-tasks';
import { checkSubmissionLimits } from '@/lib/jobs/submission-limits';
import { PROBLEM_TYPE_BASE } from '@/lib/refusal-codes';
import { validatePageRangeSyntax } from '@/lib/conversions/page-range';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { boundedJsonFieldProblem, parseBoundedJsonField, readBoundedJson } from '@/lib/api/json-body-bounds';
import { INLINE_JOB_PAYLOAD_MAX_BYTES, INLINE_JSON_BODY_MAX_BYTES, fileTooLargeMessage, maxFileBytes, planOfCaller, type PlanCaller } from '@/lib/plan-limits';
import { describeStorageError } from '@/lib/api/storage-error-response';
import {
  validateOrProblem,
  JobCreateRequestSchema,
  ConversionOptionsSchema,
  PipelineTaskSchema,
  NamedTaskMapSchema,
  JobGraphSchema,
} from '@/lib/api/contracts';
import { readMultipartForm } from '@/lib/api/multipart-body';
import { typedFailureOf, type ConversionOptions, type FormatDefinition, type JobGraph, type PipelineTask } from '@/lib/types';
import { invalidGraphProblem, namedTaskProblem } from './jobs-response';
import { createLogger } from '../../logger';

const log = createLogger('api/v1/jobs-validation');

/** The problem of a graph whose nodes only import and export files (`graph-without-conversion`). */
const GRAPH_WITHOUT_CONVERSION_PROBLEM_TYPE = `${PROBLEM_TYPE_BASE}graph-without-conversion`;
const GRAPH_WITHOUT_CONVERSION_DETAIL = 'The graph has no conversion: a job needs at least one node that converts, between its imports and its exports.';

const PDF_GRAPH_NODE_OPS = new Set([
  'ocr',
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

export type ObjectStatResult = Awaited<ReturnType<typeof s3Storage.stat>>;
export type StatFn = (key: string) => ObjectStatResult | Promise<ObjectStatResult>;

export interface ParsedJobPayload {
  originalFilename: string;
  targetFormat: string;
  sourceFormatParam: string | undefined;
  options: ConversionOptions;
  tasks: PipelineTask[] | undefined;
  namedTasks: NamedTaskMap | undefined;
  duplicateTaskNames: string[];
  graph: JobGraph | undefined;
  sourceUrl: string | undefined;
  storageKey: string | undefined;
  uploadId: string | undefined;
  inputBufferBase64: string | undefined;
  fileSize: number;
  webhookUrl: string | undefined;
  webhookSecret: string | undefined;
  tag: string | undefined;
  presetId: string | undefined;
  exportSpec: JobPresetExportSpec | undefined;
  uploadedBuffer: Buffer | null;
  fileMeta: { name: string; type: string; size: number } | null;
}

export interface PreparedGraphResolution {
  graph: JobGraph | undefined;
  submittedGraph: JobGraph | undefined;
  targetFormat: string;
  storageKey: string | undefined;
  originalFilename: string;
  reservedUnits: number;
  hasImportUrl: boolean;
}

export interface VerifiedJobFormats {
  sourceDef: FormatDefinition;
  targetDef: FormatDefinition;
  originalFilename: string;
  fileSize: number;
  statKey: StatFn;
}

const MAX_JOB_TAG_LENGTH = 128;

export function parseOptionalJobTag(raw: unknown): { ok: true; tag: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, tag: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Parameter "tag" must be a string.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, tag: undefined };
  if (trimmed.length > MAX_JOB_TAG_LENGTH || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return {
      ok: false,
      error: `Parameter "tag" must be at most ${MAX_JOB_TAG_LENGTH} characters and contain no control characters.`,
    };
  }
  return { ok: true, tag: trimmed };
}

function extractValidatedJobTag(raw: unknown, instanceUri: string): { tag: string | undefined } | { response: NextResponse } {
  const parsed = parseOptionalJobTag(raw);
  if (!parsed.ok) {
    return { response: createProblemDetailsResponse(400, parsed.error, instanceUri) };
  }
  return { tag: parsed.tag };
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asOptionalTrimmedString(value: unknown): string | undefined {
  const trimmed = asTrimmedString(value);
  return trimmed || undefined;
}

export function createStatMemo(stat: StatFn = (key) => s3Storage.stat(key)): StatFn {
  const cache = new Map<string, Promise<ObjectStatResult>>();
  return (key: string) => {
    let pending = cache.get(key);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => stat(key))
        .catch((err: unknown) => {
          cache.delete(key);
          throw err;
        });
      cache.set(key, pending);
    }
    return pending;
  };
}

export function sanitizeInboundFilename(raw: unknown, fallback = ''): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed ? sanitizeNodeOutputFilename(trimmed, fallback || 'upload') : fallback;
}

/** The refusal of a job whose stored files the caller may not use, or that a graph reads over the limit of the caller's plan; undefined when every stored file passes. */
async function storedInputRefusal(
  storageKey: string | undefined,
  graph: JobGraph | undefined,
  caller: PlanCaller & { id: string },
  statKey: StatFn = (key) => s3Storage.stat(key),
  customFontKeys: readonly string[] = []
): Promise<{ status: number; message: string; title: string } | undefined> {
  const graphKeys = graph ? graphInputKeys(normalizeGraphNodes(graph)) : [];
  const keys = Array.from(
    new Set([...(storageKey ? [storageKey] : []), ...graphKeys, ...customFontKeys])
  ).filter((key) => !isInlineInputKey(key));
  if (keys.length > 0) {
    const allowed = await Promise.all(keys.map((key) => mayUseStorageKeyAsJobInput(key, caller.id, statKey)));
    if (allowed.some((ok) => !ok)) {
      return { status: 404, message: STORAGE_OBJECT_NOT_FOUND, title: 'Not Found' };
    }
  }
  const uniqueGraphKeys = Array.from(new Set(graphKeys)).filter((key) => !isInlineInputKey(key));
  if (uniqueGraphKeys.length > 0) {
    const plan = planOfCaller(caller);
    const limit = maxFileBytes(plan);
    const infos = await Promise.all(uniqueGraphKeys.map(async (key) => statKey(key)));
    for (const info of infos) {
      if (info && info.size > limit) {
        return { status: 413, message: fileTooLargeMessage(plan, info.size, isBillingConfigured()), title: 'Payload Too Large' };
      }
    }
  }
  return undefined;
}

interface JobSourceLookupInput {
  explicitSource: string | undefined;
  originalFilename: string;
  targetFormat: string;
  skipAutoAlto: boolean;
  uploadedBuffer: Buffer | null | undefined;
  inputBufferBase64: string | undefined;
  storageKey: string | undefined;
}

async function resolveJobSourceDef(input: JobSourceLookupInput): Promise<FormatDefinition | undefined> {
  const sourceDef = detectUploadedSourceFormat(input.originalFilename, input.explicitSource);
  if (input.explicitSource || input.skipAutoAlto || sourceDef?.id !== 'xml') return sourceDef;
  let prefix: Uint8Array | undefined;
  if (input.storageKey && !isInlineInputKey(input.storageKey)) {
    prefix = (await readObjectRange(s3Storage, input.storageKey, 0, ALTO_SNIFF_BYTES).catch(() => undefined)) ?? undefined;
  } else if (input.uploadedBuffer) {
    prefix = input.uploadedBuffer.subarray(0, ALTO_SNIFF_BYTES);
  } else if (input.inputBufferBase64) {
    prefix = Buffer.from(input.inputBufferBase64.slice(0, 5600), 'base64');
  }
  return promoteAltoXmlSource(sourceDef, undefined, input.targetFormat, prefix);
}

interface StoredInputCheck {
  key: string;
  ext: string;
  filename: string;
  /** True for the request's own storage key, whose size fills in a missing file size. */
  primary: boolean;
}

/** Every distinct stored object a job reads as an upload (its own key and the `import.upload` nodes of its graph), each with the format its own name declares. */
export function collectStoredInputChecks(input: {
  storageKey: string | undefined;
  graph: JobGraph | undefined;
  sourceDef: { extension: string };
  originalFilename: string;
}): StoredInputCheck[] {
  const checks: StoredInputCheck[] = [];
  const seen = new Set<string>();
  const push = (key: string, ext: string, filename: string, primary: boolean) => {
    const dedupeKey = `${key}\0${ext}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    checks.push({ key, ext, filename, primary });
  };

  if (input.storageKey && !isInlineInputKey(input.storageKey)) {
    push(input.storageKey, input.sourceDef.extension, input.originalFilename, true);
  }
  if (input.graph) {
    for (const node of Object.values(normalizeGraphNodes(input.graph))) {
      if (node.op !== 'import.upload') continue;
      const nodeKey = typeof node.storageKey === 'string' ? node.storageKey.trim() : '';
      if (!nodeKey || isInlineInputKey(nodeKey)) continue;
      const nodeFilename = path.basename(nodeKey) || input.originalFilename;
      const nodeDef = detectUploadedSourceFormat(nodeFilename) ?? input.sourceDef;
      push(nodeKey, nodeDef.extension, nodeFilename, false);
    }
  }
  return checks;
}

type StoredInputVerdict = { size: number } | { refusal: { status: number; message: string; title: string } };

/** Checks that a stored upload exists, fits the plan, and starts with the bytes its extension declares. A spoofed file throws. */
async function verifyStoredInput(
  check: StoredInputCheck,
  plan: ReturnType<typeof planOfCaller>,
  statKey: StatFn = (key) => s3Storage.stat(key)
): Promise<StoredInputVerdict> {
  const refuse = (status: number, message: string, title: string): StoredInputVerdict => ({ refusal: { status, message, title } });
  const info = await statKey(check.key);
  if (!info) return refuse(404, STORAGE_OBJECT_NOT_FOUND, 'Not Found');
  if (info.size > maxFileBytes(plan)) return refuse(413, fileTooLargeMessage(plan, info.size, isBillingConfigured()), 'Payload Too Large');
  if (s3Storage.kind === 'remote') {
    const header =
      info.size === 0
        ? Buffer.alloc(0)
        : await readObjectRange(s3Storage, check.key, 0, Math.min(info.size, OBJECT_HEADER_BYTES));
    if (!header) return refuse(400, 'Stored object is unavailable.', 'Storage File Missing');
    await assertNotSpoofedObject(s3Storage, check.key, info.size, header, check.ext, check.filename);
    return { size: info.size };
  }
  const stored = await s3Storage.getObject(check.key);
  if (!stored) return refuse(404, STORAGE_OBJECT_NOT_FOUND, 'Not Found');
  if (stored.filePath) {
    let exists = true;
    try {
      await fs.promises.access(stored.filePath);
    } catch {
      exists = false;
    }
    if (!exists) {
      log.error(`Storage file missing on disk: "${stored.filePath}"`);
      return refuse(400, 'Stored object is unavailable.', 'Storage File Missing');
    }
    if (info.size === 0 || stored.size === 0) {
      return refuse(400, `Storage object for key "${check.key}" contains empty or unreadable file data.`, 'Empty Storage Object');
    }
    assertNotSpoofedFilePath(stored.filePath, check.ext, check.filename);
    return { size: info.size };
  }
  if (stored.size > 512 * 1024 * 1024) {
    return refuse(413, `Storage object size (${stored.size} bytes) exceeds in-memory buffer limit without a backing file path.`, 'Payload Too Large');
  }
  if (!stored.buffer || stored.buffer.length === 0) {
    return refuse(400, `Storage object for key "${check.key}" contains empty or unreadable file data.`, 'Empty Storage Object');
  }
  assertNotSpoofedFile(stored.buffer, check.ext, check.filename);
  return { size: info.size };
}

type UploadSessionVerdict =
  | { session: { key: string; filename: string; uploadLength: number } }
  | { refusal: { status: number; message: string; title: string } };

/** The completed upload session `uploadId` of `userId`, or why a job cannot read it. */
async function completedUploadSession(uploadId: string, userId: string): Promise<UploadSessionVerdict> {
  const session = await tusEngine.getSession(uploadId);
  if (!session) return { refusal: { status: 404, message: `Upload session "${uploadId}" not found or expired.`, title: 'Not Found' } };
  if (!session.completed) return { refusal: { status: 400, message: `Upload session "${uploadId}" is not completed yet.`, title: 'Bad Request' } };
  if (session.ownerUserId && session.ownerUserId !== userId) return { refusal: { status: 404, message: STORAGE_OBJECT_NOT_FOUND, title: 'Not Found' } };
  return { session };
}

async function storageCredentialsRefusal(
  graph: JobGraph | undefined,
  userId: string,
  where: { instanceUri: string; named: boolean }
): Promise<NextResponse | undefined> {
  if (!graph) return undefined;
  try {
    const problems = await missingStorageCredentials(normalizeGraphNodes(graph), userId);
    return problems.length > 0 ? invalidGraphProblem(where.instanceUri, where.named ? undefined : 'Graph validation failed', problems) : undefined;
  } catch (err) {
    if (!(err instanceof CredentialsVaultPersistenceError)) throw err;
    return createProblemDetailsResponse(503, err.message, where.instanceUri, 'Service Unavailable');
  }
}

type TasksField = { tasks: PipelineTask[] } | { namedTasks: NamedTaskMap; duplicates: string[] } | { response: NextResponse };
type OptionsField = { options: ConversionOptions } | { response: NextResponse };
type GraphField = { graph: JobGraph } | { response: NextResponse };

function parseMultipartOptions(raw: string, instanceUri: string): OptionsField {
  const parsed = parseBoundedJsonField(raw);
  if (!parsed.ok) {
    return {
      response:
        parsed.kind === 'invalid_json'
          ? createProblemDetailsResponse(400, 'Invalid JSON string provided in "options" parameter.', instanceUri)
          : boundedJsonFieldProblem('options', parsed.kind, instanceUri),
    };
  }
  const optValidation = validateOrProblem(ConversionOptionsSchema, parsed.value, instanceUri);
  if (!optValidation.ok) return { response: optValidation.response };
  return { options: (parsed.value && typeof parsed.value === 'object' ? parsed.value : {}) as ConversionOptions };
}

function parseMultipartGraph(raw: string, instanceUri: string): GraphField {
  const parsed = parseBoundedJsonField(raw);
  if (!parsed.ok) {
    return {
      response:
        parsed.kind === 'invalid_json'
          ? createProblemDetailsResponse(400, 'Invalid JSON string provided in "graph" parameter.', instanceUri)
          : boundedJsonFieldProblem('graph', parsed.kind, instanceUri),
    };
  }
  if (!parsed.value || typeof parsed.value !== 'object') {
    return { response: createProblemDetailsResponse(422, 'Request validation failed: graph must be an object', instanceUri) };
  }
  const graph = parsed.value as JobGraph;
  const graphValidation = validateOrProblem(JobGraphSchema, graph, instanceUri);
  return graphValidation.ok ? { graph } : { response: graphValidation.response };
}

function parseMultipartTasks(raw: string, instanceUri: string): TasksField {
  const field = parseBoundedJsonField(raw);
  if (!field.ok) {
    return {
      response:
        field.kind === 'invalid_json'
          ? createProblemDetailsResponse(400, 'Invalid JSON string provided in "tasks" parameter.', instanceUri)
          : boundedJsonFieldProblem('tasks', field.kind, instanceUri),
    };
  }
  const parsed = field.value;
  if (isNamedTaskMap(parsed)) {
    const validation = validateOrProblem(NamedTaskMapSchema, parsed, instanceUri);
    return validation.ok ? { namedTasks: parsed, duplicates: duplicateKeys(raw) } : { response: validation.response };
  }
  if (!Array.isArray(parsed)) {
    const reason = 'must be an array or an object of named tasks';
    return {
      response: createProblemDetailsResponse(
        422,
        `Request validation failed: tasks ${reason}`,
        instanceUri,
        'Unprocessable Entity',
        `${PROBLEM_TYPE_BASE}unprocessable-entity`,
        undefined,
        [{ name: 'tasks', reason }]
      ),
    };
  }
  for (const task of parsed) {
    const validation = validateOrProblem(PipelineTaskSchema, task, instanceUri);
    if (!validation.ok) return { response: validation.response };
  }
  return { tasks: parsed };
}

function parseMultipartExport(raw: string, instanceUri: string): { exportSpec: JobPresetExportSpec } | { response: NextResponse } {
  const parsed = parseBoundedJsonField(raw);
  if (!parsed.ok) {
    return {
      response:
        parsed.kind === 'invalid_json'
          ? createProblemDetailsResponse(400, 'Invalid JSON string provided in "export" parameter.', instanceUri)
          : boundedJsonFieldProblem('export', parsed.kind, instanceUri),
    };
  }
  if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return { response: createProblemDetailsResponse(400, 'The "export" field must be a JSON object.', instanceUri) };
  }
  return { exportSpec: parsed.value as JobPresetExportSpec };
}

function readMultipartPresetFields(
  formData: FormData,
  instanceUri: string
): { response: NextResponse } | { presetId: string | undefined; exportSpec: JobPresetExportSpec | undefined } {
  const rawPresetId = formData.get('presetId');
  const presetId = typeof rawPresetId === 'string' && rawPresetId.trim() ? rawPresetId.trim() : undefined;
  const exportRaw = formData.get('export');
  if (typeof exportRaw !== 'string' || !exportRaw) {
    return { presetId, exportSpec: undefined };
  }
  const parsedExport = parseMultipartExport(exportRaw, instanceUri);
  if ('response' in parsedExport) return parsedExport;
  return { presetId, exportSpec: parsedExport.exportSpec };
}

const MAX_SOURCE_URL_CHARS = 8192;

function validateSourceUrl(raw: string | undefined, instanceUri: string): NextResponse | undefined {
  if (!raw) return undefined;
  if (raw.length > MAX_SOURCE_URL_CHARS) {
    return createProblemDetailsResponse(400, `Parameter "sourceUrl" must be at most ${MAX_SOURCE_URL_CHARS} characters.`, instanceUri, 'Bad Request');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return createProblemDetailsResponse(400, 'Parameter "sourceUrl" must be a valid HTTP or HTTPS URL.', instanceUri, 'Bad Request');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return createProblemDetailsResponse(400, 'Parameter "sourceUrl" must use the http or https scheme.', instanceUri, 'Bad Request');
  }
  return undefined;
}

function mergeJsonPresetInput(
  validBody: Record<string, unknown>,
  current: {
    originalFilename: string;
    sourceFormatParam: string | undefined;
    sourceUrl: string | undefined;
    storageKey: string | undefined;
    uploadId: string | undefined;
    inputBufferBase64: string | undefined;
    fileSize: number;
  }
) {
  const rawInput = validBody.input;
  const nested =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as JobPresetInputSpec)
      : undefined;
  const presetId = asOptionalTrimmedString(validBody.presetId);
  const rawExport = validBody.export;
  const exportSpec =
    rawExport && typeof rawExport === 'object' && !Array.isArray(rawExport)
      ? (rawExport as JobPresetExportSpec)
      : undefined;
  if (!nested) return { ...current, presetId, exportSpec };
  return {
    originalFilename: current.originalFilename || sanitizeInboundFilename(asTrimmedString(nested.filename)),
    sourceFormatParam: current.sourceFormatParam || asOptionalTrimmedString(nested.sourceFormat),
    sourceUrl: current.sourceUrl || asOptionalTrimmedString(nested.sourceUrl),
    storageKey: current.storageKey || asOptionalTrimmedString(nested.storageKey),
    uploadId: current.uploadId || asOptionalTrimmedString(nested.uploadId),
    inputBufferBase64:
      current.inputBufferBase64 || (typeof nested.inputBufferBase64 === 'string' ? nested.inputBufferBase64 : undefined),
    fileSize: current.fileSize || Number(nested.fileSize) || 0,
    presetId,
    exportSpec,
  };
}

function inlineBase64TooLargeResponse(inputBufferBase64: string | undefined, instanceUri: string): NextResponse | null {
  if (!inputBufferBase64) return null;
  const approxBytes = Math.floor((inputBufferBase64.length * 3) / 4);
  if (approxBytes <= INLINE_JOB_PAYLOAD_MAX_BYTES) return null;
  return createProblemDetailsResponse(
    413,
    'Base64 payload exceeds the 32 MiB inline boundary. For files larger than 32 MiB, use /api/v1/uploads direct multipart or /api/v1/uploads/tus resumable upload.',
    instanceUri,
    'Payload Too Large'
  );
}

async function parseMultipartJobBody(
  req: NextRequest,
  instanceUri: string
): Promise<{ parsed: ParsedJobPayload } | { response: NextResponse }> {
  const parsedMultipart = await readMultipartForm(req);
  if (parsedMultipart.malformed) {
    return { response: createProblemDetailsResponse(400, 'Invalid or malformed multipart/form-data body.', instanceUri, 'Bad Request') };
  }
  const formData = parsedMultipart.form;
  const tagField = extractValidatedJobTag(formData.get('tag'), instanceUri);
  if ('response' in tagField) return tagField;
  const presetFields = readMultipartPresetFields(formData, instanceUri);
  if ('response' in presetFields) return presetFields;

  let options: ConversionOptions = {};
  const optionsRaw = formData.get('options') as string | null;
  if (optionsRaw) {
    const field = parseMultipartOptions(optionsRaw, instanceUri);
    if ('response' in field) return field;
    options = field.options;
  }

  let graph: JobGraph | undefined;
  const graphRaw = formData.get('graph') as string | null;
  if (graphRaw) {
    const field = parseMultipartGraph(graphRaw, instanceUri);
    if ('response' in field) return field;
    graph = field.graph;
  }

  let tasks: PipelineTask[] | undefined;
  let namedTasks: NamedTaskMap | undefined;
  let duplicateTaskNames: string[] = [];
  const tasksRaw = formData.get('tasks') as string | null;
  if (tasksRaw) {
    const field = parseMultipartTasks(tasksRaw, instanceUri);
    if ('response' in field) return field;
    if ('namedTasks' in field) {
      namedTasks = field.namedTasks;
      duplicateTaskNames = field.duplicates;
    } else {
      tasks = field.tasks;
    }
  }

  let originalFilename = '';
  let fileSize = 0;
  let uploadedBuffer: Buffer | null = null;
  let fileMeta: { name: string; type: string; size: number } | null = null;
  const file = formData.get('file') as File | null;
  if (file && file instanceof Blob && file.size > 0) {
    if (file.size > INLINE_JOB_PAYLOAD_MAX_BYTES) {
      return {
        response: createProblemDetailsResponse(
          413,
          'File size exceeds the 32 MiB inline payload boundary. For files larger than 32 MiB, use /api/v1/uploads direct multipart or /api/v1/uploads/tus resumable upload.',
          instanceUri,
          'Payload Too Large'
        ),
      };
    }
    originalFilename = sanitizeInboundFilename(file.name, 'upload');
    fileSize = file.size;
    uploadedBuffer = Buffer.from(await file.arrayBuffer());
    fileMeta = { name: originalFilename, type: file.type || 'application/octet-stream', size: file.size };
  }

  const sourceUrl = asOptionalTrimmedString(formData.get('sourceUrl'));
  const sourceUrlProblem = validateSourceUrl(sourceUrl, instanceUri);
  if (sourceUrlProblem) return { response: sourceUrlProblem };

  return {
    parsed: {
      originalFilename,
      targetFormat: asTrimmedString(formData.get('targetFormat')),
      sourceFormatParam: asOptionalTrimmedString(formData.get('sourceFormat')),
      options,
      tasks,
      namedTasks,
      duplicateTaskNames,
      graph,
      sourceUrl,
      storageKey: asOptionalTrimmedString(formData.get('storageKey')),
      uploadId: asOptionalTrimmedString(formData.get('uploadId')),
      inputBufferBase64: undefined,
      fileSize,
      webhookUrl: asOptionalTrimmedString(formData.get('webhookUrl')),
      webhookSecret: asOptionalTrimmedString(formData.get('webhookSecret')),
      tag: tagField.tag,
      presetId: presetFields.presetId,
      exportSpec: presetFields.exportSpec,
      uploadedBuffer,
      fileMeta,
    },
  };
}

async function parseJsonJobBody(
  req: NextRequest,
  instanceUri: string
): Promise<{ parsed: ParsedJobPayload } | { response: NextResponse }> {
  const read = await readBoundedJson(req, INLINE_JSON_BODY_MAX_BYTES, instanceUri, INLINE_JOB_PAYLOAD_MAX_BYTES);
  if ('refusal' in read) return { response: read.refusal };
  const { text: bodyText, value: body } = read;

  const bodyValidation = validateOrProblem(JobCreateRequestSchema, body, instanceUri);
  if (!bodyValidation.ok) return { response: bodyValidation.response };

  const validBody: Record<string, unknown> = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const tagField = extractValidatedJobTag(validBody.tag, instanceUri);
  if ('response' in tagField) return tagField;
  let tasks: PipelineTask[] | undefined;
  let namedTasks: NamedTaskMap | undefined;
  let duplicateTaskNames: string[] = [];
  if (Array.isArray(validBody.tasks)) {
    tasks = validBody.tasks as PipelineTask[];
  } else if (isNamedTaskMap(validBody.tasks)) {
    namedTasks = validBody.tasks;
    duplicateTaskNames = duplicateKeys(bodyText, 'tasks');
  }

  const merged = mergeJsonPresetInput(validBody, {
    originalFilename: sanitizeInboundFilename(validBody.filename || validBody.originalFilename || ''),
    sourceFormatParam: asOptionalTrimmedString(validBody.sourceFormat),
    sourceUrl: asOptionalTrimmedString(validBody.sourceUrl),
    storageKey: asOptionalTrimmedString(validBody.storageKey),
    uploadId: asOptionalTrimmedString(validBody.uploadId),
    inputBufferBase64: typeof validBody.inputBufferBase64 === 'string' ? validBody.inputBufferBase64 : undefined,
    fileSize: Number(validBody.fileSize) || 0,
  });

  const sourceUrlProblem = validateSourceUrl(merged.sourceUrl, instanceUri);
  if (sourceUrlProblem) return { response: sourceUrlProblem };

  const base64TooLarge = inlineBase64TooLargeResponse(merged.inputBufferBase64, instanceUri);
  if (base64TooLarge) return { response: base64TooLarge };

  return {
    parsed: {
      originalFilename: merged.originalFilename,
      targetFormat: asTrimmedString(validBody.targetFormat),
      sourceFormatParam: merged.sourceFormatParam,
      options: (validBody.options && typeof validBody.options === 'object' ? validBody.options : {}) as ConversionOptions,
      tasks,
      namedTasks,
      duplicateTaskNames,
      graph: validBody.graph && typeof validBody.graph === 'object' ? (validBody.graph as JobGraph) : undefined,
      sourceUrl: merged.sourceUrl,
      storageKey: merged.storageKey,
      uploadId: merged.uploadId,
      inputBufferBase64: merged.inputBufferBase64,
      fileSize: merged.fileSize,
      webhookUrl: asOptionalTrimmedString(validBody.webhookUrl),
      webhookSecret: asOptionalTrimmedString(validBody.webhookSecret),
      tag: tagField.tag,
      presetId: merged.presetId,
      exportSpec: merged.exportSpec,
      uploadedBuffer: null,
      fileMeta: null,
    },
  };
}

/** Parses either a multipart/form-data or JSON POST /api/v1/jobs request body. */
export async function parseJobRequestBody(
  req: NextRequest,
  instanceUri: string
): Promise<{ parsed: ParsedJobPayload } | { response: NextResponse }> {
  const contentType = req.headers.get('content-type') || '';
  if (contentType.includes('multipart/form-data')) {
    return parseMultipartJobBody(req, instanceUri);
  }
  return parseJsonJobBody(req, instanceUri);
}

function namedTaskList(namedTasks: NamedTaskMap | undefined): NamedTask[] | undefined {
  return namedTasks && Object.values(namedTasks);
}

function normalizePageRanges(
  options: ConversionOptions | undefined,
  stages: ReadonlyArray<{ options?: ConversionOptions }> | undefined
): string | undefined {
  for (const target of [options, ...(stages ?? []).map((stage) => stage.options)]) {
    if (!target) continue;
    if (!target.pages && target.page) target.pages = String(target.page);
    if (!target.pages) continue;
    try {
      validatePageRangeSyntax(target.pages);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  return undefined;
}

async function applyOptionalJobPreset(
  params: Parameters<typeof resolveJobPreset>[0],
  instanceUri: string
): Promise<
  | { response: NextResponse }
  | {
      targetFormat: string;
      sourceFormatParam: string | undefined;
      options: ConversionOptions;
      tasks: PipelineTask[] | undefined;
      namedTasks: NamedTaskMap | undefined;
      graph: JobGraph | undefined;
    }
> {
  const resolved = await resolveJobPreset(params);
  if (!resolved.ok) {
    return { response: createProblemDetailsResponse(resolved.status, resolved.detail, instanceUri, resolved.title) };
  }
  return {
    targetFormat: resolved.targetFormat,
    sourceFormatParam: resolved.sourceFormat,
    options: resolved.options,
    tasks: resolved.tasks,
    namedTasks: resolved.namedTasks,
    graph: resolved.graph,
  };
}

export interface UploadAndPresetState {
  presetId: string | undefined;
  userId: string;
  targetFormat: string;
  sourceFormatParam: string | undefined;
  options: ConversionOptions;
  tasks: PipelineTask[] | undefined;
  namedTasks: NamedTaskMap | undefined;
  graph: JobGraph | undefined;
  sourceUrl?: string | undefined;
  storageKey: string | undefined;
  uploadId: string | undefined;
  originalFilename: string;
  fileSize: number;
  hasInlinePayload: boolean;
  exportSpec: JobPresetExportSpec | undefined;
}

export async function resolveUploadAndPreset(
  state: UploadAndPresetState,
  instanceUri: string
): Promise<
  | { response: NextResponse }
  | Pick<
      UploadAndPresetState,
      'targetFormat' | 'sourceFormatParam' | 'options' | 'tasks' | 'namedTasks' | 'graph' | 'sourceUrl' | 'storageKey' | 'originalFilename' | 'fileSize'
    >
> {
  let { storageKey, originalFilename, fileSize } = state;
  if (state.uploadId && !storageKey) {
    const resolved = await completedUploadSession(state.uploadId, state.userId);
    if ('refusal' in resolved) {
      return { response: createProblemDetailsResponse(resolved.refusal.status, resolved.refusal.message, instanceUri, resolved.refusal.title) };
    }
    storageKey = resolved.session.key;
    if (!originalFilename) originalFilename = sanitizeInboundFilename(resolved.session.filename, 'upload');
    if (!fileSize) fileSize = resolved.session.uploadLength;
  }

  const preset = await applyOptionalJobPreset(
    {
      presetId: state.presetId,
      userId: state.userId,
      targetFormat: state.targetFormat,
      sourceFormat: state.sourceFormatParam,
      options: state.options,
      tasks: state.tasks,
      namedTasks: state.namedTasks,
      graph: state.graph,
      sourceUrl: state.sourceUrl,
      storageKey,
      uploadId: state.uploadId,
      hasInlinePayload: state.hasInlinePayload,
      exportSpec: state.exportSpec,
    },
    instanceUri
  );
  if ('response' in preset) return preset;

  const pageRangeError = normalizePageRanges(preset.options, preset.tasks ?? namedTaskList(preset.namedTasks));
  if (pageRangeError !== undefined) {
    return { response: createProblemDetailsResponse(422, pageRangeError, instanceUri, 'Unprocessable Entity') };
  }

  // When a tasks preset materialized `sourceUrl` into `namedTasks`, clear top-level `sourceUrl`
  // so `validateAndAdaptJobGraph` does not reject it as conflicting with `namedTasks`.
  const sourceUrl = state.namedTasks === undefined && preset.namedTasks !== undefined ? undefined : state.sourceUrl;

  return { ...preset, sourceUrl, storageKey, originalFilename, fileSize };
}

async function namedTasksGraph(
  namedTasks: NamedTaskMap,
  request: { duplicates: string[]; graphGiven: boolean; user: User; instanceUri: string }
): Promise<{ graph: JobGraph } | { response: NextResponse }> {
  const { duplicates, graphGiven, user, instanceUri } = request;
  if (graphGiven) {
    return {
      response: createProblemDetailsResponse(
        422,
        'Send either "graph" or named "tasks", not both.',
        instanceUri,
        'Unprocessable Entity',
        undefined,
        undefined,
        [{ name: 'tasks', reason: 'cannot be combined with graph' }]
      ),
    };
  }
  const nameErrors = namedTaskNameErrors(Object.keys(namedTasks), user.tier, duplicates);
  if (nameErrors.length > 0) return { response: namedTaskProblem(instanceUri, nameErrors) };
  const uploadKeys: Record<string, string> = {};
  for (const id of new Set(Object.values(namedTasks).flatMap((task) => (task.upload_id ? [task.upload_id] : [])))) {
    const resolved = await completedUploadSession(id, user.id);
    if ('refusal' in resolved) {
      return { response: createProblemDetailsResponse(resolved.refusal.status, resolved.refusal.message, instanceUri, resolved.refusal.title) };
    }
    uploadKeys[id] = resolved.session.key;
  }
  const translation = namedTasksToJobGraph(namedTasks, uploadKeys);
  return translation.ok ? { graph: translation.graph } : { response: namedTaskProblem(instanceUri, translation.errors) };
}

function resolveGraphFallbackFormat(
  nodes: ReturnType<typeof normalizeGraphNodes>[string][],
  sourceFormat?: string,
  filename = ''
): string {
  if (sourceFormat) return sourceFormat;
  const fromName = detectUploadedSourceFormat(filename)?.id;
  if (fromName) return fromName;
  for (const node of nodes) {
    if (node.op === 'import.upload' && typeof node.storageKey === 'string') {
      const detected = detectUploadedSourceFormat(node.storageKey)?.id;
      if (detected) return detected;
    } else if (storageImportFileName(node)) {
      const detected = detectUploadedSourceFormat(storageImportFileName(node) as string)?.id;
      if (detected) return detected;
    } else if ((node.op === 'import.base64' || node.op === 'import.raw') && typeof node.filename === 'string') {
      const detected = detectUploadedSourceFormat(node.filename)?.id;
      if (detected) return detected;
    } else if (node.op === 'import.url' && typeof node.url === 'string') {
      try {
        const detected = detectUploadedSourceFormat(new URL(node.url).pathname)?.id;
        if (detected) return detected;
      } catch {
        // ignore invalid url
      }
    }
  }
  return '';
}

function graphHasCapture(graph: JobGraph): boolean {
  return Object.values(normalizeGraphNodes(graph)).some((node) => node.op === 'capture.website');
}

function explicitGraphInputFormat(nodes: Readonly<Record<string, { inputFormat?: unknown }>>): FormatDefinition | undefined {
  for (const node of Object.values(nodes)) {
    if (typeof node.inputFormat === 'string' && node.inputFormat.trim() !== '') {
      const def = getFormatByExtension(node.inputFormat.trim().replace(/^\./, '').toLowerCase());
      if (def) return def;
    }
  }
  return undefined;
}

function graphSourceWithoutFile(graph: JobGraph, originalFilename: string): { sourceDef: FormatDefinition | undefined; originalFilename: string } {
  const nodes = normalizeGraphNodes(graph);
  const remote = remoteImportPath(nodes);
  if (remote && !remote.endsWith('/')) {
    return {
      sourceDef: detectUploadedSourceFormat(remote) ?? explicitGraphInputFormat(nodes),
      originalFilename: originalFilename || path.basename(remote) || 'remote_file',
    };
  }
  const explicit = explicitGraphInputFormat(nodes);
  if (explicit) {
    return {
      sourceDef: explicit,
      originalFilename: originalFilename || 'remote_file',
    };
  }
  if (graphHasCapture(graph)) return { sourceDef: getFormatByExtension('html'), originalFilename: originalFilename || 'page.html' };
  return { sourceDef: undefined, originalFilename: originalFilename || (hasRemoteImport(nodes) ? 'remote_file' : '') };
}

function fixedNodeTargetFormat(nodes: ReturnType<typeof normalizeGraphNodes>[string][]): string {
  const convertNodes = nodes.filter((n) => n.op === 'convert');
  const lastConvert = convertNodes[convertNodes.length - 1]?.targetFormat;
  if (lastConvert) return lastConvert;
  const direct = nodes.find((n) => n.op === 'archive.create' || n.op === 'merge')?.targetFormat;
  if (direct) return direct;
  const capture = nodes.find((n) => n.op === 'capture.website');
  if (capture?.targetFormat) return capture.targetFormat;
  const thumb = nodes.find((n) => n.op === 'thumbnail');
  if (thumb) return thumb.targetFormat ?? thumb.options?.thumbnail?.format ?? 'jpg';
  if (nodes.some((n) => n.op === 'metadata')) return 'json';
  if (nodes.some((n) => n.op === 'pdf.split-pages' || n.op === 'media.package')) return 'zip';
  if (nodes.some((n) => typeof n.op === 'string' && PDF_GRAPH_NODE_OPS.has(n.op))) return 'pdf';
  return '';
}

function graphTargetFormat(graph: JobGraph, fallbackFormat?: string, filename = ''): string {
  const nodes = Object.values(normalizeGraphNodes(graph));
  const fixed = fixedNodeTargetFormat(nodes);
  if (fixed) return fixed;
  const fallback = resolveGraphFallbackFormat(nodes, fallbackFormat, filename);
  if (nodes.some((n) => n.op === 'optimize' || n.op === 'watermark' || n.op === 'metadata.write')) return fallback;
  if (nodes.some((n) => n.op === 'archive.extract')) return fallback || 'zip';
  return '';
}

export function unitsToReserve(graph: JobGraph | undefined): number {
  return graph ? graphReservationUnits(normalizeGraphNodes(graph)) : 1;
}

export function creditsToReserve(graph: JobGraph | undefined, graphUnits: number, sourceFormat: string, targetFormat: string): number {
  return graph ? graphUnits : baseCredits(sourceFormat, targetFormat);
}

/** Validates named tasks, submission limits, graph or linear tasks, storage credentials, and inferred target/storage metadata. */
export async function validateAndAdaptJobGraph(
  payload: ParsedJobPayload,
  user: User,
  instanceUri: string
): Promise<{ resolved: PreparedGraphResolution } | { response: NextResponse }> {
  let { graph, targetFormat, storageKey, originalFilename } = payload;
  const { namedTasks, duplicateTaskNames, tasks, sourceFormatParam, sourceUrl, inputBufferBase64, uploadedBuffer } = payload;

  if (sourceUrl) {
    if (graph !== undefined || namedTasks !== undefined) {
      return {
        response: createProblemDetailsResponse(
          422,
          'Send either "sourceUrl" or "graph"/named "tasks", not both.',
          instanceUri,
          'Unprocessable Entity',
          undefined,
          undefined,
          [{ name: 'sourceUrl', reason: 'cannot be combined with graph or named tasks' }]
        ),
      };
    }
    if (storageKey || inputBufferBase64 || uploadedBuffer) {
      return {
        response: createProblemDetailsResponse(
          400,
          'Provide either "sourceUrl" or an uploaded/stored file input, not both.',
          instanceUri,
          'Bad Request'
        ),
      };
    }
  }

  if (namedTasks) {
    const named = await namedTasksGraph(namedTasks, { duplicates: duplicateTaskNames, graphGiven: graph !== undefined, user, instanceUri });
    if ('response' in named) return named;
    graph = named.graph;
  }

  const limitProblems = checkSubmissionLimits({ graph, tasks });
  if (limitProblems.length > 0) {
    return {
      response: createProblemDetailsResponse(
        400,
        'The graph or tasks exceed the limits for storing job credentials securely.',
        instanceUri,
        'Bad Request',
        undefined,
        undefined,
        limitProblems.map((p) => ({ name: p.name, reason: p.reason }))
      ),
    };
  }

  const submittedGraph = graph;
  if (graph) {
    const graphValidation = validateJobGraph(graph, { userTier: user.tier, sourceFormat: sourceFormatParam, sourceFilename: originalFilename });
    if (!graphValidation.valid) {
      return { response: invalidGraphProblem(instanceUri, namedTasks ? undefined : 'Graph validation failed', graphValidation.errors) };
    }
  } else if (tasks && tasks.length > 0) {
    const adapted = adaptLinearTasks(tasks, { url: sourceUrl, storageKey, sourceFormatParam, originalFilename, userTier: user.tier, instanceUri });
    if ('response' in adapted) return adapted;
    graph = adapted.graph;
    if (adapted.finalOutputFormat) targetFormat = adapted.finalOutputFormat;
  } else if (sourceUrl) {
    if (!targetFormat) {
      return { response: createProblemDetailsResponse(400, 'Missing required parameter: "targetFormat".', instanceUri, 'Bad Request') };
    }
    const singleConvert: PipelineTask[] = [
      {
        name: 'convert',
        operation: 'convert',
        targetFormat,
        ...(Object.keys(payload.options).length > 0 ? { options: payload.options } : {}),
      },
    ];
    const adapted = adaptLinearTasks(singleConvert, {
      url: sourceUrl,
      storageKey: undefined,
      sourceFormatParam,
      originalFilename,
      userTier: user.tier,
      instanceUri,
    });
    if ('response' in adapted) return adapted;
    graph = adapted.graph;
    if (adapted.finalOutputFormat) targetFormat = adapted.finalOutputFormat;
  }

  const credentialsRefusal = await storageCredentialsRefusal(graph, user.id, { instanceUri, named: Boolean(namedTasks) });
  if (credentialsRefusal) return { response: credentialsRefusal };

  const reservedUnits = unitsToReserve(graph);
  if (graph && reservedUnits === 0) {
    return {
      response: createProblemDetailsResponse(422, GRAPH_WITHOUT_CONVERSION_DETAIL, instanceUri, 'Unprocessable Entity', GRAPH_WITHOUT_CONVERSION_PROBLEM_TYPE),
    };
  }

  const fallbacks = inferGraphFallbacks(graph, {
    tasks,
    targetFormat,
    storageKey,
    originalFilename,
    sourceFormatParam,
    hasInlineInput: Boolean(inputBufferBase64 || uploadedBuffer),
  });
  return {
    resolved: { graph, submittedGraph, ...fallbacks, reservedUnits },
  };
}

function inferGraphFallbacks(
  graph: JobGraph | undefined,
  ctx: {
    tasks: PipelineTask[] | undefined;
    targetFormat: string;
    storageKey: string | undefined;
    originalFilename: string;
    sourceFormatParam: string | undefined;
    hasInlineInput: boolean;
  }
): Pick<PreparedGraphResolution, 'targetFormat' | 'storageKey' | 'originalFilename' | 'hasImportUrl'> {
  let { targetFormat, storageKey, originalFilename } = ctx;
  if (ctx.tasks && ctx.tasks.length > 0 && !targetFormat) {
    targetFormat = (ctx.tasks[ctx.tasks.length - 1].targetFormat || '').trim();
  }
  if (graph && !targetFormat) {
    targetFormat = graphTargetFormat(graph, ctx.sourceFormatParam, originalFilename);
  }
  if (!storageKey && graph && !ctx.hasInlineInput) {
    const uploadNode = Object.values(normalizeGraphNodes(graph)).find((n) => n.op === 'import.upload') as { storageKey?: string } | undefined;
    if (uploadNode?.storageKey && !isInlineInputKey(uploadNode.storageKey)) {
      storageKey = uploadNode.storageKey;
    }
  }
  if (!originalFilename && storageKey && !isInlineInputKey(storageKey)) {
    originalFilename = sanitizeInboundFilename(storageKey.split('/').pop()) || 'file';
  }
  const hasImportUrl = Boolean(graph && (graphHasCapture(graph) || hasRemoteImport(normalizeGraphNodes(graph))));
  return { targetFormat, storageKey, originalFilename, hasImportUrl };
}

function adaptLinearTasks(
  tasks: PipelineTask[],
  ctx: {
    url?: string | undefined;
    storageKey: string | undefined;
    sourceFormatParam: string | undefined;
    originalFilename: string;
    userTier: User['tier'];
    instanceUri: string;
  }
): { graph: JobGraph; finalOutputFormat?: string } | { response: NextResponse } {
  let graph: JobGraph;
  try {
    graph = linearTasksToJobGraph(
      { url: ctx.url, storageKey: ctx.storageKey, sourceFormat: ctx.sourceFormatParam, filename: ctx.originalFilename },
      tasks
    );
  } catch (err) {
    if (!(err instanceof JobGraphValidationError)) throw err;
    return { response: invalidGraphProblem(ctx.instanceUri, undefined, err.errors, err.message) };
  }
  const graphValidation = validateJobGraph(graph, {
    userTier: ctx.userTier,
    sourceFormat: ctx.sourceFormatParam,
    sourceFilename: ctx.originalFilename,
  });
  if (!graphValidation.valid) {
    return { response: invalidGraphProblem(ctx.instanceUri, 'Pipeline tasks validation failed', graphValidation.errors) };
  }
  return { graph, finalOutputFormat: linearGraphOutputFormat(graphValidation) };
}

async function verifyAllStoredInputs(
  params: Parameters<typeof collectStoredInputChecks>[0],
  plan: ReturnType<typeof planOfCaller>,
  statKey: StatFn
): Promise<{ refusal?: { status: number; message: string; title: string }; primarySize?: number }> {
  const storedChecks = collectStoredInputChecks(params);
  const results = await Promise.all(storedChecks.map((check) => verifyStoredInput(check, plan, statKey)));
  let primarySize: number | undefined;
  for (const [i, result] of results.entries()) {
    if ('refusal' in result) return { refusal: result.refusal };
    if (storedChecks[i].primary) primarySize = result.size;
  }
  return { primarySize };
}

/** Whether any `import.upload` node omits `storageKey` or names the inline placeholder. */
export function isUnboundUploadKey(storageKey: unknown): boolean {
  const raw = typeof storageKey === 'string' ? storageKey.trim() : '';
  return raw === '' || isInlineInputKey(raw);
}

function hasUnboundUploadNode(nodes: ReturnType<typeof normalizeGraphNodes>): boolean {
  return Object.values(nodes).some((node) => node.op === 'import.upload' && isUnboundUploadKey(node.storageKey));
}

function missingJobInputError(input: {
  storageKey: string | undefined;
  inputBufferBase64: string | undefined;
  uploadedBuffer: Buffer | null;
  hasImportUrl: boolean | undefined;
  graph: JobGraph | undefined;
}): string | undefined {
  const hasDirectInput = Boolean(input.storageKey || input.inputBufferBase64 || input.uploadedBuffer);
  if (!hasDirectInput && !input.hasImportUrl) {
    return 'Missing input file data. Please upload a "file" or provide "sourceUrl" / "uploadId" / "storageKey" / "inputBufferBase64".';
  }
  if (input.graph && !hasDirectInput && hasUnboundUploadNode(normalizeGraphNodes(input.graph))) {
    return 'Graph import.upload node requires a "storageKey" or an uploaded request file.';
  }
  return undefined;
}

function resolveDirectTargetForJob(
  targetFormat: string,
  sourceDef: FormatDefinition,
  options: ConversionOptions,
  isMultiStage: boolean
): { targetDef: FormatDefinition } | { error: string } {
  const cleanTarget = targetFormat.toLowerCase().replace(/^\./, '').trim();
  const targetDef = getFormatByExtension(cleanTarget) ?? resolveTaskDrivenTargetDef(cleanTarget, options);
  if (!targetDef) return { error: `Unsupported target format "${targetFormat}".` };
  if (!isMultiStage && !sourceDef.targetFormats.includes(cleanTarget) && !canConvertPair(sourceDef.id, targetDef.id, options)) {
    return {
      error: `Conversion from ${sourceDef.id.toUpperCase()} to ${targetDef.id.toUpperCase()} is not currently supported.${unsupportedPairGuidance(sourceDef, targetDef.id)}`,
    };
  }
  return { targetDef };
}

/** Verifies input ownership, source/target formats, spoof resistance, pair compatibility, and engine choices. */
export async function verifyJobSourceAndInputs(
  payload: ParsedJobPayload,
  resolved: PreparedGraphResolution,
  user: User,
  instanceUri: string
): Promise<{ verified: VerifiedJobFormats } | { response: NextResponse }> {
  const { targetFormat, storageKey, graph, submittedGraph, hasImportUrl } = resolved;
  let { originalFilename } = resolved;
  let { fileSize } = payload;

  if (!targetFormat) {
    return { response: createProblemDetailsResponse(400, 'Missing required parameter: "targetFormat".', instanceUri, 'Bad Request') };
  }
  const missingInputError = missingJobInputError({
    storageKey,
    inputBufferBase64: payload.inputBufferBase64,
    uploadedBuffer: payload.uploadedBuffer,
    hasImportUrl,
    graph,
  });
  if (missingInputError) {
    return {
      response: createProblemDetailsResponse(400, missingInputError, instanceUri, 'Bad Request'),
    };
  }

  let customFontKeys: string[];
  try {
    customFontKeys = collectCustomFontStorageKeys(payload.options, graph, payload.tasks);
  } catch (err) {
    if (err instanceof CustomFontError) {
      return { response: createProblemDetailsResponse(400, err.message, instanceUri, 'Bad Request') };
    }
    throw err;
  }

  const statKey = createStatMemo();
  const inputRefusal = await storedInputRefusal(storageKey, graph, user, statKey, customFontKeys);
  if (inputRefusal) {
    return { response: createProblemDetailsResponse(inputRefusal.status, inputRefusal.message, instanceUri, inputRefusal.title) };
  }

  let sourceDef = await resolveJobSourceDef({
    explicitSource: payload.sourceFormatParam,
    originalFilename,
    targetFormat,
    skipAutoAlto: Boolean(payload.tasks || graph),
    uploadedBuffer: payload.uploadedBuffer,
    inputBufferBase64: payload.inputBufferBase64,
    storageKey,
  });
  if (!sourceDef && hasImportUrl && graph) {
    ({ sourceDef, originalFilename } = graphSourceWithoutFile(graph, originalFilename));
  }
  if (!sourceDef) {
    return { response: createProblemDetailsResponse(400, `Could not identify source format for file "${originalFilename}".`, instanceUri, 'Bad Request') };
  }

  const spoofProblem = await verifyInputPayloadsNotSpoofed(
    {
      uploadedBuffer: payload.uploadedBuffer,
      inputBufferBase64: payload.inputBufferBase64,
      storageKey,
      graph,
      sourceDef,
      originalFilename,
    },
    planOfCaller(user),
    statKey,
    instanceUri
  );
  if ('response' in spoofProblem) return spoofProblem;
  if (!fileSize && spoofProblem.primarySize !== undefined) fileSize = spoofProblem.primarySize;

  const resolvedTarget = resolveDirectTargetForJob(targetFormat, sourceDef, payload.options, Boolean(payload.tasks || graph));
  if ('error' in resolvedTarget) {
    return { response: createProblemDetailsResponse(400, resolvedTarget.error, instanceUri, 'Bad Request') };
  }
  const { targetDef } = resolvedTarget;

  try {
    assertGraphCaptureAllowed(submittedGraph);
    await checkSubmittedEngineChoices({
      sourceFormat: sourceDef.id,
      targetFormat: targetDef.id,
      options: payload.options,
      tasks: payload.tasks,
      graph: submittedGraph,
    });
  } catch (err) {
    if (typedFailureOf(err) === undefined) throw err;
    return { response: typedFailureProblem(err, instanceUri) };
  }

  return { verified: { sourceDef, targetDef, originalFilename, fileSize, statKey } };
}

async function verifyInputPayloadsNotSpoofed(
  input: {
    uploadedBuffer: Buffer | null;
    inputBufferBase64: string | undefined;
    storageKey: string | undefined;
    graph: JobGraph | undefined;
    sourceDef: FormatDefinition;
    originalFilename: string;
  },
  callerPlan: ReturnType<typeof planOfCaller>,
  statKey: StatFn,
  instanceUri: string
): Promise<{ primarySize?: number } | { response: NextResponse }> {
  try {
    if (input.uploadedBuffer) {
      assertNotSpoofedFile(input.uploadedBuffer, input.sourceDef.extension, input.originalFilename);
    }
    if (input.inputBufferBase64) {
      assertNotSpoofedFile(Buffer.from(input.inputBufferBase64, 'base64'), input.sourceDef.extension, input.originalFilename);
    }
    const verification = await verifyAllStoredInputs(
      { storageKey: input.storageKey, graph: input.graph, sourceDef: input.sourceDef, originalFilename: input.originalFilename },
      callerPlan,
      statKey
    );
    if (verification.refusal) {
      return {
        response: createProblemDetailsResponse(verification.refusal.status, verification.refusal.message, instanceUri, verification.refusal.title),
      };
    }
    return { primarySize: verification.primarySize };
  } catch (err: unknown) {
    const errMessage = err instanceof Error ? err.message : String(err);
    const refusal = spoofCheckRefusal(err);
    if (refusal) {
      return {
        response: createProblemDetailsResponse(refusal.status, errMessage, instanceUri, refusal.title, undefined, undefined, undefined, { code: refusal.code }),
      };
    }
    const storageProblem = describeStorageError(err);
    if (storageProblem) {
      return {
        response: createProblemDetailsResponse(storageProblem.status, storageProblem.detail, instanceUri, storageProblem.title, undefined, storageProblem.headers),
      };
    }
    log.error(`Storage file verification error: ${errMessage}`);
    return { response: createProblemDetailsResponse(400, 'Stored object is unavailable.', instanceUri, 'Storage File Missing') };
  }
}
