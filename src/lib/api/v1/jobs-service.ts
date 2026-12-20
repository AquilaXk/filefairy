import { NextResponse } from 'next/server';
import { isUnknownHandOffError, type ReservedUnit } from '@/lib/api-keys/hand-off';
import type { User } from '@/lib/auth/types';
import { getQueueForResourceClass } from '@/lib/queue/conversion-queue';
import { generateJobId } from '@/lib/queue/bullmq-engine';
import { DEFAULT_JOB_RETRY_OPTIONS, handOffConversionJob, trustedInputBytes } from '@/lib/queue/enqueue';
import { resolveGraphNodeResourceClass, resolveResourceClass, tierToPriority } from '@/lib/queue/resource-class';
import { assertLiveQueueWorker } from '@/lib/queue/wait-for-job';
import { isQueueOnlyWebMode } from '@/lib/queue/worker-presence';
import { withGraphInputsHeld } from '@/lib/queue/graph/input-cleanup';
import { graphScheduler } from '@/lib/queue/graph';
import { sealGraph } from '@/lib/queue/graph/node-jobs';
import { stripEngineControls } from '@/lib/conversions/job-time';
import { normalizeGraphNodes } from '@/lib/jobs';
import { namedJobFields } from '@/lib/jobs/named-task-report';
import { redactForOutput } from '@/lib/security/redact';
import { storageProvider as s3Storage } from '@/lib/storage';
import { deleteResult, removeStagedInput } from '@/lib/storage/retention-service';
import { isInlineInputKey } from '@/lib/storage/key-namespace';
import { storeUploadedBuffer } from '@/lib/api/completed-upload';
import type { ConversionOptions, FormatDefinition, JobGraph, PipelineTask } from '@/lib/types';
import { isUnboundUploadKey, type StatFn } from './jobs-validation';

/** The graph the scheduler runs; the request's graph is the same document under the job-graph type. */
type SchedulerJobGraph = Parameters<typeof sealGraph>[1];

/** The input of a submission as the request gave it: a key it named, a multipart file, or base64 in the body. */
export interface SubmittedInput {
  storageKey: string | undefined;
  uploadedBuffer: Buffer | null;
  fileMeta: { name: string; type: string; size: number } | null;
  inputBufferBase64: string | undefined;
}

/** A validated job submission whose conversion unit is reserved. */
export interface ReservedSubmission {
  user: User;
  sandbox?: boolean;
  sourceDef: FormatDefinition;
  targetDef: FormatDefinition;
  originalFilename: string;
  fileSize: number;
  options: ConversionOptions;
  graph?: JobGraph;
  tasks?: PipelineTask[];
  /** The graph was submitted as named tasks (`tasks` is an object), so its job answers each task by name. */
  namedTasks: boolean;
  input: SubmittedInput;
  statStorageKey?: StatFn;
  webhookUrl?: string;
  webhookSecret?: string;
  webhookKeyId?: string;
  tag?: string;
  requestId?: string;
  apiKeyId?: string;
}

function storeRequestInput(buffer: Buffer, file: { name: string; type: string; size: number }, ownerUserId: string): Promise<string> {
  return storeUploadedBuffer(s3Storage, buffer, file, ownerUserId);
}

/**
 * The input a job or graph reads: a key it named, or the input sent in the request body (multipart or inline base64), stored
 * in the object store so Redis never holds multi-megabyte file payloads. Only a submission that passed every check and holds
 * its units gets here, so a refused request stores nothing.
 */
async function storedRequestInput(
  input: SubmittedInput,
  file: { filename: string; mimeType: string },
  ownerUserId: string
): Promise<{ storageKey?: string; knownBytes?: number; spilledKey?: string }> {
  const { storageKey, uploadedBuffer, fileMeta, inputBufferBase64 } = input;
  if (storageKey && !isInlineInputKey(storageKey)) return { storageKey };
  if (uploadedBuffer && fileMeta) {
    const key = await storeRequestInput(uploadedBuffer, fileMeta, ownerUserId);
    return { storageKey: key, knownBytes: uploadedBuffer.length, spilledKey: key };
  }
  if (!inputBufferBase64) return {};
  const decoded = Buffer.from(inputBufferBase64, 'base64');
  const key = await storeRequestInput(decoded, { name: file.filename || 'input', type: file.mimeType, size: decoded.length }, ownerUserId);
  return { storageKey: key, knownBytes: decoded.length, spilledKey: key };
}

/** The nodes of a graph with each import.upload node that names the request's own input (`inline` or omitted) reading `storageKey`. */
function withInlineInputStored(nodes: ReturnType<typeof normalizeGraphNodes>, storageKey: string): ReturnType<typeof normalizeGraphNodes> {
  return Object.fromEntries(
    Object.entries(nodes).map(([id, node]) => [id, node.op === 'import.upload' && isUnboundUploadKey(node.storageKey) ? { ...node, storageKey } : node])
  );
}

/**
 * Queues a submission whose unit is reserved: as a graph when it has one, else as one conversion job on the queue of its
 * resource class. The graph or the job owns the unit once it is queued, and commits it or gives it back when it ends.
 */
export async function queueReservedJob(submission: ReservedSubmission, unit: ReservedUnit): Promise<NextResponse> {
  const { user, sourceDef, targetDef, originalFilename, fileSize, options, graph } = submission;
  const answered = { sourceFormat: sourceDef.id, targetFormat: targetDef.id, originalFilename };
  const { storageKey, knownBytes, spilledKey } = await storedRequestInput(
    submission.input,
    { filename: originalFilename, mimeType: sourceDef.mimeType },
    user.id
  );

  let handedOff = false;
  try {
    // A graph (including legacy linear tasks) runs only through the graph scheduler, which
    // enqueues each node; a separate conversion job would run the pipeline a second time.
    if (graph) {
      graph.nodes = storageKey ? withInlineInputStored(normalizeGraphNodes(graph), storageKey) : normalizeGraphNodes(graph);
      const graphId = generateJobId();
      // Sealed before the hand-off, so a secret that cannot be sealed gives the unit back at once.
      const sealedGraph = sealGraph(graphId, graph as unknown as SchedulerJobGraph);
      if (isQueueOnlyWebMode()) {
        const requiredQueues = [
          ...new Set(
            Object.keys(sealedGraph.nodes).map(
              (nid) => getQueueForResourceClass(resolveGraphNodeResourceClass(sealedGraph.nodes, nid)).name
            )
          ),
        ];
        for (const queueName of requiredQueues) {
          await assertLiveQueueWorker({
            queueName,
            detail: `No live conversion worker is available to process queue "${queueName}".`,
          });
        }
      }
      handedOff = true;
      const graphState = await withGraphInputsHeld(graphId, graph.nodes, () =>
        unit.handOff({
          start: (reservationId) =>
            graphScheduler.initGraph(graphId, sealedGraph, {
              ownerUserId: user.id,
              sandbox: submission.sandbox,
              reservationId,
              webhookUrl: submission.webhookUrl,
              webhookSecret: submission.webhookSecret,
              webhookKeyId: submission.webhookKeyId,
              originalFilename,
              sourceStorageKey: storageKey,
              sourceFormat: sourceDef.id,
              targetFormat: targetDef.id,
              tasks: submission.tasks,
              namedTasks: submission.namedTasks,
              tag: submission.tag,
              requestId: submission.requestId,
              apiKeyId: submission.apiKeyId,
            }),
          recover: () => graphScheduler.recoverStart(graphId),
        })
      );
      const nodesResponse = Object.fromEntries(
        Object.entries(graphState.nodes).map(([nid, ns]) => [nid, { status: ns.status, outputs: ns.outputs || [] }])
      );
      return NextResponse.json(
        {
          success: true,
          jobId: graphId,
          status: graphState.status,
          statusUrl: `/api/v1/jobs/${graphId}`,
          createdAt: graphState.createdAt,
          reservationId: graphState.reservationId,
          ...(graphState.tag ? { tag: graphState.tag } : {}),
          ...answered,
          graph: redactForOutput(graphState.graph),
          nodes: nodesResponse,
          ...(submission.namedTasks ? namedJobFields(graphState) : {}),
        },
        { status: 202 }
      );
    }

    // Resolve resource class and scheduling priority from the size of the input as the server knows it: the `fileSize` of a JSON body is
    // the client's own figure (absent, or any number), and only stands in when the input cannot be sized.
    const inputBytes = await trustedInputBytes(
      { storageKey, knownStorageSize: knownBytes },
      { stat: submission.statStorageKey ?? ((key) => s3Storage.stat(key)) }
    );
    const routedBytes = inputBytes ?? fileSize;
    const resClass = resolveResourceClass(sourceDef.id, targetDef.id, routedBytes, options);
    const targetQueue = getQueueForResourceClass(resClass);
    if (isQueueOnlyWebMode()) {
      await assertLiveQueueWorker({
        queueName: targetQueue.name,
        detail: `No live conversion worker is available to process queue "${targetQueue.name}".`,
      });
    }
    handedOff = true;
    const job = await handOffConversionJob(
      unit,
      targetQueue,
      {
        jobId: '',
        originalFilename,
        sourceFormat: sourceDef.id,
        targetFormat: targetDef.id,
        fileSize: routedBytes,
        storageKey,
        options: stripEngineControls(options),
        webhookUrl: submission.webhookUrl,
        webhookSecret: submission.webhookSecret,
        webhookKeyId: submission.webhookKeyId,
        requestId: submission.requestId,
        apiKeyId: submission.apiKeyId,
        userId: user.id,
        resourceClass: resClass,
        sandbox: submission.sandbox,
        ...(submission.tag ? { tag: submission.tag } : {}),
      },
      { ...DEFAULT_JOB_RETRY_OPTIONS, priority: tierToPriority(user.tier) },
      { tier: user.tier, inputBytes }
    );

    return NextResponse.json(
      {
        success: true,
        jobId: job.id,
        status: job.state,
        statusUrl: `/api/v1/jobs/${job.id}`,
        createdAt: job.timestamp,
        reservationId: job.data.reservationId,
        ...(submission.tag ? { tag: submission.tag } : {}),
        ...answered,
      },
      { status: 202 }
    );
  } catch (err) {
    if (spilledKey && !isUnknownHandOffError(err)) {
      const cleanup = handedOff ? deleteResult : removeStagedInput;
      await cleanup(s3Storage, spilledKey).catch(() => undefined);
    }
    throw err;
  }
}
