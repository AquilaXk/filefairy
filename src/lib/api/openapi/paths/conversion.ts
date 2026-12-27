import { JobCreateRequestSchema } from '@/lib/api/contracts';
import {
  CONVERT_FORM_PROPERTIES,
  CONVERT_WEBHOOK_FORM_PROPERTIES,
  CONVERT_OPTIONS_DESCRIPTION,
  IDEMPOTENCY_KEY_PARAMETER,
  IDEMPOTENT_REPLAYED_RESPONSE_HEADERS,
  PREFER_RESPOND_ASYNC_PARAMETER,
  RAW_RESULT_PARAMETER,
  createPathParameter,
  PDFA_ENGINE_NOTE,
  PDFA_PROBLEM_DESCRIPTION,
  createCodedPdfaProblemResponse,
  createCodedProblemResponse,
  createTooManyRequestsResponse,
  V1_CONVERT_CODES,
  createPdfaProblemResponse,
  INPUT_PIXEL_LIMIT_DESCRIPTION,
  createProblemResponse,
  multipartBody,
  requireScope,
  FRAME_RESPONSE_HEADERS,
  ENGINE_RESPONSE_HEADERS,
  CONVERSION_TIME_RESPONSE_HEADERS,
  CONVERSION_WARNINGS_RESPONSE_HEADERS,
  DROPPED_STREAMS_RESPONSE_HEADERS,
  CLIENT_CLOSED_DESCRIPTION,
  CONCURRENCY_LIMIT_NOTE,
  JOB_TIMEOUT_DESCRIPTION,
  DECODE_LIMIT_DESCRIPTION,
  LENGTH_REQUIRED_DESCRIPTION,
  PLAN_FILE_LIMIT_DESCRIPTION,
  SINGLE_REQUEST_LIMIT_DESCRIPTION,
  PUBLIC_ACCESS,
} from '../shared';
import { SYNC_CONVERSION_MAX_BYTES } from '@/lib/api/file-size-limit';
import { formatBytes } from '@/lib/format-bytes';
import { ENGINE_UNAVAILABLE_PROBLEM_TYPE } from '@/lib/api/problem-details';
import { ENGINE_IDS } from '@/lib/conversions/engine-ids';
import { CATEGORY_ORDER } from '@/lib/registry';
import { PROBLEM_TYPE_BASE } from '@/lib/refusal-codes';

const ENGINE_UNAVAILABLE_DESCRIPTION = `The pair needs a native engine that is not installed on this deployment (problem type \`${ENGINE_UNAVAILABLE_PROBLEM_TYPE}\`; quota reservation rolled back).${PDFA_ENGINE_NOTE}`;
/** A file sent in the request: one request carries at most 64 MiB, so the plan limit is reached only by a stored file. */
const REQUEST_PAYLOAD_LIMIT_DESCRIPTION = `${SINGLE_REQUEST_LIMIT_DESCRIPTION} ${DECODE_LIMIT_DESCRIPTION} The quota reservation is rolled back.`;
const STORED_PAYLOAD_LIMIT_DESCRIPTION = `${PLAN_FILE_LIMIT_DESCRIPTION} Or: ${REQUEST_PAYLOAD_LIMIT_DESCRIPTION}`;

/** Conversion, archive inspection, job, and format catalog operations. */
export const conversionPaths = {
  '/api/v1/archives/inspect': {
    post: {
      summary: 'Inspect Archive Metadata',
      description:
        'Inspects archive structure, entry metadata, and encryption status without extracting uncompressed contents. Supports ZIP, 7z, TAR, RAR, lzip, lzop, and compressed TAR variants.',
      operationId: 'inspectArchiveV1',
      security: requireScope('convert:write'),
      parameters: [
        {
          name: 'X-Archive-Filename',
          in: 'header',
          required: false,
          schema: { type: 'string' },
          description: 'Optional filename hint when sending raw binary `application/octet-stream`.',
        },
        {
          name: 'X-Archive-Password',
          in: 'header',
          required: false,
          schema: { type: 'string' },
          description: 'Optional archive password when sending raw binary `application/octet-stream`.',
        },
      ],
      requestBody: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: {
              type: 'object',
              required: ['file'],
              properties: {
                file: {
                  type: 'string',
                  format: 'binary',
                  description: 'Archive file binary to inspect.',
                },
                password: {
                  type: 'string',
                  description: 'Optional password for encrypted headers or entries.',
                },
              },
            },
          },
          'application/json': {
            schema: {
              type: 'object',
              required: ['storageKey'],
              properties: {
                storageKey: {
                  type: 'string',
                  description: 'Storage key of previously uploaded archive.',
                },
                filename: {
                  type: 'string',
                  description: 'Optional filename hint.',
                },
                password: {
                  type: 'string',
                  description: 'Optional password for encrypted headers.',
                },
              },
            },
          },
          'application/octet-stream': {
            schema: {
              type: 'string',
              format: 'binary',
              description: 'Raw archive bytes; provide optional `X-Archive-Filename` and `X-Archive-Password` headers.',
            },
          },
        },
      },
      responses: {
        '200': {
          description: 'Archive successfully inspected.',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/ArchiveInspectResponse',
              },
            },
          },
        },
        '400': createProblemResponse('Bad request or missing required parameters.'),
        '401': createProblemResponse('Unauthorized: API key or session required.'),
        '403': createProblemResponse('Forbidden: Insufficient scope or quota exhausted.'),
        '411': createProblemResponse(LENGTH_REQUIRED_DESCRIPTION),
        '413': createProblemResponse(STORED_PAYLOAD_LIMIT_DESCRIPTION),
        '422': createProblemResponse('Unprocessable Entity: Header encrypted, missing volume, or invalid archive.'),
        '429': createProblemResponse('Too Many Requests: synchronous concurrency or rate limit exceeded.'),
        '500': createProblemResponse('Internal server error.'),
        '503': createProblemResponse('Service Unavailable: required archive engine or storage backend unavailable.'),
        '504': createProblemResponse('Gateway Timeout: archive inspection exceeded its execution time limit.'),
      },
    },
  },
  '/api/v1/convert': {
    post: {
      summary: 'Synchronous File Conversion',
      description:
        'Converts an uploaded file synchronously. Protected by 2-phase quota transactions (reserve -> commit/rollback). Requires "convert:write" scope.',
      operationId: 'convertFileV1',
      security: requireScope('convert:write'),
      parameters: [IDEMPOTENCY_KEY_PARAMETER, PREFER_RESPOND_ASYNC_PARAMETER, RAW_RESULT_PARAMETER],
      requestBody: multipartBody({ ...CONVERT_FORM_PROPERTIES, ...CONVERT_WEBHOOK_FORM_PROPERTIES }, ['file']),
      responses: {
        '200': {
          description: 'Successful conversion returning file metadata or raw binary stream.',
          headers: {
            ...CONVERSION_TIME_RESPONSE_HEADERS,
            ...FRAME_RESPONSE_HEADERS,
            ...ENGINE_RESPONSE_HEADERS,
            ...DROPPED_STREAMS_RESPONSE_HEADERS,
            ...CONVERSION_WARNINGS_RESPONSE_HEADERS,
            ...IDEMPOTENT_REPLAYED_RESPONSE_HEADERS,
          },
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/ConversionResponse',
              },
            },
            'application/octet-stream': {
              schema: {
                type: 'string',
                format: 'binary',
              },
            },
            '*/*': {
              schema: {
                type: 'string',
                format: 'binary',
              },
            },
          },
        },
        '202': {
          description: `The file is over ${formatBytes(SYNC_CONVERSION_MAX_BYTES)}, or the request sent \`Prefer: respond-async\`: the conversion is queued as a job. Poll \`statusUrl\` (also in the \`Location\` header) for its result.`,
          headers: {
            Location: { description: 'Path of the job status.', schema: { type: 'string', example: '/api/v1/jobs/job_1720000000000_abc123' } },
            ...IDEMPOTENT_REPLAYED_RESPONSE_HEADERS,
          },
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  success: { type: 'boolean', example: true },
                  status: { type: 'string', example: 'accepted' },
                  jobId: { type: 'string', example: 'job_1720000000000_abc123' },
                  statusUrl: { type: 'string', example: '/api/v1/jobs/job_1720000000000_abc123' },
                  sourceFormat: { type: 'string' },
                  targetFormat: { type: 'string' },
                  originalFilename: { type: 'string' },
                  fileSize: { type: 'integer' },
                  createdAt: { type: 'number' },
                },
              },
            },
          },
        },
        '400': createCodedProblemResponse('Invalid input format, missing parameter, a text field such as `options` sent as a file, an unsupported conversion pair, or a body declared `multipart/form-data` that cannot be parsed.', V1_CONVERT_CODES[400]),
        '401': createProblemResponse('Missing, expired, or invalid API key.'),
        '403': createProblemResponse('Access denied due to IP address, CIDR whitelist, or missing "convert:write" scope.'),
        '409': createProblemResponse('A request with the same idempotency key is currently in-flight. Retry after delay.'),
        '422': createCodedPdfaProblemResponse(
          'The request is understood and refused. Problem type `' + PROBLEM_TYPE_BASE + 'idempotency-key-reused`: an idempotency key was reused with a different request payload or parameters. ' +
            'Problem type `' + PROBLEM_TYPE_BASE + 'unprocessable-entity`, or `.../option-not-supported` for an option that is planned and not yet supported: `options` fail the contract (the fields in `invalidParams`). ' +
            'Or the file is intact but the engine cannot convert it: the document is encrypted, password protected or DRM protected so its text cannot be read, an archive uses a method no engine here decodes, a CAD or font file the readers refuse, an audio file with no samples, or the conversion overran its CPU limit; these name the cause in `code`. ' +
            'An archive whose entry names collide when unpacked is also a 422, titled "Archive Entry Collision", with the `code` "archive_entry_collision". ' +
            'An `options.engine` that the pair does not list (or an engine id nobody knows, or `engineVersion` without an engine) is a 422 with the `code` "engine_not_offered" and the engines the pair lists in `engines`; an `options.engineVersion` other than the installed one is a 422 with the `code` "engine_version_unavailable" and the installed version in `installedVersion`. Both are answered before anything is reserved. ' +
            PDFA_PROBLEM_DESCRIPTION,
          V1_CONVERT_CODES[422]
        ),
        '411': createProblemResponse(LENGTH_REQUIRED_DESCRIPTION),
        '413': createProblemResponse(`${REQUEST_PAYLOAD_LIMIT_DESCRIPTION} Or: ${INPUT_PIXEL_LIMIT_DESCRIPTION}`),
        '415': createProblemResponse('The body is not `multipart/form-data`.'),
        '429': createTooManyRequestsResponse(''),
        '500': createProblemResponse('Internal engine processing failure (quota reservation rolled back).'),
        '499': createProblemResponse(CLIENT_CLOSED_DESCRIPTION),
        '503': createCodedProblemResponse(`The quota store is offline (problem type \`${PROBLEM_TYPE_BASE}service-unavailable\`, no \`code\`, \`Retry-After\` 5). Or, with the \`code\` "engine_unavailable" and \`Retry-After\` 5: ${ENGINE_UNAVAILABLE_DESCRIPTION}`, V1_CONVERT_CODES[503]),
        '504': createProblemResponse(JOB_TIMEOUT_DESCRIPTION),
      },
    },
  },
  '/api/v1/ocr/languages': {
    get: {
      summary: 'List OCR Languages',
      description:
        'Lists every language the OCR engine has published data for, with its short code, script, text direction and whether this server has the data installed (read from the configured language data directories once at start). Request a language with `ocrLanguage` by its `code` or `traineddata`; join up to `maxLanguagesPerRequest` with `+`. Requires "convert:read" scope. The answer may be cached for a few minutes.',
      operationId: 'listOcrLanguagesV1',
      security: requireScope('convert:read'),
      responses: {
        '200': {
          description: 'The OCR languages.',
          headers: {
            'Cache-Control': {
              description: 'Private cache lifetime; the installed set changes only when the server restarts.',
              schema: { type: 'string', example: 'private, max-age=300' },
            },
          },
          content: { 'application/json': { schema: { $ref: '#/components/schemas/OcrLanguagesResponse' } } },
        },
        '401': createProblemResponse('Missing, expired, or invalid API key.'),
        '403': createProblemResponse('Access denied due to IP address, CIDR whitelist, or missing "convert:read" scope.'),
      },
    },
  },
  '/api/v1/jobs': {
    post: {
      summary: 'Submit Asynchronous Conversion Job',
      description:
        'Enqueues a conversion job to the distributed Redis-backed job queue with automatic 2-phase quota reservation and optional HMAC-signed webhook callback (`Retry-After`-aware delayed delivery up to 6 attempts across 30s..24h). Requires "convert:write" scope. ' +
        'A graph can read from and write to the customer\'s own store with `import.s3`, `export.s3`, `import.gcs`, `export.gcs`, `import.azure-blob`, `export.azure-blob`, `import.sftp`, `export.sftp`, `import.webdav` and `export.webdav`. A node names a credential saved for the account (`credentialRef`, which only its owner can use) or carries inline `credentials`, which are sealed when the job is accepted, opened only by the worker that runs the node, and never returned or logged. HTTP/S3/GCS/Azure/WebDAV/SFTP endpoints must resolve to public addresses over TLS/SSH, and connections are pinned to checked addresses. ' +
        'An import takes one object or file, or at most `maxObjects` (up to 100) files of a prefix or directory, each held to the plan\'s file limit and the owner\'s daily link-import budget; an export writes each input under the `prefix` or `directory` the node names, with its content type. A node that fails names the cause in its error: `storage_credential_not_found`, `storage_access_denied`, `storage_endpoint_blocked`, `storage_object_not_found`, `storage_too_many_objects`, `input_over_limit` or `storage_unavailable` (the store did not answer after tries with a growing wait).',
      operationId: 'createJobV1',
      security: requireScope('convert:write'),
      parameters: [IDEMPOTENCY_KEY_PARAMETER],
      requestBody: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: {
              type: 'object',
              properties: {
                file: {
                  type: 'string',
                  format: 'binary',
                  description: 'Source input file binary, up to 32 MiB in the request. A larger file is uploaded through `/api/v1/uploads` and named by `storageKey`.',
                },
                targetFormat: {
                  type: 'string',
                  description: 'Target format extension. With `tasks`, `graph`, or `presetId`, the graph, preset, or final task determines the output format.',
                },
                presetId: {
                  type: 'string',
                  description: 'Optional saved preset identifier (`prs_...`). Applies convert defaults or instantiates a saved tasks template.',
                },
                sourceFormat: { type: 'string', description: 'Source format extension.' },
                export: {
                  type: 'string',
                  description: 'JSON-serialized optional export destination specification when instantiating a tasks preset.',
                },
                storageKey: {
                  type: 'string',
                  description: 'Key of an object from the multipart upload API (`uploads/...`), or an output owned by the caller (`conversions/{userId}/...`, `results/{jobId}/...`). Any other key returns 404.',
                },
                uploadId: {
                  type: 'string',
                  description: 'Identifier of a completed resumable upload session from `/api/v1/uploads`.',
                },
                options: { type: 'string', description: CONVERT_OPTIONS_DESCRIPTION },
                tasks: {
                  type: 'string',
                  description: 'JSON-serialized array of sequential pipeline tasks: [{ name, operation, targetFormat, options }], or a JSON-serialized object of named tasks (a task graph) keyed by task name, as `tasks` of the JSON body.',
                },
                graph: {
                  type: 'string',
                  description: 'JSON-serialized processing graph specification with typed nodes and directed edges.',
                },
                webhookUrl: { type: 'string', format: 'uri', description: 'Destination URL for job events.' },
                webhookSecret: { type: 'string', description: 'Secret used for HMAC-SHA256 signature.' },
                tag: { type: 'string', maxLength: 128, description: 'Optional caller-defined tag for filtering and correlation.' },
              },
            },
          },
          'application/json': {
            schema: {
              ...JobCreateRequestSchema,
              $id: undefined,
            },
          },
        },
      },
      responses: {
        '202': {
          description: 'Job successfully accepted and enqueued.',
          headers: { ...IDEMPOTENT_REPLAYED_RESPONSE_HEADERS },
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  success: { type: 'boolean', example: true },
                  jobId: { type: 'string', example: 'job_1720000000000_abc123' },
                  status: { type: 'string', example: 'waiting' },
                  statusUrl: { type: 'string', example: '/api/v1/jobs/job_1720000000000_abc123' },
                  createdAt: { type: 'number', example: 1720000000000 },
                  reservationId: { type: 'string' },
                  tag: { type: 'string', maxLength: 128 },
                  sourceFormat: { type: 'string', example: 'pdf' },
                  targetFormat: {
                    type: 'string',
                    example: 'jpg',
                    description: 'Format of the job output. For a task pipeline, the output format of the final task.',
                  },
                  originalFilename: { type: 'string' },
                  tasks: {
                    type: 'object',
                    description: 'A job submitted as named tasks: the report of each task by name (all `waiting` or `active` when the job is accepted).',
                    additionalProperties: { $ref: '#/components/schemas/TaskReport' },
                  },
                  nodes: {
                    type: 'object',
                    description: 'Initial per-node state of a job graph keyed by node ID.',
                    additionalProperties: { $ref: '#/components/schemas/GraphNodeReport' },
                  },
                },
              },
            },
          },
        },
        '400': createProblemResponse('Bad request or parameter validation failure.'),
        '401': createProblemResponse('Missing, expired, or invalid API key.'),
        '403': createProblemResponse('Access denied due to IP address or missing "convert:write" scope.'),
        '404': createProblemResponse('Storage object not found, or not usable by the caller as an input.'),
        '409': createProblemResponse('A request with the same idempotency key is currently in-flight. Retry after delay.'),
        '411': createProblemResponse(LENGTH_REQUIRED_DESCRIPTION),
        '422': createProblemResponse(
          'The graph or pipeline tasks failed validation (for example, a merge with fewer than 2 inputs, or a storage node with credentials the caller cannot use, an endpoint that is not a public address, or a key that leaves the bucket), an idempotency key was reused with a different request payload, or the graph has no conversion (problem type `' + PROBLEM_TYPE_BASE + 'graph-without-conversion`): a graph that only imports and exports files is refused before anything is reserved. Named tasks are refused with a problem type of their own when the cause is a task name (`task-name-invalid`: not a lowercase letter then lowercase letters, digits, `-` or `_`, up to 64 characters; `task-name-duplicate`: the same name twice in the object), the count (`task-count-exceeded`: more than 8 tasks on the free plan, 24 on pro, 32 on the largest plan), an `input` that names no task (`task-input-unknown`) or tasks that read each other in a loop (`task-graph-cycle`); `invalidParams` names each task (`tasks.convert-1.input`). Any other fault of the tasks (a field the operation does not take, a missing `output_format`, a conversion the formats do not allow) is the generic `unprocessable-entity`, also with `invalidParams` by task. Nothing is reserved or charged for a refused request. ' +
            'Or an `engine` that the conversion does not list (the `code` "engine_not_offered", with the engines it lists in `engines`) or an `engineVersion` that is not installed (the `code` "engine_version_unavailable", with `installedVersion`), in the job\'s `options` in a pipeline task or in a named task. In a graph, the engine ids and versions are checked here and the pair of each node when the node runs, which fails that node with the same code.'
        ),
        '429': createProblemResponse(
          'The account has fewer credits left than the job needs: the cost of the class of each conversion in it, 1 credit for most, 2 for Office or iWork documents to PDF and 4 for PDF to Office documents (problem type `' + PROBLEM_TYPE_BASE + 'quota-exceeded`, with `dailyLimit`, `period`, `remaining` and `requiredUnits`). A graph reserves one credit for each input declared by a node that makes one output of each input (`convert`, `ocr`, `optimize`, `thumbnail`, `metadata.write`, `media.package`, `watermark` and the `pdf.*` page operations) and one for each `merge`, `metadata`, `capture.website`, `archive.create` or `archive.extract` node, and is charged by class as its `convert` nodes end (a `convert` node that makes outputs costs the credits of its class for each, and one more for each started minute beyond the first); what is charged above the reservation comes from the credits left, and is not charged where none are left. A node whose inputs hold more files than it declares (an unpacked archive) takes the rest of its credits when it starts, and fails with the refusal code `quota_exceeded` when the account has too few left.' +
            CONCURRENCY_LIMIT_NOTE
        ),
        '500': createProblemResponse('Job enqueue failure.'),
      },
    },
    get: {
      summary: 'List Conversion Jobs',
      description:
        'Returns the asynchronous conversion jobs and job graphs of the authenticated user, newest first, at most `limit`. A graph is listed once, under its own id (`GET /api/v1/jobs/{id}` answers for it, with its nodes); the node jobs it queues are not listed. A running graph reports the status `active`, and answers to the `waiting` and `active` filters. Requires "convert:read" scope.',
      operationId: 'listJobsV1',
      security: requireScope('convert:read'),
      parameters: [
        {
          name: 'status',
          in: 'query',
          required: false,
          schema: { type: 'string', example: 'waiting,active,completed' },
          description: 'Filter by comma-separated job states (`waiting`, `active`, `running`, `completed`, `failed`, `delayed`, `cancelled`; `running` aliases `active`). Unknown values return 400.',
        },
        {
          name: 'tag',
          in: 'query',
          required: false,
          schema: { type: 'string', maxLength: 128 },
          description: 'Filter by exact caller-defined job tag.',
        },
        {
          name: 'cursor',
          in: 'query',
          required: false,
          schema: { type: 'string' },
          description: 'Opaque keyset pagination cursor returned as `nextCursor` from a previous page.',
        },
        {
          name: 'limit',
          in: 'query',
          required: false,
          schema: { type: 'integer', default: 50, minimum: 1, maximum: 100 },
        },
      ],
      responses: {
        '200': {
          description: 'List of jobs.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  success: { type: 'boolean', example: true },
                  total: { type: 'integer' },
                  nextCursor: {
                    type: ['string', 'null'],
                    description: 'Opaque pagination cursor for the next page, or null when no further items exist.',
                  },
                  jobs: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/JobSummary' },
                  },
                },
              },
            },
          },
        },
        '400': createProblemResponse('Invalid query parameter such as malformed cursor or tag.'),
        '401': createProblemResponse('Unauthorized.'),
      },
    },
  },
  '/api/v1/jobs/{id}': {
    get: {
      summary: 'Get Job Status and Details',
      description: 'Polls status, real-time progress, logs, and artifacts of a specific conversion job. A job graph reports each node under `nodes` (with `engine` and `engineVersion` once every conversion of that node ran on one engine, and that node\'s own `warnings` when its conversions left something out); the graph-wide `warnings` combines its nodes\' warnings, and a completed graph repeats them in `result.warnings`. A job submitted as named tasks reports each task under its name in `tasks`: its `status`, `engine`, `engineVersion` and `warnings` for a conversion task, for an `export/url` task without a `url` the `result` with the `downloadUrl` of each file it kept, and for a task that did not complete its `error` (a `code` and a `message`; a task that did not run because a task it reads failed is `failed` with the code `dependency_failed` and the failed task in `error.task`). The job `status` is `failed` when a task failed, and `failedTask` names it. Requires "convert:read" scope.',
      operationId: 'getJobStatusV1',
      security: requireScope('convert:read'),
      parameters: [
        createPathParameter('id', 'Conversion job identifier.'),
      ],
      responses: {
        '200': {
          description: 'Job details.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/JobDetails' },
            },
          },
        },
        '401': createProblemResponse('Unauthorized.'),
        '403': createProblemResponse('Access denied.'),
        '404': createProblemResponse('Job not found.'),
      },
    },
    delete: {
      summary: 'Cancel or Delete Conversion Job',
      description:
        'Cancels a waiting, delayed, active, or running conversion job (aborting worker processing and refunding reserved quota), or deletes a completed, failed, or cancelled job record and cleans up its retained artifacts. Requires "convert:write" scope.',
      operationId: 'cancelJobV1',
      security: requireScope('convert:write'),
      parameters: [
        createPathParameter('id', 'Conversion job identifier.'),
      ],
      responses: {
        '200': {
          description: 'Job cancelled or terminal job deleted.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  success: { type: 'boolean', example: true },
                  jobId: { type: 'string' },
                  status: { type: 'string', enum: ['cancelled', 'deleted'], example: 'cancelled' },
                  cancelled: { type: 'boolean' },
                  deleted: { type: 'boolean' },
                  message: { type: 'string' },
                  quotaRollback: { type: 'boolean' },
                },
              },
            },
          },
        },
        '400': createProblemResponse('Missing or invalid job identifier.'),
        '401': createProblemResponse('Unauthorized.'),
        '403': createProblemResponse('Access denied.'),
        '404': createProblemResponse('Job not found.'),
        '409': createProblemResponse('Job cannot be cancelled in its current state, or it is one node of a graph job (`graphId` names the graph, which is managed as a whole).'),
      },
    },
  },
  '/api/v1/jobs/{id}/retry': {
    post: {
      summary: 'Retry a Failed Conversion Job',
      description:
        'Queues a failed conversion job again with the stored input of the failed job, without uploading the input again. The input, format pair, options, webhook and tag are carried over; a new job is created (a fresh quota reservation is taken and refunded if it fails again) and the answer carries its `jobId` and `statusUrl`. A failed job graph is queued again as a new graph with its stored input and definition. The failed job record stays readable. Only a job or graph in the `failed` state can be retried: jobs still waiting or running, completed or cancelled jobs and graph node jobs answer 409, and a job whose stored input has expired answers 410. Requires "convert:write" scope.',
      operationId: 'retryJobV1',
      security: requireScope('convert:write'),
      parameters: [
        createPathParameter('id', 'Identifier of the failed conversion job.'),
      ],
      responses: {
        '202': {
          description: 'The failed job was queued again with its stored input.',
          headers: {
            Location: {
              description: 'Path of the retried job status.',
              schema: { type: 'string', example: '/api/v1/jobs/job_1720000000000_abc123' },
            },
          },
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['success', 'jobId', 'status', 'statusUrl', 'retriedFrom'],
                properties: {
                  success: { type: 'boolean', const: true },
                  jobId: { type: 'string', example: 'job_1720000000000_abc123' },
                  status: { type: 'string', example: 'waiting' },
                  statusUrl: { type: 'string', example: '/api/v1/jobs/job_1720000000000_abc123' },
                  createdAt: { type: 'number' },
                  retriedFrom: { type: 'string', description: 'Id of the failed job this job retries.' },
                  tag: { type: 'string', maxLength: 128 },
                  sourceFormat: { type: 'string' },
                  targetFormat: { type: 'string' },
                  originalFilename: { type: 'string' },
                },
              },
            },
          },
        },
        '400': createProblemResponse('Missing or invalid job identifier.'),
        '401': createProblemResponse('Missing, expired, or invalid API key.'),
        '403': createProblemResponse('Access denied due to IP address or missing "convert:write" scope.'),
        '404': createProblemResponse('Job not found (foreign jobs answer 404 as well).'),
        '409': createProblemResponse('The job is not in the `failed` state, is a graph node job, or its options can no longer be opened.'),
        '410': createProblemResponse('The stored input of the failed job has expired or was deleted, so the job needs the input uploaded again.'),
        '429': createTooManyRequestsResponse(''),
        '500': createProblemResponse('Job enqueue failure.'),
        '503': createProblemResponse('The queue or quota store is unavailable; `Retry-After` says how long to wait.'),
      },
    },
  },
  '/api/v1/jobs/{id}/wait': {
    get: {
      summary: 'Wait for Conversion Job Completion',
      description:
        'Long-polls until the job reaches a terminal state (`completed`, `failed`, or `cancelled`) or the bounded `timeout` elapses (honoring client disconnect / AbortSignal). Returns 200 when terminal or 202 with `timedOut: true` when still in progress after the timeout. Requires "convert:read" scope.',
      operationId: 'waitForJobV1',
      security: requireScope('convert:read'),
      parameters: [
        createPathParameter('id', 'Conversion job identifier.'),
        {
          name: 'timeout',
          in: 'query',
          required: false,
          schema: { type: 'number', default: 30, minimum: 0.05, maximum: 90 },
          description: 'Maximum seconds to wait for job completion (default 30, max 90).',
        },
      ],
      responses: {
        '200': {
          description: 'Job reached a terminal state.',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/JobDetails' },
            },
          },
        },
        '202': {
          description: 'Job is still running after timeout elapsed.',
          content: {
            'application/json': {
              schema: {
                allOf: [
                  { $ref: '#/components/schemas/JobDetails' },
                  {
                    type: 'object',
                    properties: {
                      timedOut: { type: 'boolean', const: true },
                    },
                  },
                ],
              },
            },
          },
        },
        '400': createProblemResponse('Invalid timeout query parameter.'),
        '401': createProblemResponse('Unauthorized.'),
        '403': createProblemResponse('Access denied.'),
        '404': createProblemResponse('Job not found.'),
      },
    },
  },
  '/api/v1/operations': {
    get: {
      summary: 'List Supported DAG Operations',
      description:
        'Returns the 40 DAG graph operations with public named-task names, categories (`import`, `process`, `export`), honest runtime availability (reflecting `CAPTURE_WEBSITE_ENABLED` and live worker engines in `queue-only` web mode), credit billing rules/weights/surcharge eligibility, deployment region, and optional options schemas or engine versions.',
      operationId: 'listOperationsV1',
      security: PUBLIC_ACCESS,
      parameters: [
        { name: 'operation', in: 'query', required: false, schema: { type: 'string', example: 'capture/website' }, description: 'Filter by canonical (`capture.website`) or public (`capture/website`) operation name.' },
        { name: 'input_format', in: 'query', required: false, schema: { type: 'string', example: 'pdf' }, description: 'Filter operations that accept this input format extension.' },
        { name: 'output_format', in: 'query', required: false, schema: { type: 'string', example: 'jpg' }, description: 'Filter operations that produce this output format extension.' },
        { name: 'engine', in: 'query', required: false, schema: { type: 'string', enum: [...ENGINE_IDS] }, description: 'Filter operations and conversion pairs that use this engine.' },
        { name: 'include', in: 'query', required: false, schema: { type: 'string', example: 'options_schema,engine_versions' }, description: 'Comma-separated optional expansions: `options_schema`, `engine_versions`.' },
        { name: 'X-FileFairy-Region', in: 'header', required: false, schema: { type: 'string', example: 'us-east-1' }, description: 'Optional target deployment region. Fails closed with 422 (`region_mismatch`) if this deployment serves a different region.' },
      ],
      responses: {
        '200': {
          description: 'Filtered catalog of supported DAG operations and deployment capabilities.',
          headers: {
            'X-FileFairy-Region': {
              description: 'Deployment region identifier (`DEPLOYMENT_REGION`), sent when configured.',
              schema: { type: 'string' },
            },
          },
          content: { 'application/json': { schema: { $ref: '#/components/schemas/OperationsResponse' } } },
        },
        '400': createProblemResponse('Unknown `operation`, `input_format`, `output_format`, `engine`, or `include` value.'),
        '422': createProblemResponse('Requested `X-FileFairy-Region` header does not match this deployment (`code: "region_mismatch"`, with `availableRegions`).'),
      },
    },
  },
  '/api/formats': {
    get: {
      summary: 'List Supported Formats and Engines',
      description:
        'Returns all supported file formats, categories, and conversion targets, and the engines of this deployment with their installed versions and `default`/`latest` flags. ' +
        '`category` narrows the returned `formats` list and its `count` to one category, and when `source` is omitted, the pairs iterate only that category\'s sources; `categories` keeps every category count. ' +
        'With `source`, `target` or `engine` it also lists, for each pair they select, the engines that convert it: the id to send as `options.engine`, the installed `versions` array (each with `version`, `default`, and `latest`) and default `version` to send as `options.engineVersion`, whether the engine is the default for the pair (the one that runs when a request names none) and whether its program is installed. ' +
        'Only the engines a pair really has are listed; a pair that one program or the in-process converter alone converts lists that one. ' +
        'Every pair and every engine in `pairs` also carries `optionsSchema`, the JSON Schema of the `options` object the pair (or that engine) accepts, with `engine` narrowed to the listed engine ids or fixed to the engine id.',
      operationId: 'getFormats',
      security: PUBLIC_ACCESS,
      parameters: [
        { name: 'category', in: 'query', required: false, schema: { type: 'string', enum: [...CATEGORY_ORDER], example: 'image' }, description: 'Format category id: keeps only formats of this category in `formats` and `count` (and the pairs considered when `source` is unset).' },
        { name: 'source', in: 'query', required: false, schema: { type: 'string', example: 'docx' }, description: 'Source format extension: lists the engines of each target of this format.' },
        { name: 'target', in: 'query', required: false, schema: { type: 'string', example: 'pdf' }, description: 'Target format extension: with `source`, one pair; alone, every source that converts to it.' },
        { name: 'engine', in: 'query', required: false, schema: { type: 'string', enum: [...ENGINE_IDS] }, description: 'Keeps the pairs that list this engine.' },
      ],
      responses: {
        '200': {
          description: 'Dictionary of supported format definitions, the engines of the deployment and, when asked, the engines of each selected pair.',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/FormatsResponse' } } },
        },
        '400': createProblemResponse('A `category` that names no category (the answer lists the known ids in `categories`), or a `source`, `target` or `engine` that names no format or engine (an unknown engine answers with the known ids in `engines`).'),
      },
    },
  },
};
