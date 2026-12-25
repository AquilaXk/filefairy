import { webhookDispatcher, type WebhookEvent } from '../api-keys/webhook-dispatcher';
import { getWebhookSecretStore } from '../api-keys/webhook-secret-store';
import type { WebhookDeliveryLogEntry, WebhookSubscriptionRecord } from './types';
import { webhookSubscriptionStore } from './store';
import { webhookDeliveryLogStore } from './deliveries';
import { createLogger } from '../logger';

const log = createLogger('webhooks/dispatch');

export function serializeWebhookSubscription(record: WebhookSubscriptionRecord) {
  return {
    id: record.id,
    userId: record.userId,
    url: record.url,
    events: [...record.events],
    paused: record.paused,
    hasSecret: true,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function matchesFilter(event: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return true;
  return patterns.some((pattern) => {
    if (pattern === '*' || pattern === event) return true;
    if (pattern.endsWith('.*')) return event.startsWith(`${pattern.slice(0, -2)}.`);
    return false;
  });
}

export async function subscriptionSecret(userId: string, subscriptionId: string): Promise<string | null> {
  const record = await getWebhookSecretStore().getSecretRecord(userId, subscriptionId);
  return record?.primary ?? null;
}

export interface SubscriptionFanOutParams {
  ownerUserId?: string;
  event: WebhookEvent;
  data: Record<string, unknown>;
  /** Stable id of the job/graph/key event, used to make per-subscription delivery ids deterministic. */
  sourceId: string;
}

/**
 * Delivers one event to every active subscription of the account whose filter matches it. Delivery ids are deterministic
 * per subscription and event source, so a caller that repeats the same event (for example the durable outbox and a
 * lifecycle listener) enqueues only one delivery per subscription. Failures of one subscription never affect another.
 */
export async function fanOutWebhookEventToSubscriptions({
  ownerUserId,
  event,
  data,
  sourceId,
}: SubscriptionFanOutParams): Promise<number> {
  if (!ownerUserId) return 0;
  let subscriptions: WebhookSubscriptionRecord[];
  try {
    subscriptions = await webhookSubscriptionStore.list(ownerUserId);
  } catch (err) {
    log.error('[WebhookSubscriptions] Could not list subscriptions for fan-out:', { error: err });
    return 0;
  }
  let enqueued = 0;
  for (const subscription of subscriptions) {
    if (subscription.paused || !matchesFilter(event, subscription.events)) continue;
    try {
      const secret = await subscriptionSecret(ownerUserId, subscription.id);
      if (!secret) continue;
      const deliveryId = `wh_sub_${subscription.id}_${sourceId}_${event}`.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 180);
      await webhookDispatcher.enqueueDelivery(subscription.url, event, data, secret, {
        ownerUserId,
        targetId: subscription.id,
        subscriptionId: subscription.id,
        deliveryId,
      });
      enqueued += 1;
    } catch (err) {
      log.error(`[WebhookSubscriptions] Failed to enqueue ${event} for subscription ${subscription.id}:`, { error: err });
    }
  }
  return enqueued;
}

export async function listWebhookDeliveries(
  userId: string,
  options?: { subscriptionId?: string; limit?: number; offset?: number }
): Promise<{ entries: WebhookDeliveryLogEntry[]; total: number }> {
  return webhookDeliveryLogStore.list(userId, options);
}
