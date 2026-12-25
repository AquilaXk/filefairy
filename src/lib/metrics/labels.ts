/**
 * The values a metric label may take. Every label of every metric is one of these closed lists, so a metric has a bounded
 * number of series whatever the traffic is: a file name, a user, a job or a request never becomes a label value. A value that
 * is not on its list is recorded as the list's fallback.
 */

/** The convert routes that count their answers (the `route` names `loggingOutcomes` gets). */
export const REQUEST_ROUTES = ['convert', 'convert/batch', 'tools', 'v1/convert'] as const;
export type RequestRoute = (typeof REQUEST_ROUTES)[number] | 'other';

/** How a request or a job ended: it did the work, it was turned away (a 4xx), it failed (a 5xx) or it ran past its deadline. */
export const OUTCOMES = ['ok', 'refused', 'failed', 'timed_out'] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** The families are the categories of the format registry (`FormatCategory`), taken from the source format; `unknown` when it is not known. */
export const FAMILIES = [
  'image',
  'document',
  'archive',
  'video',
  'audio',
  'subtitle',
  'ebook',
  'spreadsheet',
  'presentation',
  'data',
  'vector',
  'font',
  'cad',
  'unknown',
] as const;
export type Family = (typeof FAMILIES)[number];

/** The queues of the engine (`easyconvert-jobs` and one per resource class). */
export const QUEUE_NAMES = ['default', 'light', 'cpu', 'memory', 'gpu'] as const;
export type QueueName = (typeof QUEUE_NAMES)[number];

/** The states of a queue that the depth metric reports; completed and failed jobs are history, not depth. */
export const QUEUE_DEPTH_STATES = ['waiting', 'active', 'delayed'] as const;
export type QueueDepthState = (typeof QUEUE_DEPTH_STATES)[number];

/** Why a sandboxed program was not started: the operating system refused the start, or the host cannot confine the program. */
export const SPAWN_FAILURE_REASONS = ['spawn_error', 'sandbox_unavailable'] as const;
export type SpawnFailureReason = (typeof SPAWN_FAILURE_REASONS)[number];

/** Where a subscription change came from: a webhook delivery, or the reconciliation against the provider's list. */
export const BILLING_SOURCES = ['webhook', 'reconcile'] as const;
export type BillingSource = (typeof BILLING_SOURCES)[number];

/**
 * What became of a subscription change (the answers of `SubscriptionStore.apply`, an event or a subscription that changes nothing, one
 * that names no account, and a stored subscription the provider no longer lists).
 */
export const BILLING_RESULTS = ['applied', 'duplicate', 'stale', 'other_subscription', 'unknown_user', 'unattributed', 'ignored', 'missing'] as const;
export type BillingResult = (typeof BILLING_RESULTS)[number];

/** Threshold crossed by the daily authentication email budget (`src/lib/auth/mail-budget.ts`). */
export const AUTH_MAIL_BUDGET_LEVELS = ['warn', 'verify_cap', 'hard_cap'] as const;
export type AuthMailBudgetLevel = (typeof AUTH_MAIL_BUDGET_LEVELS)[number];

/** Kinds of browser crash report accepted by `/api/client-errors` (`src/lib/client-errors/report.ts`). */
export const CLIENT_ERROR_KINDS = ['error', 'unhandledrejection', 'boundary'] as const;
export type ClientErrorKind = (typeof CLIENT_ERROR_KINDS)[number];

/** Logical Redis roles sampled by `sampleRedisHealth` (`state` for persistent control-plane state, `queue` for volatile queue/coordination). */
export const REDIS_ROLES = ['state', 'queue'] as const;
export type MetricRedisRole = (typeof REDIS_ROLES)[number];

/** Granular API key scopes that may fall back to legacy `convert:read` / `convert:write` scopes for pre-v2 keys. */
export const LEGACY_FALLBACK_SCOPES = [
  'credentials:read',
  'credentials:write',
  'webhooks:read',
  'webhooks:write',
  'presets:read',
  'presets:write',
  'signed_urls:read',
  'signed_urls:write',
  'watched_sources:read',
  'watched_sources:write',
  'other',
] as const;
export type LegacyFallbackScope = (typeof LEGACY_FALLBACK_SCOPES)[number];

const HTTP_BAD_REQUEST = 400;
const HTTP_SERVER_ERROR = 500;
const HTTP_GATEWAY_TIMEOUT = 504;

/** `value` when it is on `list`, else `fallback`. */
export function onList<const Item extends string>(list: readonly Item[], value: unknown, fallback: Item): Item {
  return list.find((item) => item === value) ?? fallback;
}

/** The outcome an HTTP status stands for. A 499 (the client left) is a refusal: no fault of the service. */
export function outcomeOfStatus(status: number): Outcome {
  if (status < HTTP_BAD_REQUEST) return 'ok';
  if (status === HTTP_GATEWAY_TIMEOUT) return 'timed_out';
  return status < HTTP_SERVER_ERROR ? 'refused' : 'failed';
}
