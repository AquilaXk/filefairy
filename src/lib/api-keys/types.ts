import type { UserTier } from '../auth/types';
import type { QuotaPeriod } from '../plan-limits';

export type ApiKeyScope =
  | 'convert:read'
  | 'convert:write'
  | 'storage:download'
  | 'credentials:read'
  | 'credentials:write'
  | 'webhooks:read'
  | 'webhooks:write'
  | 'presets:read'
  | 'presets:write'
  | 'signed_urls:read'
  | 'signed_urls:write'
  | 'watched_sources:read'
  | 'watched_sources:write'
  | '*';

/** Scope enforcement version for API keys. Version 2 enforces strict least-privilege granular scopes without legacy convert:* fallback. */
export type ApiKeyScopeVersion = 2;

/** The most active API keys an account holds at once (docs/policy-decisions.md, entry 296). */
export const MAX_ACTIVE_API_KEYS = 20;

/** The account already holds the most active API keys it may (`MAX_ACTIVE_API_KEYS`). */
export class ApiKeyLimitError extends Error {
  readonly code = 'key_limit_reached' as const;

  constructor(readonly limit: number = MAX_ACTIVE_API_KEYS) {
    super(`An account holds at most ${limit} active API keys. Delete a key you no longer use, then create a new one.`);
    this.name = 'ApiKeyLimitError';
  }
}

/** Concurrent modification of an API key exhausted optimistic CAS retries. */
export class ApiKeyConflictError extends Error {
  readonly status = 409 as const;
  readonly code = 'key_conflict' as const;

  constructor(message = 'API key was modified concurrently. Please retry the request.') {
    super(message);
    this.name = 'ApiKeyConflictError';
  }
}

/** Legacy core scopes surfaced in the existing dashboard UI. */
export const ALL_API_KEY_SCOPES: ApiKeyScope[] = [
  'convert:read',
  'convert:write',
  'storage:download',
];

/** Least-privilege 2-segment resource scopes introduced in scopeVersion 2. */
export const GRANULAR_API_KEY_SCOPES = [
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
] as const satisfies readonly ApiKeyScope[];

/** Every assignable non-wildcard API key scope accepted by the key management API and OpenAPI spec. */
export const ASSIGNABLE_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  ...ALL_API_KEY_SCOPES,
  ...GRANULAR_API_KEY_SCOPES,
];

const GRANULAR_API_KEY_SCOPE_SET: ReadonlySet<string> = new Set(GRANULAR_API_KEY_SCOPES);

export function hasGranularApiKeyScope(scopes: readonly string[] | undefined): boolean {
  return Array.isArray(scopes) && scopes.some((scope) => GRANULAR_API_KEY_SCOPE_SET.has(scope));
}

export interface ApiKey {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  keyHash: string;
  previousKeyHash?: string;
  graceExpiresAt?: number;
  createdAt: number;
  lastUsedAt?: number;
  expiresAt?: number;
  /** `revoked` is left on records of an earlier version, which marked a key instead of deleting it; the key is refused and the list deletes it. */
  status: 'active' | 'revoked';
  allowedIps?: string[];
  webhookUrl?: string;
  webhookSecret?: string;
  scopes?: ApiKeyScope[];
  /** Scope enforcement version; `2` enforces strict least-privilege granular scopes, while absent keys allow legacy convert:* fallback with a deprecation warning. */
  scopeVersion?: ApiKeyScopeVersion;
  lastExpiryNotifiedAt?: number;
  /** The version of the terms in force when the key was created (`TERMS_VERSION`); absent on keys made before it was recorded. */
  acceptedTermsVersion?: string;
  /** True when this key runs in sandbox mode (0 quota deducted, hash-allowlisted files up to 5 MiB). */
  sandbox?: boolean;
  /** Monotonic optimistic-concurrency version incremented on every metadata update or rotation. */
  version?: number;
}

export interface ApiKeyCreateOptions {
  allowedIps?: string[];
  webhookUrl?: string;
  webhookSecret?: string;
  scopes?: ApiKeyScope[];
  scopeVersion?: ApiKeyScopeVersion;
  expiresAt?: number;
  acceptedTermsVersion?: string;
  maxActiveKeys?: number;
  sandbox?: boolean;
}

export interface ApiKeyUpdateOptions {
  name?: string;
  allowedIps?: string[];
  webhookUrl?: string;
  webhookSecret?: string;
  scopes?: ApiKeyScope[];
  scopeVersion?: ApiKeyScopeVersion;
  expiresAt?: number;
}

export interface ApiKeyRotateOptions {
  gracePeriodSeconds?: number;
}

export interface ApiKeyRotateResult {
  key: ApiKey;
  newSecretKey: string;
  graceExpiresAt: number;
}

export interface ApiKeyCreateResult {
  key: ApiKey;
  secretKey: string;
}

export interface QuotaReservation {
  reservationId: string;
  userId: string;
  units: number;
  createdAt: number;
  expiresAt: number;
  status: 'reserved' | 'committed' | 'rolled_back';
}

/**
 * The credits of an account (docs/policy-decisions.md, entry 285). `dailyLimit` and `usedToday` keep the names clients already read and count
 * the credits of the window: the UTC day for anonymous callers and the free plan, the billing period of a subscription (`period`).
 * `packageCredits` is the package balance, which has no window. `remaining` is what the account can spend now: what is left of the
 * window, the promotional credits and the package balance. `promoCredits` are the credits of event grants that can be spent now (entry 374):
 * they are spent after the window and before the package balance, may end (`promoExpiresAt`, the earliest end among them), and do not make the
 * account a payer.
 */
export interface QuotaUsage {
  tier: UserTier;
  period: QuotaPeriod;
  dailyLimit: number;
  usedToday: number;
  remaining: number;
  resetAt: number;
  packageCredits: number;
  promoCredits: number;
  promoExpiresAt?: number;
  /** True when pricing is suspended (`PRICING_ENABLED=false`) and conversion quotas are unlimited. */
  unlimited?: boolean;
}

/** What a charge was for: the conversion's formats, its class cost and the credits added for processing time. */
export interface ChargeNote {
  /** The source and target format ids; for a graph, the submission pair when known. */
  from?: string;
  to?: string;
  /** Credits of the conversion's class. */
  base: number;
  /** Credits added for the minutes of processing beyond the first. */
  surcharge?: number;
  /** How long the charged work ran, in milliseconds, when the charge records it (graph settlements). */
  processingMs?: number;
  /** `graph` for the credits a job graph was charged in all, `batch` for a batch of files. */
  kind?: 'graph' | 'batch';
  /** The API key that submitted the charged conversion, when an API key authenticated it. */
  apiKeyId?: string;
  /** The request id of the charged conversion, from its route trace. */
  requestId?: string;
}

/** One charge in the list of recent charges of an account. */
export interface ChargeEntry extends ChargeNote {
  /** When it was charged, in milliseconds since the epoch. */
  at: number;
  /** Credits charged in all, and how many of them came from the package balance. */
  credits: number;
  fromPackage: number;
  /** How many of them came from promotional credits; absent when none did. */
  fromPromo?: number;
  /** Credits owed that the account no longer had (the work was done before the surcharge was known). */
  uncharged?: number;
}

export interface UserConversionFile {
  id: string;
  userId: string;
  fileName: string;
  fromFormat: string;
  toFormat: string;
  size: number;
  downloadUrl: string;
  /** The storage key of the file, which the retention rule tracks; absent on records made before it was kept. */
  storageKey?: string;
  /** The graph that made the file, for a final output of a graph: the storage key is under `results/<graphId>/`, not under the record id. */
  graphId?: string;
  createdAt: number;
  expiresAt: number;
}

/** What a converted file's history record is made from; the store adds the creation time and the expiry. */
export interface UserConversionFileInput {
  /** The record id; made up when absent. A job's result is recorded under the job id, so recording it again changes nothing. */
  id?: string;
  userId: string;
  fileName: string;
  fromFormat: string;
  toFormat: string;
  size: number;
  downloadUrl: string;
  storageKey?: string;
  /** The graph whose final output the file is; absent for a job's result and a synchronous conversion. */
  graphId?: string;
  /** How long the record is kept; the time an undelivered result is kept when absent. */
  ttlMs?: number;
}

export interface WebhookDlqEntry {
  id: string;
  originalDeliveryId: string;
  targetUrl: string;
  event: string;
  payload: Record<string, unknown>;
  secret: string;
  failedAt: number;
  finalStatusCode?: number;
  errorMessage?: string;
  retryCount: number;
  status: 'failed' | 'replayed';
  replayedAt?: number;
  /** User who owns the webhook; entries without an owner are not exposed through the API. */
  ownerUserId?: string;
  /** API key whose settings produced the webhook, when known. */
  ownerKeyId?: string;
}
