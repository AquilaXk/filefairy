import crypto from 'node:crypto';
import { GRAPH_OPERATION_SET, IMPORT_OPERATIONS, EXPORT_OPERATIONS, SOURCE_OPERATIONS, STORAGE_EXPORT_OPERATIONS, STORAGE_IMPORT_OPERATIONS, graphReservationUnits, type GraphOperation } from '../jobs/graph-operations';
import { isNamedTaskMap, namedTaskNameErrors, namedTaskRefusal, namedTasksToJobGraph, publicOperationName, NAMED_TASK_OPERATIONS, type NamedTaskMap } from '../jobs/named-tasks';
import { normalizeGraphNodes, validateJobGraph, type JobGraph, type TaskNode } from '../jobs/graph';
import { checkSubmissionLimits } from '../jobs/submission-limits';
import { assertPublicOutboundUrl, OutboundRequestBlockedError } from '../security/safe-fetch';
import type { UserTier } from '../auth/types';
import {
  DEFAULT_SIGNED_URL_CACHE_TTL_SECONDS,
  MAX_ALLOWED_OPERATIONS_LIST,
  MAX_SIGNED_URL_CACHE_TTL_SECONDS,
  MAX_SIGNED_URL_NAME_LENGTH,
  MIN_SIGNED_URL_CACHE_TTL_SECONDS,
  type CreateSignedUrlBaseInput,
} from './store';

export const MAX_SIGNED_JOB_DECODED_BYTES = 16 * 1024;
const MAX_SIGNED_JOB_PARAM_CHARS = Math.ceil(MAX_SIGNED_JOB_DECODED_BYTES / 3) * 4 + 4;
const BASE64URL_PARAM_REGEX = /^[A-Za-z0-9_-]+={0,2}$/;
const CACHE_KEY_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;
const HEX_HMAC_SHA256_REGEX = /^[a-f0-9]{64}$/i;
const EXP_UNIX_REGEX = /^\d{1,12}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const VALID_OPERATION_NAMES: ReadonlySet<string> = new Set([
  ...GRAPH_OPERATION_SET,
  ...NAMED_TASK_OPERATIONS,
]);

const ALLOWED_SIGNED_SOURCES: ReadonlySet<string> = new Set([
  'import.url',
  'import.base64',
  'import.raw',
  'capture.website',
]);

export function validateCreateSignedUrlBaseInput(
  body: unknown
): { ok: true; data: CreateSignedUrlBaseInput } | { ok: false; status: number; code: string; detail: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, code: 'bad_request', detail: 'Expected a JSON object request body.' };
  }
  const obj = body as Record<string, unknown>;
  const rawName = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!rawName || rawName.length > MAX_SIGNED_URL_NAME_LENGTH || CONTROL_CHARS.test(rawName)) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_name',
      detail: `Parameter "name" must be a non-empty string up to ${MAX_SIGNED_URL_NAME_LENGTH} characters with no control characters.`,
    };
  }

  let allowedOperations: string[] | undefined;
  if (obj.allowedOperations !== undefined) {
    if (!Array.isArray(obj.allowedOperations) || obj.allowedOperations.length === 0 || obj.allowedOperations.length > MAX_ALLOWED_OPERATIONS_LIST) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_allowed_operations',
        detail: `Parameter "allowedOperations" must be a non-empty array of at most ${MAX_ALLOWED_OPERATIONS_LIST} operations.`,
      };
    }
    const normalized: string[] = [];
    for (const item of obj.allowedOperations) {
      if (typeof item !== 'string' || !VALID_OPERATION_NAMES.has(item.trim())) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_allowed_operations',
          detail: `Unsupported operation in "allowedOperations": "${String(item)}".`,
        };
      }
      normalized.push(item.trim());
    }
    allowedOperations = normalized;
  }

  let maxCacheTtlSeconds = DEFAULT_SIGNED_URL_CACHE_TTL_SECONDS;
  if (obj.maxCacheTtlSeconds !== undefined) {
    if (
      typeof obj.maxCacheTtlSeconds !== 'number' ||
      !Number.isInteger(obj.maxCacheTtlSeconds) ||
      obj.maxCacheTtlSeconds < MIN_SIGNED_URL_CACHE_TTL_SECONDS ||
      obj.maxCacheTtlSeconds > MAX_SIGNED_URL_CACHE_TTL_SECONDS
    ) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_cache_ttl',
        detail: `Parameter "maxCacheTtlSeconds" must be an integer between ${MIN_SIGNED_URL_CACHE_TTL_SECONDS} and ${MAX_SIGNED_URL_CACHE_TTL_SECONDS}.`,
      };
    }
    maxCacheTtlSeconds = obj.maxCacheTtlSeconds;
  }

  return {
    ok: true,
    data: {
      name: rawName,
      ...(allowedOperations !== undefined ? { allowedOperations } : {}),
      maxCacheTtlSeconds,
    },
  };
}

export function buildSignedUrlCanonicalString(params: {
  baseId: string;
  rawJobParam: string;
  cacheKey?: string;
  exp?: string;
}): string {
  const { baseId, rawJobParam, cacheKey, exp } = params;
  return exp !== undefined
    ? `${baseId}\n${rawJobParam}\n${cacheKey ?? ''}\n${exp}`
    : `${baseId}\n${rawJobParam}\n${cacheKey ?? ''}`;
}

export function signSignedUrlParams(params: {
  baseId: string;
  signingSecret: string;
  rawJobParam: string;
  cacheKey?: string;
  exp?: string;
}): string {
  const canonical = buildSignedUrlCanonicalString(params);
  return crypto.createHmac('sha256', params.signingSecret).update(canonical, 'utf8').digest('hex');
}

export type VerifySignedUrlResult =
  | { ok: true; jobPayload: unknown; cacheKey?: string; exp?: number }
  | { ok: false; status: 400 | 403; code: string; detail: string };

export function verifySignedUrlSignature(params: {
  baseId: string;
  signingSecret: string;
  rawJobParam: string | null | undefined;
  signature: string | null | undefined;
  cacheKey?: string | null;
  exp?: string | null;
  nowSeconds?: number;
}): VerifySignedUrlResult {
  const rawJob = params.rawJobParam ?? '';
  if (!rawJob || rawJob.length > MAX_SIGNED_JOB_PARAM_CHARS || !BASE64URL_PARAM_REGEX.test(rawJob)) {
    return { ok: false, status: 400, code: 'invalid_job_param', detail: 'Query parameter "job" must be valid base64url within 16 KiB.' };
  }

  const rawCacheKey = params.cacheKey === null || params.cacheKey === undefined || params.cacheKey === '' ? undefined : params.cacheKey;
  if (rawCacheKey !== undefined && !CACHE_KEY_REGEX.test(rawCacheKey)) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_cache_key',
      detail: 'Query parameter "cache_key" must be 1..128 characters matching [A-Za-z0-9._:-]+.',
    };
  }

  const rawExp = params.exp === null || params.exp === undefined || params.exp === '' ? undefined : params.exp;
  if (rawExp !== undefined && !EXP_UNIX_REGEX.test(rawExp)) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_exp',
      detail: 'Query parameter "exp" must be a Unix epoch timestamp in seconds.',
    };
  }

  const sig = params.signature ?? '';
  if (!HEX_HMAC_SHA256_REGEX.test(sig)) {
    return { ok: false, status: 403, code: 'signed_url_invalid_signature', detail: 'Signed URL signature is invalid or missing.' };
  }

  const canonical = buildSignedUrlCanonicalString({
    baseId: params.baseId,
    rawJobParam: rawJob,
    cacheKey: rawCacheKey,
    exp: rawExp,
  });
  const expectedDigest = crypto.createHmac('sha256', params.signingSecret).update(canonical, 'utf8').digest();
  const providedDigest = Buffer.from(sig, 'hex');
  if (providedDigest.length !== expectedDigest.length || !crypto.timingSafeEqual(providedDigest, expectedDigest)) {
    return { ok: false, status: 403, code: 'signed_url_invalid_signature', detail: 'Signed URL signature is invalid.' };
  }

  let expNumber: number | undefined;
  if (rawExp !== undefined) {
    expNumber = Number.parseInt(rawExp, 10);
    const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(expNumber) || nowSeconds > expNumber) {
      return { ok: false, status: 403, code: 'signed_url_expired', detail: 'Signed URL has expired.' };
    }
  }

  let decodedBuf: Buffer;
  try {
    decodedBuf = Buffer.from(rawJob, 'base64url');
  } catch {
    return { ok: false, status: 400, code: 'invalid_job_param', detail: 'Query parameter "job" could not be decoded.' };
  }
  if (decodedBuf.length === 0 || decodedBuf.length > MAX_SIGNED_JOB_DECODED_BYTES) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_job_param',
      detail: `Decoded "job" parameter must be 1..${MAX_SIGNED_JOB_DECODED_BYTES} bytes.`,
    };
  }

  let jobPayload: unknown;
  try {
    jobPayload = JSON.parse(decodedBuf.toString('utf8'));
  } catch {
    return { ok: false, status: 400, code: 'invalid_job_param', detail: 'Decoded "job" parameter is not valid JSON.' };
  }

  return { ok: true, jobPayload, cacheKey: rawCacheKey, exp: expNumber };
}

export type ValidatedSignedJob =
  | {
      ok: true;
      graph: JobGraph;
      normalizedNodes: Record<string, TaskNode>;
      topologicalOrder: string[];
      units: number;
    }
  | { ok: false; status: number; code: string; detail: string };

function isOperationAllowed(op: string, allowedList: readonly string[]): boolean {
  const slash = publicOperationName(op);
  return allowedList.includes(op) || allowedList.includes(slash);
}

type SignedJobFailure = { ok: false; status: 400 | 403 | 422; code: string; detail: string };

function buildSignedGraphFromPayload(jobPayload: unknown, ownerTier: UserTier): { ok: true; graph: JobGraph } | SignedJobFailure {
  if (!jobPayload || typeof jobPayload !== 'object' || Array.isArray(jobPayload)) {
    return { ok: false, status: 422, code: 'invalid_signed_job', detail: 'Signed URL "job" payload must be a JSON object.' };
  }
  const obj = jobPayload as Record<string, unknown>;
  if (obj.nodes !== undefined) {
    return { ok: true, graph: { nodes: obj.nodes as Record<string, TaskNode>, failurePolicy: 'fail_fast' } };
  }
  const rawTasks = obj.tasks !== undefined ? obj.tasks : obj;
  if (!isNamedTaskMap(rawTasks) || Object.keys(rawTasks).length === 0) {
    return { ok: false, status: 422, code: 'invalid_signed_job', detail: 'Signed URL "job" must provide "tasks" or "nodes".' };
  }
  const countErrors = namedTaskNameErrors(Object.keys(rawTasks), ownerTier);
  if (countErrors.length > 0) {
    return { ok: false, status: 422, code: 'invalid_signed_job', detail: namedTaskRefusal(countErrors).detail };
  }
  const translated = namedTasksToJobGraph(rawTasks as NamedTaskMap);
  if (!translated.ok) {
    return { ok: false, status: 422, code: 'invalid_signed_job', detail: namedTaskRefusal(translated.errors).detail };
  }
  return { ok: true, graph: translated.graph };
}

function hasExplicitIoRestrictions(allowedOperations: readonly string[] | undefined): boolean {
  if (!allowedOperations) return false;
  return allowedOperations.some((op) => {
    const canonical = op.replace('/', '.');
    return (
      SOURCE_OPERATIONS.has(canonical as GraphOperation) ||
      EXPORT_OPERATIONS.has(canonical as GraphOperation) ||
      op.startsWith('import/') ||
      op.startsWith('export/')
    );
  });
}

async function validateSignedGraphNode(
  node: TaskNode,
  allowedOperations: readonly string[] | undefined,
  checkSourceAndExportOps: boolean
): Promise<SignedJobFailure | null> {
  const op = String(node.op ?? '');
  if (op === 'import.upload' || STORAGE_IMPORT_OPERATIONS.has(op)) {
    return {
      ok: false,
      status: 422,
      code: 'signed_url_disallowed_operation',
      detail: `Signed URL jobs cannot execute "${op}"; use import/url, import/base64, or import/raw.`,
    };
  }
  if (op === 'export.url' || STORAGE_EXPORT_OPERATIONS.has(op)) {
    return {
      ok: false,
      status: 422,
      code: 'signed_url_disallowed_operation',
      detail: `Signed URL jobs cannot export to remote destinations ("${op}"); omit "url" on export/url to stream output directly.`,
    };
  }
  if (allowedOperations && allowedOperations.length > 0) {
    const isIo = IMPORT_OPERATIONS.has(op as GraphOperation) || EXPORT_OPERATIONS.has(op as GraphOperation);
    if ((!isIo || checkSourceAndExportOps) && !isOperationAllowed(op, allowedOperations)) {
      return {
        ok: false,
        status: 403,
        code: 'signed_url_operation_not_allowed',
        detail: `Operation "${op}" is not allowed on this signed URL base.`,
      };
    }
  }
  if ((op === 'import.url' || op === 'capture.website') && typeof node.url === 'string') {
    try {
      await assertPublicOutboundUrl(node.url);
    } catch (err) {
      return {
        ok: false,
        status: 400,
        code: 'ssrf_blocked',
        detail: err instanceof OutboundRequestBlockedError ? err.message : 'Outbound URL is not permitted.',
      };
    }
  }
  return null;
}

export async function validateSignedUrlJob(params: {
  jobPayload: unknown;
  ownerTier: UserTier;
  allowedOperations?: readonly string[];
}): Promise<ValidatedSignedJob> {
  const { jobPayload, ownerTier, allowedOperations } = params;
  const parsed = buildSignedGraphFromPayload(jobPayload, ownerTier);
  if (!parsed.ok) return parsed;
  const { graph } = parsed;

  const limitProblems = checkSubmissionLimits({ graph });
  if (limitProblems.length > 0) {
    return { ok: false, status: 400, code: 'job_limits_exceeded', detail: limitProblems.map((p) => p.reason).join(' ') };
  }

  const validation = validateJobGraph(graph, { userTier: ownerTier });
  if (!validation.valid || !validation.normalizedNodes || !validation.topologicalOrder) {
    return {
      ok: false,
      status: 422,
      code: 'invalid_signed_job',
      detail: validation.errors.map((e) => e.message).join(' ') || 'Invalid conversion graph.',
    };
  }

  const checkSourceAndExportOps = hasExplicitIoRestrictions(allowedOperations);
  for (const node of Object.values(normalizeGraphNodes(graph))) {
    const failure = await validateSignedGraphNode(node, allowedOperations, checkSourceAndExportOps);
    if (failure) return failure;
  }

  const units = graphReservationUnits(validation.normalizedNodes);
  if (units <= 0) {
    return {
      ok: false,
      status: 422,
      code: 'graph_without_conversion',
      detail: 'Signed URL job must contain at least one conversion or processing operation.',
    };
  }

  return {
    ok: true,
    graph,
    normalizedNodes: validation.normalizedNodes,
    topologicalOrder: validation.topologicalOrder,
    units,
  };
}
