import { NextRequest, NextResponse } from 'next/server';
import { creditsUsedUp } from '@/lib/api-keys/guard';
import { conversionRefusalResponse } from '@/lib/api/conversion-refusal-response';
import { malformedOptionsRefusal } from '@/lib/api/used-up-options-check';
import type { ConversionTrace } from '@/lib/api/conversion-outcome-log';
import { fileSentAsText, isMultipartBody, readMultipartForm, type MultipartRead } from '@/lib/api/multipart-body';
import type { User } from '@/lib/auth/types';
import type { QuotaUsage } from '@/lib/api-keys/types';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { sanitizeNodeOutputFilename } from '@/lib/queue/graph/node-jobs';
import { acquireSyncSlot, concurrencyLimitResponse } from '@/lib/queue/concurrency-limit';
import { getFormatByExtension, unsupportedPairGuidance } from '@/lib/registry';
import { canConvertPair, resolveTaskDrivenTargetDef } from '@/lib/conversions/route-formats';
import { detectUploadedSourceFormat } from '@/lib/uploaded-source-format';
import { ALTO_SNIFF_BYTES, promoteAltoXmlSource } from '@/lib/conversions/ocr-alto-sniff';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { buildRateLimitHeaders } from '@/lib/api/rate-limit';
import {
  acquireIdempotency,
  hasExistingIdempotencyRecord,
  type IdempotencyContext,
  releaseKey,
  replyUnderKey,
  validateIdempotencyKeyHeader,
} from '@/lib/api/with-idempotency';
import { boundedJsonFieldProblem, parseBoundedJsonField } from '@/lib/api/json-body-bounds';
import { deepMergePresetOptions, resolveConvertPreset } from '@/lib/presets';
import type { FormatDefinition, ConversionOptions } from '@/lib/types';

export const HTTP_BAD_REQUEST = 400;
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;

export interface ValidatedConvertInput {
  file: File;
  sourceDef: FormatDefinition;
  targetDef: FormatDefinition;
  options: ConversionOptions;
}

/** What reading a request established before it was accepted or refused: the input's size and the registry's names of its formats. */
export type RequestFacts = Pick<ConversionTrace, 'bytes' | 'source' | 'target'>;

export type ParsedConvertForm =
  | { facts: RequestFacts; problem: NextResponse; data?: undefined }
  | { facts: RequestFacts; data: ValidatedConvertInput; problem?: undefined };

type PresetFormStep =
  | { ok: true; targetFormat: string; presetOptions?: ConversionOptions; presetSourceFormat?: string }
  | { ok: false; parsed: ParsedConvertForm };

export interface ConvertAdmissionOptions {
  req: NextRequest;
  user: User;
  instanceUri: string;
  state: ConvertAdmissionState;
  sandbox?: boolean;
  /** Pre-fetched quota usage from `validateApiAccess` to avoid a redundant Redis roundtrip. */
  rateLimit?: QuotaUsage;
}

export interface ConvertAdmissionState {
  idempotencyCtx?: IdempotencyContext;
  rateLimitHeaders: Record<string, string>;
  releaseSlot?: () => void;
}

export type ConvertAdmissionResult =
  | { response: NextResponse | Response; body?: undefined }
  | { body: MultipartRead; response?: undefined };

async function resolveConvertFormPreset(
  formData: FormData,
  userId: string,
  instanceUri: string,
  headers: Record<string, string>,
  facts: RequestFacts
): Promise<PresetFormStep> {
  const targetFormatEntry = formData.get('targetFormat');
  const rawTarget = typeof targetFormatEntry === 'string' ? targetFormatEntry.trim() : '';
  const presetIdEntry = formData.get('presetId');
  const presetId = typeof presetIdEntry === 'string' && presetIdEntry.trim() ? presetIdEntry.trim() : undefined;
  if (!presetId) {
    return { ok: true, targetFormat: rawTarget };
  }
  const resolved = await resolveConvertPreset({
    presetId,
    userId,
    callerTargetFormat: rawTarget || undefined,
  });
  if (!resolved.ok) {
    return {
      ok: false,
      parsed: {
        facts,
        problem: createProblemDetailsResponse(resolved.status, resolved.detail, instanceUri, resolved.title, undefined, headers),
      },
    };
  }
  return {
    ok: true,
    targetFormat: resolved.targetFormat,
    presetOptions: resolved.preset.options,
    presetSourceFormat: resolved.preset.sourceFormat,
  };
}

function parseConvertCallerOptions(
  formData: FormData,
  instanceUri: string,
  headers: Record<string, string>,
  facts: RequestFacts
): { ok: true; options: ConversionOptions } | { ok: false; parsed: ParsedConvertForm } {
  const optionsRaw = formData.get('options');
  if (typeof optionsRaw !== 'string' || !optionsRaw.trim()) {
    return { ok: true, options: {} };
  }
  const parsed = parseBoundedJsonField(optionsRaw);
  if (!parsed.ok) {
    return {
      ok: false,
      parsed:
        parsed.kind === 'invalid_json'
          ? {
              facts,
              problem: createProblemDetailsResponse(
                400,
                'Invalid JSON string provided in "options" field.',
                instanceUri,
                'Bad Request',
                undefined,
                headers,
                [{ name: 'options', reason: 'Must be a valid JSON object string.' }],
                { code: 'malformed_input' }
              ),
            }
          : { facts, problem: boundedJsonFieldProblem('options', parsed.kind, instanceUri, headers) },
    };
  }
  if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return {
      ok: false,
      parsed: {
        facts,
        problem: createProblemDetailsResponse(
          400,
          'The "options" field must be a valid JSON object.',
          instanceUri,
          'Bad Request',
          undefined,
          headers,
          [{ name: 'options', reason: 'Must be a JSON object.' }],
          { code: 'malformed_input' }
        ),
      },
    };
  }
  return { ok: true, options: parsed.value as ConversionOptions };
}

/** The validated input of a convert request, or the problem answer for the first thing wrong with it, with the facts read on the way. */
export async function parseConvertFormData(
  formData: FormData,
  userId: string,
  instanceUri: string,
  headers: Record<string, string>,
  textFields: readonly string[]
): Promise<ParsedConvertForm> {
  const facts: RequestFacts = {};
  const badRequest = (detail: string, code: string, fieldName: string): ParsedConvertForm => ({
    facts,
    problem: createProblemDetailsResponse(
      400,
      detail,
      instanceUri,
      'Bad Request',
      undefined,
      headers,
      [{ name: fieldName, reason: detail }],
      { code }
    ),
  });
  const file = formData.get('file');

  if (!file || typeof file === 'string' || !(file instanceof Blob)) {
    return badRequest('Missing required "file" or invalid file binary in multipart request.', 'malformed_input', 'file');
  }

  facts.bytes = file.size;
  if (file.size === 0) {
    return badRequest('File payload is empty (0 bytes).', 'malformed_input', 'file');
  }

  const sentAsFile = fileSentAsText(formData, textFields);
  if (sentAsFile) return badRequest(`The "${sentAsFile}" field must be text, not a file.`, 'malformed_input', sentAsFile);

  const presetStep = await resolveConvertFormPreset(formData, userId, instanceUri, headers, facts);
  if (!presetStep.ok) return presetStep.parsed;
  const { targetFormat, presetOptions, presetSourceFormat } = presetStep;

  if (!targetFormat) {
    return badRequest('Missing required "targetFormat" parameter.', 'malformed_input', 'targetFormat');
  }

  const sourceFormatParam = formData.get('sourceFormat');
  const explicitSource = typeof sourceFormatParam === 'string' && sourceFormatParam.trim() ? sourceFormatParam.trim() : undefined;
  const safeFilename = sanitizeNodeOutputFilename((file as File).name, 'upload');
  let sourceDef = detectUploadedSourceFormat(safeFilename, explicitSource);
  if (!explicitSource && sourceDef?.id === 'xml') {
    const prefix = new Uint8Array(await file.slice(0, ALTO_SNIFF_BYTES).arrayBuffer());
    sourceDef = promoteAltoXmlSource(sourceDef, undefined, targetFormat, prefix);
  }

  if (!sourceDef) {
    return badRequest(`Could not identify source format for file "${safeFilename}".`, 'unsupported_input', 'sourceFormat');
  }
  facts.source = sourceDef.id;

  if (presetSourceFormat && sourceDef.id !== presetSourceFormat) {
    return badRequest(`Source format "${sourceDef.id}" does not match preset source format "${presetSourceFormat}".`, 'malformed_input', 'sourceFormat');
  }

  const callerOptsStep = parseConvertCallerOptions(formData, instanceUri, headers, facts);
  if (!callerOptsStep.ok) return callerOptsStep.parsed;

  const options = presetOptions ? deepMergePresetOptions(presetOptions, callerOptsStep.options) : callerOptsStep.options;

  const tgt = targetFormat.toLowerCase().replace(/^\./, '').trim();
  const targetDef = getFormatByExtension(tgt) ?? resolveTaskDrivenTargetDef(tgt, options);
  if (!targetDef) {
    return badRequest(`Unsupported target format "${targetFormat}".`, 'unsupported_pair', 'targetFormat');
  }
  facts.target = targetDef.id;

  if (!sourceDef.targetFormats.includes(tgt) && !canConvertPair(sourceDef.id, targetDef.id, options)) {
    return badRequest(
      `Conversion from ${sourceDef.id.toUpperCase()} to ${targetDef.id.toUpperCase()} is not currently supported.${unsupportedPairGuidance(sourceDef, targetDef.id)}`,
      'unsupported_pair',
      'targetFormat'
    );
  }

  return { facts, data: { file: file as File, sourceDef, targetDef, options } };
}

function unsupportedMediaTypeResponse(instanceUri: string, rateLimitHeaders: Record<string, string>): NextResponse {
  return createProblemDetailsResponse(
    HTTP_UNSUPPORTED_MEDIA_TYPE,
    'The request body must be multipart/form-data.',
    instanceUri,
    undefined,
    undefined,
    rateLimitHeaders
  );
}

function quotaExhaustedResponse(user: User, quota: QuotaUsage, instanceUri: string): NextResponse {
  return conversionRefusalResponse(creditsUsedUp(user, quota, 1), instanceUri);
}

/**
 * The answer before the body for a caller whose credits are used up: the 400 for options that are not JSON, which never needed a
 * credit and is read only from a small body of declared length (entry 477), else the 429 with nothing of the body read.
 */
async function usedUpResponse(options: ConvertAdmissionOptions & { quota: QuotaUsage }): Promise<NextResponse> {
  const { req, user, instanceUri, state, quota } = options;
  const malformed = await malformedOptionsRefusal(
    req,
    instanceUri,
    (detail) =>
      createProblemDetailsResponse(HTTP_BAD_REQUEST, detail, instanceUri, undefined, undefined, state.rateLimitHeaders, undefined, {
        code: 'invalid_options',
      }),
    state.rateLimitHeaders
  );
  return malformed ?? quotaExhaustedResponse(user, quota, instanceUri);
}

/** Handles an `Idempotency-Key` with a prior record, preserving 200/409/422 replay before quota or slot gates. */
async function admitExistingIdempotentConvert(
  options: ConvertAdmissionOptions & { rawIdempotencyKey: string; quota: QuotaUsage }
): Promise<ConvertAdmissionResult> {
  const { req, user, instanceUri, state, rawIdempotencyKey, quota } = options;
  const { rateLimitHeaders } = state;

  if (!isMultipartBody(req)) {
    const precheck = await acquireIdempotency(req, user.id, rawIdempotencyKey, instanceUri, { parsedBody: {} });
    if (precheck.response) return { response: precheck.response };
    state.idempotencyCtx = precheck.context;
    const refusal =
      !options.sandbox && quota.remaining <= 0
        ? quotaExhaustedResponse(user, quota, instanceUri)
        : unsupportedMediaTypeResponse(instanceUri, rateLimitHeaders);
    return { response: await replyUnderKey(precheck.context, refusal, instanceUri) };
  }

  const body = await readMultipartForm(req);
  const precheck = await acquireIdempotency(req, user.id, rawIdempotencyKey, instanceUri, {
    multipartForm: body.malformed ? null : body.form,
  });
  if (precheck.response) return { response: precheck.response };

  state.idempotencyCtx = precheck.context;
  if (!options.sandbox && quota.remaining <= 0) {
    return { response: await replyUnderKey(precheck.context, quotaExhaustedResponse(user, quota, instanceUri), instanceUri) };
  }

  const slot = await acquireSyncSlot(user.id, user.tier);
  if (!slot.granted) {
    await releaseKey(precheck.context, instanceUri);
    state.idempotencyCtx = undefined;
    return { response: concurrencyLimitResponse(slot.limit, instanceUri, rateLimitHeaders) };
  }
  state.releaseSlot = slot.release;
  return { body };
}

/** Admits a fresh conversion request by checking quota, multipart Content-Type, and sync slots before reading the body. */
async function admitFreshConvert(
  options: ConvertAdmissionOptions & { rawIdempotencyKey: string | null; quota: QuotaUsage }
): Promise<ConvertAdmissionResult> {
  const { req, user, instanceUri, state, rawIdempotencyKey, quota } = options;
  const { rateLimitHeaders } = state;

  if (!options.sandbox && quota.remaining <= 0) {
    if (rawIdempotencyKey !== null && (await hasExistingIdempotencyRecord(user.id, instanceUri, rawIdempotencyKey))) {
      return admitExistingIdempotentConvert({ ...options, rawIdempotencyKey, quota });
    }
    return { response: await usedUpResponse(options) };
  }

  if (!isMultipartBody(req)) {
    if (rawIdempotencyKey === null) {
      return { response: unsupportedMediaTypeResponse(instanceUri, rateLimitHeaders) };
    }
    const precheck = await acquireIdempotency(req, user.id, rawIdempotencyKey, instanceUri, { parsedBody: {} });
    if (precheck.response) return { response: precheck.response };
    state.idempotencyCtx = precheck.context;
    return { response: await replyUnderKey(precheck.context, unsupportedMediaTypeResponse(instanceUri, rateLimitHeaders), instanceUri) };
  }

  const slot = await acquireSyncSlot(user.id, user.tier);
  if (!slot.granted) {
    if (rawIdempotencyKey !== null && (await hasExistingIdempotencyRecord(user.id, instanceUri, rawIdempotencyKey))) {
      return admitExistingIdempotentConvert({ ...options, rawIdempotencyKey, quota });
    }
    return { response: concurrencyLimitResponse(slot.limit, instanceUri, rateLimitHeaders) };
  }
  state.releaseSlot = slot.release;

  const body = await readMultipartForm(req);
  if (rawIdempotencyKey !== null) {
    const precheck = await acquireIdempotency(req, user.id, rawIdempotencyKey, instanceUri, {
      multipartForm: body.malformed ? null : body.form,
    });
    if (precheck.response) return { response: precheck.response };
    state.idempotencyCtx = precheck.context;
  }
  return { body };
}

/** Validates key syntax, runs pre-body resource gates unless replaying an existing record, and parses multipart at most once. */
export async function admitConvertRequest(options: ConvertAdmissionOptions): Promise<ConvertAdmissionResult> {
  const { req, user, instanceUri, state } = options;
  const rawIdempotencyKey = req.headers.get('idempotency-key');
  if (rawIdempotencyKey !== null) {
    const invalidKeyResponse = validateIdempotencyKeyHeader(rawIdempotencyKey, instanceUri);
    if (invalidKeyResponse) return { response: invalidKeyResponse };
  }

  const quota = options.rateLimit ?? (await redisKeyStore.getQuotaUsage(user.id));
  state.rateLimitHeaders = buildRateLimitHeaders(quota);

  if (rawIdempotencyKey !== null && (await hasExistingIdempotencyRecord(user.id, instanceUri, rawIdempotencyKey))) {
    return admitExistingIdempotentConvert({ ...options, rawIdempotencyKey, quota });
  }
  return admitFreshConvert({ ...options, rawIdempotencyKey, quota });
}
