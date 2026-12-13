import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  executeSandboxedBinary,
  SandboxedProcessError,
  SandboxedMemoryLimitError,
} from '../src/lib/security/process-sandbox';
import {
  convertWithHeadlessOffice,
  executeWorkerConversion,
  EngineUnavailableError,
  libreOfficePool,
} from '../src/worker/engines';
import { createZipArchive } from '../src/lib/conversions';
import { ociWorker } from '../src/worker/index';
import { attachInputCleanupOnCompletion } from '../src/lib/queue/conversion-queue';
import { s3Storage } from '../src/lib/storage/s3-storage';
import { FileRetentionLedger, getRetentionLedger, setRetentionLedger } from '../src/lib/storage/retention-ledger';
import { restoreIsolatedRetentionLedger } from './helpers/isolated-retention-ledger';
import { holdResultForJob } from '../src/lib/storage/retention-service';
import type { Job } from '../src/lib/queue/bullmq-engine';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';

describe('PR 0-A: Sandbox Signal Exits & Fail-Closed Guardrails', () => {
  describe('1. Sandbox Process Signal Termination Handling', () => {
    it('rejects with SandboxedProcessError when child is killed by SIGKILL', async () => {
      let caughtError: unknown = null;
      try {
        await executeSandboxedBinary('/bin/sh', ['-c', 'kill -9 $$']);
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeInstanceOf(SandboxedProcessError);
      const processError = caughtError as SandboxedProcessError;
      expect(processError.signal).toBe('SIGKILL');
      expect(processError.exitCode).toBeNull();
      expect(processError.message).toMatch(/signal SIGKILL/i);
    });

    it('rejects with SandboxedProcessError when child is killed by SIGSEGV', async () => {
      let caughtError: unknown = null;
      try {
        await executeSandboxedBinary('/bin/sh', ['-c', 'kill -11 $$']);
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeInstanceOf(SandboxedProcessError);
      const processError = caughtError as SandboxedProcessError;
      expect(processError.signal).toBe('SIGSEGV');
      expect(processError.exitCode).toBeNull();
      expect(processError.message).toMatch(/signal SIGSEGV/i);
    });

    it('rejects with SandboxedProcessError retaining signal name even when stderr is non-empty', async () => {
      let caughtError: unknown = null;
      try {
        await executeSandboxedBinary('/bin/sh', ['-c', 'echo "warning: missing resource" >&2; kill -11 $$']);
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeInstanceOf(SandboxedProcessError);
      const processError = caughtError as SandboxedProcessError;
      expect(processError.signal).toBe('SIGSEGV');
      expect(processError.exitCode).toBeNull();
      expect(processError.message).toContain('Process terminated by signal SIGSEGV');
      expect(processError.message).toContain('warning: missing resource');
    });

    it('rejects with SandboxedMemoryLimitError when child receives SIGKILL under memory limit', async () => {
      let caughtError: unknown = null;
      try {
        await executeSandboxedBinary('/bin/sh', ['-c', 'kill -9 $$'], {
          memoryLimitMb: 64,
        });
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeInstanceOf(SandboxedMemoryLimitError);
      const memError = caughtError as SandboxedMemoryLimitError;
      expect(memError.limitMb).toBe(64);
      expect(memError.message).toContain('64MB');
      expect(memError.signal).toBe('SIGKILL');
    });

    it('names SIGSEGV on the memory limit error of a child that faults under the limit, so a crash and a kill can be told apart', async () => {
      const error = await executeSandboxedBinary('/bin/sh', ['-c', 'kill -11 $$'], { memoryLimitMb: 64 }).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(SandboxedMemoryLimitError);
      expect((error as SandboxedMemoryLimitError).signal).toBe('SIGSEGV');
    });

    it('aborts process execution when AbortSignal triggers', async () => {
      const controller = new AbortController();
      const runPromise = executeSandboxedBinary('/bin/sleep', ['5'], {
        signal: controller.signal,
      });

      setTimeout(() => {
        controller.abort(new Error('Process cancelled by client'));
      }, 50);

      await expect(runPromise).rejects.toThrow('Process cancelled by client');
    });

    it('immediately rejects if AbortSignal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort(new Error('Pre-aborted signal'));

      await expect(
        executeSandboxedBinary('/bin/sleep', ['1'], {
          signal: controller.signal,
        })
      ).rejects.toThrow('Pre-aborted signal');
    });

    it('keeps the spawn error code of a binary that cannot be started, and leaves it unset for a program that exits with the same status', async () => {
      const missing = (await executeSandboxedBinary('/nonexistent/program', [], { networkIsolated: false }).catch((e: unknown) => e)) as SandboxedProcessError;
      expect(missing).toBeInstanceOf(SandboxedProcessError);
      expect(missing.exitCode).toBe(127);
      expect(missing.spawnErrorCode).toBe('ENOENT');
      const exited = (await executeSandboxedBinary('/bin/sh', ['-c', 'exit 127'], { networkIsolated: false }).catch((e: unknown) => e)) as SandboxedProcessError;
      expect(exited).toBeInstanceOf(SandboxedProcessError);
      expect(exited.exitCode).toBe(127);
      expect(exited.spawnErrorCode).toBeUndefined();
    });
  });

  describe('2. Native Engine Swallowed Error Elimination & No-Output Fail-Closed', () => {
    it('fails closed when LibreOffice execution completes without creating output file', async () => {
      // Mock soffice: answers the pool readiness probe (probe.txt) with a PDF, so the
      // pool is ready, but exits 0 without writing any output for the real document.
      const tempScriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-soffice-'));
      const mockScriptPath = path.join(tempScriptDir, 'mock-soffice.sh');
      const mockScript = [
        '#!/bin/sh',
        'outdir=""',
        'input=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "--outdir" ]; then outdir="$2"; shift; fi',
        '  input="$1"',
        '  shift',
        'done',
        'if [ "$(basename "$input")" = "probe.txt" ]; then',
        '  printf \'%%PDF-1.4\\n%%%%EOF\\n\' > "$outdir/probe.pdf"',
        'fi',
        'exit 0',
        '',
      ].join('\n');
      fs.writeFileSync(mockScriptPath, mockScript, { mode: 0o755 });

      const prevSoffice = process.env.SOFFICE_PATH;
      process.env.SOFFICE_PATH = mockScriptPath;

      try {
        // A readable package, so the input checks pass and the stand-in office program is what answers with no output.
        const dummyDoc = (await createZipArchive([{ filename: 'word/document.xml', buffer: Buffer.from('<w:document/>') }])).buffer;
        await expect(
          convertWithHeadlessOffice(dummyDoc, 'docx', 'pdf', { throwOnUnavailable: true }, 'sample.docx')
        ).rejects.toThrow(/LibreOffice execution completed without producing expected output file/);
      } finally {
        if (prevSoffice !== undefined) {
          process.env.SOFFICE_PATH = prevSoffice;
        } else {
          delete process.env.SOFFICE_PATH;
        }
        libreOfficePool.setSofficePath(null);
        try {
          fs.rmSync(tempScriptDir, { recursive: true, force: true });
        } catch {}
      }
    });

    it('forbids fallback to pure TypeScript engine when pdfStandard targets a non-PDF format or non-PDF/A standard', async () => {
      const dummyText = Buffer.from('Plain text document');
      await expect(
        executeWorkerConversion(dummyText, 'txt', 'docx', {
          pdfStandard: 'pdfa-1b',
        })
      ).rejects.toThrow(/pdfStandard/);
      await expect(
        executeWorkerConversion(dummyText, 'txt', 'pdf', {
          pdfStandard: 'pdfx-1a' as never,
        })
      ).rejects.toThrow(/pdfStandard/);
    });

    it('fails closed when input payload lacks both inputPath and inputBuffer (no Buffer.alloc(0) fake)', async () => {
      await expect(
        executeWorkerConversion({} as any, 'txt', 'pdf')
      ).rejects.toThrow(/neither inputPath nor inputBuffer provided|no valid inputBuffer or inputPath/);
    });

    it('attaches fallbackReason to result metadata when falling back due to EngineUnavailableError', async () => {
      // Force engine unavailability via environment override for deterministic behavior across environments
      const prevP7zip = process.env.P7ZIP_PATH;
      process.env.P7ZIP_PATH = '/nonexistent/7z';

      try {
        const zipRes = await createZipArchive([{ filename: 'test.txt', buffer: Buffer.from('hello') }]);
        const res = await executeWorkerConversion(zipRes.buffer, 'zip', 'tar', {}, 'archive.zip');

        expect(res.engineUsed).toBe('internal-fallback');
        expect(res.metadata).toBeDefined();
        expect(typeof res.metadata?.fallbackReason).toBe('string');
        expect(res.metadata?.fallbackReason).toMatch(/7-Zip|not installed/);
        expect(res.fallbackReason).toBe(res.metadata?.fallbackReason);
      } finally {
        if (prevP7zip !== undefined) {
          process.env.P7ZIP_PATH = prevP7zip;
        } else {
          delete process.env.P7ZIP_PATH;
        }
      }
    });

    it('re-enables libreOfficePool dynamically when a valid path is passed to setSofficePath', () => {
      libreOfficePool.setSofficePath(null);
      expect(libreOfficePool.isEnabled()).toBe(false);

      libreOfficePool.setSofficePath('/mock/bin/soffice');
      expect(libreOfficePool.isEnabled()).toBe(true);

      libreOfficePool.setSofficePath(null);
      expect(libreOfficePool.isEnabled()).toBe(false);
    });

    it('aborts LibreOffice pool execution when AbortSignal triggers', async () => {
      const controller = new AbortController();
      controller.abort(new Error('Pool request cancelled by client'));

      await expect(
        libreOfficePool.convert(
          Buffer.from('sample content'),
          'docx',
          'pdf',
          { signal: controller.signal },
          'test.docx'
        )
      ).rejects.toThrow('Pool request cancelled by client');
    });
  });

  describe('3. OCI Worker Multi-Stage Task Rejection & Signal Propagation', () => {
    it('executes multi-stage pipeline tasks now that Phase 3 DAG orchestration has landed', async () => {
      const mockJob = {
        id: 'job-multi-task-123',
        data: {
          jobId: 'job-multi-task-123',
          originalFilename: 'data.csv',
          sourceFormat: 'csv',
          targetFormat: 'yaml',
          fileSize: 1024,
          inputBufferBase64: Buffer.from('name,score\nAlice,100\nBob,95\n').toString('base64'),
          options: {},
          tasks: [
            { name: 'step1', operation: 'convert', targetFormat: 'json' },
            { name: 'step2', operation: 'convert', targetFormat: 'yaml' },
          ],
        },
        signal: new AbortController().signal,
        log: vi.fn().mockResolvedValue(undefined),
        updateProgress: vi.fn().mockResolvedValue(undefined),
      } as unknown as Job<ConversionJobData, ConversionJobResult>;

      // Execute worker job processor
      const res = await (ociWorker as any).processor(mockJob);
      expect(res.status).toBe('completed');
      expect(res.filename).toMatch(/\.yaml$/i);
    });

    it('allows single-stage jobs through worker and cleans up on completion', async () => {
      const mockJob = {
        id: 'job-single-task-123',
        data: {
          jobId: 'job-single-task-123',
          originalFilename: 'document.txt',
          sourceFormat: 'txt',
          targetFormat: 'zip',
          fileSize: 20,
          inputBufferBase64: Buffer.from('Single stage test').toString('base64'),
          options: {},
          tasks: [{ name: 'step1', operation: 'convert', targetFormat: 'zip' }],
        },
        signal: new AbortController().signal,
        log: vi.fn().mockResolvedValue(undefined),
        updateProgress: vi.fn().mockResolvedValue(undefined),
      } as unknown as Job<ConversionJobData, ConversionJobResult>;

      const result = await (ociWorker as any).processor(mockJob);
      expect(result.status).toBe('completed');
      expect(result.filename).toBe('document.zip');
    });

    it('respects single-stage task targetFormat and options in ociWorker', async () => {
      const mockJob = {
        id: 'job-single-task-options',
        data: {
          jobId: 'job-single-task-options',
          originalFilename: 'document.txt',
          sourceFormat: 'txt',
          targetFormat: 'zip',
          fileSize: 20,
          inputBufferBase64: Buffer.from('Testing single task options').toString('base64'),
          options: {},
          tasks: [
            {
              name: 'ocr-step',
              operation: 'ocr',
              targetFormat: 'zip',
              options: { customDpi: 300 },
            },
          ],
        },
        signal: new AbortController().signal,
        log: vi.fn().mockResolvedValue(undefined),
        updateProgress: vi.fn().mockResolvedValue(undefined),
      } as unknown as Job<ConversionJobData, ConversionJobResult>;

      const result = await (ociWorker as any).processor(mockJob);
      expect(result.status).toBe('completed');
      expect(result.filename).toBe('document.zip');
    });

    it('ends the hold on the storageKey upload input only when the worker job permanently fails on the final attempt', async () => {
      const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-signal-exit-holds-'));
      setRetentionLedger(new FileRetentionLedger(ledgerDir));
      const key = 'uploads/job-retry/input.txt';
      const heldBy = async () => Object.keys((await getRetentionLedger().get(key))?.holds ?? {});
      const emitter = new EventEmitter();
      attachInputCleanupOnCompletion(emitter as any);

      try {
        await holdResultForJob(key, 'job-retry');

        // Retry attempt 1 of 3: Should NOT release yet
        emitter.emit('failed', {
          id: 'job-retry',
          data: { storageKey: key },
          opts: { attempts: 3 },
          attemptsMade: 1,
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(await heldBy()).toEqual(['job-retry']);

        // Final attempt 3 of 3: SHOULD release
        emitter.emit('failed', {
          id: 'job-retry',
          data: { storageKey: key },
          opts: { attempts: 3 },
          attemptsMade: 3,
        });
        await vi.waitFor(async () => expect(await heldBy()).toEqual([]));
      } finally {
        restoreIsolatedRetentionLedger();
        fs.rmSync(ledgerDir, { recursive: true, force: true });
      }
    });
  });
});
