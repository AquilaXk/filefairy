import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { isMultipartBody, readMultipartForm } from '@/lib/api/multipart-body';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { currentJobDeadlineSettings } from '@/lib/queue/job-deadline';
import {
  IdempotencyStore,
  getIdempotencyStore,
  isValidIdempotencyKey,
  buildScopedKey,
  computeFingerprint,
  compareCodeUnits,
  hashStream,
  wantsRawResponse,
  AcquireResult,
  StoredResponse,
} from './idempotency';
import { PROBLEM_TYPE_BASE } from '@/lib/refusal-codes';
import { createLogger } from '../logger';

const log = createLogger('api/with-idempotency');

export const IDEMPOTENCY_KEY_REUSED_PROBLEM_TYPE = `${PROBLEM_TYPE_BASE}idempotency-key-reused`;
export const IDEMPOTENCY_KEY_IN_FLIGHT_PROBLEM_TYPE = `${PROBLEM_TYPE_BASE}idempotency-key-in-flight`;
export const IDEMPOTENCY_RESPONSE_NOT_KEPT_PROBLEM_TYPE = `${PROBLEM_TYPE_BASE}idempotency-response-not-kept`;

/**
 * The most body bytes of an answer that the store keeps. Every record sits in memory for 24 hours (Redis runs with a memory limit and
 * no eviction, so one large record makes every write fail, the accounts and billing included), and an answer is replayed to a client
 * that lost it, which needs the reference to the result and not the result: a stored file is fetched by its id or its download URL.
 */
export const IDEMPOTENCY_MAX_STORED_BODY_BYTES = 256 * 1024;

/** How long the lock of a `respondOnce` key lasts, matching its 60s crash-recovery contract. */
const LOCK_TTL_MS = 60_000;
const HEARTBEAT_INTERVAL_MS = 20_000;
/** Times a store is asked to record an answer before the lock is kept or released; the record is the same each time, so a repeat of the call is safe. */
const RECORD_ATTEMPTS = 3;
const RECORD_RETRY_DELAY_MS = 50;

function defaultSyncLockTtlMs(): number {
  return Math.max(150_000, currentJobDeadlineSettings().syncMaxMs + 30_000);
}

function maxLockExtensionMs(): number {
  return Math.max(180_000, currentJobDeadlineSettings().syncMaxMs + 60_000);
}

function setOwnField(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function normalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(normalizeJsonValue);
  }
  const src = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(src).sort(compareCodeUnits)) {
    if (Object.hasOwn(src, key)) {
      setOwnField(sorted, key, normalizeJsonValue(src[key]));
    }
  }
  return sorted;
}

/**
 * Extracts non-file fields and hashes file blobs from multipart form data.
 */
async function extractFormDataFingerprint(formData: FormData): Promise<{
  bodyWithoutFile: Record<string, unknown>;
  fileSha256: string;
}> {
  const bodyWithoutFile: Record<string, unknown> = Object.create(null);
  const fileBlobs: { name?: string; type?: string; blob: Blob }[] = [];

  for (const [key, value] of formData.entries()) {
    if (typeof value === 'object' && value && 'stream' in value) {
      const blob = value as Blob & { name?: unknown };
      const name = typeof blob.name === 'string' ? blob.name : undefined;
      const type = typeof blob.type === 'string' ? blob.type : undefined;
      fileBlobs.push({ name, type, blob });
      if (key === 'file') {
        setOwnField(bodyWithoutFile, '_file', { name, type, size: blob.size });
      } else {
        setOwnField(bodyWithoutFile, key, { _isBlob: true, name, type, size: blob.size });
      }
    } else if (Object.hasOwn(bodyWithoutFile, key)) {
      const existing = bodyWithoutFile[key];
      if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        setOwnField(bodyWithoutFile, key, [existing, value]);
      }
    } else {
      setOwnField(bodyWithoutFile, key, value);
    }
  }

  let fileSha256 = '';
  if (fileBlobs.length > 0) {
    const hashes: string[] = [];
    for (const f of fileBlobs) {
      if (f.blob.size > 0) {
        hashes.push(await hashStream(f.blob.stream() as ReadableStream<Uint8Array>));
      } else {
        hashes.push('');
      }
    }
    fileSha256 = hashes.join(':');
  }

  return { bodyWithoutFile, fileSha256 };
}

/**
 * Parses JSON or text request bodies for fingerprinting.
 */
async function extractJsonFingerprint(req: NextRequest | Request): Promise<{
  bodyWithoutFile: unknown;
  fileSha256: string;
}> {
  try {
    const text = await req.text();
    if (!text || text.trim().length === 0) {
      return { bodyWithoutFile: Object.create(null), fileSha256: '' };
    }
    try {
      const parsed = JSON.parse(text);
      return { bodyWithoutFile: normalizeJsonValue(parsed), fileSha256: '' };
    } catch {
      const rawObj: Record<string, unknown> = Object.create(null);
      setOwnField(rawObj, '_raw', text);
      return { bodyWithoutFile: rawObj, fileSha256: '' };
    }
  } catch {
    return { bodyWithoutFile: Object.create(null), fileSha256: '' };
  }
}

/**
 * Extracts the body fields excluding 'file' and hashes the 'file' stream for fingerprinting.
 */
export async function extractFingerprintData(req: NextRequest | Request): Promise<{
  bodyWithoutFile: unknown;
  fileSha256: string;
}> {
  if (isMultipartBody(req)) {
    try {
      const m = await readMultipartForm(req);
      if (m.malformed) return { bodyWithoutFile: {}, fileSha256: '' };
      return await extractFormDataFingerprint(m.form);
    } catch {
      return { bodyWithoutFile: {}, fileSha256: '' };
    }
  }

  return extractJsonFingerprint(req);
}

/**
 * Resolves early responses for mismatched fingerprints, in-flight locks, or cached replays.
 */
export function handleAcquireOutcome(
  acquireResult: AcquireResult,
  instanceUri: string
): NextResponse | null {
  if (acquireResult.status === 'mismatched_fingerprint') {
    return createProblemDetailsResponse(
      422,
      'An idempotency key was reused with a different request payload or parameters.',
      instanceUri,
      'Unprocessable Entity',
      IDEMPOTENCY_KEY_REUSED_PROBLEM_TYPE
    );
  }

  if (acquireResult.status === 'in_flight') {
    return createProblemDetailsResponse(
      409,
      'A request with this idempotency key is currently in-flight. Please retry later.',
      instanceUri,
      'Conflict',
      IDEMPOTENCY_KEY_IN_FLIGHT_PROBLEM_TYPE,
      { 'Retry-After': String(acquireResult.retryAfterSeconds || 1) }
    );
  }

  if (acquireResult.status === 'completed') {
    const stored = acquireResult.response;
    if (stored.omittedBodyBytes !== undefined) return responseNotKept(stored, instanceUri);
    const headers = new Headers(stored.headers);
    headers.set('Idempotent-Replayed', 'true');
    const isNullBodyStatus =
      stored.status === 204 || stored.status === 205 || stored.status === 304;
    let responseBody: BodyInit | null = stored.body;
    if (isNullBodyStatus) {
      responseBody = null;
    } else if (stored.isBase64) {
      responseBody = new Uint8Array(Buffer.from(stored.body, 'base64'));
    }
    return new NextResponse(responseBody, {
      status: stored.status,
      headers,
    });
  }

  return null;
}

/** The answer to a repeat whose first answer was too large to keep: the request ran once, and the result is fetched by its id. */
function responseNotKept(stored: StoredResponse, instanceUri: string): NextResponse {
  const fileId = stored.headers['x-file-id'];
  return createProblemDetailsResponse(
    409,
    `The first request with this idempotency key was completed, and its answer of ${stored.omittedBodyBytes} bytes is too large to replay.` +
      (fileId ? ` Fetch the result with the file id ${fileId}.` : ' Fetch the result from the files of the account.'),
    instanceUri,
    'Conflict',
    IDEMPOTENCY_RESPONSE_NOT_KEPT_PROBLEM_TYPE,
    { 'Idempotent-Replayed': 'true' },
    undefined,
    { originalStatus: stored.status, ...(fileId ? { fileId } : {}) }
  );
}

/**
 * The part of an answer that the store keeps. A JSON answer that carries its result inline (`dataUri`) is kept without it when it
 * does not fit: the result is stored under the download URL the answer names, so the replay is still an answer the client can use.
 * Any other answer over the limit is kept as its size only.
 */
function storableBody(body: string, isBase64: boolean, byteLength: number): { body: string; isBase64: boolean; omittedBodyBytes?: number } {
  if (byteLength <= IDEMPOTENCY_MAX_STORED_BODY_BYTES) return { body, isBase64 };
  if (!isBase64) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as { dataUri?: unknown }).dataUri === 'string') {
        const { dataUri: _inline, ...rest } = parsed as Record<string, unknown>;
        const slim = JSON.stringify(rest);
        if (Buffer.byteLength(slim) <= IDEMPOTENCY_MAX_STORED_BODY_BYTES) return { body: slim, isBase64 };
      }
    } catch {
      // Not JSON: kept as its size only.
    }
  }
  return { body: '', isBase64, omittedBodyBytes: byteLength };
}

async function readBoundedBinaryBody(res: Response): Promise<{ base64: string; byteLength: number }> {
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      base64: buf.length <= IDEMPOTENCY_MAX_STORED_BODY_BYTES ? buf.toString('base64') : '',
      byteLength: buf.length,
    };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let kept = true;
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (kept) {
        if (total > IDEMPOTENCY_MAX_STORED_BODY_BYTES) {
          kept = false;
          chunks.length = 0;
        } else {
          chunks.push(value);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  return {
    base64: kept ? Buffer.concat(chunks, total).toString('base64') : '',
    byteLength: total,
  };
}

/**
 * Stores a successful or client-error response in the idempotency store.
 * Returns false when the lock was lost or another record superseded this key.
 */
export async function storeCompletedResponse(
  store: IdempotencyStore,
  scopedKey: string,
  fingerprint: string,
  res: NextResponse | Response,
  lockToken?: string
): Promise<boolean> {
  const contentType = res.headers.get('content-type') || '';
  const hasContentEncoding = Boolean(res.headers.get('content-encoding'));
  const isBinary =
    hasContentEncoding ||
    (!contentType.includes('json') &&
      !contentType.includes('text') &&
      !contentType.includes('problem'));
  const clHeader = res.headers.get('content-length');
  const declaredLength = clHeader !== null && /^\d+$/.test(clHeader.trim()) ? Number(clHeader.trim()) : null;

  let kept: ReturnType<typeof storableBody>;
  if (isBinary && declaredLength !== null && declaredLength > IDEMPOTENCY_MAX_STORED_BODY_BYTES) {
    kept = storableBody('', true, declaredLength);
  } else {
    const clonedRes = res.clone();
    if (isBinary) {
      const binary = await readBoundedBinaryBody(clonedRes);
      kept = storableBody(binary.base64, true, binary.byteLength);
    } else {
      const text = await clonedRes.text();
      kept = storableBody(text, false, Buffer.byteLength(text));
    }
  }

  const headersRecord: Record<string, string> = {};
  res.headers.forEach((val, key) => {
    if (key.toLowerCase() !== 'idempotent-replayed') {
      headersRecord[key] = val;
    }
  });

  return store.complete(
    scopedKey,
    fingerprint,
    {
      status: res.status,
      headers: headersRecord,
      ...kept,
    },
    86400000,
    lockToken
  );
}

export interface IdempotencyContext {
  scopedKey: string;
  fingerprint: string;
  store: IdempotencyStore;
  /** Signal aborted immediately if background lock renewal detects lock loss or exceeds the lease horizon. */
  lockLostSignal?: AbortSignal;
  /** Records the response; returns false if the lock was lost or the key was superseded. */
  complete: (res: NextResponse | Response) => Promise<boolean>;
  /** Removes the lock of this call, and nothing else: the lock of a later run that took the key, or a recorded answer, stays. */
  abort: () => Promise<void>;
  /** Marks the lock of this call as kept until it ends, so a repeat that meets it is turned away like one that meets a running request. */
  keepLock: () => Promise<void>;
}

export interface AcquireIdempotencyResult {
  response?: NextResponse | Response;
  context?: IdempotencyContext;
}

export interface AcquireIdempotencyOptions {
  /** The store to lock in; the process-wide one when absent. */
  store?: IdempotencyStore;
  /**
   * The JSON body of `req`, when the caller already read it: it is fingerprinted as it is and the request is not read
   * again. A caller that reduces a body which is not an object to an empty one gives all such bodies one fingerprint,
   * which only matters for an answer that is stored, and a caller does that only for actions that refuse such a body.
   */
  parsedBody?: unknown;
  /** Pre-parsed multipart FormData (or `null` when malformed) so callers do not clone and parse multipart bodies twice. */
  multipartForm?: FormData | null;
  /** Optional initial lock lease duration; defaults to at least `syncMaxMs + 30_000`. */
  lockTtlMs?: number;
}

async function resolveFingerprintInput(
  req: NextRequest | Request,
  { parsedBody, multipartForm }: Pick<AcquireIdempotencyOptions, 'parsedBody' | 'multipartForm'>
): Promise<{ bodyWithoutFile: unknown; fileSha256: string }> {
  if (multipartForm !== undefined) {
    if (multipartForm === null) return { bodyWithoutFile: {}, fileSha256: '' };
    return extractFormDataFingerprint(multipartForm);
  }
  if (parsedBody !== undefined) {
    return { bodyWithoutFile: parsedBody, fileSha256: '' };
  }
  if (isMultipartBody(req)) {
    try {
      const m = await readMultipartForm(req);
      if (m.malformed) return { bodyWithoutFile: {}, fileSha256: '' };
      return await extractFormDataFingerprint(m.form);
    } catch {
      return { bodyWithoutFile: {}, fileSha256: '' };
    }
  }
  return extractFingerprintData(req.clone());
}

/** Validates `Idempotency-Key` header syntax without reading the request body, returning 400 Problem Details when invalid. */
export function validateIdempotencyKeyHeader(rawKey: string, instanceUri: string): NextResponse | null {
  if (isValidIdempotencyKey(rawKey)) return null;
  return createProblemDetailsResponse(
    400,
    'Idempotency-Key header must contain 1 to 255 printable ASCII characters.',
    instanceUri,
    'Bad Request'
  );
}

/** Reports whether the active store already holds a live record for `(userId, instanceUri, rawKey)`. */
export async function hasExistingIdempotencyRecord(
  userId: string,
  instanceUri: string,
  rawKey: string,
  store?: IdempotencyStore
): Promise<boolean> {
  const scopedKey = buildScopedKey(userId, instanceUri, rawKey);
  const activeStore = store || getIdempotencyStore();
  if (typeof activeStore.getRecord !== 'function') return false;
  return (await activeStore.getRecord(scopedKey)) !== null;
}

/** Acquires idempotency lock or returns early replay/conflict response. */
export async function acquireIdempotency(
  req: NextRequest | Request,
  userId: string,
  rawKey: string,
  instanceUri: string,
  { store, parsedBody, multipartForm, lockTtlMs }: AcquireIdempotencyOptions = {}
): Promise<AcquireIdempotencyResult> {
  const invalidKey = validateIdempotencyKeyHeader(rawKey, instanceUri);
  if (invalidKey) {
    return { response: invalidKey };
  }

  const { bodyWithoutFile, fileSha256 } = await resolveFingerprintInput(req, { parsedBody, multipartForm });
  const fingerprint = computeFingerprint(req.method, instanceUri, bodyWithoutFile, fileSha256, wantsRawResponse(req));
  const scopedKey = buildScopedKey(userId, instanceUri, rawKey);
  const activeStore = store || getIdempotencyStore();

  const effectiveLockTtlMs = lockTtlMs ?? defaultSyncLockTtlMs();
  const maxHorizonMs = maxLockExtensionMs();
  const lockToken = crypto.randomUUID();
  const acquireResult = await activeStore.acquire(scopedKey, fingerprint, effectiveLockTtlMs, lockToken);
  const earlyResponse = handleAcquireOutcome(acquireResult, instanceUri);
  if (earlyResponse) {
    return { response: earlyResponse };
  }

  const acquiredAt = Date.now();
  const lockLostController = new AbortController();
  let consecutiveExtendErrors = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  const stopHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };
  const markLockLost = (reason: string) => {
    stopHeartbeat();
    if (!lockLostController.signal.aborted) {
      lockLostController.abort(new Error(reason));
    }
  };
  if (typeof activeStore.extendLock === 'function') {
    heartbeatTimer = setInterval(() => {
      if (Date.now() - acquiredAt >= maxHorizonMs) {
        markLockLost('Idempotency lock exceeded maximum lease horizon.');
        return;
      }
      void activeStore
        .extendLock?.(scopedKey, lockToken, effectiveLockTtlMs)
        .then((extended) => {
          if (!extended) {
            markLockLost('Idempotency lock was lost while processing.');
            return;
          }
          consecutiveExtendErrors = 0;
        })
        .catch(() => {
          consecutiveExtendErrors += 1;
          if (consecutiveExtendErrors >= 2) {
            markLockLost('Idempotency lock renewal failed repeatedly.');
          }
        });
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref?.();
  }

  return {
    context: {
      scopedKey,
      fingerprint,
      store: activeStore,
      lockLostSignal: lockLostController.signal,
      complete: async (res: NextResponse | Response) => {
        stopHeartbeat();
        if (res.status >= 500) {
          await activeStore.releaseLock(scopedKey, lockToken);
          return true;
        }
        return storeCompletedResponse(activeStore, scopedKey, fingerprint, res, lockToken);
      },
      abort: async () => {
        stopHeartbeat();
        await activeStore.releaseLock(scopedKey, lockToken);
      },
      keepLock: async () => {
        stopHeartbeat();
        await activeStore.keepLock(scopedKey, lockToken);
      },
    },
  };
}

/** What `respondOnce` does with the lock of a key when the store cannot record the answer the handler gave. */
export type AfterFailedRecord = 'keep-lock' | 'release';

export interface RespondOnceOptions extends Pick<AcquireIdempotencyOptions, 'parsedBody'> {
  /**
   * `keep-lock` for an action that creates something a second run would create again (a job, an upload session): the
   * lock stays, and a repeat gets the same 409 and one-second `Retry-After` as a repeat that meets a running request.
   * The lock bounds the repeats for the minute it lasts; a repeat sent after that runs the action again. `release` for an action whose repeat finds the
   * state the first run left and answers from it, as `complete` does: the next repeat runs the action and gets that
   * answer.
   */
  afterFailedRecord: AfterFailedRecord;
}

/**
 * Runs `handler` once per `Idempotency-Key` of `scopeUserId` on this route (IETF Idempotency-Key header draft). A repeat
 * of the same request gets the first answer, so a client may send it again after a network error and learns what the
 * first one created; a repeat while the first runs gets 409 with `Retry-After`. Only a success is kept: after a refusal
 * the same request may be sent again. Without the header the handler just runs.
 *
 * Once the handler returned, its answer is returned even when the store cannot record it. The store is asked three
 * times, and `afterFailedRecord` says what happens to the lock when all fail. A handler that threw, or answered with a
 * refusal, releases the key. A release removes only the lock this call took (compare-and-delete on a random value, as
 * the Redis lock pattern does), so a call that outlived its lock never removes the lock of the run that took the key
 * after it, and a recorded answer is never removed. A release that fails is logged; the lock then ends when its time
 * runs out.
 */
export async function respondOnce(
  req: NextRequest | Request,
  scopeUserId: string,
  instanceUri: string,
  handler: (lockLostSignal?: AbortSignal) => Promise<Response>,
  { parsedBody, afterFailedRecord }: RespondOnceOptions
): Promise<Response> {
  const rawKey = req.headers.get('idempotency-key');
  if (rawKey === null) return handler();
  const { response, context } = await acquireIdempotency(req, scopeUserId, rawKey, instanceUri, {
    parsedBody,
    lockTtlMs: LOCK_TTL_MS,
  });
  if (!context) return response as Response;
  let res: Response;
  try {
    res = await handler(context.lockLostSignal);
  } catch (error) {
    await settleLock(context, 'release', instanceUri);
    throw error;
  }
  if (!res.ok) {
    await settleLock(context, 'release', instanceUri);
    return res;
  }
  if (!(await recordAnswer(context, res, instanceUri))) await settleLock(context, afterFailedRecord, instanceUri);
  return res;
}

/**
 * The refusals a request gets from what it carries and nothing else, so that sending it again gets the same one: a body
 * that is malformed or not valid (400, 422), too large (413), or of a type the route does not take (415). Every other
 * refusal depends on the state of the account or the store (a quota that is spent for now, 429; a file that is not stored
 * yet, 404; a rate limit, a slot, a service), so the same request may succeed later and must not be answered from a record.
 */
const REPLAYED_REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 413, 415, 422]);

/**
 * The answer of a route that took its key with `acquireIdempotency` and settles it itself. A success and a refusal that
 * only the request causes (`REPLAYED_REFUSAL_STATUSES`) are kept and replayed; any other answer releases the key, so the
 * same request may be sent again. An answer the store cannot record keeps the lock (`keep-lock`) when it is a success, since
 * a repeat would create and charge again. The answer is returned whatever the store does. Without a key it just returns `res`.
 */
export async function replyUnderKey(context: IdempotencyContext | undefined, res: Response, instanceUri: string): Promise<Response> {
  if (!context) return res;
  if (!res.ok && !REPLAYED_REFUSAL_STATUSES.has(res.status)) await settleLock(context, 'release', instanceUri);
  else if (!(await recordAnswer(context, res, instanceUri))) await settleLock(context, res.ok ? 'keep-lock' : 'release', instanceUri);
  return res;
}

/** Releases the key of `context` for a request that ends without an answer to keep; a store that fails is logged and changes nothing. */
export async function releaseKey(context: IdempotencyContext | undefined, instanceUri: string): Promise<void> {
  if (context) await settleLock(context, 'release', instanceUri);
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Asks the store to record `res` up to RECORD_ATTEMPTS times; false when lock was lost, key superseded, or all attempts threw. */
async function recordAnswer(context: IdempotencyContext, res: Response, instanceUri: string): Promise<boolean> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= RECORD_ATTEMPTS; attempt++) {
    try {
      const recorded = await context.complete(res);
      if (recorded) return true;
      log.warn(`[idempotency] Refused to record the answer of ${instanceUri}: lock was lost or the key was superseded.`);
      return false;
    } catch (error) {
      lastError = error;
      if (attempt < RECORD_ATTEMPTS) await delay(RECORD_RETRY_DELAY_MS * attempt);
    }
  }
  log.warn(`[idempotency] Could not record the answer of ${instanceUri}; the answer is returned without a replay:`, { error: lastError });
  return false;
}

/** Releases or keeps the lock of this call, whatever the store does: the answer or the error the caller is about to give must not change. */
async function settleLock(context: IdempotencyContext, how: AfterFailedRecord, instanceUri: string): Promise<void> {
  try {
    await (how === 'release' ? context.abort() : context.keepLock());
  } catch (error) {
    const outcome = how === 'release' ? 'release the idempotency key' : 'mark the idempotency key as kept';
    log.warn(`[idempotency] Could not ${outcome} of ${instanceUri}; it ends when its lock expires:`, { error: error });
  }
}
