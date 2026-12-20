import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '@/lib/queue/bullmq-engine';
import type { ConversionJobData, ConversionJobResult } from '@/lib/types';
import { processGraphNodeJob } from '@/lib/queue/graph/node-executor';
import { graphJobResult, graphJobWarnings } from '@/lib/queue/graph/graph-result';
import { InMemoryGraphScheduler } from '@/lib/queue/graph/in-memory-scheduler';
import { graphScheduler } from '@/lib/queue/graph/scheduler';
import { sealGraph } from '@/lib/queue/graph/node-jobs';
import { s3Storage } from '@/lib/storage/s3-storage';
import { craftDocx } from './helpers/docx-craft';

/**
 * A graph node's conversions put what they left out in the node's job result and state, and the graph job combines its
 * nodes' warnings without mixing them with the node-level list in `nodes`.
 */

const ARTIFACT_TTL_MS = 60 * 60 * 1000;
let seq = 0;

function convertNodeJob(inputArtifacts: string[]) {
  seq += 1;
  const graphId = `g_warnings_${Date.now()}_${seq}`;
  const logs: string[] = [];
  const job = {
    id: `${graphId}:conv`,
    data: {
      jobId: `${graphId}:conv`,
      sourceFormat: 'docx',
      targetFormat: 'txt',
      fileSize: 0,
      options: {},
      graphId,
      graphNodeId: 'conv',
      graphNode: { op: 'convert', input: 'src', targetFormat: 'txt' },
      inputArtifacts,
    },
    opts: { attempts: 1 },
    attemptsMade: 1,
    signal: new AbortController().signal,
    log: async (line: string) => {
      logs.push(line);
    },
    updateProgress: async () => {},
  } as unknown as Job<ConversionJobData, ConversionJobResult>;
  return { job, logs };
}

async function seedEmptyDocx(): Promise<string> {
  seq += 1;
  const key = `tests/graph-warnings/${Date.now()}_${seq}/empty.docx`;
  await s3Storage.saveObject(
    key,
    await craftDocx({ body: '<w:p/>' }),
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'empty.docx',
    ARTIFACT_TTL_MS
  );
  return key;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('graph conversion warnings', () => {
  it('returns a node warnings list from processGraphNodeJob and records it on the scheduler', async () => {
    const input = await seedEmptyDocx();
    const completed = vi.spyOn(graphScheduler, 'onNodeCompleted').mockResolvedValue({ graphCompleted: false } as never);
    const { job, logs } = convertNodeJob([input]);

    const result = await processGraphNodeJob(job, undefined, s3Storage);

    expect(result.warnings).toEqual(['emptyOutput']);
    expect(logs).toContain('Node "conv" emptyOutput');
    expect(completed).toHaveBeenCalledWith(
      expect.any(String),
      'conv',
      [result.resultKey],
      expect.any(Number),
      expect.objectContaining({ warnings: ['emptyOutput'] })
    );
  });

  it('keeps each node warnings on its own state and combines them for the graph and its result', async () => {
    const scheduler = new InMemoryGraphScheduler();
    seq += 1;
    const graphId = `g_state_${Date.now()}_${seq}`;
    await scheduler.initGraph(
      graphId,
      sealGraph(graphId, {
        failurePolicy: 'fail_fast',
        nodes: {
          src: { op: 'import.upload', storageKey: 'in.csv' },
          conv: { op: 'convert', input: 'src', targetFormat: 'json' },
          out: { op: 'export.internal', input: 'conv' },
        },
      })
    );
    await scheduler.onNodeCompleted(graphId, 'src', ['in.csv']);
    await scheduler.onNodeCompleted(graphId, 'conv', [`results/${graphId}/out.json`], 1, { warnings: ['left out a row', 'emptyOutput'] });
    await scheduler.onNodeCompleted(graphId, 'out', [`results/${graphId}/out.json`]);

    const state = await scheduler.getGraphState(graphId);
    expect(state?.nodes.conv.warnings).toEqual(['left out a row', 'emptyOutput']);
    expect(state?.nodes.src).not.toHaveProperty('warnings');
    expect(graphJobWarnings(state!)).toEqual(['left out a row', 'emptyOutput']);
    expect((await graphJobResult(state!))?.warnings).toEqual(['left out a row', 'emptyOutput']);
  });
});
