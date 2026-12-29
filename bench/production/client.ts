/**
 * HTTP client of the production probe. One request goes out with a timeout, never follows a redirect, reads at most
 * MAX_RESPONSE_BYTES and puts the API key in `x-api-key` only for the paths the probe itself names, so a key cannot be
 * sent to a host or a path a response made up. Every message that leaves this module has the key taken out.
 *
 * The request helpers (timeout, manual redirect, bounded read, secret scrubbing) follow scripts/run-canary-probe.mjs.
 */
import { API_KEY_ENV, HEALTH_TIMEOUT_MS, MAX_RESPONSE_BYTES, REQUEST_TIMEOUT_MS } from './config';

export class MissingApiKeyError extends Error {
  constructor() {
    super(`${API_KEY_ENV} is not set; the production probe refuses to run without its API key`);
    this.name = 'MissingApiKeyError';
  }
}

/** The key from the environment, trimmed; throws without printing anything of the environment when it is absent. */
export function readApiKey(env: Readonly<Record<string, string | undefined>>): string {
  const key = env[API_KEY_ENV]?.trim();
  if (key === undefined || key === '') throw new MissingApiKeyError();
  return key;
}

export function scrubSecret(text: string, secret: string): string {
  return secret === '' ? text : text.split(secret).join('[REDACTED]');
}

/** A request that got no answer: a network failure, a timeout, a redirect or a body past the cap. */
export class TransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransportError';
  }
}

/** Non-retryable transport error (response size cap violation or invalid HTTP Range framing). */
class FatalTransportError extends TransportError {
  constructor(message: string) {
    super(message);
    this.name = 'FatalTransportError';
  }
}

/** Default threshold above which `ProbeClient.download` switches proactively to HTTP 206 Range chunks (16 MiB). */
export const RANGE_DOWNLOAD_THRESHOLD_BYTES = 16 * 1024 * 1024;
/** Default size of each HTTP Range chunk (16 MiB). */
export const RANGE_DOWNLOAD_CHUNK_BYTES = 16 * 1024 * 1024;
/** Default per-chunk wall-clock timeout so a stalled TCP stream recovers quickly instead of burning the full request budget. */
export const RANGE_DOWNLOAD_CHUNK_TIMEOUT_MS = 120_000;
/** Default bounded retries per Range chunk (or single-GET transport drop). */
export const RANGE_DOWNLOAD_MAX_RETRIES = 3;
/** Default base backoff delay in milliseconds between transient download retries. */
export const RANGE_DOWNLOAD_RETRY_DELAY_MS = 1_000;

export interface DownloadOptions {
  /** Expected total byte length announced by the server; enables proactive Range-chunked fetch at or above `rangeThresholdBytes`. */
  readonly expectedSize?: number | null;
  /** Byte size of each HTTP Range chunk (default 16 MiB). */
  readonly chunkBytes?: number;
  /** Minimum `expectedSize` to proactively use HTTP 206 Range chunks (default 16 MiB). */
  readonly rangeThresholdBytes?: number;
  /** Per-request / per-chunk timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** Maximum retries per chunk or transient GET failure (default 3). */
  readonly maxRetries?: number;
  /** Base retry backoff delay in milliseconds (default 1000). */
  readonly retryDelayMs?: number;
}

export interface Reply {
  status: number;
  headers: Headers;
  body: Buffer;
  /** Milliseconds from the start of the request to the last byte of the body. */
  ms: number;
}

export interface RawRequestOptions {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: BodyInit | Buffer | Uint8Array;
  /** When true, attaches `x-api-key` to the request. Defaults to false (fail-closed) unless noted. */
  auth?: boolean;
  timeoutMs?: number;
}

export interface RawReply {
  status: number;
  headers: Headers;
  body: Buffer;
  durationMs: number;
}

export interface JsonReply<T = unknown> extends RawReply {
  json: T | null;
  parseError?: string;
}

export interface MultipartRequestOptions {
  headers?: Record<string, string>;
  /** Defaults to true for authenticated multipart API endpoints; pass false for unauthenticated refusal checks. */
  auth?: boolean;
  timeoutMs?: number;
  idempotencyKey?: string;
  prefer?: string;
  accept?: string;
  origin?: string;
}

const STORAGE_PATH = '/api/storage/file/';
const JOB_ID = /^[A-Za-z0-9_.-]{1,128}$/;

export interface ConvertRequest {
  bytes: Buffer;
  filename: string;
  sourceFormat: string;
  targetFormat: string;
  /** Ask for a queued job (`Prefer: respond-async`) even for a file the synchronous route would take. */
  respondAsync: boolean;
  /** Request inline binary bytes (`Accept: application/octet-stream`) on synchronous conversions to avoid separate download/delete RTTs. */
  rawSync?: boolean;
}

const CONTENT_RANGE_PATTERN = /^bytes (\d+)-(\d+)\/(\d+)$/;

interface ParsedContentRange {
  readonly start: number;
  readonly end: number;
  readonly total: number;
}

function parseContentRange(header: string | null): ParsedContentRange | null {
  if (header === null) return null;
  const match = CONTENT_RANGE_PATTERN.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) return null;
  if (start < 0 || end < start || end >= total || total <= 0) return null;
  return { start, end, total };
}

function parsePositiveHeaderInt(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function sleepDelay(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));
}

async function readBounded(response: Response, maxBytes: number = MAX_RESPONSE_BYTES, onChunk?: (chunk: Buffer) => void): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const parts: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new FatalTransportError(`response exceeded ${MAX_RESPONSE_BYTES} bytes`);
      }
      const buf = Buffer.from(value);
      onChunk?.(buf);
      parts.push(buf);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts, total);
}

/** A multipart body as bytes with its content type, so the request carries a Content-Length (the convert route answers 411 without one). */
async function multipartBody(request: ConvertRequest): Promise<{ body: Buffer; contentType: string }> {
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(request.bytes)]), request.filename);
  form.set('targetFormat', request.targetFormat);
  form.set('sourceFormat', request.sourceFormat);
  const serialised = new Response(form);
  return { body: Buffer.from(await serialised.arrayBuffer()), contentType: serialised.headers.get('content-type') ?? 'multipart/form-data' };
}

export interface ProbeResponseEvent {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly body: Buffer;
}

export interface ProbeClientOptions {
  /** Optional passive observer invoked on every completed HTTP response (zero overhead when unset). */
  readonly onResponse?: (ev: ProbeResponseEvent) => void;
}

export class ProbeClient {
  readonly baseUrl: string;
  onResponse?: (ev: ProbeResponseEvent) => void;

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
    options?: ProbeClientOptions
  ) {
    const parsed = new URL(baseUrl);
    const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
    if (parsed.username !== '' || parsed.password !== '') throw new Error('the base URL must not carry credentials');
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) throw new Error('the base URL must be https (http only for a loopback host)');
    this.baseUrl = parsed.origin;
    this.onResponse = options?.onResponse;
  }

  /** `text` with the key taken out; every detail the probe records goes through it. */
  scrub(text: string): string {
    return scrubSecret(text, this.apiKey);
  }

  private async request(path: string, init: RequestInit, timeoutMs: number, withKey: boolean): Promise<Reply> {
    const headers = new Headers(init.headers);
    if (withKey) headers.set('x-api-key', this.apiKey);
    const startedAt = performance.now();
    try {
      const response = await fetch(`${this.baseUrl}${path}`, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      const body = await readBounded(response);
      return { status: response.status, headers: response.headers, body, ms: performance.now() - startedAt };
    } catch (error) {
      if (error instanceof TransportError) throw new TransportError(scrubSecret(error.message, this.apiKey));
      const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : '';
      throw new TransportError(scrubSecret(`${error instanceof Error ? error.message : String(error)}${cause}`, this.apiKey));
    }
  }

  /** The readiness probe, without the key: with a key the route answers the detailed view, which only loopback callers may read. */
  health(): Promise<Reply> {
    return this.request('/api/health', { method: 'GET' }, HEALTH_TIMEOUT_MS, false);
  }

  /** The advertised catalogue, public. */
  formats(): Promise<Reply> {
    return this.request('/api/formats', { method: 'GET' }, HEALTH_TIMEOUT_MS * 2, false);
  }

  async convert(request: ConvertRequest): Promise<Reply> {
    const { body, contentType } = await multipartBody(request);
    const accept = request.rawSync === true && !request.respondAsync ? 'application/octet-stream' : 'application/json';
    const headers: Record<string, string> = { 'content-type': contentType, accept };
    if (request.respondAsync) headers.prefer = 'respond-async';
    return this.request('/api/v1/convert', { method: 'POST', headers, body: new Uint8Array(body) }, REQUEST_TIMEOUT_MS, true);
  }

  job(jobId: string): Promise<Reply> {
    if (!JOB_ID.test(jobId)) throw new TransportError('the server named a job id that is not one');
    return this.request(`/api/v1/jobs/${jobId}`, { method: 'GET', headers: { accept: 'application/json' } }, HEALTH_TIMEOUT_MS * 2, true);
  }

  /**
   * Reads a stored result; only a path under the storage route is fetched.
   * Large outputs (`>= 16 MiB` when `expectedSize` is known) use bounded HTTP `206 Partial Content` Range chunks with
   * per-chunk retries and `Content-Range` / `ETag` verification; smaller outputs use a single GET and resume via Range
   * if the stream drops mid-transfer. Non-200/206 server errors (404/410/5xx) fail closed immediately without retrying.
   */
  download(downloadUrl: string, options?: DownloadOptions): Promise<Reply> {
    const safePath = storagePath(downloadUrl);
    return this.downloadValidated(safePath, options);
  }

  private wrapTransportError(error: unknown): TransportError {
    if (error instanceof FatalTransportError) return new FatalTransportError(scrubSecret(error.message, this.apiKey));
    if (error instanceof TransportError) return new TransportError(scrubSecret(error.message, this.apiKey));
    const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : '';
    return new TransportError(scrubSecret(`${error instanceof Error ? error.message : String(error)}${cause}`, this.apiKey));
  }

  private async downloadValidated(safePath: string, options?: DownloadOptions): Promise<Reply> {
    const expectedSize = options?.expectedSize ?? null;
    const rangeThresholdBytes = options?.rangeThresholdBytes ?? RANGE_DOWNLOAD_THRESHOLD_BYTES;
    const chunkBytes = Math.max(1, options?.chunkBytes ?? RANGE_DOWNLOAD_CHUNK_BYTES);
    const maxRetries = Math.max(0, options?.maxRetries ?? RANGE_DOWNLOAD_MAX_RETRIES);
    const retryDelayMs = Math.max(0, options?.retryDelayMs ?? RANGE_DOWNLOAD_RETRY_DELAY_MS);
    const chunkTimeoutMs = options?.timeoutMs ?? Math.min(REQUEST_TIMEOUT_MS, RANGE_DOWNLOAD_CHUNK_TIMEOUT_MS);
    const singleTimeoutMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const startedAt = performance.now();

    if (expectedSize !== null && expectedSize > MAX_RESPONSE_BYTES) {
      throw new TransportError(`response exceeded ${MAX_RESPONSE_BYTES} bytes`);
    }
    if (expectedSize !== null && Number.isSafeInteger(expectedSize) && expectedSize >= rangeThresholdBytes) {
      return this.downloadRanged(safePath, {
        totalSize: expectedSize,
        initialParts: [],
        offset: 0,
        initialHeaders: null,
        expectedEtag: null,
        chunkBytes,
        chunkTimeoutMs,
        maxRetries,
        retryDelayMs,
        startedAt,
      });
    }
    return this.downloadSingleWithResume(safePath, {
      chunkBytes,
      chunkTimeoutMs,
      singleTimeoutMs,
      maxRetries,
      retryDelayMs,
      startedAt,
    });
  }

  private async downloadSingleWithResume(
    safePath: string,
    cfg: {
      chunkBytes: number;
      chunkTimeoutMs: number;
      singleTimeoutMs: number;
      maxRetries: number;
      retryDelayMs: number;
      startedAt: number;
    }
  ): Promise<Reply> {
    for (let attempt = 0; ; attempt++) {
      const partialParts: Buffer[] = [];
      let partialBytes = 0;
      let responseHeaders: Headers | null = null;
      let responseStatus = 0;
      try {
        const response = await fetch(`${this.baseUrl}${safePath}`, {
          method: 'GET',
          headers: { 'x-api-key': this.apiKey },
          redirect: 'manual',
          signal: AbortSignal.timeout(cfg.singleTimeoutMs),
        });
        responseStatus = response.status;
        responseHeaders = response.headers;
        const body = await readBounded(response, MAX_RESPONSE_BYTES, (chunk) => {
          partialParts.push(chunk);
          partialBytes += chunk.length;
        });
        return { status: response.status, headers: response.headers, body, ms: performance.now() - cfg.startedAt };
      } catch (error) {
        const wrapped = this.wrapTransportError(error);
        if (wrapped instanceof FatalTransportError) throw wrapped;
        const resumableTotal =
          responseStatus === 200 &&
          responseHeaders !== null &&
          (responseHeaders.get('accept-ranges') ?? '').toLowerCase().includes('bytes')
            ? parsePositiveHeaderInt(responseHeaders.get('content-length'))
            : null;
        if (resumableTotal !== null && resumableTotal <= MAX_RESPONSE_BYTES && partialBytes > 0 && partialBytes < resumableTotal) {
          return this.downloadRanged(safePath, {
            totalSize: resumableTotal,
            initialParts: partialParts,
            offset: partialBytes,
            initialHeaders: responseHeaders,
            expectedEtag: responseHeaders?.get('etag') ?? null,
            chunkBytes: cfg.chunkBytes,
            chunkTimeoutMs: cfg.chunkTimeoutMs,
            maxRetries: cfg.maxRetries,
            retryDelayMs: cfg.retryDelayMs,
            startedAt: cfg.startedAt,
          });
        }
        if (attempt >= cfg.maxRetries) throw wrapped;
        await sleepDelay(cfg.retryDelayMs * 2 ** attempt);
      }
    }
  }

  private async downloadRanged(
    safePath: string,
    state: {
      totalSize: number;
      initialParts: Buffer[];
      offset: number;
      initialHeaders: Headers | null;
      expectedEtag: string | null;
      chunkBytes: number;
      chunkTimeoutMs: number;
      maxRetries: number;
      retryDelayMs: number;
      startedAt: number;
    }
  ): Promise<Reply> {
    const parts: Buffer[] = [...state.initialParts];
    let offset = state.offset;
    let firstHeaders = state.initialHeaders;
    let expectedEtag = state.expectedEtag;
    let totalRetries = 0;
    const maxTotalRetries = Math.max(state.maxRetries * 4, 12);

    while (offset < state.totalSize) {
      const targetEnd = Math.min(state.totalSize - 1, offset + state.chunkBytes - 1);
      const outcome = await this.fetchVerifiedRangeChunk(safePath, {
        offset,
        targetEnd,
        totalSize: state.totalSize,
        expectedEtag,
        timeoutMs: state.chunkTimeoutMs,
        maxRetries: state.maxRetries,
        retryDelayMs: state.retryDelayMs,
        remainingTotalRetries: maxTotalRetries - totalRetries,
        startedAt: state.startedAt,
      });
      if (outcome.kind === 'reply') return outcome.reply;
      totalRetries += outcome.retriesUsed;
      if (firstHeaders === null) firstHeaders = outcome.headers;
      if (expectedEtag === null && outcome.etag !== null) expectedEtag = outcome.etag;
      parts.push(...outcome.parts);
      offset = outcome.nextOffset;
    }

    const headers = new Headers(firstHeaders ?? undefined);
    headers.delete('content-range');
    headers.set('content-length', String(state.totalSize));
    return {
      status: 200,
      headers,
      body: Buffer.concat(parts, state.totalSize),
      ms: performance.now() - state.startedAt,
    };
  }

  private async fetchVerifiedRangeChunk(
    safePath: string,
    req: {
      offset: number;
      targetEnd: number;
      totalSize: number;
      expectedEtag: string | null;
      timeoutMs: number;
      maxRetries: number;
      retryDelayMs: number;
      remainingTotalRetries: number;
      startedAt: number;
    }
  ): Promise<
    | { kind: 'reply'; reply: Reply }
    | { kind: 'chunk'; parts: Buffer[]; nextOffset: number; headers: Headers; etag: string | null; retriesUsed: number }
  > {
    const chunkParts: Buffer[] = [];
    let cursor = req.offset;
    let chunkRetries = 0;
    let headers: Headers | null = null;
    let etag: string | null = req.expectedEtag;

    while (cursor <= req.targetEnd) {
      const attemptParts: Buffer[] = [];
      let attemptBytes = 0;
      let expectedSliceBytes = req.targetEnd - cursor + 1;
      try {
        const response = await fetch(`${this.baseUrl}${safePath}`, {
          method: 'GET',
          headers: { 'x-api-key': this.apiKey, range: `bytes=${cursor}-${req.targetEnd}` },
          redirect: 'manual',
          signal: AbortSignal.timeout(req.timeoutMs),
        });
        if (response.status === 200 && req.offset === 0 && cursor === 0) {
          const body = await readBounded(response, MAX_RESPONSE_BYTES);
          return { kind: 'reply', reply: { status: 200, headers: response.headers, body, ms: performance.now() - req.startedAt } };
        }
        if (response.status >= 400) {
          const body = await readBounded(response, MAX_RESPONSE_BYTES);
          return { kind: 'reply', reply: { status: response.status, headers: response.headers, body, ms: performance.now() - req.startedAt } };
        }
        if (response.status !== 206) {
          await response.body?.cancel().catch(() => undefined);
          throw new FatalTransportError(`unexpected HTTP ${response.status} during ranged download at byte ${cursor}`);
        }
        const parsedRange = parseContentRange(response.headers.get('content-range'));
        if (
          parsedRange === null ||
          parsedRange.total > MAX_RESPONSE_BYTES ||
          parsedRange.total !== req.totalSize ||
          parsedRange.start !== cursor ||
          parsedRange.end > req.targetEnd
        ) {
          await response.body?.cancel().catch(() => undefined);
          throw new FatalTransportError(`invalid Content-Range "${response.headers.get('content-range') ?? ''}" for bytes ${cursor}-${req.targetEnd}/${req.totalSize}`);
        }
        const responseEtag = response.headers.get('etag');
        if (etag !== null && responseEtag !== null && responseEtag !== etag) {
          await response.body?.cancel().catch(() => undefined);
          throw new FatalTransportError('stored object ETag changed during ranged download');
        }
        if (etag === null && responseEtag !== null) etag = responseEtag;
        if (headers === null) headers = response.headers;
        expectedSliceBytes = parsedRange.end - parsedRange.start + 1;
        const body = await readBounded(response, Math.min(expectedSliceBytes, MAX_RESPONSE_BYTES - cursor), (part) => {
          attemptParts.push(part);
          attemptBytes += part.length;
        });
        if (body.length !== expectedSliceBytes) {
          throw new TransportError(`truncated range chunk: received ${body.length} of ${expectedSliceBytes} bytes`);
        }
        chunkParts.push(body);
        cursor = parsedRange.end + 1;
      } catch (error) {
        const wrapped = this.wrapTransportError(error);
        if (wrapped instanceof FatalTransportError) throw wrapped;
        if (attemptBytes > 0 && attemptBytes < expectedSliceBytes) {
          chunkParts.push(...attemptParts);
          cursor += attemptBytes;
        }
        if (chunkRetries >= req.maxRetries || chunkRetries >= req.remainingTotalRetries) throw wrapped;
        await sleepDelay(req.retryDelayMs * 2 ** chunkRetries);
        chunkRetries += 1;
      }
    }
    return { kind: 'chunk', parts: chunkParts, nextOffset: cursor, headers: headers ?? new Headers(), etag, retriesUsed: chunkRetries };
  }

  /** Removes a stored result at once (`DELETE /api/storage/file/{key}`, scope `storage:download`). */
  deleteResult(downloadUrl: string): Promise<Reply> {
    return this.request(storagePath(downloadUrl), { method: 'DELETE' }, HEALTH_TIMEOUT_MS * 2, true);
  }

  /**
   * Low-level governed HTTP request to an origin-relative path on `this.baseUrl`.
   * Enforces the same HTTPS/loopback guard, `redirect: 'manual'`, bounded 256 MiB read, and secret scrubbing.
   */
  async requestRaw(opts: RawRequestOptions): Promise<RawReply> {
    const safePath = originRelativePath(opts.path);
    const headers = new Headers(opts.headers);
    let body: BodyInit | undefined;
    if (opts.body !== undefined) {
      if (Buffer.isBuffer(opts.body)) {
        body = new Uint8Array(opts.body);
      } else if (opts.body instanceof Uint8Array) {
        body = new Uint8Array(opts.body);
      } else {
        body = opts.body;
      }
    }
    const reply = await this.request(
      safePath,
      { method: opts.method, headers, ...(body !== undefined ? { body } : {}) },
      opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
      opts.auth === true
    );
    if (this.onResponse !== undefined) {
      this.onResponse({
        method: opts.method.toUpperCase(),
        path: safePath,
        status: reply.status,
        contentType: reply.headers.get('content-type'),
        body: reply.body,
      });
    }
    return { status: reply.status, headers: reply.headers, body: reply.body, durationMs: reply.ms };
  }

  /** Sends a request via `requestRaw` and parses its UTF-8 JSON body safely without throwing on non-JSON responses. */
  async requestJson<T = unknown>(opts: RawRequestOptions): Promise<JsonReply<T>> {
    const headers: Record<string, string> = { accept: 'application/json', ...(opts.headers ?? {}) };
    const reply = await this.requestRaw({ ...opts, headers });
    if (reply.body.length === 0) {
      return { ...reply, json: null };
    }
    try {
      return { ...reply, json: JSON.parse(reply.body.toString('utf8')) as T };
    } catch (error) {
      return {
        ...reply,
        json: null,
        parseError: this.scrub(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  /**
   * Serializes a `FormData` payload to a bounded `Buffer` so every multipart request carries an explicit
   * `Content-Length` header (required by `/api/v1/convert`, `/api/convert`, `/api/tools/*`).
   */
  async postMultipart(path: string, formData: FormData, opts?: MultipartRequestOptions): Promise<RawReply> {
    const serialised = new Response(formData);
    const body = Buffer.from(await serialised.arrayBuffer());
    const contentType = serialised.headers.get('content-type') ?? 'multipart/form-data';
    const headers: Record<string, string> = {
      ...(opts?.headers ?? {}),
      'content-type': contentType,
    };
    if (opts?.idempotencyKey !== undefined) headers['idempotency-key'] = opts.idempotencyKey;
    if (opts?.prefer !== undefined) headers.prefer = opts.prefer;
    if (opts?.accept !== undefined) headers.accept = opts.accept;
    if (opts?.origin !== undefined) headers.origin = opts.origin;
    return this.requestRaw({
      method: 'POST',
      path,
      headers,
      body,
      auth: opts?.auth ?? true,
      timeoutMs: opts?.timeoutMs ?? REQUEST_TIMEOUT_MS,
    });
  }

  /** Removes a stored object by either raw storage key (`results/...`) or full storage path (`/api/storage/file/...`). */
  async deleteStorageKey(storageKeyOrUrl: string): Promise<RawReply> {
    const trimmed = storageKeyOrUrl.trim();
    const targetPath = trimmed.startsWith(STORAGE_PATH)
      ? storagePath(trimmed)
      : storagePath(`${STORAGE_PATH}${trimmed.replace(/^\/+/, '')}`);
    const reply = await this.request(targetPath, { method: 'DELETE' }, HEALTH_TIMEOUT_MS * 2, true);
    return { status: reply.status, headers: reply.headers, body: reply.body, durationMs: reply.ms };
  }
}

function originRelativePath(reqPath: string): string {
  if (!reqPath.startsWith('/') || reqPath.startsWith('//') || /[\r\n]/.test(reqPath)) {
    throw new TransportError('request path must be a single-origin relative path starting with /');
  }
  return reqPath;
}

function storagePath(downloadUrl: string): string {
  if (!downloadUrl.startsWith(STORAGE_PATH) || downloadUrl.includes('..') || downloadUrl.includes('//') || /[\s?#]/.test(downloadUrl)) {
    throw new TransportError('the server named a download path outside the storage route');
  }
  return downloadUrl;
}
