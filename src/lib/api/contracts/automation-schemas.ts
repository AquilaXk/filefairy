import { NamedTaskMapSchema } from './named-task-schemas';

/** Contracts for conversion jobs, webhook rotation, saved presets, and watched sources. */

export const JobCreateRequestSchema = {
  $id: 'https://easyconvert.local/schemas/job-create-request.json',
  type: 'object',
  properties: {
    filename: {
      type: 'string',
      description: 'Original filename.',
    },
    originalFilename: {
      type: 'string',
      description: 'Original filename alias.',
    },
    targetFormat: {
      type: 'string',
      description: 'Target format extension. With `tasks` or `presetId`, the graph, preset, or final task determines the output format.',
    },
    presetId: {
      type: 'string',
      description: 'Optional saved preset identifier (`prs_...`). Applies convert defaults or instantiates a saved tasks template.',
    },
    sourceFormat: {
      type: 'string',
      description: 'Source format extension override.',
    },
    input: {
      type: 'object',
      additionalProperties: true,
      description: 'Optional input specification (`sourceUrl`, `storageKey`, `uploadId`, `filename`, `sourceFormat`, `inputBufferBase64`, `fileSize`) when using a tasks preset.',
    },
    export: {
      type: 'object',
      additionalProperties: true,
      description: 'Optional destination export specification (`operation`/`type`, `credentialRef`/`credentialId`, `prefix`/`directory`, `url`, `method`) when using a tasks preset.',
    },
    sourceUrl: {
      type: 'string',
      format: 'uri',
      description: 'Remote HTTP(S) URL to import and convert. Normalized into an `import.url` -> `convert` graph when `graph` and `tasks` are omitted.',
    },
    storageKey: {
      type: 'string',
      description: 'Key of an object from the multipart upload API or an output owned by the caller.',
    },
    uploadId: {
      type: 'string',
      description: 'Upload identifier from completed direct multipart or TUS resumable upload session.',
    },
    inputBufferBase64: {
      type: 'string',
      description: 'Base64-encoded source payload.',
    },
    fileSize: {
      type: 'number',
      minimum: 0,
      description: 'File size in bytes.',
    },
    options: {
      $ref: 'https://easyconvert.local/schemas/conversion-options.json',
      description: 'Conversion configuration options.',
    },
    tasks: {
      description: 'Either an array of sequential pipeline tasks, or an object of named tasks (a task graph) keyed by the names the caller chooses.',
      oneOf: [
        {
          type: 'array',
          description: 'Array of sequential pipeline tasks for multi-stage conversion execution.',
          items: {
            $ref: 'https://easyconvert.local/schemas/pipeline-task.json',
          },
        },
        NamedTaskMapSchema,
      ],
    },
    graph: {
      $ref: 'https://easyconvert.local/schemas/job-graph.json',
      description: 'Directed acyclic graph (DAG) specifying multi-stage fan-out and fan-in conversion workflow.',
    },
    webhookUrl: {
      type: 'string',
      format: 'uri',
      description: 'Destination URL for job lifecycle webhooks.',
    },
    webhookSecret: {
      type: 'string',
      description: 'Secret used for HMAC-SHA256 signature verification.',
    },
    tag: {
      type: 'string',
      maxLength: 128,
      description: 'Optional caller-defined tag for filtering and correlation (at most 128 characters, no control characters).',
    },
  },
} as const;

export const WebhookSecretRotateRequestSchema = {
  $id: 'https://easyconvert.local/schemas/webhook-secret-rotate-request.json',
  type: 'object',
  additionalProperties: false,
  properties: {
    endpointId: {
      type: 'string',
      maxLength: 255,
      description: 'Webhook endpoint identifier to rotate. Either endpointId or apiKeyId is required.',
    },
    apiKeyId: {
      type: 'string',
      maxLength: 255,
      description: 'API key identifier whose webhook secret to rotate. Either endpointId or apiKeyId is required.',
    },
    graceSeconds: {
      type: 'integer',
      minimum: 60,
      maximum: 604800,
      description:
        'Grace period in seconds (60-604800, default 86400) during which both old and new signatures are valid.',
    },
  },
} as const;

export const WebhookSecretRotateResponseSchema = {
  $id: 'https://easyconvert.local/schemas/webhook-secret-rotate-response.json',
  type: 'object',
  required: ['success', 'secret', 'expiresAt', 'graceSeconds'],
  additionalProperties: false,
  properties: {
    success: {
      type: 'boolean',
      const: true,
      description: 'Indicates the secret rotation completed successfully.',
    },
    secret: {
      type: 'string',
      pattern: '^whsec_[a-f0-9]{64}$',
      description: 'Newly generated primary webhook secret. Store securely; returned only once.',
    },
    expiresAt: {
      type: 'number',
      description: 'Expiration timestamp (epoch ms) of the grace period for dual-signature acceptance.',
    },
    graceSeconds: {
      type: 'integer',
      minimum: 60,
      maximum: 604800,
      description: 'Active grace period in seconds.',
    },
    previousExpiresAt: {
      type: 'number',
      description: 'Expiration timestamp (epoch ms) of the previous secret.',
    },
  },
} as const;

export const PresetSchema = {
  type: 'object',
  required: ['id', 'userId', 'name', 'kind', 'createdAt', 'updatedAt'],
  properties: {
    id: { type: 'string', example: 'prs_0123456789abcdef0123456789abcdef' },
    userId: { type: 'string' },
    name: { type: 'string', maxLength: 100 },
    description: { type: 'string', maxLength: 500 },
    kind: { type: 'string', enum: ['convert', 'tasks'] },
    sourceFormat: { type: 'string' },
    targetFormat: { type: 'string' },
    options: { $ref: '#/components/schemas/ConversionOptions' },
    tasks: {
      type: 'object',
      additionalProperties: { $ref: '#/components/schemas/NamedTask' },
    },
    createdAt: { type: 'number' },
    updatedAt: { type: 'number' },
  },
} as const;

export const PresetCreateRequestSchema = {
  type: 'object',
  required: ['name', 'kind'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 100 },
    description: { type: 'string', maxLength: 500 },
    kind: { type: 'string', enum: ['convert', 'tasks'] },
    sourceFormat: { type: 'string' },
    targetFormat: { type: 'string' },
    options: { $ref: '#/components/schemas/ConversionOptions' },
    tasks: {
      type: 'object',
      additionalProperties: { $ref: '#/components/schemas/NamedTask' },
    },
  },
} as const;

export const PresetUpdateRequestSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 100 },
    description: { type: ['string', 'null'], maxLength: 500 },
    kind: { type: 'string', enum: ['convert', 'tasks'] },
    sourceFormat: { type: ['string', 'null'] },
    targetFormat: { type: ['string', 'null'] },
    options: {
      anyOf: [{ $ref: '#/components/schemas/ConversionOptions' }, { type: 'null' }],
    },
    tasks: {
      type: ['object', 'null'],
      additionalProperties: { $ref: '#/components/schemas/NamedTask' },
    },
  },
} as const;

export const WatchedSourceConfigSchema = {
  type: 'object',
  required: ['credentialId', 'prefix'],
  properties: {
    credentialId: { type: 'string', example: 'cred_0123456789abcdef0123456789abcdef' },
    prefix: { type: 'string', maxLength: 512 },
    includeExtensions: { type: 'array', maxItems: 32, items: { type: 'string' } },
    excludePrefix: { type: 'string', maxLength: 512 },
  },
} as const;

export const WatchedDestinationConfigSchema = {
  type: 'object',
  required: ['credentialId', 'prefix'],
  properties: {
    credentialId: { type: 'string', example: 'cred_0123456789abcdef0123456789abcdef' },
    prefix: { type: 'string', maxLength: 512 },
  },
} as const;

export const WatchedSourceActionSchema = {
  type: 'object',
  description: 'Either `presetId` (reference to a saved convert/tasks preset) or `targetFormat` with optional `options`.',
  properties: {
    presetId: { type: 'string' },
    targetFormat: { type: 'string' },
    options: { $ref: '#/components/schemas/ConversionOptions' },
  },
} as const;

export const WatchedSourceSchema = {
  type: 'object',
  required: [
    'id',
    'userId',
    'name',
    'enabled',
    'seedExisting',
    'source',
    'action',
    'destination',
    'pollIntervalSeconds',
    'hasWebhookSecret',
    'seeded',
    'consecutiveFailures',
    'createdAt',
    'updatedAt',
  ],
  properties: {
    id: { type: 'string', example: 'ws_0123456789abcdef0123456789abcdef' },
    userId: { type: 'string' },
    name: { type: 'string', maxLength: 100 },
    enabled: { type: 'boolean' },
    seedExisting: { type: 'boolean' },
    source: { $ref: '#/components/schemas/WatchedSourceConfig' },
    action: { $ref: '#/components/schemas/WatchedSourceAction' },
    destination: { $ref: '#/components/schemas/WatchedDestinationConfig' },
    pollIntervalSeconds: { type: 'integer', minimum: 60, maximum: 86400 },
    webhookUrl: { type: 'string', format: 'uri' },
    hasWebhookSecret: {
      type: 'boolean',
      description: 'Whether a webhook signing secret is configured; the secret itself is never returned.',
    },
    seeded: { type: 'boolean' },
    lastPolledAt: { type: 'number' },
    lastTriggeredAt: { type: 'number' },
    lastError: { type: 'string' },
    consecutiveFailures: { type: 'integer', minimum: 0 },
    createdAt: { type: 'number' },
    updatedAt: { type: 'number' },
  },
} as const;

export const WatchedSourceCreateRequestSchema = {
  type: 'object',
  required: ['name', 'source', 'action', 'destination'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 100 },
    enabled: { type: 'boolean', default: true },
    seedExisting: { type: 'boolean', default: true },
    source: { $ref: '#/components/schemas/WatchedSourceConfig' },
    action: { $ref: '#/components/schemas/WatchedSourceAction' },
    destination: { $ref: '#/components/schemas/WatchedDestinationConfig' },
    pollIntervalSeconds: { type: 'integer', minimum: 60, maximum: 86400, default: 300 },
    webhookUrl: { type: 'string', format: 'uri' },
    webhookSecret: {
      type: 'string',
      maxLength: 512,
      description: 'HMAC-SHA256 signing secret. Required when webhookUrl is set and never returned in responses.',
    },
  },
} as const;

export const WatchedSourceUpdateRequestSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 100 },
    enabled: { type: 'boolean' },
    seedExisting: { type: 'boolean' },
    source: { $ref: '#/components/schemas/WatchedSourceConfig' },
    action: { $ref: '#/components/schemas/WatchedSourceAction' },
    destination: { $ref: '#/components/schemas/WatchedDestinationConfig' },
    pollIntervalSeconds: { type: 'integer', minimum: 60, maximum: 86400 },
    webhookUrl: { type: ['string', 'null'], format: 'uri' },
    webhookSecret: {
      type: ['string', 'null'],
      maxLength: 512,
      description: 'Replacement HMAC-SHA256 signing secret. Send webhookUrl: null to remove both webhook URL and secret.',
    },
  },
} as const;

export const WatchedSourcePollResultSchema = {
  type: 'object',
  required: ['success', 'polled', 'seeded', 'discovered', 'triggeredJobIds', 'skipped'],
  properties: {
    success: { type: 'boolean', const: true },
    polled: { type: 'boolean', const: true },
    seeded: { type: 'boolean' },
    discovered: { type: 'integer', minimum: 0 },
    triggeredJobIds: { type: 'array', items: { type: 'string' } },
    skipped: { type: 'integer', minimum: 0 },
    lastError: { type: 'string' },
  },
} as const;
