import createClient, { type Client } from 'openapi-fetch';
import type { components, paths } from './generated/schema';

export type Schemas = components['schemas'];
export type ConversionOptions = Schemas['ConversionOptions'];
export type ConversionResponse = Schemas['ConversionResponse'];
export type JobDetails = Schemas['JobDetails'];
export type JobSummary = Schemas['JobSummary'];
export type ProblemDetails = Schemas['ProblemDetails'];
export type ListJobsResponse = paths['/api/v1/jobs']['get']['responses'][200]['content']['application/json'];
export type CancelJobResponse = paths['/api/v1/jobs/{id}']['delete']['responses'][200]['content']['application/json'];
export type RetryJobResponse = paths['/api/v1/jobs/{id}/retry']['post']['responses'][202]['content']['application/json'];
export type ArchiveInspectResponse = Schemas['ArchiveInspectResponse'];
export type OcrLanguageEntry = Schemas['OcrLanguageEntry'];
export type OcrLanguagesResponse = Schemas['OcrLanguagesResponse'];
export type FormatsResponse = Schemas['FormatsResponse'];
export type FormatsQuery = NonNullable<paths['/api/formats']['get']['parameters']['query']>;
export type Preset = Schemas['Preset'];
export type PresetCreateRequest = Schemas['PresetCreateRequest'];
export type PresetUpdateRequest = Schemas['PresetUpdateRequest'];
export type ListPresetsResponse = paths['/api/v1/presets']['get']['responses'][200]['content']['application/json'];
export type PresetResponse = paths['/api/v1/presets/{id}']['get']['responses'][200]['content']['application/json'];
export type WatchedSource = Schemas['WatchedSource'];
export type WatchedSourceCreateRequest = Schemas['WatchedSourceCreateRequest'];
export type WatchedSourceUpdateRequest = Schemas['WatchedSourceUpdateRequest'];
export type WatchedSourcePollResult = Schemas['WatchedSourcePollResult'];
export type ListWatchedSourcesResponse = paths['/api/v1/watched-sources']['get']['responses'][200]['content']['application/json'];
export type WatchedSourceResponse = paths['/api/v1/watched-sources/{id}']['get']['responses'][200]['content']['application/json'];
export type SignedUrlBase = Schemas['SignedUrlBase'];
export type SignedUrlCreateRequest = Schemas['SignedUrlCreateRequest'];
export type ListSignedUrlsResponse = paths['/api/v1/signed-urls']['get']['responses'][200]['content']['application/json'];
export type CreateSignedUrlResponse = paths['/api/v1/signed-urls']['post']['responses'][201]['content']['application/json'];
export type GetSignedUrlResponse = paths['/api/v1/signed-urls/{id}']['get']['responses'][200]['content']['application/json'];
export type SandboxHashEntry = Schemas['SandboxHashEntry'];
export type SandboxHashCreateRequest = Schemas['SandboxHashCreateRequest'];
export type ListSandboxHashesResponse = paths['/api/v1/sandbox/hashes']['get']['responses'][200]['content']['application/json'];
export type RegisterSandboxHashResponse = paths['/api/v1/sandbox/hashes']['post']['responses'][201]['content']['application/json'];
export type CreateStorageCredentialResponse = paths['/api/v1/storage/credentials']['post']['responses'][201]['content']['application/json'];
export type StorageCredentialSummary = {
  id?: string;
  userId?: string;
  credentialRef?: string;
  providerType?: string;
  name?: string;
  createdAt?: number;
  expiresAt?: number;
};
export type ListStorageCredentialsResponse = {
  success?: boolean;
  credentials: StorageCredentialSummary[];
};
export type WebhookSecretRotateRequest = Schemas['WebhookSecretRotateRequest'];
export type WebhookSecretRotateResponse = Schemas['WebhookSecretRotateResponse'];
export type QuotaUsageResponse = paths['/api/keys/usage']['get']['responses'][200]['content']['application/json'];
export type WebhookDlqListResponse = paths['/api/webhooks/dlq']['get']['responses'][200]['content']['application/json'];
export type WebhookDlqClearResponse = paths['/api/webhooks/dlq']['delete']['responses'][200]['content']['application/json'];
export type WebhookDlqEntryResponse = paths['/api/webhooks/dlq/{id}']['get']['responses'][200]['content']['application/json'];
export type WebhookDlqReplayResponse = paths['/api/webhooks/dlq/{id}/replay']['post']['responses'][200]['content']['application/json'];
export interface WebhookDlqListParams {
  limit?: number;
  offset?: number;
}

export const DEFAULT_BASE_URL = 'https://convert.aquilaxk.site';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_WAIT_TIMEOUT_MS = 5 * 60_000;
const MAX_MULTIPART_PARTS = 10_000;
const PRESIGN_EXPIRY_LEEWAY_MS = 10_000;
const EXPIRY_SECONDS_THRESHOLD = 1_000_000_000_000;
const TERMINAL_JOB_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled']);

interface PregeneratedPartEntry {
  url?: string;
  expiresAtMs?: number;
}

function validateMultipartPartSize(partSize: unknown): number {
  if (typeof partSize !== 'number' || !Number.isSafeInteger(partSize) || partSize <= 0) {
    throw new Error(`Invalid multipart partSize: ${String(partSize)}`);
  }
  return partSize;
}

function normalizePresignExpiryMs(expiresAt: unknown): number | undefined {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    return undefined;
  }
  if (expiresAt <= 0) {
    return 0;
  }
  return expiresAt < EXPIRY_SECONDS_THRESHOLD ? expiresAt * 1000 : expiresAt;
}

function resolveValidatedTotalParts(
  declaredTotalParts: unknown,
  partListLength: number
): number | undefined {
  if (partListLength > MAX_MULTIPART_PARTS) {
    throw new Error(`Multipart upload initialization returned ${partListLength} parts, exceeding cap ${MAX_MULTIPART_PARTS}`);
  }
  if (declaredTotalParts === undefined || declaredTotalParts === null) {
    return undefined;
  }
  if (
    typeof declaredTotalParts !== 'number' ||
    !Number.isSafeInteger(declaredTotalParts) ||
    declaredTotalParts < 1 ||
    declaredTotalParts > MAX_MULTIPART_PARTS
  ) {
    throw new Error(`Invalid multipart totalParts: ${String(declaredTotalParts)}`);
  }
  return declaredTotalParts;
}

function collectValidatedPregeneratedParts(
  rawParts: readonly unknown[],
  declaredTotalParts: number | undefined
): Map<number, PregeneratedPartEntry> {
  const pregeneratedUrls = new Map<number, PregeneratedPartEntry>();
  for (const rawEntry of rawParts) {
    if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) {
      throw new Error('Invalid multipart part entry');
    }
    const entry = rawEntry as Record<string, unknown>;
    const partNumber = entry.partNumber;
    if (
      typeof partNumber !== 'number' ||
      !Number.isSafeInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > MAX_MULTIPART_PARTS
    ) {
      throw new Error(`Invalid multipart partNumber: ${String(partNumber)}`);
    }
    if (declaredTotalParts !== undefined && partNumber > declaredTotalParts) {
      throw new Error(`Multipart partNumber ${partNumber} exceeds totalParts ${declaredTotalParts}`);
    }
    if (pregeneratedUrls.has(partNumber)) {
      throw new Error(`Duplicate multipart partNumber: ${partNumber}`);
    }
    const rawUrl = entry.uploadUrl ?? entry.url;
    if (rawUrl !== undefined && rawUrl !== null && typeof rawUrl !== 'string') {
      throw new Error(`Invalid upload URL for multipart part ${partNumber}`);
    }
    pregeneratedUrls.set(partNumber, {
      url: typeof rawUrl === 'string' ? rawUrl : undefined,
      expiresAtMs: normalizePresignExpiryMs(entry.expiresAt),
    });
  }
  if (declaredTotalParts === undefined) {
    for (let partNumber = 1; partNumber <= rawParts.length; partNumber += 1) {
      if (!pregeneratedUrls.has(partNumber)) {
        throw new Error(`Multipart parts list is missing contiguous partNumber ${partNumber}`);
      }
    }
  }
  return pregeneratedUrls;
}

function isPregeneratedPartExpired(entry: PregeneratedPartEntry): boolean {
  return entry.expiresAtMs !== undefined && Date.now() >= entry.expiresAtMs - PRESIGN_EXPIRY_LEEWAY_MS;
}

function* iterMultipartPartNumbers(
  partListLength: number,
  declaredTotalParts: number | undefined
): IterableIterator<number> {
  const totalParts = declaredTotalParts ?? partListLength;
  for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
    yield partNumber;
  }
}

const RETRYABLE_HTTP_STATUSES = new Set([409, 429, 502, 503, 504]);
const RETRYABLE_NO_CONFLICT_STATUSES = new Set([429, 502, 503, 504]);
export const DEFAULT_RETRY_BASE_DELAY_MS = 250;
export const MAX_RETRY_DELAY_MS = 30_000;

function generateIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `idem_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

/** Parses an HTTP Retry-After header (delta-seconds or HTTP-date) into a bounded millisecond delay, or undefined when absent/invalid. */
export function parseRetryAfterHeaderMs(headerValue: string | null | undefined): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (trimmed === '') return undefined;
  if (/^\d+$/.test(trimmed)) {
    return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, Number.parseInt(trimmed, 10) * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, parsedDate - Date.now()));
  }
  return undefined;
}

/** Returns the delay before the next retry: Retry-After when valid, else capped exponential backoff from `baseDelayMs`. */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  attempt = 0,
  baseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
): number {
  const headerDelay = parseRetryAfterHeaderMs(headerValue);
  if (headerDelay !== undefined) return headerDelay;
  return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, baseDelayMs) * 2 ** Math.max(0, attempt));
}

function validateTusChunkSize(chunkSize: unknown): number {
  if (typeof chunkSize !== 'number' || !Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new Error(`Invalid TUS chunkSize: ${String(chunkSize)}`);
  }
  return chunkSize;
}

function validateDlqParams(params: WebhookDlqListParams): void {
  if (params.limit !== undefined && (!Number.isSafeInteger(params.limit) || params.limit < 1)) {
    throw new Error(`Invalid DLQ limit: ${String(params.limit)}`);
  }
  if (params.offset !== undefined && (!Number.isSafeInteger(params.offset) || params.offset < 0)) {
    throw new Error(`Invalid DLQ offset: ${String(params.offset)}`);
  }
}

function sleepMs(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));
}

export interface FileFairyClientConfig {
  apiKey: string;
  baseUrl?: string;
  /** Per request, including a download. */
  timeoutMs?: number;
  /** A replacement for the global fetch, for tests or a proxy. */
  fetch?: typeof fetch;
  /** Maximum automatic retries on transient 409/429/502/503/504 responses and network errors (default 0). */
  maxRetries?: number;
  /** Automatically generate an Idempotency-Key on mutating POST requests when omitted (automatically enabled when maxRetries > 0). */
  autoIdempotencyKey?: boolean;
  /** Base delay in ms for exponential backoff retries when Retry-After is absent (default 250). */
  retryBaseDelayMs?: number;
}

export interface UploadParams {
  file: Blob;
  /** The file name sent with the upload; a Blob has none of its own unless it is a File. */
  filename?: string;
  targetFormat?: string;
  presetId?: string;
  sourceFormat?: string;
  options?: ConversionOptions;
  webhookUrl?: string;
  webhookSecret?: string;
  idempotencyKey?: string;
}

export interface VerifyWebhookOptions {
  toleranceSeconds?: number;
  deliveryId?: string;
  webhookId?: string;
}

/** The 202 of a conversion that was queued (a file over the synchronous limit): poll the job for the result. */
export interface ConversionAccepted {
  status: 'accepted';
  jobId: string;
  statusUrl: string;
}

export interface WaitForJobOptions {
  intervalMs?: number;
  timeoutMs?: number;
}

export class FileFairyApiError extends Error {
  constructor(
    readonly status: number,
    readonly problem: ProblemDetails | undefined,
  ) {
    super(`FileFairy API error (${status}): ${problem?.detail ?? problem?.title ?? 'request failed'}`);
    this.name = 'FileFairyApiError';
  }
}

type FormValue = Blob | string | number | boolean | undefined;

function resolveBlobFilename(value: Blob, explicit: string | undefined, fallback: string): string {
  return explicit ?? (typeof File !== 'undefined' && value instanceof File ? value.name : fallback);
}

/** multipart/form-data from an object: a Blob is sent as a file, anything else as text, `options` as its JSON. */
function multipartBody(fields: object, filename: string | undefined): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields) as [string, FormValue | object][]) {
    if (value === undefined) continue;
    if (value instanceof Blob) form.append(name, value, resolveBlobFilename(value, filename, 'upload.bin'));
    else form.append(name, typeof value === 'object' ? JSON.stringify(value) : String(value));
  }
  return form;
}

/**
 * Hand-written convenience layer over the generated client: upload, poll a job, download the result. `api` is the full generated
 * surface, typed from `paths` of the OpenAPI document, for every other operation.
 */
export class FileFairyClient {
  readonly api: Client<paths>;
  private readonly baseUrl: string;
  private readonly baseOrigin: string;
  private readonly authorization: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly autoIdempotencyKey: boolean;
  private readonly retryBaseDelayMs: number;
  private _lastIdempotentReplayed = false;

  constructor(config: FileFairyClientConfig) {
    const apiKey = config.apiKey?.trim();
    if (!apiKey) throw new Error('FileFairyClient needs an API key');
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.baseOrigin = new URL(this.baseUrl).origin;
    this.authorization = `Bearer ${apiKey}`;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = config.fetch ?? fetch;
    this.maxRetries = Math.max(0, Math.floor(config.maxRetries ?? 0));
    this.autoIdempotencyKey = config.autoIdempotencyKey ?? this.maxRetries > 0;
    this.retryBaseDelayMs = Math.max(0, config.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
    this.api = createClient<paths>({
      baseUrl: this.baseUrl,
      headers: { Authorization: this.authorization },
      fetch: (request) => this.fetchRequestWithRetry(request),
    });
  }

  /** Whether the most recent API response carried `Idempotent-Replayed: true`. */
  get lastIdempotentReplayed(): boolean {
    return this._lastIdempotentReplayed;
  }

  private resolveIdempotencyKey(explicit?: string): string | undefined {
    if (explicit && explicit.trim().length > 0) return explicit.trim();
    return this.autoIdempotencyKey ? generateIdempotencyKey() : undefined;
  }

  private recordReplayHeader(res: Response): Response {
    this._lastIdempotentReplayed = res.headers?.get?.('idempotent-replayed')?.toLowerCase() === 'true';
    return res;
  }

  private async fetchRequestWithRetry(request: Request): Promise<Response> {
    const isDelete = request.method === 'DELETE';
    const canRetry =
      this.maxRetries > 0 && (request.method === 'GET' || isDelete || request.headers.has('Idempotency-Key'));
    const retryStatuses = isDelete ? RETRYABLE_NO_CONFLICT_STATUSES : RETRYABLE_HTTP_STATUSES;
    for (let attempt = 0; ; attempt++) {
      const attemptReq = canRetry && attempt < this.maxRetries ? request.clone() : request;
      try {
        const res = this.recordReplayHeader(await this.fetchImpl(attemptReq, { signal: AbortSignal.timeout(this.timeoutMs) }));
        if (!canRetry || res.ok || !retryStatuses.has(res.status) || attempt >= this.maxRetries) {
          return res;
        }
        await res.body?.cancel?.().catch(() => undefined);
        await sleepMs(parseRetryAfterMs(res.headers?.get?.('retry-after'), attempt, this.retryBaseDelayMs));
      } catch (err) {
        if (!canRetry || attempt >= this.maxRetries) throw err;
        await sleepMs(parseRetryAfterMs(null, attempt, this.retryBaseDelayMs));
      }
    }
  }

  private async fetchWithRetry(
    url: URL,
    init: Omit<RequestInit, 'signal'>,
    options: { retryable?: boolean; timeoutMs?: number; retryStatuses?: ReadonlySet<number> } = {},
  ): Promise<Response> {
    const canRetry = Boolean(options.retryable && this.maxRetries > 0);
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const retryStatuses = options.retryStatuses ?? RETRYABLE_HTTP_STATUSES;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = this.recordReplayHeader(await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }));
        if (!canRetry || res.ok || !retryStatuses.has(res.status) || attempt >= this.maxRetries) {
          return res;
        }
        await res.body?.cancel?.().catch(() => undefined);
        await sleepMs(parseRetryAfterMs(res.headers?.get?.('retry-after'), attempt, this.retryBaseDelayMs));
      } catch (err) {
        if (!canRetry || attempt >= this.maxRetries) throw err;
        await sleepMs(parseRetryAfterMs(null, attempt, this.retryBaseDelayMs));
      }
    }
  }

  /**
   * Converts a file. The answer is the result, or the queued job when the file is over the synchronous limit or `respondAsync` is
   * set (also with `raw`); a finished `raw` conversion answers the bytes of the result.
   */
  async convert(params: UploadParams & { respondAsync?: boolean; raw?: boolean }): Promise<ConversionResponse | ConversionAccepted | ArrayBuffer> {
    const { filename, respondAsync, raw, idempotencyKey, ...fields } = params;
    const resolvedKey = this.resolveIdempotencyKey(idempotencyKey);
    const header: Record<string, string> = {};
    if (respondAsync) header.Prefer = 'respond-async';
    if (resolvedKey) header['Idempotency-Key'] = resolvedKey;
    const { data, error, response } = await this.api.POST('/api/v1/convert', {
      params: { header, query: raw ? { raw } : {} },
      // The generated type calls a binary part a string; bodySerializer turns the Blob into the part.
      body: { ...fields, file: fields.file as unknown as string, options: undefined },
      bodySerializer: () => multipartBody(fields, filename),
      // A queued conversion answers JSON even with raw, so the bytes are decoded below.
      parseAs: raw ? 'arrayBuffer' : 'json',
    });
    if (error !== undefined) throw new FileFairyApiError(response.status, error as ProblemDetails);
    if (response.status === 202) {
      const accepted = raw ? JSON.parse(new TextDecoder().decode(data as ArrayBuffer)) : data;
      return { status: 'accepted', ...(accepted as Omit<ConversionAccepted, 'status'>) };
    }
    return data as ConversionResponse | ArrayBuffer;
  }

  /** Queues a conversion job for a file and returns its id; follow it with `waitForJob`. */
  async createJob(params: UploadParams): Promise<{ jobId: string; statusUrl: string }> {
    const { filename, idempotencyKey, ...fields } = params;
    const resolvedKey = this.resolveIdempotencyKey(idempotencyKey);
    const { data, error, response } = await this.api.POST('/api/v1/jobs', {
      ...(resolvedKey ? { params: { header: { 'Idempotency-Key': resolvedKey } } } : {}),
      body: { ...fields, file: fields.file as unknown as string, options: undefined },
      bodySerializer: () => multipartBody(fields, filename),
    });
    if (data === undefined || data.jobId === undefined || data.statusUrl === undefined) {
      throw new FileFairyApiError(response.status, error as ProblemDetails | undefined);
    }
    return { jobId: data.jobId, statusUrl: data.statusUrl };
  }

  async getJob(jobId: string): Promise<JobDetails> {
    const { data, error, response } = await this.api.GET('/api/v1/jobs/{id}', { params: { path: { id: jobId } } });
    if (data === undefined) throw new FileFairyApiError(response.status, error as ProblemDetails | undefined);
    return data;
  }

  /** Lists asynchronous conversion jobs and graphs of the authenticated user. */
  async listJobs(params: { status?: string; limit?: number; tag?: string; cursor?: string } = {}): Promise<ListJobsResponse> {
    const query: { status?: string; limit?: number; tag?: string; cursor?: string } = {};
    if (params.status !== undefined) query.status = params.status;
    if (params.limit !== undefined) query.limit = params.limit;
    if (params.tag !== undefined) query.tag = params.tag;
    if (params.cursor !== undefined) query.cursor = params.cursor;
    const { data, error, response } = await this.api.GET('/api/v1/jobs', { params: { query } });
    if (data === undefined) throw new FileFairyApiError(response.status, error as ProblemDetails | undefined);
    return data;
  }

  /** Cancels a waiting, delayed, or active conversion job and rolls back reserved quota units. */
  async cancelJob(jobId: string): Promise<CancelJobResponse> {
    const { data, error, response } = await this.api.DELETE('/api/v1/jobs/{id}', { params: { path: { id: jobId } } });
    if (data === undefined) throw new FileFairyApiError(response.status, error as ProblemDetails | undefined);
    return data;
  }

  /** Queues a failed conversion job again with its stored input and returns the new job id and status URL. */
  async retryJob(jobId: string): Promise<RetryJobResponse> {
    const { data, error, response } = await this.api.POST('/api/v1/jobs/{id}/retry', { params: { path: { id: jobId } } });
    if (data === undefined) throw new FileFairyApiError(response.status, error as ProblemDetails | undefined);
    return data;
  }

  /** Rotates the webhook signing secret for an endpoint or API key with dual-signature grace period support. */
  async rotateWebhookSecret(
    params: WebhookSecretRotateRequest & { idempotencyKey?: string }
  ): Promise<WebhookSecretRotateResponse> {
    const { idempotencyKey, ...body } = params;
    const resolvedKey = this.resolveIdempotencyKey(idempotencyKey);
    return this.jsonRequest<WebhookSecretRotateResponse>(
      'POST',
      '/api/v1/webhooks/secrets/rotate',
      body as Record<string, unknown>,
      resolvedKey,
    );
  }

  /** Waits server-side via `GET /api/v1/jobs/{id}/wait`; returns terminal job state (200) or `{ timedOut: true }` (202). */
  async waitForJobServer(
    jobId: string,
    options: { timeoutSeconds?: number } = {},
  ): Promise<JobDetails & { timedOut?: boolean }> {
    const url = new URL(`/api/v1/jobs/${encodeURIComponent(jobId)}/wait`, this.baseUrl);
    if (options.timeoutSeconds !== undefined) {
      url.searchParams.set('timeout', String(options.timeoutSeconds));
    }
    const requestTimeoutMs = Math.max(this.timeoutMs, ((options.timeoutSeconds ?? 30) + 10) * 1000);
    const res = await this.fetchWithRetry(
      url,
      {
        method: 'GET',
        headers: { Authorization: this.authorization },
      },
      { retryable: true, timeoutMs: requestTimeoutMs },
    );
    if (!res.ok) {
      const problem = (await res.json().catch(() => undefined)) as ProblemDetails | undefined;
      throw new FileFairyApiError(res.status, problem);
    }
    return (await res.json()) as JobDetails & { timedOut?: boolean };
  }

  /** Polls until the job completed, failed or was cancelled, and returns its last state; check `status`. */
  async waitForJob(jobId: string, options: WaitForJobOptions = {}): Promise<JobDetails> {
    const { intervalMs = DEFAULT_POLL_INTERVAL_MS, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS } = options;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const job = await this.getJob(jobId);
      if (job.status !== undefined && TERMINAL_JOB_STATUSES.has(job.status)) return job;
      if (Date.now() + intervalMs > deadline) throw new Error(`Job ${jobId} did not finish within ${timeoutMs} ms (status ${job.status})`);
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  /**
   * Downloads the bytes of a finished conversion from the `downloadUrl` of its result. The API key goes only to the origin of the
   * base URL: a link to another origin (a result held in storage of its own) is fetched without it.
   */
  async download(downloadUrl: string): Promise<ArrayBuffer> {
    const response = await this.fetchDownloadResponse(downloadUrl);
    return response.arrayBuffer();
  }

  /** Streams the bytes of a finished conversion from the `downloadUrl` without full memory buffering. */
  async downloadStream(downloadUrl: string): Promise<ReadableStream<Uint8Array>> {
    const response = await this.fetchDownloadResponse(downloadUrl);
    if (!response.body) {
      throw new Error('Download response did not include a readable body stream.');
    }
    return response.body;
  }

  private async fetchDownloadResponse(downloadUrl: string): Promise<Response> {
    const url = new URL(downloadUrl, this.baseUrl);
    const response = await this.fetchWithRetry(
      url,
      {
        headers: url.origin === this.baseOrigin ? { Authorization: this.authorization } : {},
      },
      { retryable: true },
    );
    if (!response.ok) {
      const problem = (await response.json().catch(() => undefined)) as ProblemDetails | undefined;
      throw new FileFairyApiError(response.status, problem);
    }
    return response;
  }

  /** Queues a graph or named-tasks processing job and returns its id and status url. */
  async createGraphJob(params: {
    graph?: Record<string, unknown> | string;
    tasks?: Record<string, unknown> | string;
    tag?: string;
    webhookUrl?: string;
    webhookSecret?: string;
    idempotencyKey?: string;
  }): Promise<{ jobId: string; statusUrl: string }> {
    if (params.graph === undefined && params.tasks === undefined) {
      throw new Error('createGraphJob requires either graph or tasks');
    }
    const body: Record<string, unknown> = {
      ...(params.graph !== undefined
        ? { graph: typeof params.graph === 'string' ? JSON.parse(params.graph) : params.graph }
        : {}),
      ...(params.tasks !== undefined
        ? { tasks: typeof params.tasks === 'string' ? JSON.parse(params.tasks) : params.tasks }
        : {}),
      ...(params.tag !== undefined ? { tag: params.tag } : {}),
      ...(params.webhookUrl !== undefined ? { webhookUrl: params.webhookUrl } : {}),
      ...(params.webhookSecret !== undefined ? { webhookSecret: params.webhookSecret } : {}),
    };
    const resolvedKey = this.resolveIdempotencyKey(params.idempotencyKey);
    const headers: Record<string, string> = {
      Authorization: this.authorization,
      'Content-Type': 'application/json',
    };
    if (resolvedKey) {
      headers['Idempotency-Key'] = resolvedKey;
    }
    const response = await this.fetchWithRetry(
      new URL('/api/v1/jobs', this.baseUrl),
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      },
      { retryable: Boolean(resolvedKey) },
    );
    if (!response.ok) {
      const problem = (await response.json().catch(() => undefined)) as ProblemDetails | undefined;
      throw new FileFairyApiError(response.status, problem);
    }
    const data = (await response.json()) as { jobId: string; statusUrl: string };
    return { jobId: data.jobId, statusUrl: data.statusUrl };
  }

  /** Queues a named-task DAG job (`{ tasks, tag? }`) and returns its id and status url. */
  async createNamedTasksJob(params: {
    tasks: Record<string, unknown> | string;
    tag?: string;
    webhookUrl?: string;
    webhookSecret?: string;
    idempotencyKey?: string;
  }): Promise<{ jobId: string; statusUrl: string }> {
    return this.createGraphJob(params);
  }

  /** Resumable upload via TUS 1.0 protocol in chunks. */
  async uploadTus(
    file: Blob,
    options: { filename?: string; mimeType?: string; chunkSize?: number } = {},
  ): Promise<{ uploadId: string; storageKey?: string; location: string }> {
    const chunkSize = validateTusChunkSize(options.chunkSize ?? 5 * 1024 * 1024);
    const totalSize = file.size;
    const metadataParts: string[] = [];
    const filename = resolveBlobFilename(file, options.filename, 'upload.bin');
    const toB64 = encodeUtf8Base64;
    metadataParts.push(`filename ${toB64(filename)}`);
    if (options.mimeType || file.type) {
      metadataParts.push(`filetype ${toB64(options.mimeType || file.type)}`);
    }

    const initRes = await this.fetchWithRetry(
      new URL('/api/v1/uploads', this.baseUrl),
      {
        method: 'POST',
        headers: {
          Authorization: this.authorization,
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(totalSize),
          'Upload-Metadata': metadataParts.join(','),
        },
      },
      { retryable: false },
    );
    if (!initRes.ok && initRes.status !== 201) {
      const problem = (await initRes.json().catch(() => undefined)) as ProblemDetails | undefined;
      throw new FileFairyApiError(initRes.status, problem);
    }
    const location = initRes.headers.get('Location') || '';
    if (!location) {
      throw new Error('TUS upload initialization response missing Location header');
    }
    const uploadId = location.replace(/\/+$/, '').split('/').pop() || '';
    let storageKey = extractTusStorageKey(initRes.headers);

    let offset = 0;
    while (offset < totalSize) {
      const end = Math.min(offset + chunkSize, totalSize);
      const chunk = file.slice(offset, end);
      const patchUrl = new URL(location, this.baseUrl);
      const patchRes = await this.fetchWithRetry(
        patchUrl,
        {
          method: 'PATCH',
          headers: {
            Authorization: this.authorization,
            'Tus-Resumable': '1.0.0',
            'Upload-Offset': String(offset),
            'Content-Type': 'application/offset+octet-stream',
          },
          body: chunk,
        },
        { retryable: true, retryStatuses: RETRYABLE_NO_CONFLICT_STATUSES },
      );
      if (!patchRes.ok && patchRes.status !== 204) {
        const problem = (await patchRes.json().catch(() => undefined)) as ProblemDetails | undefined;
        throw new FileFairyApiError(patchRes.status, problem);
      }
      const newOffsetHeader = patchRes.headers.get('Upload-Offset');
      const trimmedOffset = newOffsetHeader?.trim();
      const nextOffset =
        trimmedOffset !== undefined && trimmedOffset !== ''
          ? (/^\d+$/.test(trimmedOffset) ? Number(trimmedOffset) : Number.NaN)
          : end;
      if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset || nextOffset > end) {
        throw new Error(
          `Invalid TUS Upload-Offset progression: expected (${offset}, ${end}], received ${JSON.stringify(newOffsetHeader)}`,
        );
      }
      offset = nextOffset;
      const patchStorageKey = extractTusStorageKey(patchRes.headers);
      if (patchStorageKey) {
        storageKey = patchStorageKey;
      }
    }
    return { uploadId, storageKey, location };
  }

  /** Queries the current received byte offset of a resumable TUS upload via `HEAD /api/v1/uploads/{id}`. */
  async getTusUploadOffset(uploadId: string): Promise<{ offset: number; length?: number }> {
    const res = await this.fetchWithRetry(
      new URL(`/api/v1/uploads/${encodeURIComponent(uploadId)}`, this.baseUrl),
      {
        method: 'HEAD',
        headers: {
          Authorization: this.authorization,
          'Tus-Resumable': '1.0.0',
        },
      },
      { retryable: true, retryStatuses: RETRYABLE_NO_CONFLICT_STATUSES },
    );
    if (!res.ok) {
      const problem = (await res.json().catch(() => undefined)) as ProblemDetails | undefined;
      throw new FileFairyApiError(res.status, problem);
    }
    const rawOffset = res.headers.get('Upload-Offset')?.trim() ?? '';
    if (!/^\d+$/.test(rawOffset)) {
      throw new Error(`Invalid Upload-Offset header: ${JSON.stringify(rawOffset)}`);
    }
    const rawLength = res.headers.get('Upload-Length')?.trim();
    const length = rawLength !== undefined && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;
    return { offset: Number(rawOffset), ...(length !== undefined ? { length } : {}) };
  }

  /** Terminates a resumable TUS upload session and discards partial data via `DELETE /api/v1/uploads/{id}`. */
  async terminateTusUpload(uploadId: string): Promise<void> {
    const res = await this.fetchWithRetry(
      new URL(`/api/v1/uploads/${encodeURIComponent(uploadId)}`, this.baseUrl),
      {
        method: 'DELETE',
        headers: {
          Authorization: this.authorization,
          'Tus-Resumable': '1.0.0',
        },
      },
      { retryable: true, retryStatuses: RETRYABLE_NO_CONFLICT_STATUSES },
    );
    if (!res.ok) {
      const problem = (await res.json().catch(() => undefined)) as ProblemDetails | undefined;
      throw new FileFairyApiError(res.status, problem);
    }
  }

  /** Aborts a direct multipart upload session and deletes its uploaded parts via `DELETE /api/v1/uploads/direct/{id}`. */
  async abortMultipartUpload(uploadId: string): Promise<void> {
    return this.deleteRequest(`/api/v1/uploads/direct/${encodeURIComponent(uploadId)}`);
  }

  private async presignMultipartPart(uploadId: string, key: string | undefined, partNumber: number): Promise<string> {
    const presignRes = await this.fetchWithRetry(
      new URL('/api/v1/uploads?action=presign', this.baseUrl),
      {
        method: 'POST',
        headers: {
          Authorization: this.authorization,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          uploadId,
          ...(key ? { key } : {}),
          partNumber,
        }),
      },
      { retryable: true, retryStatuses: RETRYABLE_NO_CONFLICT_STATUSES },
    );
    if (!presignRes.ok) {
      const problem = (await presignRes.json().catch(() => undefined)) as ProblemDetails | undefined;
      throw new FileFairyApiError(presignRes.status, problem);
    }
    const presignData = (await presignRes.json()) as { url?: unknown; uploadUrl?: unknown };
    const targetUrl = presignData?.url ?? presignData?.uploadUrl;
    if (typeof targetUrl !== 'string' || !targetUrl) {
      throw new Error(`Missing upload URL for multipart part ${partNumber}`);
    }
    return targetUrl;
  }

  /** Direct multipart upload via presigned / direct upload URLs. */
  async uploadMultipart(
    file: Blob,
    options: { filename?: string; mimeType?: string; partSize?: number; idempotencyKey?: string } = {},
  ): Promise<{ storageKey: string; uploadId: string }> {
    if (options.partSize !== undefined) {
      validateMultipartPartSize(options.partSize);
    }
    const filename = resolveBlobFilename(file, options.filename, 'upload.bin');
    const mimeType = options.mimeType ?? (file.type || undefined);
    const baseKey = this.resolveIdempotencyKey(options.idempotencyKey);
    const initHeaders: Record<string, string> = {
      Authorization: this.authorization,
      'Content-Type': 'application/json',
    };
    if (baseKey) initHeaders['Idempotency-Key'] = `${baseKey}:init`;
    const initRes = await this.fetchWithRetry(
      new URL('/api/v1/uploads/direct', this.baseUrl),
      {
        method: 'POST',
        headers: initHeaders,
        body: JSON.stringify({
          filename,
          ...(mimeType ? { mimeType } : {}),
          totalSize: file.size,
          partSize: options.partSize,
        }),
      },
      { retryable: Boolean(baseKey) },
    );
    if (!initRes.ok) {
      const problem = (await initRes.json().catch(() => undefined)) as ProblemDetails | undefined;
      throw new FileFairyApiError(initRes.status, problem);
    }
    const initData = (await initRes.json()) as {
      uploadId?: unknown;
      key?: unknown;
      storageKey?: unknown;
      partSize?: unknown;
      totalParts?: unknown;
      parts?: unknown;
      partUrls?: unknown;
    };

    if (typeof initData !== 'object' || initData === null || Array.isArray(initData)) {
      throw new Error('Invalid multipart upload initialization response');
    }
    if (typeof initData.uploadId !== 'string' || initData.uploadId.length === 0) {
      throw new Error('Missing or invalid multipart uploadId');
    }
    const uploadId = initData.uploadId;
    const partSize = validateMultipartPartSize(initData.partSize);

    const rawKey =
      typeof initData.key === 'string' && initData.key.length > 0 ? initData.key : initData.storageKey;
    const storageKey = typeof rawKey === 'string' && rawKey.length > 0 ? rawKey : undefined;
    const rawParts: unknown = initData.parts ?? initData.partUrls ?? [];
    if (!Array.isArray(rawParts)) {
      throw new Error('Invalid multipart parts list');
    }
    const declaredTotalParts = resolveValidatedTotalParts(initData.totalParts, rawParts.length);
    if (declaredTotalParts === undefined && rawParts.length === 0) {
      throw new Error('Multipart upload initialization returned no parts');
    }

    const pregeneratedUrls = collectValidatedPregeneratedParts(rawParts, declaredTotalParts);

    const parts: Array<{ partNumber: number; etag: string }> = [];
    for (const partNumber of iterMultipartPartNumbers(rawParts.length, declaredTotalParts)) {
      const pregenerated = pregeneratedUrls.get(partNumber);
      let targetUrl: string;
      if (pregenerated && !isPregeneratedPartExpired(pregenerated)) {
        if (!pregenerated.url) {
          throw new Error(`Missing upload URL for multipart part ${partNumber}`);
        }
        targetUrl = pregenerated.url;
      } else {
        targetUrl = await this.presignMultipartPart(uploadId, storageKey, partNumber);
      }
      const start = (partNumber - 1) * partSize;
      const end = Math.min(start + partSize, file.size);
      const chunk = file.slice(start, end);
      const putRes = await this.fetchWithRetry(
        new URL(targetUrl, this.baseUrl),
        {
          method: 'PUT',
          headers: {
            'Content-Length': String(chunk.size),
          },
          body: chunk,
        },
        { retryable: true, retryStatuses: RETRYABLE_NO_CONFLICT_STATUSES },
      );
      if (!putRes.ok) {
        throw new FileFairyApiError(putRes.status, undefined);
      }
      const etag = putRes.headers.get('ETag') || `"${partNumber}"`;
      parts.push({ partNumber, etag });
    }

    const completeHeaders: Record<string, string> = {
      Authorization: this.authorization,
      'Content-Type': 'application/json',
    };
    if (baseKey) completeHeaders['Idempotency-Key'] = `${baseKey}:complete`;
    const completeRes = await this.fetchWithRetry(
      new URL('/api/v1/uploads/direct/complete', this.baseUrl),
      {
        method: 'POST',
        headers: completeHeaders,
        body: JSON.stringify({
          uploadId,
          parts,
        }),
      },
      { retryable: Boolean(baseKey) },
    );
    if (!completeRes.ok) {
      const problem = (await completeRes.json().catch(() => undefined)) as ProblemDetails | undefined;
      throw new FileFairyApiError(completeRes.status, problem);
    }
    const completeData = (await completeRes.json()) as { storageKey?: unknown; key?: unknown };
    if (typeof completeData !== 'object' || completeData === null || Array.isArray(completeData)) {
      throw new Error('Invalid multipart upload completion response');
    }
    const rawCompleteKey =
      typeof completeData.storageKey === 'string' && completeData.storageKey.length > 0
        ? completeData.storageKey
        : completeData.key;
    const finalStorageKey =
      typeof rawCompleteKey === 'string' && rawCompleteKey.length > 0 ? rawCompleteKey : storageKey ?? '';
    return {
      storageKey: finalStorageKey,
      uploadId,
    };
  }

  /** Inspects archive structure and encryption without unpacking. */
  async inspectArchive(
    params: { file?: Blob; storageKey?: string; filename?: string; password?: string },
  ): Promise<ArchiveInspectResponse> {
    let res: Response;
    if (params.file) {
      const formData = new FormData();
      formData.append('file', params.file, resolveBlobFilename(params.file, params.filename, 'archive.zip'));
      if (params.password) formData.append('password', params.password);
      res = await this.fetchWithRetry(
        new URL('/api/v1/archives/inspect', this.baseUrl),
        {
          method: 'POST',
          headers: { Authorization: this.authorization },
          body: formData,
        },
        { retryable: true, retryStatuses: RETRYABLE_NO_CONFLICT_STATUSES },
      );
    } else if (params.storageKey) {
      res = await this.fetchWithRetry(
        new URL('/api/v1/archives/inspect', this.baseUrl),
        {
          method: 'POST',
          headers: {
            Authorization: this.authorization,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            storageKey: params.storageKey,
            filename: params.filename,
            password: params.password,
          }),
        },
        { retryable: true, retryStatuses: RETRYABLE_NO_CONFLICT_STATUSES },
      );
    } else {
      throw new Error('inspectArchive requires either file or storageKey');
    }
    if (!res.ok) {
      const problem = (await res.json().catch(() => undefined)) as ProblemDetails | undefined;
      throw new FileFairyApiError(res.status, problem);
    }
    return (await res.json()) as ArchiveInspectResponse;
  }

  /** Registers encrypted storage credentials. */
  async createCredential(params: {
    providerType: 's3' | 'gcs' | 'azure-blob' | 'webdav' | 'sftp' | 'swift' | 'http';
    credentials: Record<string, unknown>;
    name?: string;
    ttlSeconds?: number;
    idempotencyKey?: string;
  }): Promise<CreateStorageCredentialResponse> {
    const { idempotencyKey, ...body } = params;
    const resolvedKey = this.resolveIdempotencyKey(idempotencyKey);
    return this.jsonRequest<CreateStorageCredentialResponse>('POST', '/api/v1/storage/credentials', body, resolvedKey);
  }

  /** Lists registered storage credentials (references only). */
  async listCredentials(): Promise<ListStorageCredentialsResponse> {
    return this.jsonRequest<ListStorageCredentialsResponse>('GET', '/api/v1/storage/credentials');
  }

  /** Deletes registered storage credentials by reference. */
  async deleteCredential(id: string): Promise<void> {
    return this.deleteRequest(`/api/v1/storage/credentials/${encodeURIComponent(id)}`);
  }

  /** Creates a reusable conversion or tasks preset. */
  async createPreset(
    params: PresetCreateRequest | Record<string, unknown>,
    options?: { idempotencyKey?: string },
  ): Promise<PresetResponse> {
    const resolvedKey = this.resolveIdempotencyKey(options?.idempotencyKey);
    return this.jsonRequest<PresetResponse>('POST', '/api/v1/presets', params as Record<string, unknown>, resolvedKey);
  }

  /** Lists presets owned by the caller. */
  async listPresets(): Promise<ListPresetsResponse> {
    return this.jsonRequest<ListPresetsResponse>('GET', '/api/v1/presets');
  }

  /** Fetches a preset by identifier. */
  async getPreset(id: string): Promise<PresetResponse> {
    return this.jsonRequest<PresetResponse>('GET', `/api/v1/presets/${encodeURIComponent(id)}`);
  }

  /** Updates a saved preset by identifier. */
  async updatePreset(
    id: string,
    params: PresetUpdateRequest | Record<string, unknown>,
  ): Promise<PresetResponse> {
    return this.jsonRequest<PresetResponse>('PATCH', `/api/v1/presets/${encodeURIComponent(id)}`, params as Record<string, unknown>);
  }

  /** Deletes a preset by identifier. */
  async deletePreset(id: string): Promise<void> {
    return this.deleteRequest(`/api/v1/presets/${encodeURIComponent(id)}`);
  }

  /** Creates a watched storage source. */
  async createWatchedSource(
    params: WatchedSourceCreateRequest | Record<string, unknown>,
    options?: { idempotencyKey?: string },
  ): Promise<WatchedSourceResponse> {
    const resolvedKey = this.resolveIdempotencyKey(options?.idempotencyKey);
    return this.jsonRequest<WatchedSourceResponse>(
      'POST',
      '/api/v1/watched-sources',
      params as Record<string, unknown>,
      resolvedKey,
    );
  }

  /** Lists watched storage sources owned by the caller. */
  async listWatchedSources(): Promise<ListWatchedSourcesResponse> {
    return this.jsonRequest<ListWatchedSourcesResponse>('GET', '/api/v1/watched-sources');
  }

  /** Fetches a watched storage source by identifier. */
  async getWatchedSource(id: string): Promise<WatchedSourceResponse> {
    return this.jsonRequest<WatchedSourceResponse>('GET', `/api/v1/watched-sources/${encodeURIComponent(id)}`);
  }

  /** Updates a watched storage source by identifier. */
  async updateWatchedSource(
    id: string,
    params: WatchedSourceUpdateRequest | Record<string, unknown>,
  ): Promise<WatchedSourceResponse> {
    return this.jsonRequest<WatchedSourceResponse>(
      'PATCH',
      `/api/v1/watched-sources/${encodeURIComponent(id)}`,
      params as Record<string, unknown>,
    );
  }

  /** Deletes a watched storage source by identifier. */
  async deleteWatchedSource(id: string): Promise<void> {
    return this.deleteRequest(`/api/v1/watched-sources/${encodeURIComponent(id)}`);
  }

  /** Triggers one bounded immediate poll for a watched source. */
  async pollWatchedSource(id: string): Promise<WatchedSourcePollResult> {
    return this.jsonRequest<WatchedSourcePollResult>('POST', `/api/v1/watched-sources/${encodeURIComponent(id)}/poll`);
  }

  /** Lists signed URL bases owned by the caller. */
  async listSignedUrls(): Promise<ListSignedUrlsResponse> {
    return this.jsonRequest<ListSignedUrlsResponse>('GET', '/api/v1/signed-urls');
  }

  /** Fetches a signed URL base by identifier. */
  async getSignedUrl(id: string): Promise<GetSignedUrlResponse> {
    return this.jsonRequest<GetSignedUrlResponse>('GET', `/api/v1/signed-urls/${encodeURIComponent(id)}`);
  }

  /** Creates a signed URL base and returns its one-time signing secret. */
  async createSignedUrl(
    params: SignedUrlCreateRequest & { idempotencyKey?: string },
  ): Promise<CreateSignedUrlResponse> {
    const { idempotencyKey, ...body } = params;
    const resolvedKey = this.resolveIdempotencyKey(idempotencyKey);
    return this.jsonRequest<CreateSignedUrlResponse>(
      'POST',
      '/api/v1/signed-urls',
      body as Record<string, unknown>,
      resolvedKey,
    );
  }

  /** Deletes a signed URL base by identifier. */
  async deleteSignedUrl(id: string): Promise<void> {
    return this.deleteRequest(`/api/v1/signed-urls/${encodeURIComponent(id)}`);
  }

  /** Lists registered sandbox test file hashes for the authenticated account. */
  async listSandboxHashes(): Promise<ListSandboxHashesResponse> {
    return this.jsonRequest<ListSandboxHashesResponse>('GET', '/api/v1/sandbox/hashes');
  }

  /** Registers an MD5 or SHA-256 hash for zero-credit sandbox test runs. */
  async registerSandboxHash(
    params: SandboxHashCreateRequest & { idempotencyKey?: string },
  ): Promise<RegisterSandboxHashResponse> {
    const { idempotencyKey, ...body } = params;
    const resolvedKey = this.resolveIdempotencyKey(idempotencyKey);
    return this.jsonRequest<RegisterSandboxHashResponse>(
      'POST',
      '/api/v1/sandbox/hashes',
      body as Record<string, unknown>,
      resolvedKey,
    );
  }

  /** Deletes a registered sandbox test file hash. */
  async deleteSandboxHash(hash: string): Promise<void> {
    return this.deleteRequest(`/api/v1/sandbox/hashes/${encodeURIComponent(hash)}`);
  }

  /** Lists installed OCR language packs and script metadata. */
  async listOcrLanguages(): Promise<OcrLanguagesResponse> {
    return this.jsonRequest<OcrLanguagesResponse>('GET', '/api/v1/ocr/languages');
  }

  /** Lists supported formats, categories, engines, and optional pair compatibility filters. */
  async listFormats(params: { category?: string; source?: string; target?: string; engine?: string } = {}): Promise<FormatsResponse> {
    const search = new URLSearchParams();
    if (params.category) search.set('category', params.category);
    if (params.source) search.set('source', params.source);
    if (params.target) search.set('target', params.target);
    if (params.engine) search.set('engine', params.engine);
    const qs = search.toString();
    return this.jsonRequest<FormatsResponse>('GET', `/api/formats${qs ? `?${qs}` : ''}`);
  }

  /** Returns the account's credits, window limits, and newest charges (`GET /api/keys/usage`). */
  async getUsage(): Promise<QuotaUsageResponse> {
    return this.jsonRequest<QuotaUsageResponse>('GET', '/api/keys/usage');
  }

  /** Alias of `getUsage` matching the OpenAPI operation name. */
  async getQuotaUsage(): Promise<QuotaUsageResponse> {
    return this.getUsage();
  }

  /** Lists the account's failed webhook deliveries from the dead-letter queue. */
  async listDlqEntries(params: WebhookDlqListParams = {}): Promise<WebhookDlqListResponse> {
    validateDlqParams(params);
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set('limit', String(params.limit));
    if (params.offset !== undefined) search.set('offset', String(params.offset));
    const qs = search.toString();
    return this.jsonRequest<WebhookDlqListResponse>('GET', `/api/webhooks/dlq${qs ? `?${qs}` : ''}`);
  }

  /** Returns one dead-lettered webhook entry and its delivery attempts. */
  async getDlqEntry(id: string): Promise<WebhookDlqEntryResponse> {
    return this.jsonRequest<WebhookDlqEntryResponse>('GET', `/api/webhooks/dlq/${encodeURIComponent(id)}`);
  }

  /** Replays one dead-lettered webhook with a fresh signature. */
  async replayDlqEntry(id: string): Promise<WebhookDlqReplayResponse> {
    return this.jsonRequest<WebhookDlqReplayResponse>('POST', `/api/webhooks/dlq/${encodeURIComponent(id)}/replay`);
  }

  /** Deletes one dead-lettered webhook entry. */
  async deleteDlqEntry(id: string): Promise<void> {
    return this.deleteRequest(`/api/webhooks/dlq/${encodeURIComponent(id)}`);
  }

  /** Purges every dead-lettered webhook entry of the account. */
  async clearDlq(): Promise<WebhookDlqClearResponse> {
    return this.jsonRequest<WebhookDlqClearResponse>('DELETE', '/api/webhooks/dlq');
  }

  /** Alias of `listDlqEntries` matching the OpenAPI operation name. */
  async listWebhookDlq(params: WebhookDlqListParams = {}): Promise<WebhookDlqListResponse> {
    return this.listDlqEntries(params);
  }

  /** Alias of `getDlqEntry` matching the OpenAPI operation name. */
  async getWebhookDlqEntry(id: string): Promise<WebhookDlqEntryResponse> {
    return this.getDlqEntry(id);
  }

  /** Alias of `replayDlqEntry` matching the OpenAPI operation name. */
  async replayWebhookDlq(id: string): Promise<WebhookDlqReplayResponse> {
    return this.replayDlqEntry(id);
  }

  /** Alias of `deleteDlqEntry` matching the OpenAPI operation name. */
  async deleteWebhookDlqEntry(id: string): Promise<void> {
    return this.deleteDlqEntry(id);
  }

  /** Alias of `clearDlq` matching the OpenAPI operation name. */
  async clearWebhookDlq(): Promise<WebhookDlqClearResponse> {
    return this.clearDlq();
  }

  private async deleteRequest(path: string): Promise<void> {
    const res = await this.fetchWithRetry(
      new URL(path, this.baseUrl),
      {
        method: 'DELETE',
        headers: { Authorization: this.authorization },
      },
      { retryable: true, retryStatuses: RETRYABLE_NO_CONFLICT_STATUSES },
    );
    if (!res.ok) {
      const problem = (await res.json().catch(() => undefined)) as ProblemDetails | undefined;
      throw new FileFairyApiError(res.status, problem);
    }
  }

  /** Signs a FileFairy Signed URL locally with HMAC-SHA256 without transmitting the signing secret. */
  static async signUrl(params: {
    baseId: string;
    secret: string;
    job: Record<string, unknown> | string;
    baseUrl?: string;
    cacheKey?: string;
    exp?: number | string;
    inline?: boolean;
  }): Promise<{ url: string; baseId: string; signature: string; cacheKey?: string; exp?: number }> {
    const cleanBaseUrl = (params.baseUrl ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    if (!params.baseId) throw new Error('signUrl requires baseId');
    if (!params.secret) throw new Error('signUrl requires secret');
    const jobJson = typeof params.job === 'string' ? params.job : JSON.stringify(params.job);
    const rawJobParam = encodeUtf8Base64Url(jobJson);
    const normalizedCacheKey = params.cacheKey && params.cacheKey.length > 0 ? params.cacheKey : undefined;
    const rawExp = params.exp !== undefined && params.exp !== '' ? String(params.exp) : undefined;
    if (rawExp !== undefined && !/^\d+$/.test(rawExp)) {
      throw new Error('signUrl exp must be a non-negative Unix epoch timestamp in seconds');
    }
    const canonical =
      rawExp !== undefined
        ? `${params.baseId}\n${rawJobParam}\n${normalizedCacheKey ?? ''}\n${rawExp}`
        : `${params.baseId}\n${rawJobParam}\n${normalizedCacheKey ?? ''}`;
    const digest = await computeHmacSha256(params.secret, canonical);
    if (!digest) throw new Error('HMAC-SHA256 is unavailable in this runtime');
    const signature = Array.from(digest)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const query = new URLSearchParams({ job: rawJobParam, s: signature });
    if (normalizedCacheKey !== undefined) query.set('cache_key', normalizedCacheKey);
    if (rawExp !== undefined) query.set('exp', rawExp);
    if (params.inline) query.set('inline', '1');
    const url = `${cleanBaseUrl}/api/v1/signed-urls/${encodeURIComponent(params.baseId)}/run?${query.toString()}`;
    return {
      url,
      baseId: params.baseId,
      signature,
      ...(normalizedCacheKey !== undefined ? { cacheKey: normalizedCacheKey } : {}),
      ...(rawExp !== undefined ? { exp: Number(rawExp) } : {}),
    };
  }

  private async jsonRequest<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<T> {
    const methodName = method.toUpperCase();
    const isDelete = methodName === 'DELETE';
    const headers: Record<string, string> = { Authorization: this.authorization };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const res = await this.fetchWithRetry(
      new URL(path, this.baseUrl),
      {
        method: methodName,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      {
        retryable: methodName === 'GET' || isDelete || Boolean(idempotencyKey),
        retryStatuses: isDelete ? RETRYABLE_NO_CONFLICT_STATUSES : RETRYABLE_HTTP_STATUSES,
      },
    );
    if (!res.ok) {
      const problem = (await res.json().catch(() => undefined)) as ProblemDetails | undefined;
      throw new FileFairyApiError(res.status, problem);
    }
    return (await res.json()) as T;
  }

  /**
   * Verifies incoming HMAC-SHA256 webhook signature.
   * Supports Standard Webhooks (`v1,<base64>` space-separated signatures with `{deliveryId}.{timestamp}.{payload}`)
   * and legacy (`sha256=<hex>` or `<hex>` over `{timestamp}.{payload}`).
   * Note: For a standard `whsec_` secret the HMAC key is the base64-decoded bytes after the prefix; legacy values
   * without that encoding use their UTF-8 bytes verbatim.
   */
  static async verifyWebhookSignature(
    payload: string,
    signature: string,
    timestamp: number,
    secret: string,
    toleranceOrOptions: number | VerifyWebhookOptions = 300,
    maybeDeliveryId?: string,
  ): Promise<boolean> {
    if (!secret) return false;
    const opts = typeof toleranceOrOptions === 'object' ? toleranceOrOptions : undefined;
    const toleranceSeconds = opts?.toleranceSeconds ?? (typeof toleranceOrOptions === 'number' ? toleranceOrOptions : 300);
    if (!Number.isFinite(toleranceSeconds) || toleranceSeconds < 0) return false;
    const deliveryId = opts?.deliveryId ?? opts?.webhookId ?? maybeDeliveryId;

    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > toleranceSeconds) {
      return false;
    }

    const trimmedSig = signature.trim();
    const tokens = trimmedSig.split(/\s+/).filter(Boolean);
    const isStandardMode = (deliveryId !== undefined && deliveryId !== '') || tokens.some((tok) => tok.startsWith('v1,'));

    const key = webhookSigningKey(secret);
    if (isStandardMode) {
      if (!deliveryId) return false;
      const digest = await computeHmacSha256(key, `${deliveryId}.${timestamp}.${payload}`);
      if (!digest) return false;
      const expectedToken = `v1,${bytesToBase64(digest)}`;
      let matched = false;
      for (const token of tokens) {
        if (constantTimeEqual(token, expectedToken)) {
          matched = true;
        }
      }
      return matched;
    }

    const cleanSig = trimmedSig.replace(/^sha256=/, '').trim();
    const digest = await computeHmacSha256(key, `${timestamp}.${payload}`);
    if (!digest) return false;
    const expectedHex = Array.from(digest)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    return constantTimeEqual(cleanSig, expectedHex);
  }
}

function extractTusStorageKey(headers: Headers): string | undefined {
  // Prefer X-Storage-Key; fall back to deprecated EasyConvert-Storage-Key (scheduled for removal in API v2) and Storage-Key.
  return headers.get('X-Storage-Key') || headers.get('EasyConvert-Storage-Key') || headers.get('Storage-Key') || undefined;
}

function encodeUtf8Base64(input: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(input, 'utf-8').toString('base64');
  }
  return bytesToBase64(new TextEncoder().encode(input));
}

function encodeUtf8Base64Url(input: string): string {
  return encodeUtf8Base64(input).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array | null {
  try {
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(value, 'base64'));
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function webhookSigningKey(secret: string): Uint8Array {
  const trimmed = secret.trim();
  if (trimmed.startsWith('whsec_')) {
    const encoded = trimmed.slice('whsec_'.length);
    if (encoded.length > 0 && encoded.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      const decoded = base64ToBytes(encoded);
      if (decoded && decoded.length >= 24 && decoded.length <= 64) return decoded;
    }
  }
  return new TextEncoder().encode(secret);
}

async function computeHmacSha256(secret: string | Uint8Array, message: string): Promise<Uint8Array | null> {
  const enc = new TextEncoder();
  const keyBytes = new Uint8Array(typeof secret === 'string' ? enc.encode(secret) : secret);
  if (typeof globalThis.crypto?.subtle !== 'undefined') {
    const key = await globalThis.crypto.subtle.importKey(
      'raw',
      keyBytes,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const sigBuffer = await globalThis.crypto.subtle.sign('HMAC', key, enc.encode(message));
    return new Uint8Array(sigBuffer);
  }
  try {
    const cryptoMod = await import('node:crypto');
    return new Uint8Array(cryptoMod.createHmac('sha256', keyBytes).update(message).digest());
  } catch {
    return null;
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/** @deprecated Use `FileFairyClientConfig` instead. Scheduled for removal in v2.0.0. */
export type EasyConvertClientConfig = FileFairyClientConfig;
/** @deprecated Use `FileFairyApiError` instead. Scheduled for removal in v2.0.0. */
export type EasyConvertApiError = FileFairyApiError;
/** @deprecated Use `FileFairyApiError` instead. Scheduled for removal in v2.0.0. */
export const EasyConvertApiError = FileFairyApiError;
/** @deprecated Use `FileFairyClient` instead. Scheduled for removal in v2.0.0. */
export type EasyConvertClient = FileFairyClient;
/** @deprecated Use `FileFairyClient` instead. Scheduled for removal in v2.0.0. */
export const EasyConvertClient = FileFairyClient;
