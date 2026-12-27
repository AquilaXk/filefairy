import {
  createDashboardForbiddenResponse,
  createErrorResponse,
  createJsonResponse,
  createPathParameter,
  createProblemResponse,
  requireScope,
} from '../shared';

const dlqReplayResponse = (description: string, withRetryAfter = false) => ({
  description,
  ...(withRetryAfter ? { headers: { 'Retry-After': { schema: { type: 'integer' } } } } : {}),
  content: {
    'application/json': {
      schema: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: !withRetryAfter },
          deliveryId: { type: 'string' },
          url: { type: 'string' },
          event: { type: 'string' },
          statusCode: { type: 'integer' },
          attempts: { type: 'integer' },
          durationMs: { type: 'number' },
          message: { type: 'string' },
        },
      },
    },
  },
});

function paginationParameters() {
  return [
    {
      name: 'limit',
      in: 'query',
      required: false,
      schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      description: 'Page size (1-200, default 50).',
    },
    {
      name: 'offset',
      in: 'query',
      required: false,
      schema: { type: 'integer', minimum: 0, default: 0 },
      description: 'Entries to skip.',
    },
  ];
}

const webhookLogResponse = (description: string) =>
  createJsonResponse(description, {
    success: { type: 'boolean' },
    total: { type: 'integer', minimum: 0 },
    deliveries: { type: 'array', items: { $ref: '#/components/schemas/WebhookDeliveryLogEntry' } },
    entries: { type: 'array', items: { $ref: '#/components/schemas/WebhookDeliveryLogEntry' } },
  });

/** Account webhook subscriptions, test deliveries, delivery log, dead-letter queue and signing secret operations. */
export const webhookPaths = {
  '/api/v1/webhooks': {
    post: {
      summary: 'Create Webhook Subscription',
      description:
        'Creates an account-level webhook subscription with a destination URL, event filter and generated signing secret. The secret is returned only once in this response. Requires "webhooks:write" scope (pre-v2 legacy keys may fall back to "convert:write" with a Warning header).',
      operationId: 'createWebhookSubscriptionV1',
      security: requireScope('webhooks:write'),
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/WebhookSubscriptionCreateRequest' },
          },
        },
      },
      responses: {
        '201': createJsonResponse('Webhook subscription created.', {
          success: { type: 'boolean' },
          webhook: { $ref: '#/components/schemas/WebhookSubscription' },
          secret: { type: 'string', description: 'Generated signing secret (`whsec_...`), returned only once.' },
        }),
        '400': createProblemResponse('Invalid URL, event filter, or request body.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "webhooks:write" scope.'),
        '409': createProblemResponse('Webhook subscription limit per account reached.'),
        '413': createProblemResponse('Request payload exceeds limit.'),
        '503': createProblemResponse('Webhook subscription store temporarily unavailable.'),
      },
    },
    get: {
      summary: 'List Webhook Subscriptions',
      description: 'Lists account-level webhook subscriptions owned by the authenticated account without exposing signing secrets. Requires "webhooks:read" scope.',
      operationId: 'listWebhookSubscriptionsV1',
      security: requireScope('webhooks:read'),
      responses: {
        '200': createJsonResponse('Webhook subscriptions owned by the caller.', {
          success: { type: 'boolean' },
          total: { type: 'integer', minimum: 0 },
          webhooks: { type: 'array', items: { $ref: '#/components/schemas/WebhookSubscription' } },
        }),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "webhooks:read" scope.'),
        '503': createProblemResponse('Webhook subscription store temporarily unavailable.'),
      },
    },
  },
  '/api/v1/webhooks/{id}': {
    get: {
      summary: 'Get Webhook Subscription',
      description: 'Returns one webhook subscription owned by the caller. Subscriptions of other accounts return 404. Requires "webhooks:read" scope.',
      operationId: 'getWebhookSubscriptionV1',
      security: requireScope('webhooks:read'),
      parameters: [createPathParameter('id', 'Webhook subscription identifier (`whsub_...`).')],
      responses: {
        '200': createJsonResponse('Webhook subscription details.', {
          success: { type: 'boolean' },
          webhook: { $ref: '#/components/schemas/WebhookSubscription' },
        }),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "webhooks:read" scope.'),
        '404': createProblemResponse('Webhook subscription not found.'),
        '503': createProblemResponse('Webhook subscription store temporarily unavailable.'),
      },
    },
    patch: {
      summary: 'Update Webhook Subscription',
      description: 'Updates the destination URL, event filter, or paused state of a webhook subscription owned by the caller. Requires "webhooks:write" scope.',
      operationId: 'updateWebhookSubscriptionV1',
      security: requireScope('webhooks:write'),
      parameters: [createPathParameter('id', 'Webhook subscription identifier (`whsub_...`).')],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/WebhookSubscriptionUpdateRequest' },
          },
        },
      },
      responses: {
        '200': createJsonResponse('Webhook subscription updated.', {
          success: { type: 'boolean' },
          webhook: { $ref: '#/components/schemas/WebhookSubscription' },
        }),
        '400': createProblemResponse('Invalid URL, event filter, or request body.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "webhooks:write" scope.'),
        '404': createProblemResponse('Webhook subscription not found.'),
        '413': createProblemResponse('Request payload exceeds limit.'),
        '503': createProblemResponse('Webhook subscription store temporarily unavailable.'),
      },
    },
    delete: {
      summary: 'Delete Webhook Subscription',
      description: 'Deletes a webhook subscription and its signing secret. Requires "webhooks:write" scope.',
      operationId: 'deleteWebhookSubscriptionV1',
      security: requireScope('webhooks:write'),
      parameters: [createPathParameter('id', 'Webhook subscription identifier (`whsub_...`).')],
      responses: {
        '204': { description: 'Webhook subscription deleted.' },
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "webhooks:write" scope.'),
        '404': createProblemResponse('Webhook subscription not found.'),
        '503': createProblemResponse('Webhook subscription store temporarily unavailable.'),
      },
    },
  },
  '/api/v1/webhooks/{id}/test': {
    post: {
      summary: 'Send Test Webhook Delivery',
      description: 'Sends a signed `webhook.test` event to the subscription URL and answers the delivery result. Requires "webhooks:write" scope.',
      operationId: 'testWebhookSubscriptionV1',
      security: requireScope('webhooks:write'),
      parameters: [createPathParameter('id', 'Webhook subscription identifier (`whsub_...`).')],
      responses: {
        '200': {
          description: 'Test delivery attempted; `success`/`delivered` report whether the endpoint accepted it.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/WebhookTestResponse' },
            },
          },
        },
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "webhooks:write" scope.'),
        '404': createProblemResponse('Webhook subscription not found.'),
        '503': createProblemResponse('Webhook subscription store temporarily unavailable.'),
      },
    },
  },
  '/api/v1/webhooks/{id}/deliveries': {
    get: {
      summary: 'List Webhook Subscription Deliveries',
      description: 'Lists recent delivery attempts for one webhook subscription owned by the caller, newest first. Requires "webhooks:read" scope.',
      operationId: 'listWebhookSubscriptionDeliveriesV1',
      security: requireScope('webhooks:read'),
      parameters: [
        createPathParameter('id', 'Webhook subscription identifier (`whsub_...`).'),
        ...paginationParameters(),
      ],
      responses: {
        '200': webhookLogResponse('Delivery log entries of the subscription.'),
        '400': createProblemResponse('Invalid pagination parameter.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "webhooks:read" scope.'),
        '404': createProblemResponse('Webhook subscription not found.'),
        '503': createProblemResponse('Webhook subscription store temporarily unavailable.'),
      },
    },
  },
  '/api/webhooks/deliveries': {
    get: {
      summary: 'List Webhook Delivery Log',
      description: 'Lists recent webhook delivery attempts of the signed-in account for the dashboard, newest first. Accepts an optional `subscriptionId` filter.',
      operationId: 'listWebhookDeliveries',
      security: requireScope('webhooks:read'),
      parameters: [
        {
          name: 'subscriptionId',
          in: 'query',
          required: false,
          schema: { type: 'string' },
          description: 'Only return deliveries of this subscription.',
        },
        ...paginationParameters(),
      ],
      responses: {
        '200': webhookLogResponse('Delivery log entries of the account.'),
        '400': createProblemResponse('Invalid pagination parameter.'),
        '401': createErrorResponse('Authentication required.'),
        '403': createDashboardForbiddenResponse('Missing "webhooks:read" scope or sandbox key is not allowed on this endpoint.'),
      },
    },
  },
  '/api/webhooks/dlq': {
    get: {
      summary: 'List Webhook DLQ Entries',
      description: 'Retrieves the caller\'s failed webhook dispatches stored in the Dead Letter Queue. Requires "webhooks:read" scope.',
      operationId: 'listWebhookDlq',
      security: requireScope('webhooks:read'),
      responses: {
        '200': {
          description: 'List of dead-lettered webhook entries.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  success: { type: 'boolean', example: true },
                  total: { type: 'integer' },
                  entries: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/WebhookDlqEntry' },
                  },
                },
              },
            },
          },
        },
        '400': createErrorResponse('Invalid pagination parameter.'),
        '401': createErrorResponse('Authentication required.'),
        '403': createDashboardForbiddenResponse('Missing "webhooks:read" scope or sandbox key is not allowed on this endpoint.'),
      },
    },
    delete: {
      summary: 'Clear Webhook DLQ',
      description: 'Purges the caller\'s entries from the Webhook Dead Letter Queue. Requires admin wildcard (*) scope.',
      operationId: 'clearWebhookDlq',
      security: requireScope('*'),
      responses: {
        '200': {
          description: 'DLQ purged successfully.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  success: { type: 'boolean', example: true },
                  message: { type: 'string' },
                },
              },
            },
          },
        },
        '401': createErrorResponse('Authentication required.'),
        '403': createDashboardForbiddenResponse('API key lacks the admin wildcard (*) scope or sandbox key is not allowed on this endpoint.'),
      },
    },
  },
  '/api/webhooks/dlq/{id}': {
    get: {
      summary: 'Get Webhook DLQ Entry',
      description: 'Inspects one of the caller\'s failed webhook payloads and delivery attempt details. Entries owned by other users return 404. Requires "webhooks:read" scope.',
      operationId: 'getWebhookDlqEntry',
      security: requireScope('webhooks:read'),
      parameters: [
        createPathParameter('id', 'DLQ entry identifier.'),
      ],
      responses: {
        '200': {
          description: 'DLQ entry details.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  success: { type: 'boolean', example: true },
                  entry: { $ref: '#/components/schemas/WebhookDlqEntry' },
                },
              },
            },
          },
        },
        '401': createErrorResponse('Authentication required.'),
        '403': createDashboardForbiddenResponse('Missing "webhooks:read" scope or sandbox key is not allowed on this endpoint.'),
        '404': createErrorResponse('Entry not found.'),
      },
    },
    delete: {
      summary: 'Delete Webhook DLQ Entry',
      description: 'Removes one of the caller\'s failed webhook entries from the DLQ. Entries owned by other users return 404. Requires admin wildcard (*) scope.',
      operationId: 'deleteWebhookDlqEntry',
      security: requireScope('*'),
      parameters: [
        createPathParameter('id', 'DLQ entry identifier.'),
      ],
      responses: {
        '200': { description: 'Entry deleted.' },
        '401': createErrorResponse('Authentication required.'),
        '403': createDashboardForbiddenResponse('API key lacks the admin wildcard (*) scope or sandbox key is not allowed on this endpoint.'),
        '404': createErrorResponse('Entry not found.'),
      },
    },
  },
  '/api/webhooks/dlq/{id}/replay': {
    post: {
      summary: 'Replay Dead-Lettered Webhook',
      description: 'Triggers a 1-click manual re-dispatch of one of the caller\'s dead-lettered webhooks with fresh HMAC signature. Entries owned by other users return 404. Requires admin wildcard (*) scope.',
      operationId: 'replayWebhookDlq',
      security: requireScope('*'),
      parameters: [
        createPathParameter('id', 'DLQ entry identifier.'),
      ],
      responses: {
        '200': dlqReplayResponse('Replay attempt result.'),
        '401': createErrorResponse('Authentication required.'),
        '403': createDashboardForbiddenResponse('API key lacks the admin wildcard (*) scope or sandbox key is not allowed on this endpoint.'),
        '404': createErrorResponse('DLQ entry not found.'),
        '409': dlqReplayResponse('Webhook replay is already in progress or this entry has already been replayed.', true),
        '503': dlqReplayResponse('Webhook replay lock service is temporarily unavailable.', true),
      },
    },
  },
  '/api/v1/webhooks/secrets/rotate': {
    post: {
      summary: 'Rotate Webhook Signing Secret',
      description:
        'Programmatically rotates the signing secret of one webhook target, an endpoint (`endpointId`) or an API key (`apiKeyId`), with dual-signature grace period support, and answers the new secret in plaintext. Requires "webhooks:write" scope (pre-v2 legacy keys may fall back to "convert:write" with a Warning header). A signed-in session or a key of the admin scope (`*`) may rotate any secret of its account; any other key may rotate only its own (`apiKeyId` equal to the id of the calling key, no `endpointId`). A named `apiKeyId` must be an active key of the caller\'s account. An account holds at most 25 endpoint secrets (a rotation of an existing one is always allowed), and an endpoint secret expires 90 days after its last rotation. A request that names neither target is rejected; there is no shared default secret.',
      operationId: 'rotateWebhookSecretV1',
      security: requireScope('webhooks:write'),
      requestBody: {
        required: false,
        content: {
          'application/json': {
            schema: {
              $ref: '#/components/schemas/WebhookSecretRotateRequest',
            },
          },
        },
      },
      responses: {
        '200': {
          description: 'Secret successfully rotated with dual-signature grace period active.',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/WebhookSecretRotateResponse',
              },
            },
          },
        },
        '400': createProblemResponse('Malformed JSON payload, or neither `endpointId` nor `apiKeyId` was given.'),
        '401': createProblemResponse('Unauthorized'),
        '403': createProblemResponse('The caller is a key without the admin scope that names another key or an endpoint.'),
        '404': createProblemResponse('`apiKeyId` is not an active key of the caller\'s account (unknown, deleted or another account\'s).'),
        '409': createProblemResponse('The account already holds the most endpoint secrets and `endpointId` is a new one.'),
        '422': createProblemResponse('Unprocessable Entity (schema validation failure)'),
        '503': createProblemResponse('The key and account store could not be reached; retry after the `Retry-After` delay.'),
      },
    },
  },
};
