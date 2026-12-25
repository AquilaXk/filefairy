import {
  createPathParameter,
  createProblemResponse,
  createTooManyRequestsResponse,
  requireScope,
} from '../shared';

export const jobNodePaths = {
  '/api/v1/jobs/{id}/nodes/{nodeId}/cancel': {
    post: {
      summary: 'Cancel One Node of a Running Job Graph',
      description:
        'Cancels a single `pending`, `waiting`, or `active` node inside a running job graph. Marks only its incomplete data `input` descendants as `skipped`, unblocks `dependsOn`-only ordering dependents, and keeps sibling branches running. If no open nodes remain, finishes the graph as `completed` (when at least one node succeeded) or `cancelled` (when none did). Requires "convert:write" scope.',
      operationId: 'cancelJobNodeV1',
      security: requireScope('convert:write'),
      parameters: [
        createPathParameter('id', 'Identifier of the running graph job.'),
        createPathParameter('nodeId', 'Identifier of the node to cancel.'),
      ],
      responses: {
        '200': {
          description: 'Node cancelled and data descendants skipped.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['success', 'jobId', 'nodeId', 'status', 'graphStatus', 'graphFinished', 'skippedNodes', 'readyNodes', 'message'],
                properties: {
                  success: { type: 'boolean', const: true },
                  jobId: { type: 'string', example: 'job_1720000000000_abc123' },
                  nodeId: { type: 'string', example: 'convert_webp' },
                  status: { type: 'string', const: 'cancelled' },
                  graphStatus: { type: 'string', enum: ['running', 'completed', 'cancelled'] },
                  graphFinished: { type: 'boolean' },
                  skippedNodes: { type: 'array', items: { type: 'string' } },
                  readyNodes: { type: 'array', items: { type: 'string' } },
                  message: { type: 'string' },
                },
              },
            },
          },
        },
        '400': createProblemResponse('Missing or invalid job or node identifier.'),
        '401': createProblemResponse('Missing, expired, or invalid API key.'),
        '403': createProblemResponse('Access denied due to IP address or missing "convert:write" scope.'),
        '404': createProblemResponse('Job or node not found (foreign jobs answer 404 as well).'),
        '409': createProblemResponse('The graph is no longer running or the node is not in a cancellable state (`pending`, `waiting`, or `active`).'),
        '429': createTooManyRequestsResponse(''),
        '503': createProblemResponse('The queue or graph scheduler is unavailable; `Retry-After` says how long to wait.'),
      },
    },
  },
  '/api/v1/jobs/{id}/nodes/{nodeId}/retry': {
    post: {
      summary: 'Retry One Failed or Cancelled Node of a Running Job Graph',
      description:
        'Retries a single `failed` or `cancelled` node inside a running job graph (for example under `failurePolicy: "continue"` or `ignore_error: true`). Verifies that required upstream output keys still exist in object storage (returning 410 Gone if expired), resets the node to `waiting`, restores eligible `skipped` descendants to `pending` with recomputed in-degrees, and re-enqueues the node under the graph\'s live reservation. If the graph has already reached a terminal state, returns 409 Conflict with `code: "graph_terminal"` and `retryUrl: "/api/v1/jobs/{id}/retry"`. Requires "convert:write" scope.',
      operationId: 'retryJobNodeV1',
      security: requireScope('convert:write'),
      parameters: [
        createPathParameter('id', 'Identifier of the running graph job.'),
        createPathParameter('nodeId', 'Identifier of the failed or cancelled node to retry.'),
      ],
      responses: {
        '202': {
          description: 'Node queued for retry and skipped descendants restored.',
          headers: {
            Location: {
              description: 'Path of the parent job status.',
              schema: { type: 'string', example: '/api/v1/jobs/job_1720000000000_abc123' },
            },
          },
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['success', 'jobId', 'nodeId', 'status', 'graphStatus', 'restoredNodes', 'statusUrl'],
                properties: {
                  success: { type: 'boolean', const: true },
                  jobId: { type: 'string', example: 'job_1720000000000_abc123' },
                  nodeId: { type: 'string', example: 'convert_webp' },
                  status: { type: 'string', const: 'waiting' },
                  graphStatus: { type: 'string', const: 'running' },
                  restoredNodes: { type: 'array', items: { type: 'string' } },
                  statusUrl: { type: 'string', example: '/api/v1/jobs/job_1720000000000_abc123' },
                },
              },
            },
          },
        },
        '400': createProblemResponse('Missing or invalid job or node identifier.'),
        '401': createProblemResponse('Missing, expired, or invalid API key.'),
        '403': createProblemResponse('Access denied due to IP address or missing "convert:write" scope.'),
        '404': createProblemResponse('Job or node not found (foreign jobs answer 404 as well).'),
        '409': createProblemResponse('The graph is already terminal (`code: "graph_terminal"`, with `retryUrl`), the node is not `failed` or `cancelled`, upstream inputs are incomplete, or the sandbox mode does not match.'),
        '410': createProblemResponse('One or more upstream outputs required by the node have expired or been removed.'),
        '429': createTooManyRequestsResponse(''),
        '503': createProblemResponse('The queue, storage admission gate, or graph scheduler is unavailable; `Retry-After` says how long to wait.'),
      },
    },
  },
} as const;
