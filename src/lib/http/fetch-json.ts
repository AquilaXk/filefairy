import type { Logger } from '../logger-core';
import { redactFailureText, redactText, STANDARD_PATH_ROOTS } from '../security/redact';

const MAX_BODY_SNIPPET_CHARS = 256;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_POLL_MAX_ATTEMPTS = 60;

export type FetchJsonErrorKind = 'http' | 'invalid_json' | 'validation' | 'timeout' | 'network';

export type FetchJsonLogger = Pick<Logger, 'warn' | 'error'>;

export interface FetchJsonFailureLog {
  kind: FetchJsonErrorKind;
  status: number;
  urlPath: string;
  bodySnippet: string;
  message: string;
  context?: string;
}

export interface SafeJsonResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
}

export interface FetchJsonBaseOptions extends RequestInit {
  /** Optional request timeout in milliseconds; combined cleanly with `signal`. */
  timeoutMs?: number;
  /** Convenience JSON payload; serialized with `JSON.stringify` and sets `Content-Type: application/json` if absent. */
  json?: unknown;
  /** Custom `fetch` transport (useful for unit tests or specialized runtimes). */
  fetchImpl?: typeof fetch;
}

export interface FetchJsonSafeOptions<T = unknown> extends FetchJsonBaseOptions {
  /** Optional parser/validator for parsed JSON; returns `null` when the payload does not match. */
  parse?: (raw: unknown) => T | null;
}

export interface FetchJsonOptions<T = unknown> extends FetchJsonBaseOptions {
  /** Optional runtime parser/validator invoked on the decoded JSON payload. */
  parse?: (raw: unknown) => T;
  /** Allows empty response bodies (e.g. HTTP 204) instead of throwing `invalid_json`. */
  allowEmptyBody?: boolean;
  /** Optional structured logger (server/edge `Logger`); receives redacted URL paths and snippets only. */
  logger?: FetchJsonLogger;
  /** Optional human-readable label attached to structured failure logs. */
  logContext?: string;
  /** Optional browser-safe failure callback invoked on non-abort failures. */
  onError?: (info: FetchJsonFailureLog) => void;
}

export interface FetchJsonErrorInit {
  status: number;
  urlPath: string;
  bodySnippet: string;
  kind: FetchJsonErrorKind;
  payload?: unknown;
  cause?: unknown;
}

/**
 * Structured error thrown by `fetchJson` for non-2xx HTTP responses, malformed JSON, schema validation failures,
 * request timeouts, and network errors. `urlPath` and `bodySnippet` are always redacted so secrets never leak.
 */
export class FetchJsonError extends Error {
  readonly status: number;
  readonly urlPath: string;
  readonly bodySnippet: string;
  readonly kind: FetchJsonErrorKind;
  readonly payload?: unknown;

  constructor(message: string, init: FetchJsonErrorInit) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'FetchJsonError';
    this.status = init.status;
    this.urlPath = init.urlPath;
    this.bodySnippet = init.bodySnippet;
    this.kind = init.kind;
    this.payload = init.payload;
  }
}

/**
 * Checks whether an error was thrown because an `AbortController` cancelled an in-flight `fetch` or polling loop.
 */
export function isAbortError(error: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

/**
 * Strips credentials, query strings, and fragments from a URL and redacts secret-like tokens so it is safe to log.
 */
export function sanitizeUrlPath(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '/';
  const withoutHashOrQuery = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  try {
    const parsed = new URL(trimmed);
    return redactText(`${parsed.origin}${parsed.pathname}`);
  } catch {
    return redactText(withoutHashOrQuery);
  }
}

function sanitizeBodySnippet(rawText: string): string {
  if (!rawText) return '';
  const collapsed = rawText.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const redacted = redactFailureText(collapsed, STANDARD_PATH_ROOTS);
  if (redacted.length <= MAX_BODY_SNIPPET_CHARS) return redacted;
  return `${redacted.slice(0, MAX_BODY_SNIPPET_CHARS - 3)}...`;
}

function withJsonContentType(rawHeaders: HeadersInit | undefined): HeadersInit {
  if (rawHeaders === undefined) {
    return { 'Content-Type': 'application/json' };
  }
  if (rawHeaders instanceof Headers) {
    const next = new Headers(rawHeaders);
    if (!next.has('content-type')) next.set('Content-Type', 'application/json');
    return next;
  }
  if (Array.isArray(rawHeaders)) {
    const hasContentType = rawHeaders.some(([key]) => key.toLowerCase() === 'content-type');
    return hasContentType ? rawHeaders : [...rawHeaders, ['Content-Type', 'application/json']];
  }
  const hasContentType = Object.keys(rawHeaders).some((key) => key.toLowerCase() === 'content-type');
  return hasContentType ? rawHeaders : { 'Content-Type': 'application/json', ...rawHeaders };
}

function prepareRequestInit(options?: FetchJsonBaseOptions): RequestInit {
  if (!options) return {};
  const { timeoutMs: _timeoutMs, json, fetchImpl: _fetchImpl, headers: rawHeaders, ...rest } = options;
  if (json === undefined) {
    return rawHeaders !== undefined ? { ...rest, headers: rawHeaders } : rest;
  }
  return {
    ...rest,
    headers: withJsonContentType(rawHeaders),
    body: JSON.stringify(json),
  };
}

interface ScopedSignal {
  signal: AbortSignal | undefined;
  didTimeout: () => boolean;
  cleanup: () => void;
}

function composeFetchSignal(externalSignal: AbortSignal | null | undefined, timeoutMs: number | undefined): ScopedSignal {
  if (timeoutMs === undefined) {
    return { signal: externalSignal ?? undefined, didTimeout: () => false, cleanup: () => undefined };
  }
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => {
    clearTimeout(timer);
    controller.abort(externalSignal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
  };
  if (externalSignal?.aborted) {
    onExternalAbort();
  } else {
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    if (controller.signal.aborted) return;
    timedOut = true;
    controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms.`, 'TimeoutError'));
  }, Math.max(0, timeoutMs));

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function reportFetchFailure<T>(options: FetchJsonOptions<T> | undefined, error: FetchJsonError): void {
  const info: FetchJsonFailureLog = {
    kind: error.kind,
    status: error.status,
    urlPath: error.urlPath,
    bodySnippet: error.bodySnippet,
    message: error.message,
    ...(options?.logContext ? { context: options.logContext } : {}),
  };
  if (options?.logger) {
    const label = options.logContext ?? 'fetchJson request failed';
    options.logger.warn(label, {
      kind: info.kind,
      status: info.status,
      urlPath: info.urlPath,
      ...(info.bodySnippet ? { bodySnippet: info.bodySnippet } : {}),
    });
  }
  options?.onError?.(info);
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error };
  }
}

async function readResponseTextSafe(res: Response): Promise<string> {
  if (typeof res.text === 'function') {
    return res.text().catch(() => '');
  }
  if (typeof res.json === 'function') {
    const parsed = await res.json().catch(() => null);
    return parsed === null ? '' : JSON.stringify(parsed);
  }
  return '';
}

/**
 * Fetches JSON from `url` with `AbortSignal` and optional `timeoutMs`, typed parsing/validation,
 * structured `FetchJsonError` failures, and secret-free warning logs.
 */
export async function fetchJson<T = unknown>(url: string, options?: FetchJsonOptions<T>): Promise<T> {
  const urlPath = sanitizeUrlPath(url);
  const transport = options?.fetchImpl ?? fetch;
  const scoped = composeFetchSignal(options?.signal, options?.timeoutMs);
  const baseInit = prepareRequestInit(options);
  const requestInit: RequestInit = scoped.signal ? { ...baseInit, signal: scoped.signal } : baseInit;

  let res: Response;
  try {
    res = await transport(url, requestInit);
  } catch (error) {
    scoped.cleanup();
    if (scoped.didTimeout()) {
      const timeoutErr = new FetchJsonError(`Request to ${urlPath} timed out after ${options?.timeoutMs}ms`, {
        status: 0,
        urlPath,
        bodySnippet: '',
        kind: 'timeout',
        cause: error,
      });
      reportFetchFailure(options, timeoutErr);
      throw timeoutErr;
    }
    if (options?.signal?.aborted || isAbortError(error)) {
      throw error;
    }
    const detail = redactFailureText(error instanceof Error ? error.message : String(error), STANDARD_PATH_ROOTS);
    const netErr = new FetchJsonError(`Request to ${urlPath} failed: ${detail}`, {
      status: 0,
      urlPath,
      bodySnippet: '',
      kind: 'network',
      cause: error,
    });
    reportFetchFailure(options, netErr);
    throw netErr;
  }

  let rawText: string;
  try {
    rawText = await readResponseTextSafe(res);
  } finally {
    scoped.cleanup();
  }

  const bodySnippet = sanitizeBodySnippet(rawText);
  if (!res.ok) {
    const parsedErrBody = rawText.trim() ? tryParseJson(rawText) : null;
    const httpErr = new FetchJsonError(`HTTP ${res.status} from ${urlPath}`, {
      status: res.status,
      urlPath,
      bodySnippet,
      kind: 'http',
      payload: parsedErrBody?.ok ? parsedErrBody.value : undefined,
    });
    reportFetchFailure(options, httpErr);
    throw httpErr;
  }

  if (rawText.trim().length === 0) {
    if (options?.allowEmptyBody) {
      return options.parse ? options.parse(null) : (null as T);
    }
    const emptyErr = new FetchJsonError(`Empty JSON response from ${urlPath}`, {
      status: res.status,
      urlPath,
      bodySnippet: '',
      kind: 'invalid_json',
    });
    reportFetchFailure(options, emptyErr);
    throw emptyErr;
  }

  const decoded = tryParseJson(rawText);
  if (!decoded.ok) {
    const jsonErr = new FetchJsonError(`Malformed JSON response from ${urlPath}`, {
      status: res.status,
      urlPath,
      bodySnippet,
      kind: 'invalid_json',
      cause: decoded.error,
    });
    reportFetchFailure(options, jsonErr);
    throw jsonErr;
  }

  if (!options?.parse) {
    return decoded.value as T;
  }

  try {
    return options.parse(decoded.value);
  } catch (error) {
    if (error instanceof FetchJsonError) {
      reportFetchFailure(options, error);
      throw error;
    }
    const validationErr = new FetchJsonError(`Invalid JSON response shape from ${urlPath}`, {
      status: res.status,
      urlPath,
      bodySnippet,
      kind: 'validation',
      payload: decoded.value,
      cause: error,
    });
    reportFetchFailure(options, validationErr);
    throw validationErr;
  }
}

function buildSafeRequestInit<T>(
  init: FetchJsonSafeOptions<T> | undefined,
  signal: AbortSignal | undefined
): RequestInit | undefined {
  if (init === undefined && signal === undefined) return undefined;
  const baseInit = prepareRequestInit(init);
  return signal ? { ...baseInit, signal } : baseInit;
}

/**
 * Non-throwing JSON fetch helper returning `{ ok, status, data }`, safely parsing JSON bodies even on non-2xx
 * responses without throwing on empty or non-JSON payloads. Network and abort errors still reject.
 */
export async function fetchJsonSafe<T = unknown>(
  url: string,
  init?: FetchJsonSafeOptions<T>
): Promise<SafeJsonResult<T>> {
  const transport = init?.fetchImpl ?? fetch;
  const scoped = composeFetchSignal(init?.signal, init?.timeoutMs);
  const requestInit = buildSafeRequestInit(init, scoped.signal);

  try {
    const res = requestInit ? await transport(url, requestInit) : await transport(url);
    const raw = typeof res.json === 'function' ? ((await res.json().catch(() => null)) as unknown) : null;
    const data = init?.parse ? init.parse(raw) : (raw as T | null);
    return { ok: res.ok, status: res.status, data };
  } finally {
    scoped.cleanup();
  }
}

/**
 * Waits `ms` milliseconds unless `signal` aborts first. Resolves `true` when the delay completes,
 * or `false` immediately upon abort (cleaning up timers and event listeners).
 */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type PollTimeoutReason = 'max_attempts' | 'deadline';

/** Raised by `pollUntil` when `maxAttempts` or `maxWaitMs` is exhausted before completion. */
export class PollTimeoutError extends Error {
  readonly attempts: number;
  readonly reason: PollTimeoutReason;

  constructor(message: string, attempts: number, reason: PollTimeoutReason) {
    super(message);
    this.name = 'PollTimeoutError';
    this.attempts = attempts;
    this.reason = reason;
  }
}

export type PollStepResult<T> = { done: true; value: T } | { done: false };

export interface PollUntilOptions {
  /** Cancellation signal; aborts immediately both between attempts and during backoff sleeps. */
  signal?: AbortSignal;
  /** First pause duration in ms (defaults to `intervalMs`). */
  initialDelayMs?: number;
  /** Steady-state pause duration in ms (defaults to 1000). */
  intervalMs?: number;
  /** Optional backoff multiplier per attempt (`>= 1`, defaults to 1). */
  backoffFactor?: number;
  /** Maximum pause duration in ms when `backoffFactor > 1` (defaults to `intervalMs`). */
  maxIntervalMs?: number;
  /** Maximum number of attempts; defaults to 60 when `maxWaitMs` is omitted. */
  maxAttempts?: number;
  /** Optional wall-clock deadline in ms from the start of `pollUntil`. */
  maxWaitMs?: number;
  /** Wait one interval before running the first attempt (defaults to `false`). */
  delayBeforeFirst?: boolean;
  /** Round backoff delays to the nearest integer millisecond (defaults to `true`). */
  roundDelay?: boolean;
  /** Optional factory for the error thrown when `pollUntil` aborts between steps. */
  onAbort?: () => unknown;
  /** Clock override for deterministic tests. */
  now?: () => number;
  /** Sleep override for deterministic tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
}

function createAbortError(signal: AbortSignal | undefined, onAbort?: () => unknown): unknown {
  if (onAbort) return onAbort();
  return signal?.reason ?? new DOMException('Polling aborted.', 'AbortError');
}

function resolvePollingBounds(options: PollUntilOptions | undefined): {
  initialDelayMs: number;
  maxIntervalMs: number;
  backoffFactor: number;
  maxAttempts: number;
  maxWaitMs: number | undefined;
} {
  const intervalMs = Math.max(0, options?.intervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const maxIntervalMs = Math.max(0, options?.maxIntervalMs ?? intervalMs);
  const initialDelayMs = Math.min(Math.max(0, options?.initialDelayMs ?? intervalMs), Math.max(maxIntervalMs, intervalMs));
  const backoffFactor = Math.max(1, options?.backoffFactor ?? 1);
  const maxWaitMs = options?.maxWaitMs;
  const maxAttempts =
    options?.maxAttempts ?? (maxWaitMs !== undefined ? Number.POSITIVE_INFINITY : DEFAULT_POLL_MAX_ATTEMPTS);
  return { initialDelayMs, maxIntervalMs, backoffFactor, maxAttempts, maxWaitMs };
}

function nextPollDelay(delayMs: number, backoffFactor: number, maxIntervalMs: number, roundDelay: boolean): number {
  const scaled = delayMs * backoffFactor;
  return Math.min(roundDelay ? Math.round(scaled) : scaled, maxIntervalMs);
}

async function waitPollInterval(params: {
  delayMs: number;
  deadline: number | undefined;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<boolean>;
  signal: AbortSignal | undefined;
  onAbort: (() => unknown) | undefined;
}): Promise<void> {
  const sleepMs = params.deadline !== undefined ? Math.min(params.delayMs, Math.max(0, params.deadline - params.now())) : params.delayMs;
  const continued = await params.sleep(sleepMs, params.signal);
  if (!continued || params.signal?.aborted) {
    throw createAbortError(params.signal, params.onAbort);
  }
}

function assertWithinPollLimits(attempt: number, maxAttempts: number, deadline: number | undefined, maxWaitMs: number | undefined, now: () => number): void {
  if (attempt >= maxAttempts) {
    throw new PollTimeoutError(`Polling exceeded ${maxAttempts} attempts.`, attempt, 'max_attempts');
  }
  if (deadline !== undefined && now() >= deadline) {
    throw new PollTimeoutError(`Polling exceeded deadline of ${maxWaitMs}ms.`, attempt, 'deadline');
  }
}

/**
 * Runs an async polling `step` sequentially (never overlapping in-flight work) until it returns `{ done: true, value }`,
 * `signal` aborts, or `maxAttempts` / `maxWaitMs` is reached.
 */
export async function pollUntil<T>(
  step: (attempt: number) => Promise<PollStepResult<T>>,
  options?: PollUntilOptions
): Promise<T> {
  const signal = options?.signal;
  const now = options?.now ?? Date.now;
  const sleep = options?.sleep ?? sleepAbortable;
  const roundDelay = options?.roundDelay ?? true;
  const onAbort = options?.onAbort;
  const { initialDelayMs, maxIntervalMs, backoffFactor, maxAttempts, maxWaitMs } = resolvePollingBounds(options);
  const deadline = maxWaitMs !== undefined ? now() + Math.max(0, maxWaitMs) : undefined;
  let delayMs = initialDelayMs;
  let attempt = 0;

  while (attempt < maxAttempts) {
    if (signal?.aborted) throw createAbortError(signal, onAbort);
    if (options?.delayBeforeFirst && attempt === 0) {
      if (deadline !== undefined && now() >= deadline) {
        throw new PollTimeoutError('Polling timed out before the first attempt.', attempt, 'deadline');
      }
      await waitPollInterval({ delayMs, deadline, now, sleep, signal, onAbort });
      delayMs = nextPollDelay(delayMs, backoffFactor, maxIntervalMs, roundDelay);
    }

    attempt += 1;
    const outcome = await step(attempt);
    if (outcome.done) return outcome.value;
    if (signal?.aborted) throw createAbortError(signal, onAbort);

    assertWithinPollLimits(attempt, maxAttempts, deadline, maxWaitMs, now);
    await waitPollInterval({ delayMs, deadline, now, sleep, signal, onAbort });
    delayMs = nextPollDelay(delayMs, backoffFactor, maxIntervalMs, roundDelay);
  }

  throw new PollTimeoutError(`Polling exceeded ${maxAttempts} attempts.`, attempt, 'max_attempts');
}
