import { NextRequest, NextResponse } from 'next/server';
import { validateApiAccess, authErrorHeaders, reserveConversionUnit, withReservedUnit } from '@/lib/api-keys/guard';
import { mayUseStorageKeyAsJobInput, STORAGE_OBJECT_NOT_FOUND } from '@/lib/api-keys/owner-access';
import { withSandboxHeader } from '@/lib/api-keys/sandbox-hashes';
import { collectCustomFontStorageKeys } from '@/lib/conversions/custom-fonts';
import { baseCredits } from '@/lib/billing/credits';
import { conversionRefusalResponse } from '@/lib/api/conversion-refusal-response';
import { MAX_WEBHOOK_SECRET_LENGTH } from '@/lib/api/field-limits';
import { readBoundedJsonText } from '@/lib/api/json-body-bounds';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { withQueueErrors } from '@/lib/api/queue-error-response';
import { SMALL_REQUEST_BODY_MAX_BYTES } from '@/lib/api/request-body-limit';
import { admittingNewFiles } from '@/lib/api/storage-full-response';
import { jobNotFoundResponse } from '@/lib/api/job-status-view';
import { verifySandboxJobOrRefusal } from '@/lib/api/v1/jobs-sandbox';
import { queueReservedJob, type ReservedSubmission } from '@/lib/api/v1/jobs-service';
import { resolveTaskDrivenTargetDef } from '@/lib/conversions/route-formats';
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
import { validateWebhookUrl } from '@/lib/security/ssrf';
import { StorageNotFoundError, storageProvider as s3Storage } from '@/lib/storage';
import { isInlineInputKey } from '@/lib/storage/key-namespace';
import type { ConversionOptions, FormatDefinition, JobGraph } from '@/lib/types';

export const dynamic = 'force-dynamic';

const JOBS_PATH = '/api/v1/jobs';
const HTTP_CONFLICT = 409;
const HTTP_GONE = 410;
const WEBHOOK_OMITTED_WARNING =
  'Webhook delivery was omitted on retry because the original webhook secret is no longer stored; provide webhookSecret in the retry request body to re-enable it.';

interface RouteContext {
  params: Promise<{ id: string }>;
}

interface RetryBodyOptions {
  webhookSecret?: string;
}

export const POST = admittingNewFiles(async function POST(req: NextRequest, context: RouteContext) {
  return withQueueErrors(req.nextUrl?.pathname || JOBS_PATH, () => retryJobRequest(req, context));
});

async function parseOptionalRetryBody(
  req: NextRequest,
  instanceUri: string
): Promise<{ options: RetryBodyOptions } | { refusal: NextResponse }> {
  const read = await readBoundedJsonText(req, SMALL_REQUEST_BODY_MAX_BYTES, instanceUri);
  if ('refusal' in read) return read;
  const trimmed = read.text.trim();
  if (!trimmed) return { options: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { refusal: createProblemDetailsResponse(400, 'Invalid JSON body provided in retry request.', instanceUri, 'Bad Request') };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { refusal: createProblemDetailsResponse(400, 'Retry request body must be a JSON object.', instanceUri, 'Bad Request') };
  }
  const rawSecret = (parsed as Record<string, unknown>).webhookSecret;
  if (rawSecret === undefined) return { options: {} };
  if (typeof rawSecret !== 'string' || !rawSecret.trim()) {
    return { refusal: createProblemDetailsResponse(400, 'Field "webhookSecret" must be a non-empty string.', instanceUri, 'Bad Request') };
  }
  const webhookSecret = rawSecret.trim();
  if (webhookSecret.length > MAX_WEBHOOK_SECRET_LENGTH) {
    return {
      refusal: createProblemDetailsResponse(
        400,
        `webhookSecret must be at most ${MAX_WEBHOOK_SECRET_LENGTH} characters long.`,
        instanceUri,
        'Bad Request'
      ),
    };
  }
  return { options: { webhookSecret } };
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

  const bodyParsed = await parseOptionalRetryBody(req, instanceUri);
  if ('refusal' in bodyParsed) {
    return withRateLimitHeaders(withSandboxHeader(bodyParsed.refusal, auth.sandbox), auth.rateLimit);
  }

  const response = await retryAuthorizedJob(jobId, { ...auth, user: auth.user }, bodyParsed.options, instanceUri);
  return withRateLimitHeaders(withSandboxHeader(response, auth.sandbox), auth.rateLimit);
}

function conflictResponse(instanceUri: string, detail: string, extensions?: Record<string, unknown>): NextResponse {
  return createProblemDetailsResponse(HTTP_CONFLICT, detail, instanceUri, 'Conflict', undefined, undefined, undefined, extensions);
}

function goneResponse(instanceUri: string, detail: string): NextResponse {
  return createProblemDetailsResponse(HTTP_GONE, detail, instanceUri, 'Gone', undefined, undefined, undefined, { code: 'input_unavailable' });
}

function sandboxModeMismatchResponse(
  originalSandbox: boolean,
  callerSandbox: boolean,
  jobId: string,
  instanceUri: string
): NextResponse | undefined {
  if (originalSandbox === callerSandbox) return undefined;
  const detail = originalSandbox
    ? `Job "${jobId}" was created in sandbox mode and can only be retried with a sandbox API key.`
    : `Job "${jobId}" was created in live mode and cannot be retried with a sandbox API key.`;
  return conflictResponse(instanceUri, detail, { code: 'sandbox_mode_mismatch' });
}

interface ResolvedRetryWebhook {
  webhookUrl: string | undefined;
  webhookSecret: string | undefined;
  webhookKeyId: string | undefined;
  warning?: string;
}

function resolveRetryWebhook(input: {
  existingUrl: string | undefined;
  existingSecret: string | undefined;
  existingKeyId: string | undefined;
  overrideSecret: string | undefined;
  apiKey: AuthorizedRetry['apiKey'];
}): ResolvedRetryWebhook {
  const { existingUrl, existingSecret, existingKeyId, overrideSecret, apiKey } = input;
  if (!existingUrl) {
    return { webhookUrl: undefined, webhookSecret: undefined, webhookKeyId: undefined };
  }
  if (existingSecret) {
    return { webhookUrl: existingUrl, webhookSecret: existingSecret, webhookKeyId: existingKeyId };
  }
  if (overrideSecret && validateWebhookUrl(existingUrl).valid) {
    return { webhookUrl: existingUrl, webhookSecret: overrideSecret, webhookKeyId: undefined };
  }
  if (existingKeyId && apiKey?.id === existingKeyId && apiKey.webhookUrl === existingUrl && apiKey.webhookSecret) {
    return { webhookUrl: existingUrl, webhookSecret: apiKey.webhookSecret, webhookKeyId: existingKeyId };
  }
  return {
    webhookUrl: undefined,
    webhookSecret: undefined,
    webhookKeyId: undefined,
    warning: WEBHOOK_OMITTED_WARNING,
  };
}

async function authorizeRetryCustomFonts(
  customFontKeys: readonly string[],
  userId: string,
  instanceUri: string
): Promise<NextResponse | undefined> {
  if (customFontKeys.length === 0) return undefined;
  const allowed = await Promise.all(customFontKeys.map((key) => mayUseStorageKeyAsJobInput(key, userId)));
  if (allowed.some((ok) => !ok)) {
    return createProblemDetailsResponse(404, STORAGE_OBJECT_NOT_FOUND, instanceUri, 'Not Found');
  }
  return undefined;
}

function openOptionalJobWebhookSecret(encryptedSecret: unknown, jobId: string): string | undefined {
  if (!encryptedSecret) return undefined;
  try {
    return openWebhookSecret(encryptedSecret as Parameters<typeof openWebhookSecret>[0], jobId) as string | undefined;
  } catch {
    return undefined;
  }
}

async function retryAuthorizedJob(
  jobId: string,
  auth: AuthorizedRetry,
  retryBody: RetryBodyOptions,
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
    return retryFailedGraph(graphState, jobId, auth, retryBody, instanceUri);
  }

  // Foreign jobs answer 404 so job ids cannot be probed.
  if (!job.data?.userId || job.data.userId !== auth.user.id) return jobNotFoundResponse(jobId, instanceUri);

  const modeMismatch = sandboxModeMismatchResponse(Boolean(job.data.sandbox), Boolean(auth.sandbox), jobId, instanceUri);
  if (modeMismatch) return modeMismatch;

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

  let options: ConversionOptions;
  try {
    options = openPasswordOption(job.data.options ?? {}, jobId);
  } catch {
    return conflictResponse(instanceUri, `The stored options of job "${jobId}" can no longer be opened.`, { code: 'retry_unavailable' });
  }

  const sourceDef = getFormatByExtension(job.data.sourceFormat);
  const targetDef =
    getFormatByExtension(job.data.targetFormat) ??
    resolveTaskDrivenTargetDef(job.data.targetFormat, options);
  if (!sourceDef || !targetDef) {
    return conflictResponse(instanceUri, `Job "${jobId}" names a format this deployment no longer offers.`);
  }

  const customFontKeys = collectCustomFontStorageKeys(options);
  const fontRefusal = await authorizeRetryCustomFonts(customFontKeys, auth.user.id, instanceUri);
  if (fontRefusal) return fontRefusal;

  if (auth.sandbox) {
    const sandboxRefusal = await verifySandboxJobOrRefusal({
      userId: auth.user.id,
      fileSize: stored.size,
      uploadedBuffer: null,
      inputBufferBase64: undefined,
      graph: undefined,
      storedKeys: Array.from(new Set([storageKey, ...customFontKeys])),
      instanceUri,
      rateLimit: auth.rateLimit,
    });
    if (sandboxRefusal) return sandboxRefusal;
  }

  const openedSecret = openOptionalJobWebhookSecret(job.data.webhookSecret, jobId);
  const webhook = resolveRetryWebhook({
    existingUrl: job.data.webhookUrl,
    existingSecret: openedSecret,
    existingKeyId: job.data.webhookKeyId,
    overrideSecret: retryBody.webhookSecret,
    apiKey: auth.apiKey,
  });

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
    webhookUrl: webhook.webhookUrl,
    webhookSecret: webhook.webhookSecret,
    webhookKeyId: webhook.webhookKeyId,
    tag: job.data.tag,
    requestId: job.data.requestId,
    apiKeyId: auth.apiKey?.id ?? job.data.apiKeyId,
  };
  return reserveAndQueueRetry(
    auth,
    jobId,
    baseCredits(sourceDef.id, targetDef.id),
    submission,
    instanceUri,
    webhook.warning ? [webhook.warning] : undefined
  );
}

type AuthorizedRetry = Awaited<ReturnType<typeof validateApiAccess>> & { user: NonNullable<Awaited<ReturnType<typeof validateApiAccess>>['user']> };

async function reserveAndQueueRetry(
  auth: AuthorizedRetry,
  retriedFrom: string,
  credits: number,
  submission: ReservedSubmission,
  instanceUri: string,
  warnings?: string[]
): Promise<NextResponse> {
  const lease = await acquireEnqueueLease(auth.user.id, auth.user.tier);
  if (!lease.granted) return concurrencyLimitResponse(lease.limit, instanceUri);
  try {
    const unit = await reserveConversionUnit(auth.user, credits, {
      sandbox: Boolean(submission.sandbox),
      rateLimit: auth.rateLimit,
    });
    if (!unit.reserved) return conversionRefusalResponse(unit.refusal, instanceUri);

    return await withReservedUnit(unit.reservationId, async (reserved) => {
      try {
        const queued = await queueReservedJob(submission, reserved);
        const payload = (await queued.json().catch(() => null)) as Record<string, unknown> | null;
        if (!queued.ok || payload === null) return queued as NextResponse;
        const statusUrl = typeof payload.statusUrl === 'string' ? payload.statusUrl : `/api/v1/jobs/${String(payload.jobId ?? '')}`;
        const response = NextResponse.json(
          { ...payload, retriedFrom, ...(warnings && warnings.length > 0 ? { warnings } : {}) },
          { status: queued.status }
        );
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
  retryBody: RetryBodyOptions,
  instanceUri: string
): Promise<NextResponse> {
  const modeMismatch = sandboxModeMismatchResponse(Boolean(state.sandbox), Boolean(auth.sandbox), graphId, instanceUri);
  if (modeMismatch) return modeMismatch;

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
  const stats = await Promise.all(inputKeys.map((key) => Promise.resolve(s3Storage.stat(key)).catch(() => null)));
  if (stats.some((info) => !info)) {
    return goneResponse(instanceUri, `The input of job "${graphId}" has expired; upload the input again.`);
  }

  const customFontKeys = collectCustomFontStorageKeys(undefined, graph);
  const fontRefusal = await authorizeRetryCustomFonts(customFontKeys, auth.user.id, instanceUri);
  if (fontRefusal) return fontRefusal;

  const retryJobGraph: JobGraph = {
    nodes: Object.fromEntries(Object.entries(graph.nodes).map(([nodeId, node]) => [nodeId, { ...node, id: node.id ?? nodeId }])),
    ...(graph.failurePolicy !== undefined ? { failurePolicy: graph.failurePolicy } : {}),
  };

  if (auth.sandbox) {
    const maxInputSize = stats.reduce((max, info) => Math.max(max, info?.size ?? 0), 0);
    const sandboxRefusal = await verifySandboxJobOrRefusal({
      userId: auth.user.id,
      fileSize: maxInputSize,
      uploadedBuffer: null,
      inputBufferBase64: undefined,
      graph: retryJobGraph,
      storedKeys: Array.from(new Set([...inputKeys, ...customFontKeys])),
      instanceUri,
      rateLimit: auth.rateLimit,
    });
    if (sandboxRefusal) return sandboxRefusal;
  }

  const webhook = resolveRetryWebhook({
    existingUrl: state.webhookUrl,
    existingSecret: state.webhookSecret || undefined,
    existingKeyId: state.webhookKeyId,
    overrideSecret: retryBody.webhookSecret,
    apiKey: auth.apiKey,
  });

  const sourceDef = fallbackFormat(state.sourceFormat);
  const targetDef = fallbackFormat(state.targetFormat);
  const submission: ReservedSubmission = {
    user: auth.user,
    sandbox: Boolean(auth.sandbox),
    sourceDef,
    targetDef,
    originalFilename: state.originalFilename ?? 'graph',
    fileSize: 0,
    options: {},
    graph: retryJobGraph,
    tasks: state.tasks as ReservedSubmission['tasks'],
    namedTasks: Boolean(state.namedTasks),
    input: { storageKey: state.sourceStorageKey, uploadedBuffer: null, fileMeta: null, inputBufferBase64: undefined },
    statStorageKey: (key) => s3Storage.stat(key),
    webhookUrl: webhook.webhookUrl,
    webhookSecret: webhook.webhookSecret,
    webhookKeyId: webhook.webhookKeyId,
    tag: state.tag,
    requestId: state.requestId,
    apiKeyId: auth.apiKey?.id ?? state.apiKeyId,
  };
  const reservationNodes: Record<string, { op?: string; input?: string | string[]; targetFormat?: string }> = {};
  for (const [nodeId, node] of Object.entries(graph.nodes)) {
    const record: Record<string, unknown> = { ...node };
    reservationNodes[nodeId] = {
      op: typeof record.op === 'string' ? record.op : undefined,
      input: typeof record.input === 'string' || Array.isArray(record.input) ? (record.input as string | string[]) : undefined,
      targetFormat: typeof record.targetFormat === 'string' ? record.targetFormat : undefined,
    };
  }
  const credits = Math.max(1, graphReservationUnits(reservationNodes));
  return reserveAndQueueRetry(
    auth,
    graphId,
    credits,
    submission,
    instanceUri,
    webhook.warning ? [webhook.warning] : undefined
  );
}
