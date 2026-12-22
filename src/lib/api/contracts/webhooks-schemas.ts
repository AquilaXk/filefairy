/** Contracts for account-level webhook subscriptions, test deliveries, and their delivery log. */

const WEBHOOK_EVENT_DESCRIPTION =
  'Event names delivered to this subscription. Use exact platform events such as `job.completed` or `job.failed`, namespace wildcards such as `job.*`, or `*` for every event.';

export const WebhookSubscriptionSchema = {
  type: 'object',
  required: ['id', 'userId', 'url', 'events', 'paused', 'hasSecret', 'createdAt', 'updatedAt'],
  properties: {
    id: { type: 'string', example: 'whsub_0123456789abcdef0123456789abcdef' },
    userId: { type: 'string' },
    url: { type: 'string', format: 'uri' },
    events: { type: 'array', minItems: 1, items: { type: 'string' }, description: WEBHOOK_EVENT_DESCRIPTION },
    paused: { type: 'boolean', description: 'When true the subscription receives no events until it is resumed.' },
    hasSecret: {
      type: 'boolean',
      description: 'Whether a signing secret is configured; the secret itself is returned only at creation and rotation.',
    },
    createdAt: { type: 'number' },
    updatedAt: { type: 'number' },
  },
} as const;

export const WebhookSubscriptionCreateRequestSchema = {
  type: 'object',
  required: ['url'],
  additionalProperties: false,
  properties: {
    url: { type: 'string', format: 'uri', description: 'Public HTTP(S) destination URL for the subscription.' },
    events: {
      type: 'array',
      minItems: 1,
      maxItems: 32,
      items: { type: 'string' },
      default: ['*'],
      description: `${WEBHOOK_EVENT_DESCRIPTION} Defaults to * when omitted.`,
    },
    paused: { type: 'boolean', default: false, description: 'Create the subscription paused.' },
    secret: {
      type: 'string',
      pattern: '^whsec_[A-Za-z0-9_+/=-]{16,128}$',
      description: 'Optional signing secret; a fresh `whsec_...` secret is generated when omitted.',
    },
  },
} as const;

export const WebhookSubscriptionUpdateRequestSchema = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: {
    url: { type: 'string', format: 'uri', description: 'Replacement public HTTP(S) destination URL.' },
    events: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string' }, description: WEBHOOK_EVENT_DESCRIPTION },
    paused: { type: 'boolean', description: 'Pause or resume event delivery.' },
    enabled: { type: 'boolean', description: 'Inverse alias of `paused`: false pauses and true resumes.' },
    active: { type: 'boolean', description: 'Inverse alias of `paused`: false pauses and true resumes.' },
  },
} as const;

export const WebhookTestResponseSchema = {
  type: 'object',
  required: ['success', 'delivered', 'webhookId', 'deliveryId', 'url', 'event', 'attempts', 'durationMs'],
  properties: {
    success: { type: 'boolean' },
    delivered: { type: 'boolean' },
    webhookId: { type: 'string' },
    deliveryId: { type: 'string' },
    url: { type: 'string' },
    event: { type: 'string', const: 'webhook.test' },
    statusCode: { type: 'integer' },
    attempts: { type: 'integer', minimum: 0 },
    durationMs: { type: 'number' },
    error: { type: 'string' },
  },
} as const;

export const WebhookDeliveryLogEntrySchema = {
  type: 'object',
  required: ['id', 'deliveryId', 'ownerUserId', 'url', 'event', 'success', 'attempts', 'durationMs', 'createdAt'],
  properties: {
    id: { type: 'string' },
    deliveryId: { type: 'string' },
    subscriptionId: { type: 'string', description: 'Subscription that received the event, when the delivery came from one.' },
    ownerUserId: { type: 'string' },
    url: { type: 'string' },
    event: { type: 'string' },
    success: { type: 'boolean' },
    statusCode: { type: 'integer' },
    attempts: { type: 'integer', minimum: 0 },
    durationMs: { type: 'number' },
    errorMessage: { type: 'string' },
    createdAt: { type: 'number' },
  },
} as const;
