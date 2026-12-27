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

async function readBounded(response: Response): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const parts: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new TransportError(`response exceeded ${MAX_RESPONSE_BYTES} bytes`);
      }
      parts.push(Buffer.from(value));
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

  /** Reads a stored result; only a path under the storage route is fetched. */
  download(downloadUrl: string): Promise<Reply> {
    return this.request(storagePath(downloadUrl), { method: 'GET' }, REQUEST_TIMEOUT_MS, true);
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
