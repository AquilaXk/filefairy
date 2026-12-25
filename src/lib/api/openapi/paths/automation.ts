import {
  createJsonResponse,
  createPathParameter,
  createProblemResponse,
  requireScope,
} from '../shared';

/** Saved conversion presets and customer storage watched sources. */
export const automationPaths = {
  '/api/v1/presets': {
    post: {
      summary: 'Create Preset',
      description: 'Saves a secret-free conversion or named-task pipeline preset for reuse with `/api/v1/convert`, `/api/v1/jobs`, or watched sources. Maximum 100 presets per account and 32 KiB JSON payload.',
      operationId: 'createPresetV1',
      security: requireScope('presets:write'),
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/PresetCreateRequest' },
          },
        },
      },
      responses: {
        '201': createJsonResponse('Preset created.', {
          success: { type: 'boolean' },
          preset: { $ref: '#/components/schemas/Preset' },
        }),
        '400': createProblemResponse('Invalid preset payload, forbidden inline secret, or unsupported format pair.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "presets:write" scope.'),
        '409': createProblemResponse('Preset limit per account reached (100).'),
        '413': createProblemResponse('Request payload exceeds limit.'),
        '503': createProblemResponse('Preset store temporarily unavailable.'),
      },
    },
    get: {
      summary: 'List Presets',
      description: 'Lists saved conversion presets owned by the authenticated account.',
      operationId: 'listPresetsV1',
      security: requireScope('presets:read'),
      responses: {
        '200': createJsonResponse('Saved presets.', {
          success: { type: 'boolean' },
          total: { type: 'integer', minimum: 0 },
          presets: { type: 'array', items: { $ref: '#/components/schemas/Preset' } },
        }),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "presets:read" scope.'),
        '503': createProblemResponse('Preset store temporarily unavailable.'),
      },
    },
  },
  '/api/v1/presets/{id}': {
    get: {
      summary: 'Get Preset',
      description: 'Returns a single saved preset owned by the caller. Foreign presets return 404.',
      operationId: 'getPresetV1',
      security: requireScope('presets:read'),
      parameters: [createPathParameter('id', 'Preset identifier (`prs_...`).')],
      responses: {
        '200': createJsonResponse('Preset details.', {
          success: { type: 'boolean' },
          preset: { $ref: '#/components/schemas/Preset' },
        }),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "presets:read" scope.'),
        '404': createProblemResponse('Preset not found.'),
        '503': createProblemResponse('Preset store temporarily unavailable.'),
      },
    },
    patch: {
      summary: 'Update Preset',
      description: 'Updates a saved preset while enforcing secret-free templates and size bounds.',
      operationId: 'updatePresetV1',
      security: requireScope('presets:write'),
      parameters: [createPathParameter('id', 'Preset identifier (`prs_...`).')],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/PresetUpdateRequest' },
          },
        },
      },
      responses: {
        '200': createJsonResponse('Updated preset.', {
          success: { type: 'boolean' },
          preset: { $ref: '#/components/schemas/Preset' },
        }),
        '400': createProblemResponse('Invalid preset payload or forbidden inline secret.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "presets:write" scope.'),
        '404': createProblemResponse('Preset not found.'),
        '503': createProblemResponse('Preset store temporarily unavailable.'),
      },
    },
    delete: {
      summary: 'Delete Preset',
      description: 'Deletes a saved preset owned by the caller.',
      operationId: 'deletePresetV1',
      security: requireScope('presets:write'),
      parameters: [createPathParameter('id', 'Preset identifier (`prs_...`).')],
      responses: {
        '204': { description: 'Preset deleted.' },
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "presets:write" scope.'),
        '404': createProblemResponse('Preset not found.'),
        '503': createProblemResponse('Preset store temporarily unavailable.'),
      },
    },
  },
  '/api/v1/watched-sources': {
    post: {
      summary: 'Create Watched Source',
      description: 'Registers a watched customer storage prefix/directory referencing existing vault credentials (`source.credentialId`, `destination.credentialId`) and enforces loop prevention and outbound webhook validation.',
      operationId: 'createWatchedSourceV1',
      security: requireScope('watched_sources:write'),
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/WatchedSourceCreateRequest' },
          },
        },
      },
      responses: {
        '201': createJsonResponse('Watched source created.', {
          success: { type: 'boolean' },
          watchedSource: { $ref: '#/components/schemas/WatchedSource' },
        }),
        '400': createProblemResponse('Invalid watched source configuration, missing credential, infinite-loop overlap, or blocked webhookUrl.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "watched_sources:write" scope.'),
        '409': createProblemResponse('Watched source limit per account reached (20).'),
        '413': createProblemResponse('Request payload exceeds limit.'),
        '503': createProblemResponse('Store temporarily unavailable.'),
      },
    },
    get: {
      summary: 'List Watched Sources',
      description: 'Lists watched storage sources configured by the authenticated account.',
      operationId: 'listWatchedSourcesV1',
      security: requireScope('watched_sources:read'),
      responses: {
        '200': createJsonResponse('Configured watched sources.', {
          success: { type: 'boolean' },
          total: { type: 'integer', minimum: 0 },
          watchedSources: { type: 'array', items: { $ref: '#/components/schemas/WatchedSource' } },
        }),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "watched_sources:read" scope.'),
        '503': createProblemResponse('Store temporarily unavailable.'),
      },
    },
  },
  '/api/v1/watched-sources/{id}': {
    get: {
      summary: 'Get Watched Source',
      description: 'Returns a single watched source owned by the caller.',
      operationId: 'getWatchedSourceV1',
      security: requireScope('watched_sources:read'),
      parameters: [createPathParameter('id', 'Watched source identifier (`ws_...`).')],
      responses: {
        '200': createJsonResponse('Watched source details.', {
          success: { type: 'boolean' },
          watchedSource: { $ref: '#/components/schemas/WatchedSource' },
        }),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "watched_sources:read" scope.'),
        '404': createProblemResponse('Watched source not found.'),
        '503': createProblemResponse('Store temporarily unavailable.'),
      },
    },
    patch: {
      summary: 'Update Watched Source',
      description: 'Updates a watched source configuration; setting `enabled: true` resets consecutive failure counters.',
      operationId: 'updateWatchedSourceV1',
      security: requireScope('watched_sources:write'),
      parameters: [createPathParameter('id', 'Watched source identifier (`ws_...`).')],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/WatchedSourceUpdateRequest' },
          },
        },
      },
      responses: {
        '200': createJsonResponse('Updated watched source.', {
          success: { type: 'boolean' },
          watchedSource: { $ref: '#/components/schemas/WatchedSource' },
        }),
        '400': createProblemResponse('Invalid watched source configuration or infinite-loop overlap.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "watched_sources:write" scope.'),
        '404': createProblemResponse('Watched source not found.'),
        '503': createProblemResponse('Store temporarily unavailable.'),
      },
    },
    delete: {
      summary: 'Delete Watched Source',
      description: 'Deletes a watched source and its seen-object cursor state.',
      operationId: 'deleteWatchedSourceV1',
      security: requireScope('watched_sources:write'),
      parameters: [createPathParameter('id', 'Watched source identifier (`ws_...`).')],
      responses: {
        '204': { description: 'Watched source deleted.' },
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "watched_sources:write" scope.'),
        '404': createProblemResponse('Watched source not found.'),
        '503': createProblemResponse('Store temporarily unavailable.'),
      },
    },
  },
  '/api/v1/watched-sources/{id}/poll': {
    post: {
      summary: 'Poll Watched Source Now',
      description: 'Executes one bounded poll immediately for a watched source and submits conversion jobs up to the per-tick limit and account quota.',
      operationId: 'pollWatchedSourceV1',
      security: requireScope('watched_sources:write'),
      parameters: [createPathParameter('id', 'Watched source identifier (`ws_...`).')],
      responses: {
        '200': {
          description: 'Poll completed.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/WatchedSourcePollResult' },
            },
          },
        },
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('Missing "watched_sources:write" scope.'),
        '404': createProblemResponse('Watched source not found.'),
        '503': createProblemResponse('Store temporarily unavailable.'),
      },
    },
  },
};
