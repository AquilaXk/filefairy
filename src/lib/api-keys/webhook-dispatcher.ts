/**
 * Durable webhook dispatcher and retry scheduling:
 * signs `{id}.{timestamp}.{body}`, clamps and honors `Retry-After`, enforces bounded history,
 * stops on 410, and dead-letters non-retryable 4xx or exhausted deliveries.
 */
import crypto from 'node:crypto';
import { redactForOutput, redactText } from '../security/redact';
import { fetch as undiciFetch, Agent } from 'undici';
import { createSsrfSafeAgent, isSsrfBlockedError, validateUrlForSsrf } from '../security/ssrf';
import type { WebhookDlqEntry } from './types';
import { WebhookDlqStore, type DlqPage, type DlqPageOptions } from './webhook-dlq-store';
import { redisKeyStore } from './redis-key-store';
import { redisUserStore } from '../auth/redis-user-store';
import { getWebhookSecretStore, requireWebhookTargetId } from './webhook-secret-store';
import { decryptSecret, encryptSecret } from './secret-encryption';
import { openWebhookSecret, openWebhookSecretOrLog, sealWebhookSecret } from '../security/sealed-webhook-secret';
import {
  createQueueEngine,
  Worker,
  type IQueueEngine,
  type Job,
} from '../queue/bullmq-engine';
import { MISSING_WEBHOOK_SECRET_REASON, setWebhookOutboxHandler } from './webhook-outbox';
import { normalizeCircuitEndpoint, WebhookCircuitBreaker } from './webhook-circuit-breaker';
import { webhookDeliveryLogStore } from '../webhooks/deliveries';
import { createLogger } from '../logger';

const log = createLogger('api-keys/webhook-dispatcher');

export { MISSING_WEBHOOK_SECRET_REASON };

/**
 * How long a dead letter is kept after its delivery failed: 30 days, within the 2 to 90 days for which webhook delivery
 * services keep a failed delivery for a manual redelivery (docs/policy-decisions.md, entry 147). The download link in a
 * letter expires long before, so a later redelivery would only announce a file that is gone.
 */
export const WEBHOOK_DLQ_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function isDlqEntryExpired(entry: WebhookDlqEntry, now: number): boolean {
  return !(entry.failedAt > now - WEBHOOK_DLQ_RETENTION_MS);
}

export type WebhookEvent =
  | 'conversion.completed'
  | 'conversion.failed'
  | 'job.created'
  | 'job.active'
  | 'job.completed'
  | 'job.failed'
  | 'graph.completed'
  | 'graph.failed'
  | 'quota.warning'
  | 'key.expiring_soon'
  | 'webhook.test';

export interface WebhookPayload<T = Record<string, unknown>> {
  id: string;
  event: WebhookEvent;
  timestamp: number;
  data: T;
}

export interface WebhookDispatchOptions {
  maxRetries?: number;
  timeoutMs?: number;
  initialDelayMs?: number;
  skipDlq?: boolean;
  deliveryId?: string;
  async?: boolean;
  subscribedEvents?: string[];
  /** Owner recorded on the DLQ entry if delivery fails; required to see or manage the entry later. */
  ownerUserId?: string;
  ownerKeyId?: string;
  targetId?: string;
  /** Subscription that owns this delivery, when the account-level subscription fan-out sent it. */
  subscriptionId?: string;
  previousSecret?: string;
  previousExpiresAt?: number;
  durable?: boolean;
  retrySchedule?: readonly number[];
}

export type WebhookErrorCode = 'ESSRFBLOCKED' | 'EINVALIDURL';

export interface WebhookDeliveryAttempt {
  attemptNumber: number;
  timestamp: number;
  statusCode?: number;
  error?: string;
  errorCode?: WebhookErrorCode;
  durationMs: number;
}

export interface DualSecretSignatureVerificationParams {
  deliveryId: string;
  timestamp: number;
  bodyString: string;
  signatureHeader: string;
  primarySecret: string;
  secondarySecret?: string;
  toleranceSeconds?: number;
}

export interface WebhookDispatchResult {
  id: string;
  url: string;
  event: WebhookEvent;
  success: boolean;
  skipped?: boolean;
  totalAttempts: number;
  finalStatusCode?: number;
  durationMs: number;
  attempts: WebhookDeliveryAttempt[];
}

/** How long an ended delivery job stays in the webhook queue: a day to look at a failure, an hour after a success. */
const WEBHOOK_COMPLETED_JOB_KEEP_SECONDS = 3600;
const WEBHOOK_FAILED_JOB_KEEP_SECONDS = 24 * 3600;

/** What every delivery job gets: single queue attempt (retries use explicit delayed jobs), bounded retention, and secret stripping on finish. */
const WEBHOOK_JOB_OPTIONS = {
  attempts: 1,
  removeOnComplete: { age: WEBHOOK_COMPLETED_JOB_KEEP_SECONDS },
  removeOnFail: { age: WEBHOOK_FAILED_JOB_KEEP_SECONDS },
  removeDataOnFinish: ['secret', 'sealedPreviousSecret'],
} as const;

function webhookAttemptJobId(deliveryId: string, attemptNumber: number): string {
  return `job_wh_${deliveryId}_a${attemptNumber}`;
}

export interface WebhookJobData<T = unknown> {
  deliveryId: string;
  targetUrl: string;
  event: WebhookEvent;
  data: T;
  /** Top-level owner id mirrored from `options.ownerUserId` so queue user indices track deliveries. */
  userId?: string;
  /** The signing secret sealed for `deliveryId` (a retry is a new job with the same delivery id), or empty. */
  secret: string;
  /** Previous signing secret sealed for `deliveryId` during key rotation grace windows. */
  sealedPreviousSecret?: string;
  options?: WebhookDispatchOptions;
  attemptNumber: number;
  attempts: WebhookDeliveryAttempt[];
  createdAt: number;
}

/**
 * Standard enterprise webhook exponential retry intervals (in ms):
 * 30s, 2m, 10m, 1h, 6h, 24h
 */
export const WEBHOOK_RETRY_SCHEDULE_MS = [
  30_000,
  120_000,
  600_000,
  3_600_000,
  21_600_000,
  86_400_000,
] as const;

export type WebhookStatusAction = 'success' | 'deactivate' | 'dlq_immediate' | 'retry';

function classifyStatusCode(code: number): WebhookStatusAction {
  if (code >= 200 && code < 300) return 'success';
  if (code === 410) return 'deactivate';
  if (code === 408 || code === 429 || code >= 500) return 'retry';
  if (code >= 300 && code < 500) return 'dlq_immediate';
  return 'retry';
}

function classifyErrorMessage(err: string): WebhookStatusAction {
  if (err.includes('SSRF blocked')) {
    return 'dlq_immediate';
  }
  return 'retry';
}

/**
 * Classifies HTTP response status codes and network errors:
 * - 2xx: Success
 * - 410: Permanent deactivation (no retries, no DLQ)
 * - 4xx (except 408, 429): Non-retryable client error (immediate DLQ transfer)
 * - 5xx, 408, 429, timeouts: Retryable
 * - Typed SSRF/invalid-URL error codes: immediate DLQ transfer
 */
export function classifyWebhookStatus(
  statusCode?: number,
  error?: string,
  errorCode?: WebhookErrorCode
): WebhookStatusAction {
  if (errorCode === 'ESSRFBLOCKED' || errorCode === 'EINVALIDURL') {
    return 'dlq_immediate';
  }
  if (statusCode !== undefined) {
    return classifyStatusCode(statusCode);
  }
  if (error) {
    return classifyErrorMessage(error);
  }
  return 'retry';
}

export type RetryAfterHeaders = { get(name: string): string | null } | Record<string, string | string[] | undefined>;

function extractRetryAfterHeader(
  headers: RetryAfterHeaders
): string | null {
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get(name: string): string | null }).get('retry-after');
  }
  const rec = headers as Record<string, string | string[] | undefined>;
  const raw = rec['retry-after'] ?? rec['Retry-After'];
  if (Array.isArray(raw)) return raw[0] ?? null;
  return typeof raw === 'string' ? raw : null;
}

const MAX_RETRY_AFTER_HEADER_LENGTH = 128;
const MAX_RETRY_DELAY_MS = 86_400_000;
const MIN_RETRY_DELAY_MS = 1000;
const MAX_WEBHOOK_ATTEMPT_HISTORY = 20;
const MAX_WEBHOOK_RETRIES = 20;

function parseRetryAfterDelayMs(headerValue: string): number | null {
  const trimmed = headerValue.trim();
  if (!trimmed || trimmed.length > MAX_RETRY_AFTER_HEADER_LENGTH) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.max(MIN_RETRY_DELAY_MS, Math.ceil(seconds * 1000)));
    }
  }
  const dateParsed = Date.parse(trimmed);
  if (!Number.isNaN(dateParsed)) {
    const diff = dateParsed - Date.now();
    return Math.min(MAX_RETRY_DELAY_MS, Math.max(MIN_RETRY_DELAY_MS, diff));
  }
  return null;
}

/**
 * Computes retry delay honoring HTTP Retry-After header with fallback to exponential schedule and full jitter.
 */
export function computeRetryDelay(
  attemptNumber: number,
  responseHeaders?: RetryAfterHeaders | null,
  overrideSchedule?: readonly number[]
): number {
  if (responseHeaders) {
    const rawVal = extractRetryAfterHeader(responseHeaders);
    if (rawVal) {
      const parsed = parseRetryAfterDelayMs(rawVal);
      if (parsed !== null) return parsed;
    }
  }

  const schedule = overrideSchedule ?? WEBHOOK_RETRY_SCHEDULE_MS;
  const index = Math.min(Math.max(0, attemptNumber - 1), schedule.length - 1);
  const baseIntervalMs = schedule[index];
  if (baseIntervalMs <= 1000) return baseIntervalMs;
  return crypto.randomInt(1000, baseIntervalMs + 1);
}

function isDlqEntryOwnedBy(entry: WebhookDlqEntry, ownerUserId: string): boolean {
  return Boolean(ownerUserId) && entry.ownerUserId === ownerUserId;
}

/**
 * Enterprise Asynchronous Webhook Dispatcher with HMAC-SHA256 Signature Verification,
 * Zero-Trust SSRF Protection against cloud metadata/private ranges, Exponential Retries,
 * and Redis/In-Memory Dead Letter Queue (DLQ) with Manual Replay.
 */
/**
 * The secret that signs first for a target whose rotation record is `record`: a caller's own secret stays, except the one the
 * target rotated away from (a job queued before the rotation), which the current secret replaces, since that is the one the
 * receiver now trusts first.
 */
function leadingSecret(callerSecret: string, record: { primary: string; previous?: string }): string {
  return !callerSecret || callerSecret === record.primary || callerSecret === record.previous ? record.primary : callerSecret;
}

const DLQ_REPLAY_LOCK_TTL_MS = 15_000;
const DLQ_REPLAY_UNLOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

function skippedReplayResult(
  id: string,
  url: string = '',
  event: WebhookEvent = 'conversion.completed',
  statusCode: 409 | 503 = 409
): WebhookDispatchResult {
  return {
    id,
    url,
    event,
    success: false,
    skipped: true,
    totalAttempts: 0,
    finalStatusCode: statusCode,
    durationMs: 0,
    attempts: [],
  };
}

const STANDARD_SECRET_PREFIX = 'whsec_';
const STANDARD_SECRET_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The HMAC key of a webhook secret. A standard `whsec_` secret carries base64-encoded key bytes (24 to 64 bytes);
 * shorter legacy or test values keep their UTF-8 bytes so existing endpoints keep verifying.
 */
export function webhookSigningKey(secret: string): Buffer {
  const trimmed = secret.trim();
  if (trimmed.startsWith(STANDARD_SECRET_PREFIX)) {
    const encoded = trimmed.slice(STANDARD_SECRET_PREFIX.length);
    if (encoded.length > 0 && encoded.length % 4 === 0 && STANDARD_SECRET_BASE64.test(encoded)) {
      const decoded = Buffer.from(encoded, 'base64');
      if (decoded.length >= 24 && decoded.length <= 64) return decoded;
    }
  }
  return Buffer.from(secret, 'utf8');
}

export class WebhookDispatcher {
  private readonly deliveryHistory: WebhookDispatchResult[] = [];
  private readonly maxHistorySize = 100;
  private readonly inMemoryDlq = new Map<string, WebhookDlqEntry>();
  private readonly dlq = new WebhookDlqStore(this.inMemoryDlq, () => redisKeyStore.getRedisClient(), WEBHOOK_DLQ_RETENTION_MS);
  private readonly retryAfterByResult = new WeakMap<WebhookDispatchResult, string>();
  private readonly circuitBreaker = new WebhookCircuitBreaker();
  private readonly replayingDlqIds = new Set<string>();
  private readonly ssrfAgent: Agent;
  private customFetch?: typeof undiciFetch;

  constructor(customAgent?: Agent, customFetch?: typeof undiciFetch) {
    this.ssrfAgent = customAgent || createSsrfSafeAgent();
    this.customFetch = customFetch;
  }

  /**
   * Delivers through `fetchImpl` in place of undici's fetch (a test double; nothing in the product calls this). Deliveries never use
   * `globalThis.fetch`, which the framework replaces: only an injected fetch takes the place of the pinned dispatcher's.
   */
  public useFetch(fetchImpl: typeof undiciFetch | undefined): void {
    this.customFetch = fetchImpl;
  }

  public async close(options?: { timeoutMs?: number }): Promise<void> {
    if (this.queueWorker) {
      await this.queueWorker.close({ awaitActive: true, timeoutMs: options?.timeoutMs ?? 5_000 }).catch(() => {});
      this.queueWorker = null;
    }
    await this.ssrfAgent.close().catch(() => {});
    if (this.queueEngine) {
      await this.queueEngine.close().catch(() => {});
      this.queueEngine = null;
    }
  }

  /**
   * Generates standard HMAC-SHA256 signature for the given payload string and secret.
   */
  public static signPayload(bodyString: string, secret: string, timestamp: number): string {
    const stringToSign = `${timestamp}.${bodyString}`;
    return crypto.createHmac('sha256', webhookSigningKey(secret)).update(stringToSign).digest('hex');
  }

  /**
   * Generates the v1 signature:
   * v1,<base64(HMAC-SHA256(key, `${deliveryId}.${timestamp}.${bodyString}`))>
   * Standard `whsec_` secrets are base64-decoded after the prefix; non-standard values use their UTF-8 bytes.
   */
  public static signStandardPayload(
    deliveryId: string,
    timestamp: number,
    bodyString: string,
    secret: string
  ): string {
    const stringToSign = `${deliveryId}.${timestamp}.${bodyString}`;
    const hmacB64 = crypto.createHmac('sha256', webhookSigningKey(secret)).update(stringToSign).digest('base64');
    return `v1,${hmacB64}`;
  }

  /**
   * Generates standard HMAC-SHA256 signature for the given payload string and secret.
   */
  public generateSignature(bodyString: string, secret: string, timestamp: number): string {
    return WebhookDispatcher.signPayload(bodyString, secret, timestamp);
  }

  /**
   * Verifies an incoming HMAC-SHA256 webhook signature against expected payload and secret.
   */
  public verifySignature(
    bodyString: string,
    signatureHeader: string,
    timestamp: number,
    secret: string,
    toleranceSeconds: number = 300
  ): boolean {
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - timestamp) > toleranceSeconds) {
      return false; // Replay attack prevention
    }

    const expectedSig = this.generateSignature(bodyString, secret, timestamp);
    const cleanHeader = signatureHeader.replace(/^sha256=/, '').trim();

    try {
      const sigBuf = Buffer.from(cleanHeader, 'hex');
      const expectedBuf = Buffer.from(expectedSig, 'hex');
      if (sigBuf.length !== expectedBuf.length) return false;
      return crypto.timingSafeEqual(sigBuf, expectedBuf);
    } catch {
      return false;
    }
  }

  /**
   * Verifies an incoming HMAC-SHA256 signature with dual secrets support (primary and optional secondary).
   * Enables seamless zero-downtime secret rotation without interrupting webhook processing.
   */
  public verifySignatureWithDualSecrets(
    bodyString: string,
    signatureHeader: string,
    timestamp: number,
    primarySecret: string,
    secondarySecret?: string,
    toleranceSeconds: number = 300
  ): boolean {
    if (this.verifySignature(bodyString, signatureHeader, timestamp, primarySecret, toleranceSeconds)) {
      return true;
    }
    if (secondarySecret && secondarySecret.trim().length > 0) {
      return this.verifySignature(bodyString, signatureHeader, timestamp, secondarySecret, toleranceSeconds);
    }
    return false;
  }

  /**
   * Verifies an incoming standard multi-signature header (Webhook-Signature) against the expected secret.
   * Handles space-separated signatures ("v1,sig1 v1,sig2").
   */
  public static verifyStandardSignature(
    deliveryId: string,
    timestamp: number,
    bodyString: string,
    signatureHeader: string,
    secret: string,
    toleranceSeconds: number = 300
  ): boolean {
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - timestamp) > toleranceSeconds) {
      return false; // Replay attack prevention
    }

    const expectedSig = WebhookDispatcher.signStandardPayload(deliveryId, timestamp, bodyString, secret);
    const expectedBuf = Buffer.from(expectedSig, 'utf8');

    const items = signatureHeader.trim().split(/\s+/);
    for (const item of items) {
      if (!item.startsWith('v1,')) continue;
      const itemBuf = Buffer.from(item, 'utf8');
      if (itemBuf.length === expectedBuf.length && crypto.timingSafeEqual(itemBuf, expectedBuf)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Verifies an incoming standard multi-signature header with dual secret support (primary and optional secondary).
   */
  public static verifyStandardSignatureWithDualSecrets(
    params: DualSecretSignatureVerificationParams
  ): boolean {
    const {
      deliveryId,
      timestamp,
      bodyString,
      signatureHeader,
      primarySecret,
      secondarySecret,
      toleranceSeconds = 300,
    } = params;
    if (
      WebhookDispatcher.verifyStandardSignature(
        deliveryId,
        timestamp,
        bodyString,
        signatureHeader,
        primarySecret,
        toleranceSeconds
      )
    ) {
      return true;
    }
    if (secondarySecret && secondarySecret.trim().length > 0) {
      return WebhookDispatcher.verifyStandardSignature(
        deliveryId,
        timestamp,
        bodyString,
        signatureHeader,
        secondarySecret,
        toleranceSeconds
      );
    }
    return false;
  }

  /**
   * Determines whether an event should be dispatched based on subscriber filters.
   */
  public shouldDispatchEvent(event: WebhookEvent | string, subscribedEvents?: string[]): boolean {
    if (!subscribedEvents || subscribedEvents.length === 0) return true;
    return subscribedEvents.some((pattern) => {
      if (pattern === '*' || pattern === event) return true;
      if (pattern.endsWith('.*')) {
        const prefix = pattern.slice(0, -2);
        return event.startsWith(prefix + '.');
      }
      return false;
    });
  }

  private recordHistory(result: WebhookDispatchResult): void {
    this.deliveryHistory.push(result);
    if (this.deliveryHistory.length > this.maxHistorySize) {
      this.deliveryHistory.shift();
    }
  }

  private async executeFetchAttempt(
    targetUrl: string,
    headers: Record<string, string>,
    bodyString: string,
    timeoutMs: number,
    attempt: number
  ): Promise<{ attemptEntry: WebhookDeliveryAttempt; statusAction: WebhookStatusAction; statusCode?: number; retryAfterHeader?: string }> {
    const attemptStart = Date.now();
    const controller = new AbortController();
    let timer: NodeJS.Timeout | null = setTimeout(() => controller.abort(), timeoutMs);

    try {
      // Always undici's own fetch through the pinned dispatcher: `globalThis.fetch` is replaced by the framework (and by test doubles),
      // and a delivery through a replaced one would skip the address check of `createSsrfSafeAgent`. A test injects its own fetch.
      // Boundary cast: injected test fetch doubles use DOM Fetch typing while undiciFetch expects UndiciRequestInit.
      const fetchFn = (this.customFetch ?? undiciFetch) as unknown as typeof undiciFetch;
      const response = await fetchFn(targetUrl, {
        method: 'POST',
        headers,
        body: bodyString,
        redirect: 'manual',
        dispatcher: this.ssrfAgent,
        signal: controller.signal,
      });

      const rawRetryAfter = extractRetryAfterHeader(response.headers);
      const retryAfterHeader =
        rawRetryAfter && rawRetryAfter.length <= MAX_RETRY_AFTER_HEADER_LENGTH ? rawRetryAfter : undefined;
      await response.body?.cancel?.().catch(() => undefined);
      const attemptDuration = Date.now() - attemptStart;
      const redirectError =
        response.status >= 300 && response.status < 400
          ? `Webhook redirect (${response.status}) is not followed.`
          : undefined;

      return {
        attemptEntry: {
          attemptNumber: attempt,
          timestamp: Date.now(),
          statusCode: response.status,
          error: redirectError,
          durationMs: attemptDuration,
        },
        statusAction: classifyWebhookStatus(response.status),
        statusCode: response.status,
        retryAfterHeader,
      };
    } catch (err: unknown) {
      const attemptDuration = Date.now() - attemptStart;
      const errMsg = this.formatFetchError(err);
      const errorCode: WebhookErrorCode | undefined = isSsrfBlockedError(err)
        ? 'ESSRFBLOCKED'
        : undefined;
      const statusAction = classifyWebhookStatus(undefined, errMsg, errorCode);
      return {
        attemptEntry: {
          attemptNumber: attempt,
          timestamp: Date.now(),
          error: errMsg,
          ...(errorCode ? { errorCode } : {}),
          durationMs: attemptDuration,
        },
        statusAction,
        statusCode: statusAction === 'dlq_immediate' ? 403 : undefined,
      };
    } finally {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  }

  private formatFetchError(err: unknown): string {
    if (!(err instanceof Error)) return String(err);
    if (err.cause instanceof Error && err.cause.message) {
      return `${err.message}: ${err.cause.message}`;
    }
    return err.message;
  }

  private parseWebhookTargetUrl(targetUrl: string): URL {
    const parsedUrl = new URL(targetUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`Unsupported webhook protocol: ${parsedUrl.protocol}`);
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new Error('webhookUrl cannot include embedded credentials.');
    }
    return parsedUrl;
  }

  private async resolveSigningSecrets(
    secret: string,
    options: WebhookDispatchOptions,
    secretTargetId: string | undefined
  ): Promise<{ primarySecret: string; previousSecret?: string; previousExpiresAt?: number }> {
    let primarySecret = secret;
    let previousSecret = options.previousSecret;
    let previousExpiresAt = options.previousExpiresAt;

    if (options.ownerUserId && secretTargetId !== undefined) {
      try {
        const record = await getWebhookSecretStore().getSecretRecord(options.ownerUserId, secretTargetId);
        if (record) {
          primarySecret = leadingSecret(primarySecret, record);
          if (
            !previousSecret &&
            record.previous &&
            record.previousExpiresAt &&
            record.previousExpiresAt > Date.now()
          ) {
            previousSecret = record.previous;
            previousExpiresAt = record.previousExpiresAt;
          }
        }
      } catch {
        // Fall back to provided secret
      }
    }
    return { primarySecret, previousSecret, previousExpiresAt };
  }

  /**
   * Asynchronously dispatches a signed webhook payload to the destination URL.
   * If delivery fails after retries are exhausted, saves to Dead Letter Queue (DLQ).
   */
  public async dispatch<T = Record<string, unknown>>(
    targetUrl: string,
    event: WebhookEvent,
    data: T,
    secret: string,
    options: WebhookDispatchOptions = {}
  ): Promise<WebhookDispatchResult> {
    const { maxRetries = 3, timeoutMs = 5000, initialDelayMs = 200 } = options;
    const deliveryId = options.deliveryId || `wh_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const timestamp = Math.floor(Date.now() / 1000);
    const startTime = Date.now();
    // An explicitly named target must not be blank; the typed error replaces the old silent fallback.
    const namedTarget = options.targetId ?? options.ownerKeyId;
    const secretTargetId = namedTarget === undefined ? undefined : requireWebhookTargetId(namedTarget);

    // Check event subscription filter
    if (options.subscribedEvents && !this.shouldDispatchEvent(event, options.subscribedEvents)) {
      const skippedResult: WebhookDispatchResult = {
        id: deliveryId,
        url: targetUrl,
        event,
        success: true,
        skipped: true,
        totalAttempts: 0,
        durationMs: 0,
        attempts: [],
      };
      this.recordHistory(skippedResult);
      return skippedResult;
    }

    // 1. URL Structure & Protocol Validation
    let parsedUrl: URL;
    try {
      parsedUrl = this.parseWebhookTargetUrl(targetUrl);
    } catch (urlErr: unknown) {
      const errMsg = urlErr instanceof Error ? urlErr.message : 'Invalid target URL';
      const result: WebhookDispatchResult = {
        id: deliveryId,
        url: targetUrl,
        event,
        success: false,
        totalAttempts: 1,
        finalStatusCode: 400,
        durationMs: Date.now() - startTime,
        attempts: [
          {
            attemptNumber: 1,
            timestamp: Date.now(),
            error: errMsg,
            errorCode: 'EINVALIDURL',
            durationMs: Date.now() - startTime,
          },
        ],
      };
      this.recordHistory(result);
      return result;
    }

    // 2. Pre-flight SSRF Validation (fail closed on private / link-local / cloud metadata ranges)
    const isSsrfSafe = await validateUrlForSsrf(parsedUrl);
    if (!isSsrfSafe) {
      const result: WebhookDispatchResult = {
        id: deliveryId,
        url: targetUrl,
        event,
        success: false,
        totalAttempts: 1,
        finalStatusCode: 403,
        durationMs: Date.now() - startTime,
        attempts: [
          {
            attemptNumber: 1,
            timestamp: Date.now(),
            error: `SSRF blocked: host ${parsedUrl.hostname} is restricted`,
            errorCode: 'ESSRFBLOCKED',
            durationMs: Date.now() - startTime,
          },
        ],
      };
      this.recordHistory(result);
      return result;
    }

    // Rotated secrets are stored per target. A dispatch that names no target reads no record: its owner
    // only attributes dead-letter entries, and there is no shared slot to fall back to.
    const { primarySecret, previousSecret, previousExpiresAt } = await this.resolveSigningSecrets(
      secret,
      options,
      secretTargetId
    );

    // An HMAC with an empty key is forgeable by anyone: never send an unsigned event.
    if (!primarySecret) {
      return this.recordMissingSecretFailure(deliveryId, targetUrl, event, data, options, startTime);
    }

    // Payloads are built from job state and error text: nothing secret leaves in a delivery, a
    // signature input, or the dead-letter copy of either.
    const payload: WebhookPayload<T> = {
      id: deliveryId,
      event,
      timestamp,
      data: redactForOutput(data),
    };

    const bodyString = JSON.stringify(payload);

    const attempts: WebhookDeliveryAttempt[] = [];
    let success = false;
    let finalStatusCode: number | undefined;
    let lastRetryAfter: string | undefined;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const attemptTimestamp = attempt === 1 ? timestamp : Math.floor(Date.now() / 1000);
      const legacySignature = this.generateSignature(bodyString, primarySecret, attemptTimestamp);
      const webhookSignatureHeader = this.buildSignatureHeader(
        deliveryId,
        attemptTimestamp,
        bodyString,
        primarySecret,
        previousSecret,
        previousExpiresAt
      );
      const requestHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': 'FileFairy-Webhook/1.0',
        'Webhook-Id': deliveryId,
        'Webhook-Timestamp': attemptTimestamp.toString(),
        'Webhook-Signature': webhookSignatureHeader,
        'X-EasyConvert-Delivery': deliveryId,
        'X-EasyConvert-Event': event,
        'X-EasyConvert-Timestamp': attemptTimestamp.toString(),
        'X-EasyConvert-Signature': `sha256=${legacySignature}`,
        'X-Signature-SHA256': legacySignature,
      };
      const { attemptEntry, statusAction, statusCode, retryAfterHeader } = await this.executeFetchAttempt(
        targetUrl,
        requestHeaders,
        bodyString,
        timeoutMs,
        attempt
      );
      lastRetryAfter = retryAfterHeader;
      attempts.push(attemptEntry);
      if (statusCode !== undefined) {
        finalStatusCode = statusCode;
      }
      if (statusAction === 'success') {
        success = true;
        break;
      }
      if (statusAction === 'deactivate' || statusAction === 'dlq_immediate') {
        break;
      }

      if (attempt < maxRetries) {
        const baseDelay = options.initialDelayMs ?? 200;
        const exponential = Math.floor(baseDelay * Math.pow(2, attempt - 1));
        const maxRange = Math.max(2, exponential + 1);
        const backoffMs = crypto.randomInt(1, maxRange);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }

    const result: WebhookDispatchResult = {
      id: deliveryId,
      url: targetUrl,
      event,
      success,
      totalAttempts: attempts.length,
      finalStatusCode,
      durationMs: Date.now() - startTime,
      attempts,
    };

    this.recordHistory(result);
    await this.logDeliveryAttempt(result, targetUrl, options);
    if (!success && lastRetryAfter) {
      this.retryAfterByResult.set(result, lastRetryAfter);
    }

    // Preserve failed webhooks in Dead Letter Queue (DLQ) unless permanently deactivated (410 Gone)
    if (!success && !options.skipDlq && finalStatusCode !== 410) {
      const lastError = attempts.at(-1)?.error;
      const dlqEntry: WebhookDlqEntry = {
        id: `dlq_${deliveryId}`,
        originalDeliveryId: deliveryId,
        targetUrl,
        event,
        payload: { ...payload },
        secret: primarySecret,
        failedAt: Date.now(),
        finalStatusCode,
        errorMessage: lastError,
        retryCount: attempts.length,
        status: 'failed',
        ownerUserId: options.ownerUserId,
        ownerKeyId: options.ownerKeyId,
      };
      await this.saveToDlq(dlqEntry).catch(() => {});
    }

    return result;
  }

  private async recordMissingSecretFailure<T>(
    deliveryId: string,
    targetUrl: string,
    event: WebhookEvent,
    data: T,
    options: WebhookDispatchOptions,
    startTime: number
  ): Promise<WebhookDispatchResult> {
    const result: WebhookDispatchResult = {
      id: deliveryId,
      url: targetUrl,
      event,
      success: false,
      totalAttempts: 0,
      durationMs: Date.now() - startTime,
      attempts: [],
    };
    this.recordHistory(result);
    await this.logDeliveryAttempt(result, targetUrl, options, MISSING_WEBHOOK_SECRET_REASON);
    if (!options.skipDlq) {
      await this.saveToDlq({
        id: `dlq_${deliveryId}`,
        originalDeliveryId: deliveryId,
        targetUrl,
        event,
        payload: data as Record<string, unknown>,
        secret: '',
        failedAt: Date.now(),
        errorMessage: MISSING_WEBHOOK_SECRET_REASON,
        retryCount: 0,
        status: 'failed',
        ownerUserId: options.ownerUserId,
        ownerKeyId: options.ownerKeyId,
      }).catch(() => {});
    }
    return result;
  }

  /** Records a delivery attempt in the account's dashboard log when the dispatch names an owning account. */
  private async logDeliveryAttempt(
    result: WebhookDispatchResult,
    targetUrl: string,
    options: WebhookDispatchOptions,
    overrideError?: string
  ): Promise<void> {
    if (!options.ownerUserId || result.skipped) return;
    const lastError = overrideError ?? result.attempts.at(-1)?.error;
    await webhookDeliveryLogStore
      .record({
        deliveryId: result.id,
        ...(options.subscriptionId !== undefined ? { subscriptionId: options.subscriptionId } : {}),
        ownerUserId: options.ownerUserId,
        url: targetUrl,
        event: result.event,
        success: result.success,
        ...(result.finalStatusCode !== undefined ? { statusCode: result.finalStatusCode } : {}),
        attempts: result.totalAttempts,
        durationMs: result.durationMs,
        ...(lastError !== undefined ? { errorMessage: lastError } : {}),
      })
      .catch(() => undefined);
  }

  private buildSignatureHeader(
    deliveryId: string,
    timestamp: number,
    bodyString: string,
    primarySecret: string,
    previousSecret?: string,
    previousExpiresAt?: number
  ): string {
    const primaryStandardSig = WebhookDispatcher.signStandardPayload(deliveryId, timestamp, bodyString, primarySecret);
    if (!previousSecret || (previousExpiresAt !== undefined && previousExpiresAt <= Date.now())) {
      return primaryStandardSig;
    }
    const prevStandardSig = WebhookDispatcher.signStandardPayload(deliveryId, timestamp, bodyString, previousSecret);
    return `${primaryStandardSig} ${prevStandardSig}`;
  }

  public async saveToDlq(unmasked: WebhookDlqEntry): Promise<void> {
    const entry: WebhookDlqEntry = {
      ...unmasked,
      secret: encryptSecret(unmasked.secret) ?? '',
      payload: redactForOutput(unmasked.payload),
      errorMessage: unmasked.errorMessage === undefined ? undefined : redactText(unmasked.errorMessage),
    };
    await this.dlq.put(entry);
  }

  private async readDlqEntry(id: string): Promise<WebhookDlqEntry | null> {
    const entry = await this.dlq.get(id);
    return entry && !isDlqEntryExpired(entry, Date.now()) ? entry : null;
  }

  /** Removes the entries whose retention (WEBHOOK_DLQ_RETENTION_MS) has passed, and answers how many it removed. */
  public purgeExpiredDlqEntries(): Promise<number> {
    return this.dlq.purgeExpired();
  }

  /**
   * A page of the DLQ entries owned by `ownerUserId`, newest first, with the count of all of them. Also purges ownerless entries.
   * Reads the owner's index, so the cost follows the page and not the size of the queue.
   */
  public getDlqPage(ownerUserId: string, options?: DlqPageOptions): Promise<DlqPage> {
    return this.dlq.page(ownerUserId, options);
  }

  /** The newest DLQ entries owned by `ownerUserId` (a page, `DLQ_PAGE_DEFAULT` unless `limit` says otherwise). */
  public async getDlqEntries(ownerUserId: string, options?: DlqPageOptions): Promise<WebhookDlqEntry[]> {
    return (await this.getDlqPage(ownerUserId, options)).entries;
  }

  /**
   * Returns the entry only when `ownerUserId` owns it; any other entry reads as not found.
   */
  public async getDlqEntry(id: string, ownerUserId: string): Promise<WebhookDlqEntry | null> {
    const entry = await this.readDlqEntry(id);
    if (!entry || !isDlqEntryOwnedBy(entry, ownerUserId)) {
      return null;
    }
    return entry;
  }

  public async deleteDlqEntry(id: string, ownerUserId: string): Promise<boolean> {
    const entry = await this.getDlqEntry(id, ownerUserId);
    if (!entry) return false;
    return this.dlq.remove([entry]);
  }

  /**
   * Removes every DLQ entry owned by `ownerUserId`, or with `failedBefore` those whose delivery failed before that time;
   * other owners' entries are untouched.
   */
  public clearDlq(ownerUserId: string, options?: { strict?: boolean; failedBefore?: number }): Promise<void> {
    return this.dlq.clear(ownerUserId, options);
  }

  public async replayDlq(id: string, ownerUserId: string): Promise<WebhookDispatchResult | null> {
    const initialEntry = await this.getDlqEntry(id, ownerUserId);
    if (!initialEntry) return null;
    if (this.replayingDlqIds.has(id)) {
      return skippedReplayResult(initialEntry.originalDeliveryId || initialEntry.id, initialEntry.targetUrl, initialEntry.event as WebhookEvent);
    }
    this.replayingDlqIds.add(id);

    const redis = redisKeyStore.getRedisClient();
    const lockKey = `${redisKeyStore.getPrefix()}dlq:replay:lock:${id}`;
    const lockToken = crypto.randomUUID();
    let redisLockAcquired = false;

    try {
      if (redis && typeof redis.set === 'function') {
        let lockRes: string | null;
        try {
          lockRes = await redis.set(lockKey, lockToken, 'PX', DLQ_REPLAY_LOCK_TTL_MS, 'NX');
        } catch {
          return skippedReplayResult(
            initialEntry.originalDeliveryId || initialEntry.id,
            initialEntry.targetUrl,
            initialEntry.event as WebhookEvent,
            503
          );
        }
        if (lockRes !== 'OK') {
          return skippedReplayResult(
            initialEntry.originalDeliveryId || initialEntry.id,
            initialEntry.targetUrl,
            initialEntry.event as WebhookEvent,
            409
          );
        }
        redisLockAcquired = true;
      }

      const entry = await this.getDlqEntry(id, ownerUserId);
      if (!entry) return null;
      if (entry.status === 'replayed') {
        return skippedReplayResult(entry.originalDeliveryId || entry.id, entry.targetUrl, entry.event as WebhookEvent);
      }

      const isWrappedEnvelope =
        entry.payload &&
        typeof entry.payload === 'object' &&
        'id' in entry.payload &&
        'event' in entry.payload &&
        'timestamp' in entry.payload &&
        'data' in entry.payload;

      const payloadData = isWrappedEnvelope
        ? (entry.payload as Record<string, unknown>).data
        : entry.payload;
      const result = await this.dispatch(
        entry.targetUrl,
        entry.event as WebhookEvent,
        payloadData,
        decryptSecret(entry.secret) ?? '',
        {
          maxRetries: 1,
          timeoutMs: 5000,
          skipDlq: true,
          deliveryId: entry.originalDeliveryId || entry.id,
          ownerUserId: entry.ownerUserId,
          ownerKeyId: entry.ownerKeyId,
        }
      );

      entry.retryCount += result.totalAttempts;
      entry.finalStatusCode = result.finalStatusCode;
      entry.errorMessage = result.attempts.at(-1)?.error;
      if (result.success) {
        entry.status = 'replayed';
        entry.replayedAt = Date.now();
      } else {
        entry.status = 'failed';
      }
      if (redisLockAcquired && redis && typeof redis.get === 'function') {
        const currentHolder = await redis.get(lockKey).catch(() => null);
        if (currentHolder !== lockToken) {
          log.warn(`[WebhookDispatcher] Skipping DLQ state update for "${id}": replay lock expired before completion.`);
          return result;
        }
      }
      await this.saveToDlq(entry);

      return result;
    } finally {
      this.replayingDlqIds.delete(id);
      if (redisLockAcquired && redis && typeof redis.eval === 'function') {
        await redis.eval(DLQ_REPLAY_UNLOCK_LUA, 1, lockKey, lockToken).catch(() => undefined);
      }
    }
  }

  private queueEngine: IQueueEngine<WebhookJobData, WebhookDispatchResult> | null = null;
  private queueWorker: Worker<WebhookJobData, WebhookDispatchResult> | null = null;

  public getQueue(): IQueueEngine<WebhookJobData, WebhookDispatchResult> {
    this.queueEngine ??= createQueueEngine<WebhookJobData, WebhookDispatchResult>('easyconvert-webhooks');
    return this.queueEngine;
  }

  public getWorker(): Worker<WebhookJobData, WebhookDispatchResult> {
    if (!this.queueWorker) {
      const worker = new Worker<WebhookJobData, WebhookDispatchResult>(
        this.getQueue(),
        async (job) => this.processQueuedJob(job),
        { concurrency: 10 }
      );
      worker.on('failed', (job, err) => {
        void this.handleUnhandledJobFailure(job, err).catch((dlqErr: unknown) => {
          log.error('[WebhookDispatcher] Fallback dead-letter recording failed:', { error: dlqErr });
        });
      });
      this.queueWorker = worker;
    }
    return this.queueWorker;
  }

  private async handleUnhandledJobFailure(
    job: Job<WebhookJobData, WebhookDispatchResult>,
    err: unknown
  ): Promise<void> {
    const jobData = job?.data;
    if (!jobData?.deliveryId || !jobData.targetUrl || !jobData.event) return;
    const options = jobData.options ?? {};
    if (options.skipDlq || (await this.isOwnerErased(options))) return;
    const dlqId = `dlq_${jobData.deliveryId}`;
    const existing = await this.dlq.get(dlqId).catch(() => null);
    if (existing) return;
    const secret = jobData.secret
      ? (openWebhookSecretOrLog(jobData.secret, jobData.deliveryId, `webhook job ${jobData.deliveryId}`) ?? '')
      : '';
    const errMsg = err instanceof Error ? err.message : String(err ?? 'Webhook worker job failed');
    const attemptsMade = Math.max(1, jobData.attemptNumber || 1);
    const dlqEntry: WebhookDlqEntry = {
      id: dlqId,
      originalDeliveryId: jobData.deliveryId,
      targetUrl: jobData.targetUrl,
      event: jobData.event,
      payload: {
        id: jobData.deliveryId,
        event: jobData.event,
        timestamp: Math.floor(Date.now() / 1000),
        data: redactForOutput(jobData.data),
      },
      secret,
      failedAt: Date.now(),
      errorMessage: errMsg,
      retryCount: attemptsMade,
      status: 'failed',
      ownerUserId: options.ownerUserId,
      ownerKeyId: options.ownerKeyId,
    };
    await this.saveToDlq(dlqEntry).catch(() => {});
    if (await this.isOwnerErased(options)) {
      await this.dlq.remove([{ id: dlqEntry.id, ownerUserId: dlqEntry.ownerUserId }]).catch(() => {});
    }
  }

  public async enqueueDelivery<T = Record<string, unknown>>(
    targetUrl: string,
    event: WebhookEvent,
    data: T,
    secret: string,
    options: WebhookDispatchOptions = {}
  ): Promise<Job<WebhookJobData, WebhookDispatchResult>> {
    const deliveryId = options.deliveryId || `wh_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const queue = this.getQueue();
    if (!queue.isDistributed) {
      this.getWorker();
    }

    const { previousSecret, ...safeOptions } = options;
    const jobData: WebhookJobData<T> = {
      deliveryId,
      targetUrl,
      event,
      data: redactForOutput(data),
      ...(safeOptions.ownerUserId ? { userId: safeOptions.ownerUserId } : {}),
      secret: sealWebhookSecret(secret, deliveryId),
      ...(previousSecret ? { sealedPreviousSecret: sealWebhookSecret(previousSecret, deliveryId) } : {}),
      options: safeOptions,
      attemptNumber: 1,
      attempts: [],
      createdAt: Date.now(),
    };

    return queue.add('webhook:delivery', jobData, {
      ...WEBHOOK_JOB_OPTIONS,
      jobId: webhookAttemptJobId(deliveryId, 1),
    });
  }

  /** Whether the delivery belongs to an account that was erased or is currently being erased: it is neither sent nor kept as a dead letter. */
  private async isOwnerErased({ ownerUserId }: WebhookDispatchOptions): Promise<boolean> {
    if (ownerUserId === undefined) return false;
    const owner = await redisUserStore.findById(ownerUserId);
    return owner === null || typeof owner.erasingAt === 'number';
  }

  private getCircuitOpenRemainingMs(endpointKey: string, now: number = Date.now()): Promise<number> {
    return this.circuitBreaker.getOpenRemainingMs(endpointKey, now);
  }

  private recordCircuitSuccess(endpointKey: string): Promise<void> {
    return this.circuitBreaker.recordSuccess(endpointKey);
  }

  private recordCircuitFailure(endpointKey: string, now: number = Date.now()): Promise<void> {
    return this.circuitBreaker.recordFailure(endpointKey, now);
  }

  private async deadLetterJob(
    job: Job<WebhookJobData, WebhookDispatchResult>,
    secret: string,
    attemptResult: WebhookDispatchResult,
    missingSecretAbort: boolean,
    attemptsMade: number,
    overrideError?: string
  ): Promise<void> {
    const { targetUrl, event, data, options = {} } = job.data;
    if (options.skipDlq || (await this.isOwnerErased(options))) return;
    const lastError =
      overrideError ??
      (missingSecretAbort ? MISSING_WEBHOOK_SECRET_REASON : (job.data.attempts.at(-1)?.error ?? 'Circuit breaker open'));
    const dlqEntry: WebhookDlqEntry = {
      id: `dlq_${job.data.deliveryId}`,
      originalDeliveryId: job.data.deliveryId,
      targetUrl,
      event,
      payload: {
        id: job.data.deliveryId,
        event,
        timestamp: Math.floor(Date.now() / 1000),
        data: redactForOutput(data),
      },
      secret,
      failedAt: Date.now(),
      finalStatusCode: attemptResult.finalStatusCode,
      errorMessage: lastError,
      retryCount: missingSecretAbort ? 0 : attemptsMade,
      status: 'failed',
      ownerUserId: options.ownerUserId,
      ownerKeyId: options.ownerKeyId,
    };
    await this.saveToDlq(dlqEntry).catch(() => {});
    if (await this.isOwnerErased(options)) {
      await this.dlq.remove([{ id: dlqEntry.id, ownerUserId: dlqEntry.ownerUserId }]).catch(() => {});
    }
  }

  private async enqueueNextRetry(
    job: Job<WebhookJobData, WebhookDispatchResult>,
    attemptsMade: number,
    delayMs: number
  ): Promise<void> {
    const retryQueue = this.getQueue();
    const nextAttempt = attemptsMade + 1;
    const retryPayload: WebhookJobData = {
      ...job.data,
      ...(job.data.options?.ownerUserId ? { userId: job.data.options.ownerUserId } : {}),
      attemptNumber: nextAttempt,
    };
    const retryJob = await retryQueue.add('webhook:delivery', retryPayload, {
      ...WEBHOOK_JOB_OPTIONS,
      jobId: webhookAttemptJobId(job.data.deliveryId, nextAttempt),
      delay: delayMs,
    });
    if (await this.isOwnerErased(job.data.options ?? {})) {
      await retryQueue.remove(retryJob.id).catch(() => {});
    }
  }

  private async enqueueNextRetryOrDeadLetter(
    job: Job<WebhookJobData, WebhookDispatchResult>,
    secret: string,
    attemptResult: WebhookDispatchResult,
    attemptsMade: number,
    delayMs: number
  ): Promise<void> {
    try {
      await this.enqueueNextRetry(job, attemptsMade, delayMs);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.deadLetterJob(job, secret, attemptResult, false, attemptsMade, `Retry scheduling failed: ${errMsg}`);
    }
  }

  private async processQueuedJob(
    job: Job<WebhookJobData, WebhookDispatchResult>
  ): Promise<WebhookDispatchResult> {
    const { targetUrl, event, data, options = {} } = job.data;
    if (await this.isOwnerErased(options)) {
      return { id: job.data.deliveryId, url: targetUrl, event, success: false, skipped: true, totalAttempts: 0, durationMs: 0, attempts: [] };
    }
    const secret = openWebhookSecret(job.data.secret, job.data.deliveryId);
    const circuitKey = normalizeCircuitEndpoint(targetUrl);
    const maxRetries = Math.min(Math.max(1, options.maxRetries ?? 6), MAX_WEBHOOK_RETRIES);
    const circuitRemainingMs = await this.getCircuitOpenRemainingMs(circuitKey);

    if (circuitRemainingMs > 0) {
      const skippedResult: WebhookDispatchResult = {
        id: job.data.deliveryId,
        url: targetUrl,
        event,
        success: false,
        skipped: true,
        totalAttempts: 0,
        finalStatusCode: 503,
        durationMs: 0,
        attempts: [],
      };
      const attemptsMade = job.data.attemptNumber;
      if (attemptsMade >= maxRetries) {
        await this.deadLetterJob(job, secret, skippedResult, false, attemptsMade);
        return { ...skippedResult, totalAttempts: attemptsMade, attempts: job.data.attempts };
      }
      if (await this.isOwnerErased(options)) {
        return { ...skippedResult, totalAttempts: attemptsMade, attempts: job.data.attempts };
      }
      const delayMs = Math.max(computeRetryDelay(attemptsMade, undefined, options.retrySchedule), circuitRemainingMs);
      await this.enqueueNextRetryOrDeadLetter(job, secret, skippedResult, attemptsMade, delayMs);
      return { ...skippedResult, totalAttempts: attemptsMade, attempts: job.data.attempts };
    }

    const previousSecret = job.data.sealedPreviousSecret
      ? openWebhookSecret(job.data.sealedPreviousSecret, job.data.deliveryId)
      : options.previousSecret;
    const attemptResult = await this.dispatch(targetUrl, event, data, secret, {
      ...options,
      ...(previousSecret !== undefined ? { previousSecret } : {}),
      maxRetries: 1,
      deliveryId: job.data.deliveryId,
      skipDlq: true,
    });
    const retryAfterHeader = this.retryAfterByResult.get(attemptResult);

    if (attemptResult.attempts.length > 0) {
      job.data.attempts.push(...attemptResult.attempts);
      if (job.data.attempts.length > MAX_WEBHOOK_ATTEMPT_HISTORY) {
        job.data.attempts.splice(0, job.data.attempts.length - MAX_WEBHOOK_ATTEMPT_HISTORY);
      }
    }
    const attemptsMade = job.data.attemptNumber;

    if (attemptResult.success) {
      await this.recordCircuitSuccess(circuitKey);
      return attemptResult;
    }

    if (attemptResult.finalStatusCode === 410) {
      // 410 Gone: permanently deactivated, stop retrying, do not save to DLQ
      return attemptResult;
    }

    const lastAttempt = attemptResult.attempts.at(-1);
    const action = classifyWebhookStatus(
      attemptResult.finalStatusCode,
      lastAttempt?.error,
      lastAttempt?.errorCode
    );
    if (action === 'retry') {
      await this.recordCircuitFailure(circuitKey);
    }
    const missingSecretAbort = attemptResult.attempts.length === 0;

    if (missingSecretAbort || action === 'dlq_immediate' || attemptsMade >= maxRetries) {
      await this.deadLetterJob(job, secret, attemptResult, missingSecretAbort, attemptsMade);
      return {
        ...attemptResult,
        totalAttempts: missingSecretAbort ? 0 : attemptsMade,
        attempts: job.data.attempts,
      };
    }

    if (await this.isOwnerErased(options)) {
      return {
        ...attemptResult,
        totalAttempts: attemptsMade,
        attempts: job.data.attempts,
      };
    }

    const retryHeaders = retryAfterHeader ? { 'retry-after': retryAfterHeader } : undefined;
    const delayMs = computeRetryDelay(attemptsMade, retryHeaders, options.retrySchedule);
    await this.enqueueNextRetryOrDeadLetter(job, secret, attemptResult, attemptsMade, delayMs);
    return {
      ...attemptResult,
      totalAttempts: attemptsMade,
      attempts: job.data.attempts,
    };
  }

  /**
   * Dispatches a webhook asynchronously in the background without blocking the caller thread.
   */
  public dispatchAsync<T = Record<string, unknown>>(
    targetUrl: string,
    event: WebhookEvent,
    data: T,
    secret: string,
    options: WebhookDispatchOptions = {}
  ): { deliveryId: string; promise: Promise<WebhookDispatchResult> } {
    const deliveryId = options.deliveryId || `wh_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const promise = this.dispatch(targetUrl, event, data, secret, { ...options, deliveryId });
    promise.catch(() => {});
    return { deliveryId, promise };
  }

  public getHistory(): WebhookDispatchResult[] {
    return [...this.deliveryHistory];
  }

  public clearHistory(): void {
    this.deliveryHistory.length = 0;
  }
}

export const webhookDispatcher = new WebhookDispatcher();

setWebhookOutboxHandler({
  enqueue: async (record, secret) => {
    const enqueued = await webhookDispatcher.enqueueDelivery(record.targetUrl, record.event, record.payload ?? {}, secret, {
      deliveryId: record.deliveryId,
      ownerUserId: record.ownerUserId,
      ownerKeyId: record.ownerKeyId,
    });
    if (record.ownerUserId) {
      const { fanOutWebhookEventToSubscriptions } = await import('../webhooks/dispatch');
      await fanOutWebhookEventToSubscriptions({
        ownerUserId: record.ownerUserId,
        event: record.event,
        data: record.payload ?? {},
        sourceId: record.sourceId,
      });
    }
    return enqueued;
  },
  deadLetter: (record, secret, errorMessage, retryCount) =>
    webhookDispatcher.saveToDlq({
      id: `dlq_${record.deliveryId}`,
      originalDeliveryId: record.deliveryId,
      targetUrl: record.targetUrl,
      event: record.event,
      payload: record.payload ?? {},
      secret,
      failedAt: Date.now(),
      errorMessage,
      retryCount,
      status: 'failed',
      ownerUserId: record.ownerUserId,
      ownerKeyId: record.ownerKeyId,
    }),
});

export function verifySignatureWithDualSecrets(
  bodyString: string,
  signatureHeader: string,
  timestamp: number,
  primarySecret: string,
  secondarySecret?: string,
  toleranceSeconds: number = 300
): boolean {
  return webhookDispatcher.verifySignatureWithDualSecrets(
    bodyString,
    signatureHeader,
    timestamp,
    primarySecret,
    secondarySecret,
    toleranceSeconds
  );
}

export function shouldDispatchEvent(
  event: WebhookEvent | string,
  subscribedEvents?: string[]
): boolean {
  return webhookDispatcher.shouldDispatchEvent(event, subscribedEvents);
}

export function verifyStandardSignature(
  deliveryId: string,
  timestamp: number,
  bodyString: string,
  signatureHeader: string,
  secret: string,
  toleranceSeconds: number = 300
): boolean {
  return WebhookDispatcher.verifyStandardSignature(
    deliveryId,
    timestamp,
    bodyString,
    signatureHeader,
    secret,
    toleranceSeconds
  );
}

export function verifyStandardSignatureWithDualSecrets(
  params: DualSecretSignatureVerificationParams
): boolean {
  return WebhookDispatcher.verifyStandardSignatureWithDualSecrets(params);
}
