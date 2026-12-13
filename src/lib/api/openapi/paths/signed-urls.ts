import {
  PUBLIC_ACCESS,
  createJsonResponse,
  createPathParameter,
  createProblemResponse,
  requireScope,
} from '../shared';

/** Signed on-demand conversion URL bases and public HMAC execution endpoints. */
export const signedUrlPaths = {
  '/api/v1/signed-urls': {
    get: {
      summary: 'List Signed URL Bases',
      description: 'Lists Signed URL base configurations owned by the authenticated account without exposing signing secrets.',
      operationId: 'listSignedUrlsV1',
      security: requireScope('convert:read'),
      responses: {
        '200': createJsonResponse('Signed URL bases owned by the caller.', {
          success: { type: 'boolean' },
          signedUrls: { type: 'array', items: { $ref: '#/components/schemas/SignedUrlBase' } },
          maxBases: { type: 'integer', minimum: 1 },
        }),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "convert:read" scope.'),
        '503': createProblemResponse('Signed URL store temporarily unavailable.'),
      },
    },
    post: {
      summary: 'Create Signed URL Base',
      description:
        'Creates a Signed URL base configuration with an HMAC-SHA256 signing secret returned once at creation. Maximum 20 bases per account.',
      operationId: 'createSignedUrlV1',
      security: requireScope('convert:write'),
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/SignedUrlCreateRequest' },
          },
        },
      },
      responses: {
        '201': createJsonResponse('Signed URL base created; `signingSecret` is returned only once.', {
          success: { type: 'boolean' },
          signedUrl: { $ref: '#/components/schemas/SignedUrlBase' },
          signingSecret: { type: 'string' },
          baseUrl: { type: 'string' },
          warning: { type: 'string' },
        }),
        '400': createProblemResponse('Invalid signed URL configuration.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "convert:write" scope.'),
        '409': createProblemResponse('Signed URL base limit per account reached.'),
        '503': createProblemResponse('Signed URL store temporarily unavailable.'),
      },
    },
  },
  '/api/v1/signed-urls/{id}': {
    get: {
      summary: 'Get Signed URL Base',
      description: 'Returns metadata for a single Signed URL base owned by the caller. Foreign or missing bases return 404.',
      operationId: 'getSignedUrlV1',
      security: requireScope('convert:read'),
      parameters: [createPathParameter('id', 'Signed URL base identifier (`su_...`).')],
      responses: {
        '200': createJsonResponse('Signed URL base metadata.', {
          success: { type: 'boolean' },
          signedUrl: { $ref: '#/components/schemas/SignedUrlBase' },
        }),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "convert:read" scope.'),
        '404': createProblemResponse('Signed URL base not found.'),
        '503': createProblemResponse('Signed URL store temporarily unavailable.'),
      },
    },
    delete: {
      summary: 'Delete Signed URL Base',
      description: 'Deletes a Signed URL base owned by the caller and invalidates its signing secret.',
      operationId: 'deleteSignedUrlV1',
      security: requireScope('convert:write'),
      parameters: [createPathParameter('id', 'Signed URL base identifier (`su_...`).')],
      responses: {
        '200': createJsonResponse('Signed URL base deleted.', {
          success: { type: 'boolean' },
          id: { type: 'string' },
        }),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "convert:write" scope.'),
        '404': createProblemResponse('Signed URL base not found.'),
        '503': createProblemResponse('Signed URL store temporarily unavailable.'),
      },
    },
  },
  '/api/v1/signed-urls/{id}/run': {
    get: {
      summary: 'Execute Signed URL Conversion',
      description:
        'Executes a public HMAC-SHA256 signed on-demand conversion job and streams the converted result. Supports optional `cache_key` caching (`X-FileFairy-Cache: HIT|MISS`) and optional Unix epoch `exp` expiry.',
      operationId: 'runSignedUrlV1',
      security: PUBLIC_ACCESS,
      parameters: [
        createPathParameter('id', 'Signed URL base identifier (`su_...`).'),
        {
          name: 'job',
          in: 'query',
          required: true,
          schema: { type: 'string' },
          description: 'Base64url-encoded JSON job payload (max 16 KiB decoded).',
        },
        {
          name: 's',
          in: 'query',
          required: true,
          schema: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          description: '64-character lowercase hex HMAC-SHA256 signature.',
        },
        {
          name: 'cache_key',
          in: 'query',
          required: false,
          schema: { type: 'string', minLength: 1, maxLength: 128 },
          description: 'Optional tenant-scoped cache key (`[A-Za-z0-9._:-]+`). Cache hits return immediately and charge 0 quota units.',
        },
        {
          name: 'exp',
          in: 'query',
          required: false,
          schema: { type: 'string' },
          description: 'Optional Unix epoch expiry timestamp in seconds.',
        },
        {
          name: 'inline',
          in: 'query',
          required: false,
          schema: { type: 'string' },
          description: 'Set to `1` or `true` for inline `Content-Disposition` when the output MIME type is safe.',
        },
      ],
      responses: {
        '200': {
          description: 'Converted output bytes.',
          headers: {
            'X-FileFairy-Cache': {
              description: 'Indicates cache status (`HIT` or `MISS`).',
              schema: { type: 'string' },
            },
          },
          content: {
            'application/octet-stream': {
              schema: { type: 'string', format: 'binary' },
            },
          },
        },
        '400': createProblemResponse('Malformed signed URL parameters.'),
        '403': createProblemResponse('Invalid or expired HMAC signature, or blocked import URL.'),
        '404': createProblemResponse('Signed URL base not found.'),
        '422': createProblemResponse('Signed job failed graph validation or contains disallowed operations.'),
        '429': createProblemResponse('Owner quota or burst rate limit exceeded.'),
        '503': createProblemResponse('Signed URL execution service unavailable.'),
      },
    },
  },
};
