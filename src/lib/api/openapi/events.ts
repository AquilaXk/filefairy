import { ConversionWarningsProperties, DroppedStreamsProperties, EngineTraceProperties } from '@/lib/api/contracts';

/**
 * Outbound webhook events (OpenAPI 3.1 `webhooks`). Only events the platform actually
 * dispatches are listed; each request carries the signature headers in `webhookHeaders`.
 */

const webhookHeaders = [
  {
    name: 'Webhook-Id',
    in: 'header',
    required: true,
    schema: { type: 'string' },
    description: 'Delivery identifier; kept unchanged on retries and manual replays so receivers can deduplicate.',
  },
  {
    name: 'Webhook-Timestamp',
    in: 'header',
    required: true,
    schema: { type: 'string', pattern: '^[0-9]+$' },
    description: 'Unix time in seconds at signing.',
  },
  {
    name: 'Webhook-Signature',
    in: 'header',
    required: true,
    schema: { type: 'string', example: 'v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=' },
    description:
      'Space-separated `v1,<base64>` signatures of HMAC-SHA256 over `{Webhook-Id}.{Webhook-Timestamp}.{body}`. For a standard `whsec_` secret the HMAC key is the base64-decoded bytes after the prefix; legacy values without that encoding use their UTF-8 bytes. During a secret rotation grace period the previous secret adds a second signature.',
  },
  {
    name: 'X-EasyConvert-Signature',
    in: 'header',
    required: true,
    deprecated: true,
    schema: { type: 'string', pattern: '^sha256=[0-9a-f]{64}$' },
    description:
      'Deprecated legacy `sha256=<hex>` HMAC-SHA256 over `{X-EasyConvert-Timestamp}.{body}` with the primary secret. Read `Webhook-Signature` instead; scheduled for removal in API v2.',
  },
  {
    name: 'X-EasyConvert-Timestamp',
    in: 'header',
    required: true,
    deprecated: true,
    schema: { type: 'string', pattern: '^[0-9]+$' },
    description: 'Deprecated legacy Unix signing timestamp in seconds. Read `Webhook-Timestamp` instead; scheduled for removal in API v2.',
  },
  {
    name: 'X-EasyConvert-Event',
    in: 'header',
    required: true,
    deprecated: true,
    schema: { type: 'string' },
    description: 'Deprecated legacy event type header. Read `event` from the JSON payload instead; scheduled for removal in API v2.',
  },
  {
    name: 'X-EasyConvert-Delivery',
    in: 'header',
    required: true,
    deprecated: true,
    schema: { type: 'string' },
    description: 'Deprecated legacy delivery identifier. Read `Webhook-Id` instead; scheduled for removal in API v2.',
  },
];

const envelope = (event: string, dataSchema: Record<string, unknown>) => ({
  type: 'object',
  required: ['id', 'event', 'timestamp', 'data'],
  properties: {
    id: { type: 'string', description: 'Same value as `Webhook-Id`.' },
    event: { type: 'string', const: event },
    timestamp: { type: 'integer', description: 'Same value as `Webhook-Timestamp`.' },
    data: dataSchema,
  },
});

const deliveryResponses = {
  '2XX': { description: 'Delivery accepted.' },
  '410': { description: 'Endpoint gone; delivery stops without retry.' },
  default: {
    description:
      'Any other status is retried with durable exponential backoff (`30s, 2m, 10m, 1h, 6h, 24h` with jitter; HTTP 408, 429, and 5xx honor `Retry-After`) or moved immediately to the DLQ (other 4xx).',
  },
};

const createEvent = (event: string, summary: string, dataSchema: Record<string, unknown>) => ({
  post: {
    summary,
    operationId: `webhook_${event.replace('.', '_')}`,
    parameters: webhookHeaders,
    requestBody: {
      required: true,
      content: { 'application/json': { schema: envelope(event, dataSchema) } },
    },
    responses: deliveryResponses,
  },
});

const graphResultSchema = (status: string) => ({
  type: 'object',
  required: ['jobId', 'graphId', 'status', 'nodes'],
  properties: {
    jobId: { type: 'string' },
    graphId: { type: 'string' },
    status: { type: 'string', const: status },
    error: { type: 'string' },
    ...ConversionWarningsProperties,
    nodes: {
      type: 'object',
      description: 'Per-node state keyed by node ID, including `engine` and `engineVersion` when every conversion of the node ran on one engine, and the node\'s own `warnings` when its conversions left something out.',
      additionalProperties: { $ref: '#/components/schemas/GraphNodeReport' },
    },
    tasks: {
      type: 'object',
      description: 'A job submitted as named tasks: the report of each task by name, as `GET /api/v1/jobs/{id}` answers it.',
      additionalProperties: { $ref: '#/components/schemas/TaskReport' },
    },
    failedTask: { type: 'string', description: 'A job submitted as named tasks that failed: the name of the task that failed it.' },
  },
});

export const webhookEvents = {
  'job.created': createEvent('job.created', 'Conversion or graph job created', {
    type: 'object',
    required: ['jobId', 'status', 'createdAt'],
    properties: {
      jobId: { type: 'string' },
      status: { type: 'string' },
      createdAt: { type: 'number', description: 'Unix time in milliseconds.' },
      sourceFormat: { type: 'string' },
      targetFormat: { type: 'string' },
      originalFilename: { type: 'string' },
      graphId: { type: 'string' },
      tag: { type: 'string' },
    },
  }),
  'job.completed': createEvent('job.completed', 'Conversion job completed', {
    type: 'object',
    required: ['jobId', 'status', 'resultKey', 'downloadUrl', 'filename', 'mimeType', 'size', 'durationMs'],
    properties: {
      jobId: { type: 'string' },
      status: { type: 'string', const: 'completed' },
      resultKey: { type: 'string' },
      downloadUrl: { type: 'string' },
      filename: { type: 'string' },
      mimeType: { type: 'string' },
      size: { type: 'integer' },
      durationMs: { type: 'number' },
      ocrExtracted: { type: 'boolean' },
      ...EngineTraceProperties,
      ...DroppedStreamsProperties,
      ...ConversionWarningsProperties,
      sourceFrameCount: { type: 'integer', minimum: 2, description: 'Frames or pages of a multi-frame source image.' },
      frameUsed: { type: 'integer', minimum: 1, description: '1-based frame or page a single-image output was taken from.' },
    },
  }),
  'job.failed': createEvent('job.failed', 'Conversion job failed', {
    type: 'object',
    required: ['jobId', 'error'],
    properties: {
      jobId: { type: 'string' },
      error: { type: 'string' },
      originalFilename: { type: 'string' },
    },
  }),
  'graph.completed': createEvent('graph.completed', 'Job graph completed', graphResultSchema('completed')),
  'graph.failed': createEvent('graph.failed', 'Job graph failed', graphResultSchema('failed')),
  'key.expiring_soon': createEvent('key.expiring_soon', 'API key expires within seven days', {
    type: 'object',
    required: ['keyId', 'keyName', 'prefix', 'expiresAt', 'daysRemaining'],
    properties: {
      keyId: { type: 'string' },
      keyName: { type: 'string' },
      prefix: { type: 'string' },
      expiresAt: { type: 'number', description: 'Unix time in milliseconds.' },
      daysRemaining: { type: 'integer', minimum: 1 },
    },
  }),
};
