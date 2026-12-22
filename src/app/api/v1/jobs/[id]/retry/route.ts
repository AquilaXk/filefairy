import { NextRequest, NextResponse } from 'next/server';
import { validateApiAccess, authErrorHeaders, reserveConversionUnit, withReservedUnit } from '@/lib/api-keys/guard';
import { withSandboxHeader } from '@/lib/api-keys/sandbox-hashes';
import { baseCredits } from '@/lib/billing/credits';
import { conversionRefusalResponse } from '@/lib/api/conversion-refusal-response';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { withQueueErrors } from '@/lib/api/queue-error-response';
import { jobNotFoundResponse } from '@/lib/api/job-status-view';
import { queueReservedJob, type ReservedSubmission } from '@/lib/api/v1/jobs-service';
import { acquireEnqueueLease, concurrencyLimitResponse } from '@/lib/queue/concurrency-limit';
import { conversionQueue } from '@/lib/queue/conversion-queue';
import { graphScheduler } from '@/lib/queue/graph';
import { graphInputKeys } from '@/lib/queue/graph/input-cleanup';
import { graphNodeJobId } from '@/lib/queue/graph/node-jobs';
import { openStorageNodeCredentials, openUrlNodeSecrets } from '@/lib/queue/graph/sealed-nodes';
import type { GraphExecutionState } from '@/lib/queue/graph/scheduler-types';
import type { GraphNode } from '@/lib/queue/graph/types';
import { openPasswordOption } from '@/lib/queue/option-secrets';
import { graphReservationUnits, STORAGE_EXPORT_OPERATIONS, STORAGE_IMPORT_OPERATIONS } from '@/lib/jobs/graph-operations';
import { getFormatByExtension } from '@/lib/registry';
import { openWebhookSecret } from '@/lib/security/sealed-webhook-secret';
import { StorageNotFoundError, storageProvider as s3Storage } from '@/lib/storage';
import { isInlineInputKey } from '@/lib/storage/key-namespace';
import type { ConversionOptions, FormatDefinition } from '@/lib/types';

export const dynamic = 'force-dynamic';

const JOBS_PATH = '/api/v1/jobs';
const HTTP_CONFLICT = 409;
const HTTP_GONE = 410;

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(req: NextRequest, context: RouteContext) {
  return withQueueErrors(req.nextUrl?.pathname || JOBS_PATH, () => retryJobRequest(req, context));
}

async function retryJobRequest(req: NextRequest, context: RouteContext) {
  const resolvedParams = await Promise.resolve(context.params);
  const jobId = resolvedParams.id;
  const instanceUri = req.nextUrl?.pathname || `/api/v1/jobs/${jobId || ''}/retry`;

  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:write', allowSandbox: true });
  if (!auth.authorized || !auth.user) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(
        auth.status ?? 401,
        auth.error ?? 'Unauthorized',
        instanceUri,
        undefined,
        auth.problemType,
        authErrorHeaders(auth)
      ),
      auth.rateLimit
    );
  }

  const response = await retryAuthorizedJob(jobId, { ...auth, user: auth.user }, instanceUri);
  return withRateLimitHeaders(withSandboxHeader(response, auth.sandbox), auth.rateLimit);
}

function conflictResponse(instanceUri: string, detail: string, extensions?: Record<string, unknown>): NextResponse {
  return createProblemDetailsResponse(HTTP_CONFLICT, detail, instanceUri, 'Conflict', undefined, undefined, undefined, extensions);
}

function goneResponse(instanceUri: string, detail: string): NextResponse {
  return createProblemDetailsResponse(HTTP_GONE, detail, instanceUri, 'Gone', undefined, undefined, undefined, { code: 'input_unavailable' });
}

async function retryAuthorizedJob(
  jobId: string,
  auth: Awaited<ReturnType<typeof validateApiAccess>> & { user: NonNullable<Awaited<ReturnType<typeof validateApiAccess>>['user']> },
  instanceUri: string
): Promise<NextResponse> {
  if (!jobId) {
    return createProblemDetailsResponse(400, 'Missing job ID in request path.', instanceUri, 'Bad Request');
  }

  const job = await conversionQueue.getJob(jobId);
  if (!job) {
    const graphState = await graphScheduler.getGraphState(jobId);
    if (!graphState || graphState.ownerUserId !== auth.user.id) return jobNotFoundResponse(jobId, instanceUri);
    if (graphState.status !== 'failed') {
      return conflictResponse(instanceUri, `Job "${jobId}" is in state "${graphState.status}", not "failed".`, { state: graphState.status });
    }
    return retryFailedGraph(graphState, jobId, auth, instanceUri);
  }

  // Foreign jobs answer 404 so job ids cannot be probed.
  if (!job.data?.userId || job.data.userId !== auth.user.id) return jobNotFoundResponse(jobId, instanceUri);

  const nodeGraphId = job.data.graphId;
  const nodeId = job.data.graphNodeId;
  if (nodeId) {
    return conflictResponse(
      instanceUri,
      `Job "${jobId}" is node "${nodeId}" of graph "${nodeGraphId ?? ''}"; retry the graph as a whole.`,
      { graphId: nodeGraphId }
    );
  }

  const state = typeof job.getState === 'function' ? await job.getState() : job.state;
  if (state !== 'failed') {
    return conflictResponse(instanceUri, `Job "${jobId}" is in state "${state}", not "failed".`, { state });
  }

  const storageKey = job.data.storageKey;
  if (!storageKey || isInlineInputKey(storageKey)) {
    return goneResponse(instanceUri, `The input of job "${jobId}" is no longer stored; upload the input again.`);
  }
  const stored = await Promise.resolve(s3Storage.stat(storageKey)).catch(() => null);
  if (!stored) {
    return goneResponse(instanceUri, `The input of job "${jobId}" has expired; upload the input again.`);
  }

  const sourceDef = getFormatByExtension(job.data.sourceFormat);
  const targetDef = getFormatByExtension(job.data.targetFormat);
  if (!sourceDef || !targetDef) {
    return conflictResponse(instanceUri, `Job "${jobId}" names a format this deployment no longer offers.`);
  }

  let options: ConversionOptions;
  try {
    options = openPasswordOption(job.data.options ?? {}, jobId);
  } catch {
    return conflictResponse(instanceUri, `The stored options of job "${jobId}" can no longer be opened.`, { code: 'retry_unavailable' });
  }

  const hadWebhookSecret = Boolean(job.data.webhookSecret);
  let webhookSecret: string | undefined;
  if (hadWebhookSecret) {
    try {
      webhookSecret = openWebhookSecret(job.data.webhookSecret, jobId) as string | undefined;
    } catch {
      webhookSecret = undefined;
    }
  }
  const webhookUrl = hadWebhookSecret && webhookSecret === undefined ? undefined : job.data.webhookUrl;

  const submission: ReservedSubmission = {
    user: auth.user,
    sandbox: Boolean(auth.sandbox),
    sourceDef,
    targetDef,
    originalFilename: job.data.originalFilename,
    fileSize: job.data.fileSize,
    options,
    namedTasks: false,
    input: { storageKey, uploadedBuffer: null, fileMeta: null, inputBufferBase64: undefined },
    statStorageKey: (key) => s3Storage.stat(key),
    webhookUrl,
    webhookSecret,
    webhookKeyId: job.data.webhookKeyId,
    tag: job.data.tag,
    requestId: job.data.requestId,
    apiKeyId: auth.apiKey?.id ?? job.data.apiKeyId,
  };
  return reserveAndQueueRetry(auth, jobId, baseCredits(sourceDef.id, targetDef.id), submission, instanceUri);
}

type AuthorizedRetry = Awaited<ReturnType<typeof validateApiAccess>> & { user: NonNullable<Awaited<ReturnType<typeof validateApiAccess>>['user']> };

async function reserveAndQueueRetry(
  auth: AuthorizedRetry,
  retriedFrom: string,
  credits: number,
  submission: ReservedSubmission,
  instanceUri: string
): Promise<NextResponse> {
  const lease = await acquireEnqueueLease(auth.user.id, auth.user.tier);
  if (!lease.granted) return concurrencyLimitResponse(lease.limit, instanceUri);
  try {
    const unit = await reserveConversionUnit(auth.user, credits, {
      sandbox: Boolean(auth.sandbox),
      rateLimit: auth.rateLimit,
    });
    if (!unit.reserved) return conversionRefusalResponse(unit.refusal, instanceUri);

    return await withReservedUnit(unit.reservationId, async (reserved) => {
      try {
        const queued = await queueReservedJob(submission, reserved);
        const payload = (await queued.json().catch(() => null)) as Record<string, unknown> | null;
        if (!queued.ok || payload === null) return queued as NextResponse;
        const statusUrl = typeof payload.statusUrl === 'string' ? payload.statusUrl : `/api/v1/jobs/${String(payload.jobId ?? '')}`;
        const response = NextResponse.json({ ...payload, retriedFrom }, { status: queued.status });
        response.headers.set('Location', statusUrl);
        return response;
      } catch (error: unknown) {
        if (error instanceof StorageNotFoundError) {
          return goneResponse(instanceUri, `The input of job "${retriedFrom}" has expired; upload the input again.`);
        }
        throw error;
      }
    });
  } finally {
    lease.release();
  }
}

const URL_SECRET_OPERATIONS: ReadonlySet<string> = new Set(['import.url', 'export.url', 'capture.website']);

function unsealGraphNode(node: GraphNode, nodeJobId: string): GraphNode {
  const plain = { ...node } as GraphNode & Record<string, unknown>;
  const op = typeof plain.op === 'string' ? plain.op : '';
  try {
    if (STORAGE_IMPORT_OPERATIONS.has(op) || STORAGE_EXPORT_OPERATIONS.has(op)) {
      if (plain.sealed !== undefined) {
        const credentials = openStorageNodeCredentials(node, nodeJobId);
        delete plain.sealed;
        if (credentials !== undefined) plain.credentials = credentials;
      }
    } else if (URL_SECRET_OPERATIONS.has(op) && plain.sealed !== undefined) {
      const secrets = openUrlNodeSecrets(node, nodeJobId);
      delete plain.sealed;
      plain.url = secrets.url;
      if (secrets.headers !== undefined) plain.headers = secrets.headers;
    }
    if (plain.options && typeof plain.options === 'object') {
      plain.options = openPasswordOption(plain.options, nodeJobId);
    }
  } catch {
    throw new GraphRetryOptionsError();
  }
  return plain;
}

class GraphRetryOptionsError extends Error {}

function rebuiltGraph(graphId: string, graph: GraphExecutionState['graph']): GraphExecutionState['graph'] {
  const nodes = Object.fromEntries(
    Object.entries(graph.nodes).map(([nodeId, node]) => [nodeId, unsealGraphNode(node, graphNodeJobId(graphId, nodeId))])
  );
  return { ...graph, nodes };
}

function fallbackFormat(id: string | undefined): FormatDefinition {
  const clean = (id ?? '').trim().toLowerCase();
  return (
    getFormatByExtension(clean) ?? {
      id: clean || 'bin',
      name: clean || 'Binary',
      extension: clean || 'bin',
      mimeType: 'application/octet-stream',
      category: 'data',
      description: '',
      targetFormats: [],
    }
  );
}

async function retryFailedGraph(
  state: GraphExecutionState,
  graphId: string,
  auth: AuthorizedRetry,
  instanceUri: string
): Promise<NextResponse> {
  let graph: GraphExecutionState['graph'];
  try {
    graph = rebuiltGraph(graphId, state.graph);
  } catch (error: unknown) {
    if (error instanceof GraphRetryOptionsError) {
      return conflictResponse(instanceUri, `The stored options of job "${graphId}" can no longer be opened.`, { code: 'retry_unavailable' });
    }
    throw error;
  }

  const inputKeys = [...new Set([...(state.sourceStorageKey ? [state.sourceStorageKey] : []), ...graphInputKeys(graph.nodes)])].filter(
    (key) => !isInlineInputKey(key)
  );
  const present = await Promise.all(inputKeys.map((key) => Promise.resolve(s3Storage.stat(key)).then((info) => Boolean(info)).catch(() => false)));
  if (present.some((ok) => !ok)) {
    return goneResponse(instanceUri, `The input of job "${graphId}" has expired; upload the input again.`);
  }

  const sourceDef = fallbackFormat(state.sourceFormat);
  const targetDef = fallbackFormat(state.targetFormat);
  const submission: ReservedSubmission = {
    user: auth.user,
    sandbox: Boolean(state.sandbox || auth.sandbox),
    sourceDef,
    targetDef,
    originalFilename: state.originalFilename ?? 'graph',
    fileSize: 0,
    options: {},
    graph: graph as unknown as ReservedSubmission['graph'],
    tasks: state.tasks as ReservedSubmission['tasks'],
    namedTasks: Boolean(state.namedTasks),
    input: { storageKey: state.sourceStorageKey, uploadedBuffer: null, fileMeta: null, inputBufferBase64: undefined },
    statStorageKey: (key) => s3Storage.stat(key),
    webhookUrl: state.webhookUrl,
    webhookSecret: state.webhookSecret,
    webhookKeyId: state.webhookKeyId,
    tag: state.tag,
    requestId: state.requestId,
    apiKeyId: auth.apiKey?.id ?? state.apiKeyId,
  };
  const credits = Math.max(
    1,
    graphReservationUnits(graph.nodes as unknown as Readonly<Record<string, { op?: string; input?: string | string[]; targetFormat?: string }>>)
  );
  return reserveAndQueueRetry(auth, graphId, credits, submission, instanceUri);
}
