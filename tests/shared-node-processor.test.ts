import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  processNodeJob,
  tsEngine,
  nativeEngine,
  type ConversionEnginePort,
} from '../src/lib/queue/node-processor';
import { Queue, JobCancelledError } from '../src/lib/queue/bullmq-engine';
import { s3Storage } from '../src/lib/storage/s3-storage';
import { globalSharedObjects } from '../src/lib/storage/shared-store';
import * as errorsModule from '../src/lib/storage/errors';
import { PayloadTooLargeForMemoryError } from '../src/lib/storage/errors';
import * as memoryShredder from '../src/lib/security/memory-shredder';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';
import type { JobGraph } from '../src/lib/queue/graph/types';
import { graphScheduler } from '../src/lib/queue/graph';
import { enqueueConversionJob } from '../src/lib/queue/enqueue';
import { FileRetentionLedger, setRetentionLedger } from '../src/lib/storage/retention-ledger';
import { restoreIsolatedRetentionLedger } from './helpers/isolated-retention-ledger';
import { sweepRetention } from '../src/lib/storage/retention-service';
import { resolveRetentionPolicy } from '../src/lib/storage/result-retention';
import { sealGraph } from '../src/lib/queue/graph/node-jobs';
import { processGraphNodeJob } from '../src/lib/queue/graph/node-executor';

describe('WP-32: Unified Shared Node Processor', () => {
  let queue: Queue<ConversionJobData, ConversionJobResult>;
  const createdTempFiles: string[] = [];

  beforeEach(() => {
    queue = new Queue<ConversionJobData, ConversionJobResult>('test-shared-processor-queue');
    globalSharedObjects.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    for (const p of createdTempFiles) {
      try {
        if (fs.existsSync(p)) {
          fs.rmSync(p, { force: true });
        }
      } catch {}
    }
    createdTempFiles.length = 0;
  });

  describe('1. Regression: Multi-stage pipeline tasks run identically on native worker', () => {
    it('executes all pipeline stages to completion using nativeEngine without rejection', async () => {
      const csvContent = 'id,name,role\n101,Ada Lovelace,Mathematician\n102,Alan Turing,Computer Scientist\n';
      const inputBuf = Buffer.from(csvContent, 'utf-8');
      const storageKey = 'uploads/users.csv';
      await s3Storage.saveObject(storageKey, inputBuf, 'text/csv', 'users.csv');

      const jobData: ConversionJobData = {
        jobId: 'job_pipeline_native_1',
        sourceFormat: 'csv',
        targetFormat: 'yaml',
        originalFilename: 'users.csv',
        fileSize: inputBuf.length,
        storageKey,
        options: {},
        tasks: [
          {
            name: 'stage-1-csv-to-json',
            operation: 'convert',
            targetFormat: 'json',
          },
          {
            name: 'stage-2-json-to-yaml',
            operation: 'convert',
            targetFormat: 'yaml',
          },
        ],
      };

      const job = await queue.add('convert', jobData);

      // Process via nativeEngine (the engine used by the dedicated OCI worker)
      const result = await processNodeJob(job, nativeEngine, s3Storage);

      expect(result.status).toBe('completed');
      expect(result.filename).toMatch(/\.yaml$/i);
      expect(result.mimeType).toContain('yaml');
      expect(result.size).toBeGreaterThan(0);

      // Verify the final artifact persisted in storage
      const stored = s3Storage.getObject(result.resultKey);
      expect(stored).toBeDefined();
      const yamlOutput = stored!.buffer.toString('utf-8');
      expect(yamlOutput).toContain('Ada Lovelace');
      expect(yamlOutput).toContain('Alan Turing');
      expect(yamlOutput).toContain('101');
      expect(yamlOutput).toContain('102');

      // Verify job progress was updated through all stages to 100%
      expect(job.progress).toBe(100);
      expect(job.logs.some((l) => l.includes('Stage 1/2'))).toBe(true);
      expect(job.logs.some((l) => l.includes('Stage 2/2'))).toBe(true);
    });
  });

  describe('2. Parity: 3-stage DAG graph execution parity between tsEngine and nativeEngine', () => {
    it('produces identical node status transitions and artifact counts in both engines', async () => {
      const csvInput = 'item,quantity\nWidget,42\nGadget,99\n';
      const inputBuffer = Buffer.from(csvInput, 'utf-8');

      const testGraph: JobGraph = {
        failurePolicy: 'fail_fast',
        nodes: {
          n_upload: { op: 'import.upload', storageKey: 'uploads/inventory.csv' },
          n_convert: { op: 'convert', input: 'n_upload', targetFormat: 'json' },
          n_export: { op: 'export.internal', input: 'n_convert' },
        },
      };

      // Run A: tsEngine
      await s3Storage.saveObject('uploads/inventory.csv', inputBuffer, 'text/csv', 'inventory.csv');
      const graphIdA = `parity_graph_ts_${Date.now()}`;
      await graphScheduler.initGraph(graphIdA, sealGraph(graphIdA, testGraph));

      // Node 1: n_upload
      const jobA1 = await queue.add('graph_node', {
        jobId: `job_${graphIdA}_n_upload`,
        sourceFormat: 'csv',
        targetFormat: 'csv',
        originalFilename: 'inventory.csv',
        fileSize: inputBuffer.length,
        options: {},
        graphId: graphIdA,
        graphNodeId: 'n_upload',
        graphNode: testGraph.nodes.n_upload,
      });
      await processNodeJob(jobA1, tsEngine, s3Storage);

      // Node 2: n_convert
      const jobA2 = await queue.add('graph_node', {
        jobId: `job_${graphIdA}_n_convert`,
        sourceFormat: 'csv',
        targetFormat: 'json',
        originalFilename: 'inventory.csv',
        fileSize: inputBuffer.length,
        options: {},
        graphId: graphIdA,
        graphNodeId: 'n_convert',
        graphNode: testGraph.nodes.n_convert,
      });
      await processNodeJob(jobA2, tsEngine, s3Storage);

      // Node 3: n_export
      const jobA3 = await queue.add('graph_node', {
        jobId: `job_${graphIdA}_n_export`,
        sourceFormat: 'json',
        targetFormat: 'json',
        originalFilename: 'inventory.json',
        fileSize: inputBuffer.length,
        options: {},
        graphId: graphIdA,
        graphNodeId: 'n_export',
        graphNode: testGraph.nodes.n_export,
      });
      await processNodeJob(jobA3, tsEngine, s3Storage);

      const stateA = await graphScheduler.getGraphState(graphIdA);
      expect(stateA?.status).toBe('completed');
      expect(stateA?.nodes.n_upload.status).toBe('completed');
      expect(stateA?.nodes.n_convert.status).toBe('completed');
      expect(stateA?.nodes.n_export.status).toBe('completed');

      const outputsA = await graphScheduler.getNodeOutputs(graphIdA, 'n_export');
      expect(outputsA).toHaveLength(1);
      const contentA = s3Storage.getObject(outputsA[0])!.buffer.toString('utf-8');
      const parsedA = JSON.parse(contentA);
      expect(parsedA).toEqual([
        { item: 'Widget', quantity: '42' },
        { item: 'Gadget', quantity: '99' },
      ]);

      // Run B: nativeEngine
      const graphIdB = `parity_graph_native_${Date.now()}`;
      await graphScheduler.initGraph(graphIdB, sealGraph(graphIdB, testGraph));

      const jobB1 = await queue.add('graph_node', {
        jobId: `job_${graphIdB}_n_upload`,
        sourceFormat: 'csv',
        targetFormat: 'csv',
        originalFilename: 'inventory.csv',
        fileSize: inputBuffer.length,
        options: {},
        graphId: graphIdB,
        graphNodeId: 'n_upload',
        graphNode: testGraph.nodes.n_upload,
      });
      await processNodeJob(jobB1, nativeEngine, s3Storage);

      const jobB2 = await queue.add('graph_node', {
        jobId: `job_${graphIdB}_n_convert`,
        sourceFormat: 'csv',
        targetFormat: 'json',
        originalFilename: 'inventory.csv',
        fileSize: inputBuffer.length,
        options: {},
        graphId: graphIdB,
        graphNodeId: 'n_convert',
        graphNode: testGraph.nodes.n_convert,
      });
      await processNodeJob(jobB2, nativeEngine, s3Storage);

      const jobB3 = await queue.add('graph_node', {
        jobId: `job_${graphIdB}_n_export`,
        sourceFormat: 'json',
        targetFormat: 'json',
        originalFilename: 'inventory.json',
        fileSize: inputBuffer.length,
        options: {},
        graphId: graphIdB,
        graphNodeId: 'n_export',
        graphNode: testGraph.nodes.n_export,
      });
      await processNodeJob(jobB3, nativeEngine, s3Storage);

      const stateB = await graphScheduler.getGraphState(graphIdB);
      expect(stateB?.status).toBe('completed');
      expect(stateB?.nodes.n_upload.status).toBe('completed');
      expect(stateB?.nodes.n_convert.status).toBe('completed');
      expect(stateB?.nodes.n_export.status).toBe('completed');

      const outputsB = await graphScheduler.getNodeOutputs(graphIdB, 'n_export');
      expect(outputsB).toHaveLength(outputsA.length);
      const contentB = s3Storage.getObject(outputsB[0])!.buffer.toString('utf-8');
      const parsedB = JSON.parse(contentB);
      expect(parsedB).toEqual(parsedA);
    });
  });

  describe('3. Abort Handling & Temporary File Discarding', () => {
    it('deletes the stored result and fails the attempt when the job is aborted while its result is saved', async () => {
      const engine: ConversionEnginePort = {
        name: 'mock-result-engine',
        async convert() {
          return { buffer: Buffer.from('result'), size: 6, mimeType: 'text/plain', filename: 'out.txt' };
        },
      };
      const job = await queue.add('convert', {
        jobId: 'job_abort_during_save',
        sourceFormat: 'txt',
        targetFormat: 'txt',
        originalFilename: 'input.txt',
        fileSize: 5,
        options: {},
        inputBufferBase64: Buffer.from('hello').toString('base64'),
      });
      const save = s3Storage.saveObject.bind(s3Storage);
      vi.spyOn(s3Storage, 'saveObject').mockImplementation((...args: Parameters<typeof save>) => {
        const stored = save(...args);
        (job as any)._abortAttempt(new JobCancelledError('Job cancelled while its result was saved'));
        return stored;
      });

      await expect(processNodeJob(job, engine, s3Storage)).rejects.toThrow(/cancelled while its result was saved/);

      expect(await s3Storage.getObject(`results/${job.id}/out.txt`)).toBeUndefined();
    });

    it('leaves the result a later attempt stored when an earlier attempt learns it was aborted after its own save', async () => {
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-zombie-attempt-'));
      createdTempFiles.push(outDir);
      const output = path.join(outDir, 'out.txt');
      const engine: ConversionEnginePort = {
        name: 'mock-file-engine',
        async convert() {
          fs.writeFileSync(output, 'result of attempt A');
          return { buffer: Buffer.alloc(0), size: 19, mimeType: 'text/plain', filename: 'out.txt', filePath: output };
        },
      };
      const job = await queue.add('convert', {
        jobId: 'job_zombie_attempt',
        sourceFormat: 'txt',
        targetFormat: 'txt',
        originalFilename: 'input.txt',
        fileSize: 5,
        options: {},
        inputBufferBase64: Buffer.from('hello').toString('base64'),
      });
      const resultKey = `results/${job.id}/out.txt`;
      vi.resetModules();
      const otherWorker = await import('../src/lib/storage/shared-store');
      const save = s3Storage.saveObjectFromFile.bind(s3Storage);
      vi.spyOn(s3Storage, 'saveObjectFromFile').mockImplementation(async (...args: Parameters<typeof save>) => {
        const stored = await save(...args);
        const now = Date.now() + 1;
        otherWorker.globalSharedObjects.set(resultKey, {
          key: resultKey,
          filename: 'out.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('result of attempt B'),
          size: 19,
          etag: '"attempt-b"',
          uploadedAt: now,
          expiresAt: now + 60_000,
        });
        (job as any)._abortAttempt(new JobCancelledError('Attempt A lost its lock after its save'));
        return stored;
      });

      await expect(processNodeJob(job, engine, s3Storage)).rejects.toThrow(/lost its lock/);

      vi.resetModules();
      const reader = await import('../src/lib/storage/shared-store');
      const survivor = reader.globalSharedObjects.get(resultKey);
      expect(survivor?.etag, 'the record of attempt B').toBe('"attempt-b"');
      expect(fs.readFileSync(reader.globalSharedObjects.objectPath(resultKey), 'utf-8')).toBe('result of attempt B');
    });

    it('aborts immediately when signal is cancelled and cleans up temporary disk files', async () => {
      const tempOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-abort-test-'));
      const tempOutputFile = path.join(tempOutDir, 'test-produced-output.bin');
      createdTempFiles.push(tempOutputFile);
      createdTempFiles.push(tempOutDir);

      // Create an engine adapter that produces a disk file, then cancels the job before finish
      let engineCalled = false;
      const abortingEngine: ConversionEnginePort = {
        name: 'mock-aborting-engine',
        async convert(_input, _src, _tgt, options, _filename) {
          engineCalled = true;
          // Simulate producing an output file on disk
          fs.writeFileSync(tempOutputFile, Buffer.from('partial-output-content'));
          // Abort the job during conversion
          (job as any)._abortAttempt(new JobCancelledError('Job aborted during execution'));
          return {
            buffer: Buffer.from('partial-output-content'),
            size: 22,
            mimeType: 'application/octet-stream',
            filename: 'test-produced-output.bin',
            filePath: tempOutputFile,
          };
        },
      };

      const job = await queue.add('convert', {
        jobId: 'job_abort_clean_1',
        sourceFormat: 'txt',
        targetFormat: 'bin',
        originalFilename: 'input.txt',
        fileSize: 10,
        options: {},
        inputBufferBase64: Buffer.from('hello').toString('base64'),
      });

      await expect(processNodeJob(job, abortingEngine, s3Storage)).rejects.toThrow(
        /Job aborted during execution/i
      );

      expect(engineCalled).toBe(true);
      // Verify that discardConversionOutput cleaned up the temporary file on disk
      expect(fs.existsSync(tempOutputFile)).toBe(false);
    });

    it('cleans up intermediate pipeline files when a chained multi-stage task is aborted mid-pipeline', async () => {
      const tempOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-pipeline-abort-'));
      const stage1File = path.join(tempOutDir, 'stage1-output.bin');
      createdTempFiles.push(stage1File);
      createdTempFiles.push(tempOutDir);

      let stageCount = 0;
      const pipelineAbortingEngine: ConversionEnginePort = {
        name: 'mock-pipeline-abort-engine',
        async convert(_input, _src, _tgt, options, _filename) {
          stageCount++;
          if (stageCount === 1) {
            fs.writeFileSync(stage1File, Buffer.from('stage-1-intermediate-data'));
            return {
              buffer: Buffer.from('stage-1-intermediate-data'),
              size: 25,
              mimeType: 'application/octet-stream',
              filename: 'stage1-output.bin',
              filePath: stage1File,
            };
          }
          // Stage 2: abort the job
          (job as any)._abortAttempt(new JobCancelledError('Pipeline aborted at stage 2'));
          options.signal?.throwIfAborted();
          throw new Error('Should not reach here');
        },
      };

      const job = await queue.add('convert', {
        jobId: 'job_pipeline_abort_clean_2',
        sourceFormat: 'txt',
        targetFormat: 'bin',
        originalFilename: 'pipeline.txt',
        fileSize: 10,
        options: {},
        inputBufferBase64: Buffer.from('initial-data').toString('base64'),
        tasks: [
          { name: 'stage-1', operation: 'convert', targetFormat: 'json' },
          { name: 'stage-2', operation: 'convert', targetFormat: 'bin' },
        ],
      });

      await expect(processNodeJob(job, pipelineAbortingEngine, s3Storage)).rejects.toThrow(
        /Pipeline aborted at stage 2/i
      );

      expect(stageCount).toBe(2);
      // Verify intermediate file from stage 1 was cleaned up from disk on abort
      expect(fs.existsSync(stage1File)).toBe(false);
    });
  });

  describe('4. In-Memory Limits & Memory Shredding', () => {
    it('throws PayloadTooLargeForMemoryError when payload exceeds in-memory limits in tsEngine', async () => {
      // Mock memory limit to 50 bytes so we can test without allocating huge strings
      const mockLimit = 50;
      const oversizedSize = 100;
      vi.spyOn(errorsModule, 'getMaxInMemoryBytes').mockReturnValue(mockLimit);

      // Case A: Storage-backed object exceeds in-memory limit
      await s3Storage.saveObject(
        'uploads/large.dat',
        Buffer.from('placeholder'),
        'application/octet-stream',
        'large.dat'
      );
      vi.spyOn(s3Storage, 'stat').mockReturnValue({
        size: oversizedSize,
        lastModified: Date.now(),
      } as any);

      const jobA = await queue.add('convert', {
        jobId: 'job_large_storage',
        sourceFormat: 'dat',
        targetFormat: 'bin',
        originalFilename: 'large.dat',
        fileSize: oversizedSize,
        storageKey: 'uploads/large.dat',
        options: {},
      });

      await expect(processNodeJob(jobA, tsEngine, s3Storage)).rejects.toThrow(
        PayloadTooLargeForMemoryError
      );

      // Case B: Base64 payload exceeds in-memory limit
      const jobB = await queue.add('convert', {
        jobId: 'job_large_base64',
        sourceFormat: 'dat',
        targetFormat: 'bin',
        originalFilename: 'large.dat',
        fileSize: oversizedSize,
        inputBufferBase64: Buffer.alloc(oversizedSize).toString('base64'),
        options: {},
      });

      await expect(processNodeJob(jobB, tsEngine, s3Storage)).rejects.toThrow(
        PayloadTooLargeForMemoryError
      );
    });

    it('securely shreds input Buffer after processing completes', async () => {
      const shredSpy = vi.spyOn(memoryShredder, 'secureShredBuffer');
      const secret = 'sensitive_credit_card_data_12345';
      const inputBuffer = Buffer.from(secret, 'utf-8');

      const job = await queue.add('convert', {
        jobId: 'job_shred_test',
        sourceFormat: 'csv',
        targetFormat: 'json',
        fileSize: inputBuffer.length,
        originalFilename: 'sensitive.csv',
        inputBufferBase64: inputBuffer.toString('base64'),
        options: {},
      });

      const res = await processNodeJob(job, tsEngine, s3Storage);
      expect(res.status).toBe('completed');

      // Verify that secureShredBuffer was called to clear sensitive memory
      expect(shredSpy).toHaveBeenCalledTimes(1);
      const passedBuffer = shredSpy.mock.calls[0][0];
      expect(Buffer.isBuffer(passedBuffer)).toBe(true);
      // Shredded buffer should no longer contain plaintext secret
      expect((passedBuffer as Buffer).toString('utf-8')).not.toBe(secret);
    });

    it('cleans up uploaded storage key on final attempt failure', async () => {
      const storageKey = 'uploads/failing_upload.csv';
      await s3Storage.saveObject(storageKey, Buffer.from('corrupt_data'), 'text/csv', 'failing_upload.csv');
      expect(s3Storage.getObject(storageKey)).toBeDefined();

      const failingEngine: ConversionEnginePort = {
        name: 'mock-failing-engine',
        async convert() {
          throw new Error('Fatal conversion failure in underlying parser');
        },
      };

      const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-final-failure-'));
      setRetentionLedger(new FileRetentionLedger(ledgerDir));
      const job = await enqueueConversionJob(
        queue,
        'convert',
        {
          jobId: 'job_fail_cleanup',
          sourceFormat: 'csv',
          targetFormat: 'json',
          originalFilename: 'failing_upload.csv',
          fileSize: 12,
          storageKey,
          options: {},
        },
        {},
        {}
      );

      // Mark as final attempt
      job.opts.attempts = 1;
      job.attemptsMade = 1;

      await expect(processNodeJob(job, failingEngine, s3Storage)).rejects.toThrow(
        /Fatal conversion failure/
      );

      // The job held its upload; the final failure ends the hold and the sweep deletes the upload after the grace period
      const afterGrace = Date.now() + resolveRetentionPolicy({}).deliveredGraceMs + 1000;
      try {
        expect(await sweepRetention(s3Storage, afterGrace)).toBe(1);
        expect(s3Storage.getObject(storageKey)).toBeUndefined();
      } finally {
        restoreIsolatedRetentionLedger();
        fs.rmSync(ledgerDir, { recursive: true, force: true });
      }
    });

    it('isolates result storage keys per attemptToken so retries never overwrite each other', async () => {
      const engine: ConversionEnginePort = {
        name: 'mock-token-engine',
        async convert() {
          return { buffer: Buffer.from('token-out'), size: 9, mimeType: 'text/plain', filename: 'out.txt' };
        },
      };
      const job = await queue.add('convert', {
        jobId: 'job_attempt_isolation',
        sourceFormat: 'txt',
        targetFormat: 'txt',
        originalFilename: 'input.txt',
        fileSize: 5,
        options: {},
        inputBufferBase64: Buffer.from('hello').toString('base64'),
      });
      job._attemptToken = 'tok_attempt_a1';
      const resA = await processNodeJob(job, engine, s3Storage);
      job._attemptToken = 'tok_attempt_b2';
      const resB = await processNodeJob(job, engine, s3Storage);

      expect(resA.resultKey).toBe(`results/${job.id}/tok_attempt_a1/out.txt`);
      expect(resB.resultKey).toBe(`results/${job.id}/tok_attempt_b2/out.txt`);
      expect(resA.resultKey).not.toBe(resB.resultKey);
      s3Storage.deleteObject(resA.resultKey);
      s3Storage.deleteObject(resB.resultKey);
    });

    it('isolates intermediate graph node outputs per attemptToken across non-convert operations (import.base64)', async () => {
      const graphId = `graph_tok_${Date.now()}`;
      const job = await queue.add('graph-node', {
        jobId: `${graphId}:imp`,
        graphId,
        graphNodeId: 'imp',
        graphNode: {
          op: 'import.base64',
          file: Buffer.from('inline-payload').toString('base64'),
          filename: 'note.txt',
        },
        sourceFormat: 'txt',
        targetFormat: 'txt',
        originalFilename: 'note.txt',
        fileSize: 14,
        options: {},
      });
      job._attemptToken = 'att_one';
      const outA = await processGraphNodeJob(job, tsEngine, s3Storage, undefined, { skipScheduler: true });
      job._attemptToken = 'att_two';
      const outB = await processGraphNodeJob(job, tsEngine, s3Storage, undefined, { skipScheduler: true });

      expect(outA.resultKey).toBe(`intermediate/${graphId}/imp/0/att_one/note.txt`);
      expect(outB.resultKey).toBe(`intermediate/${graphId}/imp/0/att_two/note.txt`);
      s3Storage.deleteObject(outA.resultKey);
      s3Storage.deleteObject(outB.resultKey);
    });
  });
});
