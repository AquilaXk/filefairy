import { NextRequest, NextResponse } from 'next/server';
import { admittingNewFiles } from '@/lib/api/storage-full-response';
import { validateApiAccess, authErrorHeaders, reserveConversionUnit, withReservedUnit } from '@/lib/api-keys/guard';
import {
  assertSandboxBufferAllowed,
  assertSandboxStoredObjectAllowed,
  MAX_SANDBOX_FILE_BYTES,
  SandboxFileRejectedError,
  withSandboxHeader,
} from '@/lib/api-keys/sandbox-hashes';
import { mayUseStorageKeyAsJobInput, STORAGE_OBJECT_NOT_FOUND } from '@/lib/api-keys/owner-access';
import { collectCustomFontStorageKeys } from '@/lib/conversions/custom-fonts';
import { storageProvider } from '@/lib/storage';
import { baseCredits } from '@/lib/billing/credits';
import type { ReservedUnit } from '@/lib/api-keys/hand-off';
import { conversionRefusalResponse } from '@/lib/api/conversion-refusal-response';
import { loggingOutcomes, type ConversionTrace } from '@/lib/api/conversion-outcome-log';
import { formText, releaseMultipartForm } from '@/lib/api/multipart-body';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { sanitizeNodeOutputFilename } from '@/lib/queue/graph/node-jobs';
import { getLiveWorkerEngines, isQueueOnlyWebMode } from '@/lib/queue/worker-presence';
import { EngineVersionNotOfferedError } from '@/lib/conversions/engine-errors';
import type { EngineId } from '@/lib/conversions/engine-ids';
import { resolveEffectiveWebhook } from '@/lib/security/ssrf';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { buildRateLimitHeaders } from '@/lib/api/rate-limit';
import { SYNC_CONVERSION_MAX_BYTES, withinSingleRequest } from '@/lib/api/file-size-limit';
import { validateOrProblem, ConversionOptionsSchema } from '@/lib/api/contracts';
import { releaseKey, replyUnderKey } from '@/lib/api/with-idempotency';
import { wantsRawResponse } from '@/lib/api/idempotency';
import { resolveEngineChoice } from '@/worker/engine-registry';
import {
  HTTP_BAD_REQUEST,
  admitConvertRequest,
  parseConvertFormData,
  type ConvertAdmissionState,
} from '@/lib/api/v1/convert-validation';
import {
  executeSyncConversion,
  queueReservedConversion,
  type ReservedConversion,
} from '@/lib/api/v1/convert-service';
import { createLogger } from '@/lib/logger';
import type { ConversionOptions } from '@/lib/types';
import {
  buildJsonConversionResponse,
  buildRawConversionResponse,
  compressConversionResponse,
  errorResponseForConvert,
  type ConversionAnswer,
} from '@/lib/api/v1/convert-response';

export const dynamic = 'force-dynamic';

const log = createLogger('v1/convert');

/** The fields of the form that are read as text and change the conversion or where its result goes; none of them may be sent as a file. */
const TEXT_FIELDS = ['targetFormat', 'sourceFormat', 'options', 'webhookUrl', 'webhookSecret', 'presetId'] as const;

async function convertAuthRefusal(
  auth: Awaited<ReturnType<typeof validateApiAccess>>,
  instanceUri: string
): Promise<NextResponse> {
  let headers = authErrorHeaders(auth);
  if (auth.user) {
    if (auth.rateLimit) {
      headers = { ...buildRateLimitHeaders(auth.rateLimit), ...headers };
    } else {
      try {
        const userQuota = await redisKeyStore.getQuotaUsage(auth.user.id);
        headers = { ...buildRateLimitHeaders(userQuota), ...headers };
      } catch (quotaError) {
        // The quota headers are a courtesy: the guard's rejection stands without them.
        log.error('Quota headers left out of a rejection, the quota lookup failed', { error: quotaError });
      }
    }
  }
  return withSandboxHeader(
    createProblemDetailsResponse(
      auth.status ?? 401,
      auth.error ?? 'Unauthorized',
      instanceUri,
      undefined,
      auth.problemType,
      headers
    ),
    auth.sandbox
  );
}

async function validateSandboxUpload(
  file: File,
  userId: string,
  instanceUri: string,
  rateLimitHeaders: Record<string, string>
): Promise<{ buffer: Buffer } | { refusal: NextResponse }> {
  if (file.size > MAX_SANDBOX_FILE_BYTES) {
    return {
      refusal: createProblemDetailsResponse(
        413,
        `Sandbox files may not exceed ${MAX_SANDBOX_FILE_BYTES} bytes (5 MiB).`,
        instanceUri,
        'Payload Too Large',
        undefined,
        rateLimitHeaders,
        undefined,
        { code: 'sandbox_file_too_large' }
      ),
    };
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  try {
    await assertSandboxBufferAllowed(userId, buffer);
    return { buffer };
  } catch (err) {
    if (err instanceof SandboxFileRejectedError) {
      return {
        refusal: createProblemDetailsResponse(
          err.status,
          err.message,
          instanceUri,
          err.status === 413 ? 'Payload Too Large' : 'Forbidden',
          undefined,
          rateLimitHeaders,
          undefined,
          { code: err.code }
        ),
      };
    }
    throw err;
  }
}

function formatOfferedVersions(offeredVersions: readonly string[]): string {
  if (offeredVersions.length === 0) return 'no live worker advertises a version for it';
  if (offeredVersions.length === 1) return `the live worker version is ${offeredVersions[0]}`;
  return `the live worker versions are ${offeredVersions.join(', ')}`;
}

/**
 * In `queue-only` mode, validates a requested `engineVersion` against live worker engine snapshots
 * BEFORE quota reservation or job enqueueing so unoffered versions fail closed with HTTP 422.
 */
async function assertLiveWorkerEngineVersion(engine: EngineId, requestedVersion: string): Promise<void> {
  const fleet = await getLiveWorkerEngines();
  const liveEntry = fleet?.get(engine);
  if (!liveEntry?.installed) {
    throw new EngineVersionNotOfferedError(
      `Engine '${engine}' has no live worker offering version ${requestedVersion}.`,
      engine,
      undefined
    );
  }
  let offeredVersions: string[] = [];
  if (liveEntry.versions && liveEntry.versions.length > 0) {
    offeredVersions = liveEntry.versions.map((entry) => entry.version);
  } else if (liveEntry.version !== undefined) {
    offeredVersions = [liveEntry.version];
  }
  if (offeredVersions.includes(requestedVersion)) return;
  const defaultVersion =
    (liveEntry.versions?.find((entry) => entry.default) ?? liveEntry.versions?.[0])?.version ?? liveEntry.version;
  const availableText = formatOfferedVersions(offeredVersions);
  throw new EngineVersionNotOfferedError(
    `Engine '${engine}' has no live worker offering version ${requestedVersion}: ${availableText}.`,
    engine,
    defaultVersion
  );
}

function validateConvertOptionsSchema(
  options: ConversionOptions | undefined,
  instanceUri: string,
  rateLimitHeaders: Record<string, string>
): NextResponse | undefined {
  if (!options || Object.keys(options).length === 0) return undefined;
  const optionsValidation = validateOrProblem(ConversionOptionsSchema, options, instanceUri);
  if (optionsValidation.ok) return undefined;
  for (const [header, value] of Object.entries(rateLimitHeaders)) {
    optionsValidation.response.headers.set(header, value);
  }
  return optionsValidation.response;
}

async function authorizeCustomFontsForConvert(
  options: ConversionOptions,
  userId: string,
  sandbox: boolean,
  instanceUri: string,
  rateLimitHeaders: Record<string, string>
): Promise<NextResponse | undefined> {
  const fontKeys = collectCustomFontStorageKeys(options);
  if (fontKeys.length === 0) return undefined;
  const allowed = await Promise.all(fontKeys.map((key) => mayUseStorageKeyAsJobInput(key, userId)));
  if (allowed.some((ok) => !ok)) {
    return createProblemDetailsResponse(404, STORAGE_OBJECT_NOT_FOUND, instanceUri, 'Not Found', undefined, rateLimitHeaders);
  }
  if (!sandbox) return undefined;
  try {
    for (const key of fontKeys) {
      await assertSandboxStoredObjectAllowed(storageProvider, key, userId);
    }
    return undefined;
  } catch (err) {
    if (err instanceof SandboxFileRejectedError) {
      return createProblemDetailsResponse(
        err.status,
        err.message,
        instanceUri,
        err.status === 413 ? 'Payload Too Large' : 'Forbidden',
        undefined,
        rateLimitHeaders,
        undefined,
        { code: err.code }
      );
    }
    throw err;
  }
}

async function resolveValidatedEngineChoice(
  sourceId: string,
  targetId: string,
  options: ConversionOptions
): Promise<void> {
  const queueOnlyMode = isQueueOnlyWebMode();
  const engineChoice = await resolveEngineChoice(sourceId, targetId, options, {
    checkLocalInstall: !queueOnlyMode,
  });
  if (queueOnlyMode && engineChoice?.version !== undefined) {
    await assertLiveWorkerEngineVersion(engineChoice.engine, engineChoice.version);
  }
}

export const POST = withinSingleRequest(admittingNewFiles(loggingOutcomes('v1/convert', async function POST(req: NextRequest, trace: ConversionTrace) {
  const startTime = Date.now();
  const instanceUri = req.nextUrl?.pathname || '/api/v1/convert';

  // 1. Guard check: Authenticate and enforce 'convert:write' scope
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:write', allowSandbox: true });
  if (!auth.authorized || !auth.user) {
    return convertAuthRefusal(auth, instanceUri);
  }
  trace.apiKeyId = auth.apiKey?.id;

  // At most five conversions in flight (queued plus running) for an anonymous or free caller. The slot is held until
  // the request ends; an asynchronous handoff stays counted through the job it queues.
  const state: ConvertAdmissionState = { rateLimitHeaders: {} };
  try {
    const admission = await admitConvertRequest({
      req,
      user: auth.user,
      instanceUri,
      state,
      sandbox: Boolean(auth.sandbox),
      rateLimit: auth.rateLimit,
    });
    if (admission.response) {
      return withSandboxHeader(await compressConversionResponse(admission.response, req), auth.sandbox);
    }

    const { body } = admission;
    const { idempotencyCtx, rateLimitHeaders } = state;
    // Only a success is kept under the key, and the answer stands whatever the idempotency store does: a store failure after
    // a conversion was charged must not turn its success into an error the client would retry, and pay for again.
    // The canonical uncompressed answer is stored under the idempotency key first, then compressed per request Accept-Encoding.
    const reply = async (res: NextResponse | Response) => {
      const recorded = await replyUnderKey(idempotencyCtx, res, instanceUri);
      return withSandboxHeader(await compressConversionResponse(recorded, req), auth.sandbox);
    };

    if (body.malformed) {
      trace.cause = body.malformed;
      return reply(createProblemDetailsResponse(HTTP_BAD_REQUEST, 'The request body is not well-formed multipart/form-data.', instanceUri, undefined, undefined, rateLimitHeaders));
    }
    const formData = body.form;
    const validation = await parseConvertFormData(formData, auth.user.id, instanceUri, rateLimitHeaders, TEXT_FIELDS);
    Object.assign(trace, validation.facts);
    if (!validation.data) return reply(validation.problem);

    const { file, sourceDef, targetDef, options } = validation.data;

    // Validate conversion options against SSOT JSON Schema contract BEFORE reserving quota
    const optionsProblem = validateConvertOptionsSchema(options, instanceUri, rateLimitHeaders);
    if (optionsProblem) return reply(optionsProblem);

    // An engine the pair does not list, or a version that is not installed, is refused before anything is reserved.
    await resolveValidatedEngineChoice(sourceDef.id, targetDef.id, options);

    const fontRefusal = await authorizeCustomFontsForConvert(
      options,
      auth.user.id,
      Boolean(auth.sandbox),
      instanceUri,
      rateLimitHeaders
    );
    if (fontRefusal) return reply(fontRefusal);

    trace.keepPrivate(sanitizeNodeOutputFilename(file.name, 'upload'), options);

    const webhookUrlParam = formText(formData, 'webhookUrl')?.trim() || undefined;
    const webhookSecretParam = formText(formData, 'webhookSecret')?.trim() || undefined;
    const resolvedWebhook = resolveEffectiveWebhook(
      webhookUrlParam,
      webhookSecretParam,
      auth.apiKey?.webhookUrl,
      auth.apiKey?.webhookSecret,
      auth.apiKey?.id
    );
    if (resolvedWebhook.error) {
      return reply(
        createProblemDetailsResponse(
          400,
          resolvedWebhook.error,
          instanceUri,
          'Bad Request',
          undefined,
          rateLimitHeaders
        )
      );
    }
    const { webhookUrl: effectiveWebhookUrl, webhookSecret: effectiveWebhookSecret, webhookKeyId } = resolvedWebhook;

    let validatedSandboxBuffer: Buffer | undefined;
    if (auth.sandbox) {
      const checked = await validateSandboxUpload(file, auth.user.id, instanceUri, rateLimitHeaders);
      if ('refusal' in checked) return reply(checked.refusal);
      validatedSandboxBuffer = checked.buffer;
    }

    // Phase 1: Atomically reserve quota unit BEFORE CPU-intensive conversion (waived in sandbox mode)
    const unit = await reserveConversionUnit(auth.user, baseCredits(sourceDef.id, targetDef.id), {
      sandbox: Boolean(auth.sandbox),
      rateLimit: auth.rateLimit,
    });
    if (!unit.reserved) return reply(conversionRefusalResponse(unit.refusal, instanceUri));

    const conversion: ReservedConversion = {
      req,
      user: auth.user,
      sandbox: Boolean(auth.sandbox),
      validatedBuffer: validatedSandboxBuffer,
      file,
      sourceDef,
      targetDef,
      options,
      webhookUrl: effectiveWebhookUrl,
      webhookSecret: effectiveWebhookSecret,
      webhookKeyId,
      rateLimitHeaders,
      instanceUri,
      startTime,
      reply,
      trace,
      lockLostSignal: idempotencyCtx?.lockLostSignal,
    };
    return await withReservedUnit(unit.reservationId, (reserved) => convertReserved(conversion, reserved));
  } catch (err: unknown) {
    trace.cause = err;
    await releaseKey(state.idempotencyCtx, instanceUri);
    if (err instanceof AuthStoreUnavailableError) throw err;
    return withSandboxHeader(errorResponseForConvert(err, instanceUri, state.rateLimitHeaders), auth.sandbox);
  } finally {
    state.releaseSlot?.();
    await releaseMultipartForm(req);
  }
})));

/**
 * Converts a request whose unit is reserved. A synchronous conversion is charged once its result is stored, recorded and
 * its answer built, the last step that can fail, so no error answers a charged conversion.
 */
async function convertReserved(c: ReservedConversion, unit: ReservedUnit): Promise<NextResponse | Response> {
  const preferHeader = c.req.headers.get('prefer') || '';
  const isPreferAsync = preferHeader.toLowerCase().includes('respond-async');
  if (isPreferAsync || c.file.size > SYNC_CONVERSION_MAX_BYTES) {
    return queueReservedConversion(c, unit);
  }
  return executeSyncConversion(c, unit, answerOfConversion);
}

/** The answer of a finished synchronous conversion: the raw bytes when asked for, else JSON with a data URI for a small result. */
function answerOfConversion(req: NextRequest, a: ConversionAnswer): NextResponse {
  // Check if raw binary is requested (Zero-Heap: skip base64 serialization completely)
  const wantsRaw = wantsRawResponse(req);
  return wantsRaw ? buildRawConversionResponse(a) : buildJsonConversionResponse(a);
}
