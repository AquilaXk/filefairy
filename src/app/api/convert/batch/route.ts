import { NextRequest, NextResponse } from 'next/server';
import { admittingNewFiles } from '@/lib/api/storage-full-response';
import {
  BatchScratchWorkspace,
  MAX_BATCH_OUTPUT_BYTES,
  buildBatchZipArchive,
  createAutoCleanupFileStream,
  deduplicateBatchFilename,
  type BatchManifestEntry,
  type BatchZipEntry,
  type StagedBatchPayload,
} from '@/lib/api/batch-zip';
import { canConvertPair } from '@/lib/conversions/dispatch';
import { dispatchSyncRouteConversion } from '@/lib/queue/wait-for-job';
import { conversionDeadlineMs, syncDeadlineMs, tierMaxDeadlineMs } from '@/lib/queue/job-deadline';
import { acquireSyncSlot, concurrencyLimitResponse } from '@/lib/queue/concurrency-limit';
import { bindJobLimits } from '@/lib/conversions/job-time';
import { deadlineErrorResponse, runUnderDeadline, type DeadlineLimits } from '@/lib/api/sync-deadline';
import { payloadLimitStatus } from '@/lib/api/payload-limit';
import { fileSizeLimitProblem, withinSingleRequest } from '@/lib/api/file-size-limit';
import { getFormatByExtension } from '@/lib/registry';
import { detectUploadedSourceFormat } from '@/lib/uploaded-source-format';
import { assertNotSpoofedFile, spoofCheckRefusal } from '@/lib/security/file-guard';
import { maskServerText } from '@/lib/security/server-paths';
import { refusalCodeOf } from '@/lib/refusal-codes';
import { storageProvider } from '@/lib/storage';
import { eraseOwnedFile } from '@/lib/storage/retention-service';
import {
  ConversionOptions,
  ArchiveEntryCollisionError,
  PayloadLimitError,
  PdfPostprocessError,
  RequestAbortedError,
  UnsupportedTargetError,
  WorkerOutputMissingError,
  WORKER_OUTPUT_MISSING_DETAIL,
  typedFailureOf,
} from '@/lib/types';
import { validateApiAccess, authErrorHeaders, reserveConversionUnit, withReservedUnit } from '@/lib/api-keys/guard';
import { mayUseStorageKeyAsJobInput, STORAGE_OBJECT_NOT_FOUND } from '@/lib/api-keys/owner-access';
import { collectCustomFontStorageKeys } from '@/lib/conversions/custom-fonts';
import { baseCredits } from '@/lib/billing/credits';
import type { ReservedUnit } from '@/lib/api-keys/hand-off';
import { conversionRefusalResponse } from '@/lib/api/conversion-refusal-response';
import type { User } from '@/lib/auth/types';
import { createProblemDetailsResponse, createPdfPostprocessResponse } from '@/lib/api/problem-details';
import { queueErrorResponse } from '@/lib/api/queue-error-response';
import {
  acquireIdempotency,
  releaseKey,
  replyUnderKey,
  type IdempotencyContext,
} from '@/lib/api/with-idempotency';
import { DOWNLOAD_SECURITY_HEADERS } from '@/lib/api/content-disposition';
import { loggingOutcomes, type ConversionTrace } from '@/lib/api/conversion-outcome-log';
import { typedFailureProblem } from '@/lib/api/typed-failure-response';
import { isConversionOptionsObject } from '@/lib/conversions/options-guard';
import { legacyOptionsProblem } from '@/lib/api/legacy-request-validation';
import { boundedJsonFieldProblem, parseBoundedJsonField } from '@/lib/api/json-body-bounds';
import { isMultipartBody, readMultipartForm, releaseMultipartForm } from '@/lib/api/multipart-body';
import { conversionWarningsFields } from '@/lib/api/conversion-warnings';

export const dynamic = 'force-dynamic';

const MAX_BATCH_FILES = 100;
const HTTP_INTERNAL_SERVER_ERROR = 500;
const INTERNAL_ITEM_ERROR = 'Internal conversion error';
const BATCH_CONCURRENCY = 4;
const WARNINGS_MANIFEST_NAME = '_warnings.json';
const FAILURES_MANIFEST_NAME = '_failures.json';

interface BatchFailure {
  filename: string;
  error: string;
}

interface PlannedFile {
  file: File;
  extension: string;
  targetFormat: string;
}

interface BatchPlanResult {
  planned: PlannedFile[];
  planningFailures: BatchFailure[];
  skippedCount: number;
}

type FileConversionResult =
  | { status: 'success'; filename: string; payload: StagedBatchPayload; durationMs: number; warnings: string[]; emptyOutput: boolean }
  | { status: 'failed'; filename: string; error: string };

/**
 * The options every file of the batch is converted with, from the multipart `options` field, or the 400 that refuses
 * them: JSON that is not an object, or an object the options schema rejects (a server-only key among them).
 */
function parseBatchOptions(optionsRaw: string | null, instanceUri: string): { options: ConversionOptions } | { problem: NextResponse } {
  if (!optionsRaw) return { options: {} };
  const parsed = parseBoundedJsonField(optionsRaw);
  if (!parsed.ok) {
    return {
      problem:
        parsed.kind === 'invalid_json'
          ? createProblemDetailsResponse(400, 'Invalid JSON for options.', instanceUri, 'Bad Request')
          : boundedJsonFieldProblem('options', parsed.kind, instanceUri),
    };
  }
  if (!isConversionOptionsObject(parsed.value)) {
    return { problem: createProblemDetailsResponse(400, 'The "options" field must be a JSON object.', instanceUri, 'Bad Request') };
  }
  const problem = legacyOptionsProblem(parsed.value, instanceUri);
  return problem ? { problem } : { options: parsed.value };
}

/** The target format of each file name (and of `default`) from the `targetFormats` field: a JSON object whose values are strings. */
function parseTargetFormats(raw: string | null, instanceUri: string): { map: Map<string, string> } | { problem: NextResponse } {
  if (!raw) return { map: new Map() };
  const parsed = parseBoundedJsonField(raw);
  if (!parsed.ok) {
    return {
      problem:
        parsed.kind === 'invalid_json'
          ? createProblemDetailsResponse(400, 'Invalid JSON for targetFormats map.', instanceUri, 'Bad Request')
          : boundedJsonFieldProblem('targetFormats', parsed.kind, instanceUri),
    };
  }
  const entries =
    parsed.value !== null && typeof parsed.value === 'object' && !Array.isArray(parsed.value)
      ? Object.entries(parsed.value)
      : undefined;
  if (!entries || entries.some(([, format]) => typeof format !== 'string')) {
    return {
      problem: createProblemDetailsResponse(
        400,
        'The "targetFormats" field must be a JSON object whose values are strings.',
        instanceUri,
        'Bad Request'
      ),
    };
  }
  return { map: new Map(entries as Array<[string, string]>) };
}

/** Masks server faults and untyped crashes on batch items while keeping masked 4xx client refusal details. */
function formatBatchItemError(error: unknown): string {
  if (payloadLimitStatus(error) !== null || spoofCheckRefusal(error)) {
    return maskServerText(error instanceof Error ? error.message : String(error));
  }
  const typed = typedFailureOf(error);
  if (typed && typed.status < HTTP_INTERNAL_SERVER_ERROR) {
    return maskServerText(error instanceof Error ? error.message : String(error));
  }
  return INTERNAL_ITEM_ERROR;
}

/** The files and fields of a batch request, or the refusal for a malformed body or an invalid file count. */
async function readBatchForm(
  req: NextRequest,
  instanceUri: string
): Promise<{ files: File[]; targetFormatsRaw: string | null; optionsRaw: string | null; onError: 'fail' | 'continue' } | { refusal: Response }> {
  const body = await readMultipartForm(req);
  if (body.malformed) {
    return { refusal: createProblemDetailsResponse(400, 'Invalid or malformed multipart/form-data body.', instanceUri, 'Bad Request') };
  }
  const files = body.form.getAll('files').filter((entry): entry is File => entry instanceof Blob);
  if (files.length === 0) {
    return { refusal: createProblemDetailsResponse(400, 'No files provided for batch conversion.', instanceUri, 'Bad Request') };
  }
  if (files.length > MAX_BATCH_FILES) {
    return {
      refusal: createProblemDetailsResponse(
        400,
        `At most ${MAX_BATCH_FILES} files may be submitted in a single batch; the request has ${files.length}.`,
        instanceUri,
        'Bad Request',
        undefined,
        undefined,
        undefined,
        { code: 'too_many_files' }
      ),
    };
  }
  const onErrorRaw = body.form.get('onError');
  let onError: 'fail' | 'continue' = 'fail';
  if (onErrorRaw !== null) {
    const val = String(onErrorRaw).trim().toLowerCase();
    if (val === 'continue') {
      onError = 'continue';
    } else if (val === 'fail') {
      onError = 'fail';
    } else {
      return {
        refusal: createProblemDetailsResponse(
          400,
          'The "onError" field must be either "fail" or "continue".',
          instanceUri,
          'Bad Request'
        ),
      };
    }
  }
  return {
    files,
    targetFormatsRaw: body.form.get('targetFormats') as string | null,
    optionsRaw: body.form.get('options') as string | null,
    onError,
  };
}

function normalizeTargetFormat(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/^\./, '').trim();
  if (!cleaned) return '';
  return getFormatByExtension(cleaned)?.extension ?? cleaned;
}

function validateBatchFileSizes(files: readonly File[], user: User, instanceUri: string): NextResponse | null {
  for (const file of files) {
    if (file.size === 0) {
      return createProblemDetailsResponse(
        400,
        `Batch payload contains empty file "${file.name}". File buffer has 0 bytes.`,
        instanceUri,
        'Bad Request'
      );
    }
    const oversize = fileSizeLimitProblem(user, file.size, instanceUri);
    if (oversize) return oversize;
  }
  return null;
}

function planBatchFiles(
  files: readonly File[],
  targetFormatsMap: ReadonlyMap<string, string>,
  defaultOptions: ConversionOptions,
  onError: 'fail' | 'continue'
): BatchPlanResult {
  const planned: PlannedFile[] = [];
  const planningFailures: BatchFailure[] = [];
  let skippedCount = 0;

  for (const file of files) {
    const detected = detectUploadedSourceFormat(file.name);
    if (!detected) {
      const message = `Unsupported or unrecognized file format for "${file.name}".`;
      if (onError === 'continue') {
        planningFailures.push({ filename: file.name, error: message });
        continue;
      }
      throw new UnsupportedTargetError(message);
    }
    if (targetFormatsMap.has(file.name)) {
      const targetFormat = normalizeTargetFormat(targetFormatsMap.get(file.name) ?? '');
      if (!targetFormat || !canConvertPair(detected.extension, targetFormat, defaultOptions)) {
        const message = `Unsupported conversion from .${detected.extension} to .${targetFormat || '(empty)'}: the pair is not offered`;
        if (onError === 'continue') {
          planningFailures.push({ filename: file.name, error: message });
          continue;
        }
        throw new UnsupportedTargetError(message);
      }
      planned.push({ file, extension: detected.extension, targetFormat });
      continue;
    }
    const fallbackRaw = targetFormatsMap.get('default') ?? detected.targetFormats[0] ?? '';
    const targetFormat = normalizeTargetFormat(fallbackRaw);
    if (targetFormat && canConvertPair(detected.extension, targetFormat, defaultOptions)) {
      planned.push({ file, extension: detected.extension, targetFormat });
      continue;
    }
    if (onError === 'continue') {
      planningFailures.push({
        filename: file.name,
        error: `Unsupported conversion from .${detected.extension} to .${targetFormat || '(empty)'}: the pair is not offered`,
      });
    } else {
      skippedCount += 1;
    }
  }
  return { planned, planningFailures, skippedCount };
}

export const POST = withinSingleRequest(admittingNewFiles(loggingOutcomes('convert/batch', async function POST(req: NextRequest, trace: ConversionTrace) {
  const instanceUri = req.nextUrl?.pathname || '/api/convert/batch';
  // At most five conversions in flight for an anonymous or free caller (the slot is held until the request ends).
  let releaseSlot: (() => void) | undefined;
  let running: Promise<unknown> = Promise.resolve();
  let runningDone = true;
  let idempotencyCtx: IdempotencyContext | undefined;

  try {
    // 1. Guard check: Authenticate API key/session or enforce the anonymous IP rate limit BEFORE reading the multipart body.
    const auth = await validateApiAccess(req, {
      requiredUnits: 0,
      requiredScope: 'convert:write',
      allowAnonymous: true,
    });

    if (!auth.authorized || !auth.user) {
      return createProblemDetailsResponse(
        auth.status ?? 401,
        auth.error ?? 'Unauthorized',
        instanceUri,
        undefined,
        auth.problemType,
        authErrorHeaders(auth)
      );
    }
    trace.apiKeyId = auth.apiKey?.id;

    const rawIdempotencyKey = req.headers.get('idempotency-key');
    if (rawIdempotencyKey !== null) {
      const acquired = await acquireIdempotency(req, auth.user.id, rawIdempotencyKey, instanceUri);
      if (acquired.response) return acquired.response;
      idempotencyCtx = acquired.context;
    }

    const reply = (res: NextResponse | Response) => replyUnderKey(idempotencyCtx, res, instanceUri);

    if (!isMultipartBody(req)) {
      return await reply(
        createProblemDetailsResponse(415, 'Content-Type must be multipart/form-data.', instanceUri, 'Unsupported Media Type')
      );
    }

    const slot = await acquireSyncSlot(auth.user.id, auth.user.tier);
    if (!slot.granted) {
      return await reply(concurrencyLimitResponse(slot.limit, instanceUri));
    }
    let slotReleased = false;
    releaseSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      slot.release();
    };

    const form = await readBatchForm(req, instanceUri);
    if ('refusal' in form) {
      return await reply(form.refusal);
    }
    const { files, targetFormatsRaw, optionsRaw, onError } = form;
    trace.bytes = files.reduce((total, f) => total + f.size, 0);

    const sizeProblem = validateBatchFileSizes(files, auth.user, instanceUri);
    if (sizeProblem) return await reply(sizeProblem);

    const parsedTargets = parseTargetFormats(targetFormatsRaw, instanceUri);
    if ('problem' in parsedTargets) {
      return await reply(parsedTargets.problem);
    }

    const parsedOptions = parseBatchOptions(optionsRaw, instanceUri);
    if ('problem' in parsedOptions) {
      return await reply(parsedOptions.problem);
    }
    const defaultOptions = parsedOptions.options;
    trace.keepPrivate(files.map((f) => f.name), defaultOptions);

    const fontKeys = collectCustomFontStorageKeys(defaultOptions);
    if (fontKeys.length > 0) {
      const callerUserId = auth.user.id;
      const allowed = await Promise.all(fontKeys.map((key) => mayUseStorageKeyAsJobInput(key, callerUserId)));
      if (allowed.some((ok) => !ok)) {
        return await reply(createProblemDetailsResponse(404, STORAGE_OBJECT_NOT_FOUND, instanceUri, 'Not Found'));
      }
    }

    const { planned, planningFailures, skippedCount } = planBatchFiles(files, parsedTargets.map, defaultOptions, onError);
    if (planned.length === 0) {
      return await reply(
        createProblemDetailsResponse(
          400,
          'No convertible files matched the target format.',
          instanceUri,
          'Bad Request',
          undefined,
          undefined,
          undefined,
          {
            code: 'unsupported_pair',
            ...(planningFailures.length > 0 ? { failures: planningFailures } : {}),
          }
        )
      );
    }

    const unit = await reserveConversionUnit(auth.user, plannedCredits(planned), { rateLimit: auth.rateLimit });
    if (!unit.reserved) return await reply(conversionRefusalResponse(unit.refusal, instanceUri));
    const caller = auth.user;
    const response = await withReservedUnit(unit.reservationId, (reserved) =>
      convertPlanned({
        req,
        caller,
        planned,
        planningFailures,
        skippedCount,
        defaultOptions,
        unit: reserved,
        trace,
        onErrorPolicy: onError,
        lockLostSignal: idempotencyCtx?.lockLostSignal,
        onRunningWork: (work) => {
          runningDone = false;
          running = work.catch(() => undefined);
        },
        onRunningDone: () => {
          runningDone = true;
        },
      })
    );
    return await reply(response);
  } catch (error: unknown) {
    trace.cause = error;
    await releaseKey(idempotencyCtx, instanceUri);
    return batchErrorResponse(error, instanceUri);
  } finally {
    if (releaseSlot) {
      if (runningDone) releaseSlot();
      else void running.then(releaseSlot, releaseSlot);
    }
    if (runningDone) {
      await releaseMultipartForm(req);
    } else {
      void running.then(() => releaseMultipartForm(req), () => releaseMultipartForm(req));
    }
  }
})));

function batchErrorResponse(error: unknown, instanceUri: string): NextResponse {
  const queueProblem = queueErrorResponse(error, instanceUri);
  if (queueProblem) return queueProblem;
  const deadlineProblem = deadlineErrorResponse(error, instanceUri);
  if (deadlineProblem) return deadlineProblem;
  const spoofRefusal = spoofCheckRefusal(error);
  if (spoofRefusal) {
    return createProblemDetailsResponse(
      spoofRefusal.status,
      error instanceof Error ? error.message : String(error),
      instanceUri,
      spoofRefusal.title,
      undefined,
      undefined,
      undefined,
      { code: refusalCodeOf(error) ?? 'spoofed_file' }
    );
  }
  if (error instanceof PdfPostprocessError) {
    return createPdfPostprocessResponse(error, instanceUri);
  }
  if (error instanceof ArchiveEntryCollisionError) {
    return createProblemDetailsResponse(error.status, error.message, instanceUri, 'Archive Entry Collision', undefined, undefined, undefined, { code: error.refusalCode });
  }
  const limitStatus = payloadLimitStatus(error);
  if (limitStatus !== null) {
    return createProblemDetailsResponse(limitStatus, error instanceof Error ? error.message : String(error), instanceUri);
  }
  if (error instanceof WorkerOutputMissingError) {
    return createProblemDetailsResponse(error.status, WORKER_OUTPUT_MISSING_DETAIL, instanceUri, 'Internal Server Error');
  }
  return typedFailureProblem(error, instanceUri);
}

/** The credits a batch reserves: the cost of the class of each planned file. */
function plannedCredits(planned: readonly PlannedFile[]): number {
  return planned.reduce((total, item) => total + baseCredits(item.extension, item.targetFormat), 0);
}

interface ConvertPlannedContext {
  req: NextRequest;
  caller: User;
  planned: PlannedFile[];
  planningFailures: BatchFailure[];
  skippedCount: number;
  defaultOptions: ConversionOptions;
  unit: ReservedUnit;
  trace: ConversionTrace;
  onErrorPolicy: 'fail' | 'continue';
  lockLostSignal?: AbortSignal;
  onRunningWork?: (work: Promise<unknown>) => void;
  onRunningDone?: () => void;
}

interface BatchWorkerRunContext {
  limits: DeadlineLimits;
  caller: User;
  planned: readonly PlannedFile[];
  defaultOptions: ConversionOptions;
  onErrorPolicy: 'fail' | 'continue';
  workspace: BatchScratchWorkspace;
  transientKeys: Set<string>;
  results: FileConversionResult[];
  onRunningWork?: (work: Promise<unknown>) => void;
  onRunningDone?: () => void;
}

async function deleteTransientKeys(keys: Set<string>): Promise<void> {
  if (keys.size === 0) return;
  const list = [...keys];
  keys.clear();
  await Promise.all(list.map((key) => eraseOwnedFile(storageProvider, key).catch(() => undefined)));
}

async function runBatchWorkers(ctx: BatchWorkerRunContext): Promise<void> {
  const { limits, caller, planned, defaultOptions, onErrorPolicy, workspace, transientKeys, results, onRunningWork, onRunningDone } = ctx;
  const batchAbort = new AbortController();
  const onParentAbort = () => {
    if (!batchAbort.signal.aborted) batchAbort.abort(limits.signal.reason);
  };
  if (limits.signal.aborted) {
    batchAbort.abort(limits.signal.reason);
  } else {
    limits.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const itemLimits: DeadlineLimits = {
    timeoutMs: limits.timeoutMs,
    deadlineAt: limits.deadlineAt,
    signal: batchAbort.signal,
  };

  let nextIndex = 0;
  let totalOutputBytes = 0;
  let abortError: unknown = null;

  const worker = async () => {
    while (nextIndex < planned.length) {
      if (abortError !== null || batchAbort.signal.aborted) return;
      const idx = nextIndex++;
      const plannedItem = planned[idx];
      if (!plannedItem) return;
      const { file, extension, targetFormat } = plannedItem;

      try {
        const arrayBuffer = await file.arrayBuffer();
        if (abortError !== null || batchAbort.signal.aborted) return;
        const inputBuffer = Buffer.from(arrayBuffer);

        assertNotSpoofedFile(inputBuffer, extension, file.name);

        const startedAt = Date.now();
        const result = await dispatchSyncRouteConversion({
          inputBuffer,
          sourceFormat: extension,
          targetFormat,
          options: bindJobLimits(defaultOptions, itemLimits),
          originalFilename: file.name,
          userId: caller.id,
          tier: caller.tier,
          deferOutputRead: true,
        });
        if (abortError !== null || batchAbort.signal.aborted) {
          if (result.transientResultKey) {
            await eraseOwnedFile(storageProvider, result.transientResultKey).catch(() => undefined);
          }
          return;
        }

        const itemBytes = result.transientResultKey ? result.size : result.buffer.length;
        if (totalOutputBytes + itemBytes > MAX_BATCH_OUTPUT_BYTES) {
          if (result.transientResultKey) {
            await eraseOwnedFile(storageProvider, result.transientResultKey).catch(() => undefined);
          }
          const budgetErr = new PayloadLimitError(
            `Total batch output size exceeds the ${MAX_BATCH_OUTPUT_BYTES} byte limit.`
          );
          if (abortError === null) abortError = budgetErr;
          if (!batchAbort.signal.aborted) batchAbort.abort(budgetErr);
          return;
        }
        totalOutputBytes += itemBytes;
        if (result.transientResultKey) {
          transientKeys.add(result.transientResultKey);
        }

        const payload: StagedBatchPayload = result.transientResultKey
          ? { kind: 'storage', key: result.transientResultKey, size: itemBytes }
          : await workspace.stageBuffer(idx, result.buffer);
        const warnings = conversionWarningsFields(result).warnings ?? [];
        results[idx] = {
          status: 'success',
          filename: result.filename,
          payload,
          durationMs: Date.now() - startedAt,
          warnings,
          emptyOutput: warnings.includes('emptyOutput'),
        };
      } catch (itemErr: unknown) {
        if (limits.signal.aborted || batchAbort.signal.aborted) return;
        if (onErrorPolicy === 'fail') {
          if (abortError === null) abortError = itemErr;
          if (!batchAbort.signal.aborted) batchAbort.abort(itemErr);
          return;
        }
        results[idx] = {
          status: 'failed',
          filename: file.name,
          error: formatBatchItemError(itemErr),
        };
      }
    }
  };

  const desiredExtra = Math.max(0, Math.min(BATCH_CONCURRENCY, planned.length) - 1);
  const extraReleases: Array<() => void> = [];
  let workStarted = false;
  let extrasReleased = false;
  const releaseExtras = () => {
    if (extrasReleased) return;
    extrasReleased = true;
    while (extraReleases.length > 0) extraReleases.pop()!();
  };

  try {
    for (let i = 0; i < desiredExtra; i++) {
      limits.signal.throwIfAborted();
      const extra = await acquireSyncSlot(caller.id, caller.tier);
      if (!extra.granted) break;
      extraReleases.push(extra.release);
      limits.signal.throwIfAborted();
    }
    limits.signal.throwIfAborted();

    const workerCount = 1 + extraReleases.length;
    const work = Promise.allSettled(Array.from({ length: workerCount }, () => worker())).finally(() => {
      limits.signal.removeEventListener('abort', onParentAbort);
      releaseExtras();
    });
    workStarted = true;
    onRunningWork?.(work);
    await work;
    onRunningDone?.();
  } finally {
    if (!workStarted) {
      limits.signal.removeEventListener('abort', onParentAbort);
      releaseExtras();
    }
  }

  if (limits.signal.aborted) {
    throw limits.signal.reason;
  }
  if (abortError !== null) {
    throw abortError;
  }
}

function assembleBatchOutputs(
  planned: readonly PlannedFile[],
  results: readonly FileConversionResult[],
  planningFailures: readonly BatchFailure[]
): {
  entries: BatchZipEntry[];
  manifests: BatchManifestEntry[];
  failures: BatchFailure[];
  successfulPlanned: PlannedFile[];
  processingMs: number[];
} {
  const hasWarnings = results.some((res) => res?.status === 'success' && res.warnings.length > 0);
  const hasFailures = planningFailures.length > 0 || results.some((res) => res?.status === 'failed');

  const usedNames = new Set<string>();
  if (hasWarnings) usedNames.add(WARNINGS_MANIFEST_NAME);
  if (hasFailures) usedNames.add(FAILURES_MANIFEST_NAME);

  const entries: BatchZipEntry[] = [];
  const failures: BatchFailure[] = [...planningFailures];
  const warningEntries: { filename: string; warnings: string[]; emptyOutput: boolean }[] = [];
  const processingMs: number[] = [];
  const successfulPlanned: PlannedFile[] = [];

  for (let i = 0; i < planned.length; i++) {
    const res = results[i];
    const plannedItem = planned[i];
    if (!res || !plannedItem) continue;
    if (res.status === 'success') {
      const finalName = deduplicateBatchFilename(res.filename, usedNames);
      entries.push({ filename: finalName, payload: res.payload });
      warningEntries.push({ filename: finalName, warnings: res.warnings, emptyOutput: res.emptyOutput });
      successfulPlanned.push(plannedItem);
      processingMs.push(res.durationMs);
    } else {
      failures.push({ filename: res.filename, error: res.error });
    }
  }

  const manifests: BatchManifestEntry[] = [];
  if (hasWarnings) {
    manifests.push({
      filename: WARNINGS_MANIFEST_NAME,
      buffer: Buffer.from(JSON.stringify(warningEntries, null, 2)),
    });
  }
  if (failures.length > 0) {
    manifests.push({
      filename: FAILURES_MANIFEST_NAME,
      buffer: Buffer.from(JSON.stringify(failures, null, 2)),
    });
  }

  return { entries, manifests, failures, successfulPlanned, processingMs };
}

/**
 * Converts the planned files under one deadline and answers the archive of the converted ones. The batch is charged the credits of
 * the class of each file in the archive, and the minutes each file ran beyond the first; a file of an unknown format was never
 * planned, so it reserved nothing.
 */
async function convertPlanned(ctx: ConvertPlannedContext): Promise<NextResponse> {
  const { req, caller, planned, planningFailures, skippedCount, defaultOptions, unit, trace, onErrorPolicy, lockLostSignal, onRunningWork, onRunningDone } = ctx;
  // One deadline for the whole batch: the files' deadlines added up, never above the maximum of the tier.
  const batchDeadlineMs = syncDeadlineMs(Math.min(
    planned.reduce(
      (total, item) =>
        total +
        conversionDeadlineMs({
          tier: caller.tier,
          sourceFormat: item.extension,
          targetFormat: item.targetFormat,
          inputBytes: item.file.size,
        }),
      0
    ),
    tierMaxDeadlineMs(caller.tier)
  ));

  const workspace = new BatchScratchWorkspace();
  const transientKeys = new Set<string>();
  const results: FileConversionResult[] = new Array(planned.length);
  let workerDrain: Promise<unknown> = Promise.resolve();
  let workersSettled = true;

  try {
    const deadlineRequest = lockLostSignal
      ? { signal: AbortSignal.any([req.signal, lockLostSignal]) }
      : req;
    await runUnderDeadline(deadlineRequest, Math.max(batchDeadlineMs, 1), (limits) =>
      runBatchWorkers({
        limits,
        caller,
        planned,
        defaultOptions,
        onErrorPolicy,
        workspace,
        transientKeys,
        results,
        onRunningWork: (work) => {
          workersSettled = false;
          workerDrain = work.catch(() => undefined);
          onRunningWork?.(work);
        },
        onRunningDone: () => {
          workersSettled = true;
          onRunningDone?.();
        },
      })
    );

    if (lockLostSignal?.aborted) {
      throw new RequestAbortedError();
    }

    const { entries, manifests, failures, successfulPlanned, processingMs } = assembleBatchOutputs(
      planned,
      results,
      planningFailures
    );

    if (entries.length === 0) {
      return createProblemDetailsResponse(
        400,
        'No files were successfully converted in batch.',
        req.nextUrl?.pathname || '/api/convert/batch',
        'Bad Request',
        undefined,
        undefined,
        undefined,
        { failures }
      );
    }

    const built = await buildBatchZipArchive(workspace, entries, manifests, defaultOptions);
    await deleteTransientKeys(transientKeys);
    await workspace.removeStagedItems();

    if (lockLostSignal?.aborted) {
      throw new RequestAbortedError();
    }

    // Charge credits only for successfully converted files (refunding unused held units on partial failures)
    const batchCharge = { kind: 'batch' as const, base: plannedCredits(successfulPlanned), processingMs, apiKeyId: trace.apiKeyId, requestId: trace.requestId };
    if (failures.length > 0) {
      await unit.settle(batchCharge);
    } else {
      await unit.commit(batchCharge);
    }

    const headers = new Headers({
      'Content-Type': 'application/zip',
      ...DOWNLOAD_SECURITY_HEADERS,
      'Content-Disposition': 'attachment; filename="filefairy_batch.zip"',
      'Content-Length': built.size.toString(),
    });
    if (failures.length > 0) {
      headers.set('X-Batch-Failed-Count', String(failures.length));
    }
    if (skippedCount > 0) {
      headers.set('X-Batch-Skipped-Count', String(skippedCount));
    }

    if (built.kind === 'file') {
      const cleanupDir = workspace.takeDirectoryOwnership();
      if (!cleanupDir) {
        throw new Error('Batch scratch workspace lost directory ownership before response streaming.');
      }
      // Boundary cast: NextResponse accepts Node Readable streams at runtime though BodyInit only lists DOM streams.
      return new NextResponse(createAutoCleanupFileStream(built.zipPath, cleanupDir) as unknown as BodyInit, {
        status: 200,
        headers,
      });
    }

    return new NextResponse(new Uint8Array(built.buffer), {
      status: 200,
      headers,
    });
  } finally {
    await deleteTransientKeys(transientKeys);
    await workspace.cleanup();
    if (!workersSettled) {
      void workerDrain.finally(async () => {
        await deleteTransientKeys(transientKeys);
        await workspace.cleanup();
      });
    }
  }
}
