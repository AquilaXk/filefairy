import crypto from 'node:crypto';
import type { Job } from '../queue/bullmq-engine';
import { getNodeInputs } from '../queue/graph/validate-graph';
import { sealGraph } from '../queue/graph/node-jobs';
import { processGraphNodeJob } from '../queue/graph/node-executor';
import { OPTIMIZERS } from '../conversions/optimizers';
import { storageProvider } from '../storage';
import type { ConversionJobData, ConversionJobResult, JobGraph as TypedJobGraph } from '../types';
import type { TaskNode } from '../jobs/graph';

const SIGNED_URL_EXEC_TIMEOUT_MS = 60_000;

export interface SignedUrlExecutionResult {
  buffer: Buffer;
  mimeType: string;
  filename: string;
}

export function signedUrlCacheStorageKey(ownerUserId: string, baseId: string, cacheKey: string): string {
  const hash = crypto.createHash('sha256').update(cacheKey, 'utf8').digest('hex');
  return `signed-url-cache/${encodeURIComponent(ownerUserId)}/${baseId}/${hash}`;
}

export async function runSignedGraphSynchronously(params: {
  ownerUserId: string;
  normalizedNodes: Record<string, TaskNode>;
  topologicalOrder: readonly string[];
  reservationId?: string;
  signal?: AbortSignal;
}): Promise<SignedUrlExecutionResult> {
  const graphId = `su_exec_${crypto.randomBytes(12).toString('hex')}`;
  const sealed = sealGraph(graphId, { nodes: params.normalizedNodes } as unknown as TypedJobGraph['nodes'] extends never
    ? never
    : Parameters<typeof sealGraph>[1]);
  const outputsByNode = new Map<string, string[]>();
  const createdKeys = new Set<string>();
  const timeoutSignal = AbortSignal.timeout(SIGNED_URL_EXEC_TIMEOUT_MS);
  const runSignal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;

  let finalResultKey = '';
  try {
    for (const nodeId of params.topologicalOrder) {
      runSignal.throwIfAborted();
      const node = sealed.nodes[nodeId];
      const upstreamIds = getNodeInputs(node);
      const inputArtifacts = upstreamIds.flatMap((depId) => outputsByNode.get(depId) ?? []);
      const collectedOutputs: string[] = [];

      const job = {
        id: `${graphId}:${nodeId}`,
        data: {
          jobId: `${graphId}:${nodeId}`,
          sourceFormat: 'bin',
          targetFormat: 'bin',
          fileSize: 0,
          options: {},
          userId: params.ownerUserId,
          graphId,
          graphNodeId: nodeId,
          graphNode: node,
          inputArtifacts,
        },
        opts: { attempts: 1, timeout: SIGNED_URL_EXEC_TIMEOUT_MS },
        attemptsMade: 1,
        signal: runSignal,
        log: async () => {},
        updateProgress: async () => {},
      } as unknown as Job<ConversionJobData, ConversionJobResult>;

      const result = await processGraphNodeJob(job, undefined, storageProvider, OPTIMIZERS, {
        skipScheduler: true,
        collector: collectedOutputs,
        reservationId: params.reservationId,
      });

      let nodeOutputs = collectedOutputs;
      if (nodeOutputs.length === 0 && result.resultKey) {
        nodeOutputs = [result.resultKey];
      }
      for (const k of nodeOutputs) createdKeys.add(k);
      outputsByNode.set(nodeId, nodeOutputs);
      if (node.op === 'export.internal' && result.resultKey) {
        finalResultKey = result.resultKey;
      }
    }

    if (!finalResultKey) {
      throw new Error('Signed URL graph did not produce an exportable result.');
    }

    const stored = await storageProvider.getObject(finalResultKey);
    if (!stored) {
      throw new Error('Signed URL output object is missing after execution.');
    }
    try {
      if (!stored.buffer) {
        throw new Error('Signed URL output object is missing after execution.');
      }
      return {
        buffer: Buffer.from(stored.buffer),
        mimeType: stored.mimeType || 'application/octet-stream',
        filename: stored.filename || 'output.bin',
      };
    } finally {
      await stored.release?.().catch(() => undefined);
    }
  } finally {
    for (const key of createdKeys) {
      try {
        await storageProvider.deleteObject(key);
      } catch {
        // best-effort cleanup of transient execution objects
      }
    }
  }
}
