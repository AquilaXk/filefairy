import {
  createJsonResponse,
  createPathParameter,
  createProblemResponse,
  requireScope,
} from '../shared';

/** Sandbox API test file hash allowlist management endpoints. */
export const sandboxPaths = {
  '/api/v1/sandbox/hashes': {
    get: {
      summary: 'List Sandbox File Hashes',
      description: 'Lists test file MD5/SHA-256 hashes registered for sandbox (`ff_sandbox_...`) API keys on this account.',
      operationId: 'listSandboxHashesV1',
      security: requireScope('convert:read'),
      responses: {
        '200': createJsonResponse('Registered sandbox test file hashes.', {
          success: { type: 'boolean' },
          hashes: { type: 'array', items: { $ref: '#/components/schemas/SandboxHashEntry' } },
          maxEntries: { type: 'integer', minimum: 1 },
          maxFileBytes: { type: 'integer', minimum: 1 },
        }),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "convert:read" scope.'),
        '503': createProblemResponse('Sandbox hash store temporarily unavailable.'),
      },
    },
    post: {
      summary: 'Register Sandbox File Hash',
      description: 'Registers an MD5 (32-hex) or SHA-256 (64-hex) test file digest for use with sandbox (`ff_sandbox_...`) API keys. Maximum 32 hashes per account and 5 MiB per sandbox file.',
      operationId: 'registerSandboxHashV1',
      security: requireScope('convert:write'),
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/SandboxHashCreateRequest' },
          },
        },
      },
      responses: {
        '201': createJsonResponse('Sandbox test file hash registered.', {
          success: { type: 'boolean' },
          entry: { $ref: '#/components/schemas/SandboxHashEntry' },
        }),
        '400': createProblemResponse('Invalid digest or label format.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "convert:write" scope.'),
        '409': createProblemResponse('Sandbox hash allowlist limit per account reached (32).'),
        '503': createProblemResponse('Sandbox hash store temporarily unavailable.'),
      },
    },
  },
  '/api/v1/sandbox/hashes/{hash}': {
    delete: {
      summary: 'Delete Sandbox File Hash',
      description: 'Removes a registered MD5 or SHA-256 test file digest from the caller account sandbox allowlist.',
      operationId: 'deleteSandboxHashV1',
      security: requireScope('convert:write'),
      parameters: [createPathParameter('hash', '32-hex MD5 or 64-hex SHA-256 digest to remove.')],
      responses: {
        '200': createJsonResponse('Sandbox file hash removed.', {
          success: { type: 'boolean' },
          hash: { type: 'string' },
        }),
        '400': createProblemResponse('Malformed hash digest.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "convert:write" scope.'),
        '404': createProblemResponse('Sandbox hash entry not found.'),
        '503': createProblemResponse('Sandbox hash store temporarily unavailable.'),
      },
    },
  },
};
