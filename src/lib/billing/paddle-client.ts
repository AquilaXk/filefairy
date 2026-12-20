/**
 * Clean-room Paddle Billing v1 HTTP REST client built on Node's built-in Fetch API.
 * Handles Bearer authentication, snake_case/camelCase payload mapping (preserving `custom_data` keys),
 * cursor pagination (`meta.pagination.next`), and Retry-After / ApiError parsing.
 */

export const Environment = {
  production: 'https://api.paddle.com',
  sandbox: 'https://sandbox-api.paddle.com',
} as const;

export type PaddleEnvironmentUrl = (typeof Environment)[keyof typeof Environment];

export interface PaddleErrorBody {
  type: string;
  code: string;
  detail: string;
  documentation_url?: string;
}

export class ApiError extends Error {
  readonly type: string;
  readonly code: string;
  readonly detail: string;
  readonly documentationUrl?: string;
  readonly retryAfter: number | null;

  constructor(body: PaddleErrorBody, retryAfter: number | null = null) {
    super(body.detail || body.code || 'Paddle API error');
    this.name = 'ApiError';
    this.type = body.type;
    this.code = body.code;
    this.detail = body.detail;
    this.documentationUrl = body.documentation_url;
    this.retryAfter = retryAfter;
  }
}

export interface PaddleWebhookEvent {
  eventId: string;
  eventType: string;
  occurredAt: string;
  data: Record<string, unknown>;
}

const REQUEST_TIMEOUT_MS = 30_000;

function snakeToCamel(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

function camelToSnake(key: string): string {
  const bracketIdx = key.indexOf('[');
  if (bracketIdx >= 0) {
    return `${camelToSnake(key.slice(0, bracketIdx))}${key.slice(bracketIdx)}`;
  }
  return key.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`);
}

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function convertKeysToCamel(value: unknown, preserveDirectKeys = false): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => convertKeysToCamel(item, preserveDirectKeys));
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const mappedKey = preserveDirectKeys ? key : snakeToCamel(key);
    if (UNSAFE_OBJECT_KEYS.has(key) || UNSAFE_OBJECT_KEYS.has(mappedKey)) continue;
    out[mappedKey] = convertKeysToCamel(val, preserveDirectKeys || key === 'custom_data' || mappedKey === 'customData');
  }
  return out;
}

function convertKeysToSnake(value: unknown, preserveDirectKeys = false): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => convertKeysToSnake(item, preserveDirectKeys));
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (val === undefined) continue;
    const mappedKey = preserveDirectKeys ? key : camelToSnake(key);
    if (UNSAFE_OBJECT_KEYS.has(key) || UNSAFE_OBJECT_KEYS.has(mappedKey)) continue;
    out[mappedKey] = convertKeysToSnake(val, preserveDirectKeys || key === 'customData');
  }
  return out;
}

export const Webhooks = {
  fromJson(raw: unknown): PaddleWebhookEvent {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Webhook payload must be a JSON object');
    }
    const obj = raw as Record<string, unknown>;
    if (
      typeof obj.event_id !== 'string' ||
      typeof obj.event_type !== 'string' ||
      typeof obj.occurred_at !== 'string' ||
      obj.data === null ||
      typeof obj.data !== 'object' ||
      Array.isArray(obj.data)
    ) {
      throw new Error('Webhook payload is missing required event fields');
    }
    return {
      eventId: obj.event_id,
      eventType: obj.event_type,
      occurredAt: obj.occurred_at,
      data: convertKeysToCamel(obj.data) as Record<string, unknown>,
    };
  },
};

const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/;

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : null;
  }
  let dateInput: string | null = null;
  if (IMF_FIXDATE_RE.test(trimmed) || RFC850_DATE_RE.test(trimmed)) {
    dateInput = trimmed;
  } else if (ASCTIME_DATE_RE.test(trimmed)) {
    // RFC 9110 §5.6.7 requires asctime HTTP-date values to be interpreted as GMT.
    dateInput = `${trimmed} GMT`;
  }
  if (!dateInput) return null;
  const parsedMs = Date.parse(dateInput);
  if (!Number.isNaN(parsedMs)) {
    return Math.max(0, Math.ceil((parsedMs - Date.now()) / 1000));
  }
  return null;
}

function buildQueryString(params: Record<string, unknown>): string {
  const sp = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val === undefined || val === null) continue;
    const snakeKey = camelToSnake(key);
    if (Array.isArray(val)) {
      if (val.length > 0) sp.set(snakeKey, val.map(String).join(','));
    } else {
      sp.set(snakeKey, String(val));
    }
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

export interface PaddleCollection<T> {
  hasMore: boolean;
  next(): Promise<T[]>;
}

export interface PaddleSubscriptionEntity {
  id: string;
  status: string;
  customerId: string;
  customData: unknown;
  updatedAt?: string;
  items: { price: { id: string } | null }[];
  currentBillingPeriod: { endsAt: string } | null;
  scheduledChange: { action: string; effectiveAt: string } | null;
}

export interface PaddleTransactionEntity {
  id: string;
  status: string;
  customData: unknown;
  currencyCode: string;
  items: { price: { id: string } | null; quantity: number }[];
  details: { totals: { total: string } | null } | null;
  billedAt?: string;
  createdAt?: string;
}

export interface PaddleAdjustmentEntity {
  id: string;
  action: string;
  status: string;
  transactionId: string;
  currencyCode: string;
  items: { type: string }[];
  totals: { total: string };
  createdAt?: string;
  updatedAt?: string;
}

export interface PaddlePortalSessionEntity {
  id: string;
  customerId: string;
  urls: {
    general: { overview: string };
    subscriptions: Array<{ id: string; cancelSubscription: string; updateSubscriptionPaymentMethod?: string }>;
  };
}

class PaddleListCollection<T> implements PaddleCollection<T> {
  hasMore = true;
  private nextUrl: string | null;
  private readonly allowedOrigin: string;

  constructor(
    private readonly requestJson: (url: string, method: string, body?: unknown) => Promise<Record<string, unknown>>,
    initialUrl: string
  ) {
    this.nextUrl = initialUrl;
    this.allowedOrigin = new URL(initialUrl).origin;
  }

  async next(): Promise<T[]> {
    if (!this.hasMore || !this.nextUrl) return [];
    const payload = await this.requestJson(this.nextUrl, 'GET');
    const meta = payload.meta as { pagination?: { has_more?: boolean; next?: string | null } } | undefined;
    const pagination = meta?.pagination;
    const candidateNext = pagination?.has_more && typeof pagination.next === 'string' && pagination.next.length > 0 ? pagination.next : null;
    if (candidateNext !== null) {
      let resolved: URL;
      try {
        resolved = new URL(candidateNext, this.allowedOrigin);
      } catch {
        throw new Error('Paddle API returned a malformed pagination URL');
      }
      if (resolved.origin !== this.allowedOrigin) {
        throw new Error('Paddle API pagination URL points to a different origin');
      }
      this.hasMore = true;
      this.nextUrl = resolved.toString();
    } else {
      this.hasMore = false;
      this.nextUrl = null;
    }
    const rows = Array.isArray(payload.data) ? payload.data : [];
    return rows.map((row) => convertKeysToCamel(row) as T);
  }
}

export interface PaddleClientOptions {
  environment?: PaddleEnvironmentUrl;
}

function requireDataObject(res: Record<string, unknown>, context: string): Record<string, unknown> {
  if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
    throw new Error(`Paddle API returned missing ${context} payload`);
  }
  return res.data as Record<string, unknown>;
}

export class Paddle {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  subscriptions: {
    get: (subscriptionId: string) => Promise<PaddleSubscriptionEntity>;
    list: (params: Record<string, unknown>) => PaddleCollection<PaddleSubscriptionEntity>;
    update: (subscriptionId: string, body: Record<string, unknown>) => Promise<PaddleSubscriptionEntity>;
    cancel: (subscriptionId: string, body: { effectiveFrom?: string }) => Promise<PaddleSubscriptionEntity>;
  };

  transactions: {
    list: (params: Record<string, unknown>) => PaddleCollection<PaddleTransactionEntity>;
  };

  adjustments: {
    list: (params: Record<string, unknown>) => PaddleCollection<PaddleAdjustmentEntity>;
  };

  customerPortalSessions: {
    create: (customerId: string, subscriptionIds: string[]) => Promise<PaddlePortalSessionEntity>;
  };

  constructor(apiKey: string, options: PaddleClientOptions = {}) {
    this.apiKey = apiKey;
    this.baseUrl = options.environment ?? Environment.production;

    const req = (url: string, method: string, body?: unknown) => this.requestJson(url, method, body);

    this.subscriptions = {
      get: async (subscriptionId) => {
        const res = await req(`${this.baseUrl}/subscriptions/${encodeURIComponent(subscriptionId)}`, 'GET');
        return convertKeysToCamel(requireDataObject(res, 'subscription')) as PaddleSubscriptionEntity;
      },
      list: (params) => new PaddleListCollection<PaddleSubscriptionEntity>(req, `${this.baseUrl}/subscriptions${buildQueryString(params)}`),
      update: async (subscriptionId, body) => {
        const res = await req(`${this.baseUrl}/subscriptions/${encodeURIComponent(subscriptionId)}`, 'PATCH', convertKeysToSnake(body));
        return convertKeysToCamel(requireDataObject(res, 'subscription')) as PaddleSubscriptionEntity;
      },
      cancel: async (subscriptionId, body) => {
        const res = await req(`${this.baseUrl}/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, 'POST', convertKeysToSnake(body));
        return convertKeysToCamel(requireDataObject(res, 'subscription')) as PaddleSubscriptionEntity;
      },
    };

    this.transactions = {
      list: (params) => new PaddleListCollection<PaddleTransactionEntity>(req, `${this.baseUrl}/transactions${buildQueryString(params)}`),
    };

    this.adjustments = {
      list: (params) => new PaddleListCollection<PaddleAdjustmentEntity>(req, `${this.baseUrl}/adjustments${buildQueryString(params)}`),
    };

    this.customerPortalSessions = {
      create: async (customerId, subscriptionIds) => {
        const res = await req(
          `${this.baseUrl}/customers/${encodeURIComponent(customerId)}/portal-sessions`,
          'POST',
          { subscription_ids: subscriptionIds }
        );
        return convertKeysToCamel(requireDataObject(res, 'portal session')) as PaddlePortalSessionEntity;
      },
    };
  }

  private async requestJson(url: string, method: string, body?: unknown): Promise<Record<string, unknown>> {
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    let parseFailed = false;
    if (text.length > 0) {
      try {
        const raw: unknown = JSON.parse(text);
        if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>;
        } else {
          parseFailed = true;
        }
      } catch {
        parseFailed = true;
      }
    }

    if (!response.ok) {
      const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
      const errObj = (parsed.error && typeof parsed.error === 'object' ? parsed.error : {}) as Partial<PaddleErrorBody>;
      throw new ApiError(
        {
          type: typeof errObj.type === 'string' ? errObj.type : 'api_error',
          code: typeof errObj.code === 'string' ? errObj.code : `http_${response.status}`,
          detail: typeof errObj.detail === 'string' ? errObj.detail : `Paddle API responded with HTTP ${response.status}`,
          documentation_url: typeof errObj.documentation_url === 'string' ? errObj.documentation_url : undefined,
        },
        retryAfter
      );
    }

    if (parseFailed) {
      throw new Error(`Paddle API responded with HTTP ${response.status} and invalid JSON payload`);
    }

    return parsed;
  }
}
