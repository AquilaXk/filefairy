/** Account-level webhook subscriptions: targets, event filters, and delivery log entries. */

export const WEBHOOK_SUBSCRIPTION_ID_PATTERN = /^whsub_[a-f0-9]{32}$/;
export const MAX_WEBHOOK_SUBSCRIPTIONS_PER_ACCOUNT = 25;
export const MAX_WEBHOOK_EVENTS_PER_SUBSCRIPTION = 32;
export const MAX_WEBHOOK_DELIVERY_LOG_ENTRIES = 200;

/** Events a subscription may name in its filter, matching the platform's outbound webhook events. */
export const WEBHOOK_SUBSCRIPTION_EVENTS = [
  'job.created',
  'job.active',
  'job.completed',
  'job.failed',
  'graph.completed',
  'graph.failed',
  'conversion.completed',
  'conversion.failed',
  'quota.warning',
  'key.expiring_soon',
  'webhook.test',
] as const;

export type WebhookSubscriptionEvent = (typeof WEBHOOK_SUBSCRIPTION_EVENTS)[number];

export interface WebhookSubscriptionRecord {
  id: string;
  userId: string;
  url: string;
  events: string[];
  paused: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PublicWebhookSubscriptionRecord extends WebhookSubscriptionRecord {
  hasSecret: boolean;
}

export interface WebhookSubscriptionCreateInput {
  url: string;
  events: string[];
  paused: boolean;
  secret?: string;
}

export interface WebhookSubscriptionUpdateInput {
  url?: string;
  events?: string[];
  paused?: boolean;
}

export interface WebhookDeliveryLogEntry {
  id: string;
  deliveryId: string;
  subscriptionId?: string;
  ownerUserId: string;
  url: string;
  event: string;
  success: boolean;
  statusCode?: number;
  attempts: number;
  durationMs: number;
  errorMessage?: string;
  createdAt: number;
}

export interface WebhookDeliveryLogPage {
  entries: WebhookDeliveryLogEntry[];
  total: number;
}

export interface WebhookDeliveryLogOptions {
  subscriptionId?: string;
  limit?: number;
  offset?: number;
}
