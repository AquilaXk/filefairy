/**
 * Job server for the corpus runner, run as a child process (`node --import tsx bench/realworld/child.ts`). It takes one
 * job at a time over IPC, converts through the dispatcher the worker runs, checks the output and answers with the facts the
 * parent turns into a verdict. A crash of this process or a job past its deadline is handled by the parent.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dispatchConversion } from '../../src/lib/conversions/dispatch';
import { JOB_DEADLINE_AT } from '../../src/lib/conversions/job-time';
import { startSandboxLauncher, stopSandboxLauncher } from '../../src/lib/security/sandbox-launcher';
import { ConversionFailedError, CpuTaskTimeoutError } from '../../src/lib/types';
import type { WorkerEngineOptions } from '../../src/worker/worker-types';
import { outputProblem } from './output-check';
import { exitSummary, type ErrorFacts } from './verdict';

export interface JobRequest {
  id: number;
  path: string;
  name: string;
  format: string;
  target: string;
  /** The corpus manifest marks the file as having no content, so zero bytes are its right output. */
  emptyInput?: boolean;
  /** Wall-clock deadline for the job in milliseconds, passed to the conversion budget. */
  deadlineMs?: number;
}

export type JobReply =
  | { id: number; kind: 'ok'; bytes: number; ms: number; rssBytes?: number }
  | { id: number; kind: 'bad-output'; bytes: number; ms: number; reason: string; rssBytes?: number }
  | { id: number; kind: 'error'; ms: number; facts: ErrorFacts; name: string; message: string; exit: string | null; rssBytes?: number };

/** Tool paths the parent resolved; an empty value means the validator for that kind is not run. */
const PDFINFO = process.env.REALWORLD_PDFINFO ?? '';
const IDENTIFY = process.env.REALWORLD_IDENTIFY ?? '';

function errorFacts(error: unknown): ErrorFacts {
  const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : null;
  return { typed: error instanceof ConversionFailedError || status !== null, status };
}

async function runJob(job: JobRequest): Promise<JobReply> {
  const started = performance.now();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'realworld-'));
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    let options: WorkerEngineOptions = {};
    if (job.deadlineMs !== undefined) {
      const controller = new AbortController();
      const abortDelayMs = Math.max(1000, job.deadlineMs - 2000);
      deadlineTimer = setTimeout(() => {
        controller.abort(new CpuTaskTimeoutError(`.${job.format} to .${job.target} conversion`, job.deadlineMs!));
      }, abortDelayMs);
      deadlineTimer.unref?.();
      options = { [JOB_DEADLINE_AT]: Date.now() + job.deadlineMs, signal: controller.signal } as WorkerEngineOptions;
    }
    const result = await dispatchConversion(fs.readFileSync(job.path), job.format, job.target, options, job.name);
    const ms = performance.now() - started;
    const problem = await outputProblem(result.buffer, job.target, workDir, { mimeType: result.mimeType, pdfinfo: PDFINFO, identify: IDENTIFY, emptyInput: job.emptyInput === true });
    const rssBytes = process.memoryUsage.rss();
    if (problem !== null) return { id: job.id, kind: 'bad-output', bytes: result.buffer.length, ms, reason: problem, rssBytes };
    return { id: job.id, kind: 'ok', bytes: result.buffer.length, ms, rssBytes };
  } catch (error) {
    const ms = performance.now() - started;
    const message = error instanceof Error ? error.message : String(error);
    const name = error instanceof Error ? error.name : typeof error;
    return { id: job.id, kind: 'error', ms, facts: errorFacts(error), name, message: message.slice(0, 500), exit: exitSummary(error), rssBytes: process.memoryUsage.rss() };
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

process.on('message', (job: JobRequest) => {
  void runJob(job).then((reply) => process.send?.(reply));
});
process.on('disconnect', () => stopSandboxLauncher());
process.on('exit', () => stopSandboxLauncher());
// Boot the small launcher helper while this child is freshly started (~60 MB RSS), before large jobs inflate it.
// Disable idle eviction (`idleMs: 0`) so a >60 s non-launcher job (e.g. OCR/PDF/sharp) never kills the helper mid-shard.
void startSandboxLauncher({ idleMs: 0 })
  .catch(() => false)
  .finally(() => {
    process.send?.({ ready: true });
  });
