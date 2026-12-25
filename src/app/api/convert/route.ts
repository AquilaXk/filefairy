import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { NextRequest, NextResponse } from 'next/server';
import { admittingNewFiles } from '@/lib/api/storage-full-response';
import { dispatchSyncRouteConversion, type SyncRouteConversionResult } from '@/lib/queue/wait-for-job';
import { sanitizeNodeOutputFilename } from '@/lib/queue/graph/node-jobs';
import { conversionDeadlineMs, syncDeadlineMs } from '@/lib/queue/job-deadline';
import { acquireSyncSlot, concurrencyLimitResponse } from '@/lib/queue/concurrency-limit';
import { bindJobLimits } from '@/lib/conversions/job-time';
import { deadlineErrorResponse, runUnderDeadline } from '@/lib/api/sync-deadline';
import { payloadLimitStatus } from '@/lib/api/payload-limit';
import { DATA_URI_MAX_BYTES, withinSingleRequest } from '@/lib/api/file-size-limit';
import { bufferToBodyInit } from '@/lib/api/http-compression';
import {
  compressConversionResponse,
  createStreamedBinaryResponse,
  isStreamedRawResponse,
} from '@/lib/api/v1/convert-response';
import { storageProvider } from '@/lib/storage';
import { eraseOwnedFile } from '@/lib/storage/retention-service';
import { getFormatByExtension, getAvailableTargetFormats, unsupportedPairGuidance } from '@/lib/registry';
import { canConvertPair, resolveTaskDrivenTargetDef } from '@/lib/conversions/route-formats';
import { detectUploadedSourceFormat } from '@/lib/uploaded-source-format';
import { ALTO_SNIFF_BYTES, promoteAltoXmlSource } from '@/lib/conversions/ocr-alto-sniff';
import { assertNotSpoofedFile, spoofCheckStatus } from '@/lib/security/file-guard';
import {
  ConversionFailedError,
  ConversionOptions,
  EngineMissingError,
  type FormatDefinition,
  isUnprocessableInputError,
  PdfPostprocessError,
  RequestAbortedError,
  typedFailureOf,
  WorkerOutputMissingError,
  WORKER_OUTPUT_MISSING_DETAIL,
} from '@/lib/types';
import { validateApiAccess, authErrorHeaders, holdBaseCredits, reserveConversionUnit, withReservedUnit, type ConversionRefusal } from '@/lib/api-keys/guard';
import { mayUseStorageKeyAsJobInput, STORAGE_OBJECT_NOT_FOUND } from '@/lib/api-keys/owner-access';
import { collectCustomFontStorageKeys } from '@/lib/conversions/custom-fonts';
import { baseCredits } from '@/lib/billing/credits';
import type { ReservedUnit } from '@/lib/api-keys/hand-off';
import { conversionRefusalResponse } from '@/lib/api/conversion-refusal-response';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { malformedOptionsRefusal } from '@/lib/api/used-up-options-check';
import { DOWNLOAD_SECURITY_HEADERS, attachmentContentDisposition } from '@/lib/api/content-disposition';
import { loggingOutcomes, type ConversionTrace } from '@/lib/api/conversion-outcome-log';
import { fileSentAsText, formText, isMultipartBody, readMultipartForm, releaseMultipartForm } from '@/lib/api/multipart-body';
import type { User } from '@/lib/auth/types';
import { validatePageRangeSyntax } from '@/lib/conversions/page-range';
import {
  codedRefusal,
  createProblemDetailsResponse,
  createEngineUnavailableResponse,
  createPdfPostprocessResponse,
} from '@/lib/api/problem-details';
import { queueErrorResponse } from '@/lib/api/queue-error-response';
import {
  acquireIdempotency,
  releaseKey,
  replyUnderKey,
  type IdempotencyContext,
} from '@/lib/api/with-idempotency';
import { frameMetadataHeaders } from '@/lib/api/frame-headers';
import { conversionWarningsHeaders } from '@/lib/api/conversion-warnings';
import { droppedStreamsHeaders } from '@/lib/api/dropped-streams';
import { isConversionOptionsObject } from '@/lib/conversions/options-guard';
import { legacyOptionsProblem } from '@/lib/api/legacy-request-validation';
import { boundedJsonFieldProblem, parseBoundedJsonField } from '@/lib/api/json-body-bounds';
import { HTTP_SERVICE_UNAVAILABLE, refusalCodeOf, type ConversionRefusalCode } from '@/lib/refusal-codes';

export const dynamic = 'force-dynamic';

const UNCLASSIFIED_FAILURE = 'The conversion failed on the server.';

const refusal = codedRefusal<ConversionRefusalCode>;

const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;
const HTTP_INTERNAL_SERVER_ERROR = 500;
/** The fields read as text that change the conversion; neither may be sent as a file, which would drop it and convert without it. */
const TEXT_FIELDS = ['sourceFormat', 'options'] as const;
const TEXT_FIELD_CODES: Record<(typeof TEXT_FIELDS)[number], ConversionRefusalCode> = { sourceFormat: 'unknown_format', options: 'invalid_options' };
const MULTIPART_REQUIRED = 'The request body must be multipart/form-data.';

/** The answer for a fault of the server (500, or the 5xx its class declares): a fixed sentence, since the error can name a path or a program's output; the outcome line carries the error. */
function serverFaultAnswer(status = HTTP_INTERNAL_SERVER_ERROR): NextResponse {
  return codedRefusal(status, undefined, UNCLASSIFIED_FAILURE);
}

function payloadLimitProblemResponse(error: unknown, instanceUri: string): NextResponse | undefined {
  const limitStatus = payloadLimitStatus(error);
  if (limitStatus === null) return undefined;
  return createProblemDetailsResponse(limitStatus, error instanceof Error ? error.message : String(error), instanceUri, undefined, undefined, undefined, undefined, {
    code: refusalCodeOf(error),
  });
}

function outerConvertErrorResponse(error: unknown, instanceUri: string): NextResponse {
  if (error instanceof WorkerOutputMissingError) {
    return NextResponse.json({ success: false, error: WORKER_OUTPUT_MISSING_DETAIL }, { status: error.status });
  }
  return (
    queueErrorResponse(error, instanceUri) ??
    deadlineErrorResponse(error, instanceUri) ??
    payloadLimitProblemResponse(error, instanceUri) ??
    serverFaultAnswer()
  );
}

/** The answer for an error a conversion threw: its problem type, or the status and code its class declares. */
function conversionErrorResponse(error: unknown, instanceUri: string): NextResponse {
  const deadlineProblem = deadlineErrorResponse(error, instanceUri);
  if (deadlineProblem) return deadlineProblem;
  if (error instanceof PdfPostprocessError) {
    return createPdfPostprocessResponse(error, instanceUri);
  }
  const limitProblem = payloadLimitProblemResponse(error, instanceUri);
  if (limitProblem) {
    // A stream decodes past a size limit, an image declares more pixels than allowed, or a WOFF2 passes the codec limits: 413.
    return limitProblem;
  }
  if (error instanceof WorkerOutputMissingError) {
    // A server fault, not a verdict on the input: answer 500 without the worker's file name; the outcome line carries the error.
    return NextResponse.json({ success: false, error: WORKER_OUTPUT_MISSING_DETAIL }, { status: error.status });
  }
  const typed = typedFailureOf(error);
  if (typed === undefined) return serverFaultAnswer();
  if (error instanceof EngineMissingError && typed.status === HTTP_SERVICE_UNAVAILABLE) return createEngineUnavailableResponse(error, instanceUri);
  if (typed.status >= HTTP_INTERNAL_SERVER_ERROR) return serverFaultAnswer(typed.status);
  const message = error instanceof Error ? error.message : String(error);
  if (isUnprocessableInputError(error)) {
    // The file is intact but encrypted, password protected, DRM protected or coded with a method this engine does not
    // decode (an archive's password and method errors included), a DWG release or drawing the DWG reader refuses, or a font FontForge
    // cannot read in full: 422, not the 400 of a malformed input.
    return createProblemDetailsResponse(typed.status, message, instanceUri, undefined, undefined, undefined, undefined, { code: typed.code });
  }
  return refusal(typed.status, typed.code, message);
}

async function resolveWebConvertPair(
  file: File,
  explicitSource: string | undefined,
  targetFormat: string,
  options: ConversionOptions
): Promise<{ refusal: NextResponse; sourceId?: string } | { detectedDef: FormatDefinition; targetId: string }> {
  const safeName = sanitizeNodeOutputFilename(file.name, 'upload');
  let detectedDef = sourceFormatOf(safeName, explicitSource);
  if (!explicitSource && detectedDef?.id === 'xml') {
    const prefix = new Uint8Array(await file.slice(0, ALTO_SNIFF_BYTES).arrayBuffer());
    detectedDef = promoteAltoXmlSource(detectedDef, undefined, targetFormat, prefix);
  }
  if (!detectedDef) {
    return {
      refusal: refusal(400, 'unknown_format', `Could not determine file format from filename "${safeName}". Ensure it has a valid extension.`),
    };
  }
  const tgt = targetFormat.toLowerCase().replace(/^\./, '').trim();
  const targetDef = getFormatByExtension(tgt) ?? resolveTaskDrivenTargetDef(tgt, options);
  const availableDefs = getAvailableTargetFormats(detectedDef.id);
  const pairAllowed =
    targetDef !== undefined &&
    (availableDefs.some((d) => d.id === targetDef.id || d.extension === tgt) || canConvertPair(detectedDef.id, targetDef.id, options));
  if (!targetDef || !pairAllowed) {
    return {
      sourceId: detectedDef.id,
      refusal: refusal(
        400,
        'unsupported_pair',
        `Cannot convert from ${detectedDef.name} (.${detectedDef.extension}) to target format .${tgt}.${unsupportedPairGuidance(detectedDef, tgt)} Available targets: ${availableDefs.map((d) => d.id).join(', ')}`
      ),
    };
  }
  return { detectedDef, targetId: targetDef.id };
}
function sourceFormatOf(fileName: string, sourceFormatParam: string | undefined): FormatDefinition | undefined {
  return detectUploadedSourceFormat(fileName, sourceFormatParam);
}

export const POST = withinSingleRequest(admittingNewFiles(loggingOutcomes('convert', async function POST(req: NextRequest, trace: ConversionTrace) {
  const startTime = Date.now();
  const instanceUri = req.nextUrl?.pathname || '/api/convert';

  // 1. Guard check: Authenticate API key/session or enforce the anonymous IP rate limit, then reserve the conversion
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'convert:write',
    allowAnonymous: true,
  });

  if (!auth.authorized || !auth.user) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(
        auth.status ?? 401,
        auth.error ?? 'Unauthorized',
        instanceUri,
        undefined,
        auth.problemType,
        authErrorHeaders(auth)
      ),
      auth.rateLimit
    );
  }

  const caller = auth.user;
  trace.apiKeyId = auth.apiKey?.id;

  let idempotencyCtx: IdempotencyContext | undefined;
  try {
    const rawIdempotencyKey = req.headers.get('idempotency-key');
    if (rawIdempotencyKey !== null) {
      const acquired = await acquireIdempotency(req, caller.id, rawIdempotencyKey, instanceUri);
      if (acquired.response) return withRateLimitHeaders(acquired.response, auth.rateLimit);
      idempotencyCtx = acquired.context;
    }

    const unit = await reserveConversionUnit(caller, 1, { rateLimit: auth.rateLimit });
    if (!unit.reserved) {
      const refused = await replyUnderKey(idempotencyCtx, await refusedUnitResponse(req, unit.refusal, instanceUri), instanceUri);
      return withRateLimitHeaders(refused, auth.rateLimit);
    }
    const response = await withReservedUnit(unit.reservationId, (reserved) =>
      convertFile(req, caller, reserved, {
        instanceUri,
        startTime,
        trace,
        lockLostSignal: idempotencyCtx?.lockLostSignal,
      })
    );
    const replied = await replyUnderKey(idempotencyCtx, response, instanceUri);
    const finalResponse = isStreamedRawResponse(replied) ? await compressConversionResponse(replied, req) : replied;
    return withRateLimitHeaders(finalResponse, auth.rateLimit);
  } catch (error) {
    await releaseKey(idempotencyCtx, instanceUri);
    throw error;
  } finally {
    await releaseMultipartForm(req);
  }
})));

/**
 * The answer for a unit the guard refused. A caller whose credits are used up still gets the 400 for options that are not JSON,
 * which never needed a credit (entry 477); every other request, and every other refusal, gets the refusal as before.
 */
async function refusedUnitResponse(req: NextRequest, refused: ConversionRefusal, instanceUri: string): Promise<NextResponse> {
  if (refused.reason === 'used-up') {
    const malformed = await malformedOptionsRefusal(req, instanceUri, (detail) => refusal(400, 'invalid_options', detail));
    if (malformed) return malformed;
  }
  return conversionRefusalResponse(refused, instanceUri);
}

function parseWebConvertOptions(
  optionsRaw: string | null | undefined,
  instanceUri: string
): { options: ConversionOptions } | { refusal: NextResponse } {
  if (!optionsRaw) return { options: {} };
  const parsed = parseBoundedJsonField(optionsRaw);
  if (!parsed.ok) {
    return {
      refusal:
        parsed.kind === 'invalid_json'
          ? refusal(400, 'invalid_options', 'Invalid JSON format for "options" parameter.')
          : boundedJsonFieldProblem('options', parsed.kind, instanceUri),
    };
  }
  if (!isConversionOptionsObject(parsed.value)) {
    return { refusal: refusal(400, 'invalid_options', 'The "options" field must be a JSON object.') };
  }
  const optionsProblem = legacyOptionsProblem(parsed.value, instanceUri);
  if (optionsProblem) return { refusal: optionsProblem };
  return { options: parsed.value };
}

interface ConvertFileMeta {
  instanceUri: string;
  startTime: number;
  trace: ConversionTrace;
  lockLostSignal?: AbortSignal;
}

function assertIdempotencyLockHeld(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new RequestAbortedError();
}

function cleanupTransientSyncOutput(result: SyncRouteConversionResult): Promise<void> {
  const tasks: Array<Promise<unknown>> = [];
  if (result.transientResultKey) {
    tasks.push(eraseOwnedFile(storageProvider, result.transientResultKey).catch(() => undefined));
  }
  if (result.filePath) {
    tasks.push(fs.promises.rm(result.filePath, { force: true }).catch(() => undefined));
  }
  return Promise.all(tasks).then(() => undefined);
}

async function openLargeConvertStream(
  result: SyncRouteConversionResult
): Promise<{ source: Readable; onCleanup: () => Promise<void> } | null> {
  if (result.transientResultKey) {
    const key = result.transientResultKey;
    const stream =
      typeof storageProvider.openReadStream === 'function'
        ? ((await storageProvider.openReadStream(key)) as Readable | null)
        : null;
    if (!stream) {
      await eraseOwnedFile(storageProvider, key).catch(() => undefined);
      throw new ConversionFailedError('Worker completed conversion without a readable output stream.');
    }
    return {
      source: stream,
      onCleanup: () => eraseOwnedFile(storageProvider, key).catch(() => undefined),
    };
  }
  if (result.filePath && result.size > DATA_URI_MAX_BYTES) {
    const filePath = result.filePath;
    try {
      await fs.promises.access(filePath, fs.constants.R_OK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new WorkerOutputMissingError(path.basename(filePath));
      }
      throw err;
    }
    return {
      source: fs.createReadStream(filePath),
      onCleanup: () => fs.promises.rm(filePath, { force: true }).catch(() => undefined),
    };
  }
  return null;
}

async function customFontsOwnershipRefusal(
  options: ConversionOptions,
  userId: string,
  instanceUri: string
): Promise<NextResponse | undefined> {
  const fontKeys = collectCustomFontStorageKeys(options);
  if (fontKeys.length === 0) return undefined;
  const allowed = await Promise.all(fontKeys.map((key) => mayUseStorageKeyAsJobInput(key, userId)));
  if (allowed.some((ok) => !ok)) {
    return createProblemDetailsResponse(404, STORAGE_OBJECT_NOT_FOUND, instanceUri, 'Not Found');
  }
  return undefined;
}

function normalizeAndValidatePages(options: ConversionOptions, trace: ConversionTrace): NextResponse | undefined {
  if (!options.pages && options.page) {
    options.pages = String(options.page);
  }
  if (!options.pages) return undefined;
  try {
    validatePageRangeSyntax(options.pages);
    return undefined;
  } catch (err: unknown) {
    trace.cause = err;
    return refusal(422, refusalCodeOf(err), err instanceof Error ? err.message : String(err));
  }
}

async function buildAndCommitConvertResponse(params: {
  result: SyncRouteConversionResult;
  unit: ReservedUnit;
  detectedDef: FormatDefinition;
  targetId: string;
  base: number;
  startTime: number;
  conversionStartedAt: number;
  trace: ConversionTrace;
  lockLostSignal?: AbortSignal;
}): Promise<NextResponse> {
  const { result, unit, detectedDef, targetId, base, startTime, conversionStartedAt, trace, lockLostSignal } = params;
  let openedStream: { source: Readable; onCleanup: () => Promise<void> } | null = null;
  try {
    assertIdempotencyLockHeld(lockLostSignal);

    const responseHeaders: Record<string, string> = {
      'Content-Type': result.mimeType,
      ...DOWNLOAD_SECURITY_HEADERS,
      'Content-Disposition': attachmentContentDisposition(result.filename),
      'X-Conversion-Time-Ms': (Date.now() - startTime).toString(),
      ...frameMetadataHeaders(result),
      ...droppedStreamsHeaders(result),
      ...conversionWarningsHeaders(result),
    };

    // Past the conversion every error is a fault of the server, whatever its words say. The answer is built before the unit is
    // committed, so an answer that cannot be built is not charged.
    openedStream = await openLargeConvertStream(result);
    const answer = openedStream
      ? createStreamedBinaryResponse({
          source: openedStream.source,
          size: result.size,
          headers: responseHeaders,
          onCleanup: openedStream.onCleanup,
        })
      : new NextResponse(bufferToBodyInit(result.buffer), {
          status: 200,
          headers: {
            ...responseHeaders,
            'Content-Length': result.size.toString(),
          },
        });
    await unit.commit({ from: detectedDef.id, to: targetId, base, processingMs: Date.now() - conversionStartedAt, apiKeyId: trace.apiKeyId, requestId: trace.requestId });
    return answer;
  } catch (err) {
    if (openedStream) {
      if (!openedStream.source.destroyed) openedStream.source.destroy();
      await openedStream.onCleanup();
    } else {
      await cleanupTransientSyncOutput(result);
    }
    throw err;
  }
}

/** Converts the file of an authenticated request whose unit is reserved; the unit is charged only once the conversion succeeded. */
async function convertFile(
  req: NextRequest,
  caller: User,
  unit: ReservedUnit,
  { instanceUri, startTime, trace, lockLostSignal }: ConvertFileMeta
): Promise<NextResponse> {
  // At most five conversions in flight for an anonymous or free caller (the slot is held until the request ends).
  let releaseSlot: (() => void) | undefined;
  try {
    if (!isMultipartBody(req)) {
      return refusal(HTTP_UNSUPPORTED_MEDIA_TYPE, 'multipart_required', MULTIPART_REQUIRED);
    }

    const slot = await acquireSyncSlot(caller.id, caller.tier);
    if (!slot.granted) {
      return concurrencyLimitResponse(slot.limit, instanceUri);
    }
    releaseSlot = slot.release;
    const body = await readMultipartForm(req);
    if (body.malformed) {
      trace.cause = body.malformed;
      return refusal(400, 'multipart_required', MULTIPART_REQUIRED);
    }
    const formData = body.form;
    const file = formData.get('file');
    const targetFormat = formText(formData, 'targetFormat');
    const optionsRaw = formText(formData, 'options');

    trace.target = targetFormat ? getFormatByExtension(targetFormat)?.extension : undefined;
    if (!(file instanceof File)) {
      return refusal(400, 'file_required', 'Missing required "file" in multipart request.');
    }
    trace.bytes = file.size;

    if (file.size === 0) {
      return refusal(400, 'empty_file', 'Conversion payload is empty. File buffer has 0 bytes.');
    }

    const sentAsFile = fileSentAsText(formData, TEXT_FIELDS);
    if (sentAsFile) {
      return refusal(400, TEXT_FIELD_CODES[sentAsFile], `The "${sentAsFile}" field must be text, not a file.`);
    }

    if (!targetFormat) {
      return refusal(400, 'target_required', 'Missing required "targetFormat" parameter.');
    }

    const parsedOptions = parseWebConvertOptions(optionsRaw, instanceUri);
    if ('refusal' in parsedOptions) return parsedOptions.refusal;
    const options = parsedOptions.options;

    const resolved = await resolveWebConvertPair(file, formText(formData, 'sourceFormat')?.trim() || undefined, targetFormat, options);
    if ('refusal' in resolved) {
      if (resolved.sourceId) trace.source = resolved.sourceId;
      return resolved.refusal;
    }
    const { detectedDef, targetId } = resolved;
    trace.source = detectedDef.id;

    const fontRefusal = await customFontsOwnershipRefusal(options, caller.id, instanceUri);
    if (fontRefusal) return fontRefusal;

    // The unit was reserved for one credit before the formats were known; the rest of the cost of this pair is held now.
    const base = baseCredits(detectedDef.id, targetId);
    const short = await holdBaseCredits(unit, caller, base);
    if (short) return conversionRefusalResponse(short, instanceUri);

    const inboundFilename = sanitizeNodeOutputFilename(file.name, 'upload');
    trace.keepPrivate(inboundFilename, options);

    const pageRefusal = normalizeAndValidatePages(options, trace);
    if (pageRefusal) return pageRefusal;

    const arrayBuffer = await file.arrayBuffer();
    const inputBuffer = Buffer.from(arrayBuffer);

    // Validate file integrity against spoofed extensions fail-closed
    try {
      assertNotSpoofedFile(inputBuffer, detectedDef.id, inboundFilename);
    } catch (err: unknown) {
      trace.cause = err;
      return refusal(spoofCheckStatus(err), refusalCodeOf(err) ?? 'spoofed_file', (err instanceof Error && err.message) || 'File spoofing detected.');
    }

    // Perform conversion via the shared dispatcher (native engines first, in-process where valid)
    const deadlineMs = syncDeadlineMs(
      conversionDeadlineMs({
        tier: caller.tier,
        sourceFormat: detectedDef.id,
        targetFormat: targetId,
        inputBytes: inputBuffer.length,
      })
    );
    let result: Awaited<ReturnType<typeof dispatchSyncRouteConversion>>;
    const conversionStartedAt = Date.now();
    const deadlineRequest = lockLostSignal
      ? { signal: AbortSignal.any([req.signal, lockLostSignal]) }
      : req;
    try {
      result = await runUnderDeadline(deadlineRequest, deadlineMs, (limits) =>
        dispatchSyncRouteConversion({
          inputBuffer,
          sourceFormat: detectedDef.id,
          targetFormat: targetId,
          options: bindJobLimits(options, limits),
          originalFilename: inboundFilename,
          userId: caller.id,
          tier: caller.tier,
          keepFileBacked: true,
          deferOutputRead: 'above-data-uri',
        })
      );
    } catch (error: unknown) {
      trace.cause = error;
      return conversionErrorResponse(error, instanceUri);
    }

    return await buildAndCommitConvertResponse({
      result,
      unit,
      detectedDef,
      targetId,
      base,
      startTime,
      conversionStartedAt,
      trace,
      lockLostSignal,
    });
  } catch (error: unknown) {
    trace.cause = error;
    return outerConvertErrorResponse(error, instanceUri);
  } finally {
    releaseSlot?.();
    await releaseMultipartForm(req);
  }
}
