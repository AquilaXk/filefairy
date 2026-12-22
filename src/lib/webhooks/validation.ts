import { validateWebhookUrl } from '../security/ssrf';
import {
  MAX_WEBHOOK_EVENTS_PER_SUBSCRIPTION,
  WEBHOOK_SUBSCRIPTION_EVENTS,
  type WebhookSubscriptionCreateInput,
  type WebhookSubscriptionUpdateInput,
} from './types';

export interface ValidationFailure {
  status: number;
  title: string;
  detail: string;
}

export type ValidationResult<T> = { ok: true; data: T } | { ok: false; failure: ValidationFailure };

const EXACT_EVENTS: ReadonlySet<string> = new Set(WEBHOOK_SUBSCRIPTION_EVENTS);
const WILDCARD_PREFIXES = new Set(['job', 'graph', 'conversion']);

/** Whether an event filter entry names a platform event, `*`, or a supported namespace wildcard (`job.*`). */
export function isKnownWebhookEventPattern(pattern: string): boolean {
  if (pattern === '*' || EXACT_EVENTS.has(pattern)) return true;
  if (pattern.endsWith('.*')) {
    return WILDCARD_PREFIXES.has(pattern.slice(0, -2));
  }
  return false;
}

function failure(status: number, title: string, detail: string): ValidationFailure {
  return { status, title, detail };
}

function validateUrl(value: unknown): { ok: true; url: string } | { ok: false; failure: ValidationFailure } {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return { ok: false, failure: failure(400, 'Bad Request', 'A non-empty "url" is required.') };
  }
  const url = value.trim();
  const check = validateWebhookUrl(url);
  if (!check.valid) {
    return { ok: false, failure: failure(400, 'Bad Request', check.error ?? 'Invalid webhook URL.') };
  }
  return { ok: true, url };
}

function validateEvents(
  value: unknown,
  options: { optional?: boolean } = {}
): { ok: true; events: string[] } | { ok: false; failure: ValidationFailure } {
  if (value === undefined && options.optional) {
    return { ok: true, events: ['*'] };
  }
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, failure: failure(400, 'Bad Request', '"events" must be a non-empty array of event names.') };
  }
  if (value.length > MAX_WEBHOOK_EVENTS_PER_SUBSCRIPTION) {
    return {
      ok: false,
      failure: failure(
        400,
        'Bad Request',
        `"events" may name at most ${MAX_WEBHOOK_EVENTS_PER_SUBSCRIPTION} entries.`
      ),
    };
  }
  const events: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || !isKnownWebhookEventPattern(raw.trim())) {
      return {
        ok: false,
        failure: failure(
          400,
          'Bad Request',
          `Unknown webhook event "${typeof raw === 'string' ? raw : String(raw)}". Supported events: ${WEBHOOK_SUBSCRIPTION_EVENTS.join(', ')}, job.*, graph.*, conversion.*, *.`
        ),
      };
    }
    const normalized = raw.trim();
    if (!events.includes(normalized)) events.push(normalized);
  }
  return { ok: true, events };
}

function validateSecret(value: unknown): { ok: true; secret?: string } | { ok: false; failure: ValidationFailure } {
  if (value === undefined) return { ok: true };
  if (typeof value !== 'string' || !/^whsec_[A-Za-z0-9_+/=-]{16,128}$/.test(value.trim())) {
    return {
      ok: false,
      failure: failure(400, 'Bad Request', '"secret" must start with "whsec_" and be 22-134 characters long.'),
    };
  }
  return { ok: true, secret: value.trim() };
}

export function validateWebhookCreateInput(
  body: Record<string, unknown>
): ValidationResult<WebhookSubscriptionCreateInput> {
  const url = validateUrl(body.url);
  if (!url.ok) return url;
  const events = validateEvents(body.events, { optional: true });
  if (!events.ok) return events;
  const secret = validateSecret(body.secret);
  if (!secret.ok) return secret;
  if (body.paused !== undefined && typeof body.paused !== 'boolean') {
    return { ok: false, failure: failure(400, 'Bad Request', '"paused" must be a boolean.') };
  }
  return {
    ok: true,
    data: {
      url: url.url,
      events: events.events,
      paused: body.paused === true,
      ...(secret.secret !== undefined ? { secret: secret.secret } : {}),
    },
  };
}

export function validateWebhookUpdateInput(
  body: Record<string, unknown>
): ValidationResult<WebhookSubscriptionUpdateInput> {
  const update: WebhookSubscriptionUpdateInput = {};
  if (body.url !== undefined) {
    const url = validateUrl(body.url);
    if (!url.ok) return url;
    update.url = url.url;
  }
  if (body.events !== undefined) {
    const events = validateEvents(body.events);
    if (!events.ok) return events;
    update.events = events.events;
  }
  if (body.paused !== undefined) {
    if (typeof body.paused !== 'boolean') {
      return { ok: false, failure: failure(400, 'Bad Request', '"paused" must be a boolean.') };
    }
    update.paused = body.paused;
  } else if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') {
      return { ok: false, failure: failure(400, 'Bad Request', '"enabled" must be a boolean.') };
    }
    update.paused = !body.enabled;
  } else if (body.active !== undefined) {
    if (typeof body.active !== 'boolean') {
      return { ok: false, failure: failure(400, 'Bad Request', '"active" must be a boolean.') };
    }
    update.paused = !body.active;
  }
  return { ok: true, data: update };
}
