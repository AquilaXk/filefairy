import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxedExecutionOptions } from '../src/lib/security/process-sandbox';
import { PdfPostprocessError, SandboxUnavailableError } from '../src/lib/types';
import { QPDF_MEMORY_LIMIT_MB } from '../src/lib/conversions/pdf-postprocess/qpdf-run';

/**
 * Every qpdf the compression starts runs under the signal of the job and inside the time left to its deadline: the check that decides
 * whether the input is already clean, the question whether qpdf lists the pages, and the lossless rewrite that follows a failed check, as
 * well as the first rewrite. The runs are recorded at the two places that start a program (the launcher that holds the qpdf jobs and the
 * sandbox), so what is read is what the sandbox would be given, whatever the programs would have printed.
 */

const launched: Array<{ args: string[]; options: SandboxedExecutionOptions }> = [];
const ghostscript: Array<{ args: string[]; options: SandboxedExecutionOptions }> = [];
const executed: Array<{ args: string[]; options: SandboxedExecutionOptions }> = [];

vi.mock('../src/lib/conversions/pdf-postprocess/qpdf-runner', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/conversions/pdf-postprocess/qpdf-runner')>();
  const sandbox = await import('../src/lib/security/process-sandbox');
  return {
    ...original,
    launchQpdf: vi.fn(async (_binary: string, args: string[], options: SandboxedExecutionOptions) => {
      launched.push({ args, options });
      // As the launcher does: a run that is asked for after the job was stopped is not started.
      if (options.signal?.aborted) throw options.signal.reason;
      // `qpdf --check` reports the input damaged, which sends the compression to its last, lossless rewrite.
      if (args.includes('--check')) throw new sandbox.SandboxedProcessError('damaged', 2, 'damaged');
      // A "document" that is no smaller than the input, so that the profile gains nothing and the later steps run.
      return { stdout: Buffer.from(STAND_IN_PDF), stderr: Buffer.alloc(0), exitCode: 0, durationMs: 0, sandboxed: true, sandboxType: 'host' };
    }),
  };
});

vi.mock('../src/lib/security/process-sandbox', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/security/process-sandbox')>();
  return {
    ...original,
    executeSandboxedBinary: vi.fn(async (_binary: string, args: string[], options: SandboxedExecutionOptions) => {
      executed.push({ args, options });
      if (options.signal?.aborted) throw options.signal.reason;
      // `qpdf --check` reports the input damaged, which sends the compression to its last, lossless rewrite.
      throw new original.SandboxedProcessError('damaged', 2, 'damaged');
    }),
  };
});

/** A one-page PDF written by hand, with a classic cross-reference table: the compression opens it, and no program reads it here. */
function bareOnePagePdf(): string {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Resources << >> >>'];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefAt = body.length;
  const entries = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  return `${body}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
}

const STAND_IN_PDF = bareOnePagePdf();

vi.mock('../src/lib/security/sandbox-launcher', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/security/sandbox-launcher')>();
  return {
    ...original,
    // Ghostscript writes the document to the file it is given; other calls (e.g. qpdf --check) delegate to executeSandboxedBinary as when no helper is ready.
    launchSandboxedBinary: vi.fn(async (binary: string, args: string[], options: SandboxedExecutionOptions) => {
      const outputArg = args.find((arg) => arg.startsWith('-sOutputFile='));
      if (!outputArg) {
        const sandbox = await import('../src/lib/security/process-sandbox');
        return sandbox.executeSandboxedBinary(binary, args, options);
      }
      ghostscript.push({ args, options });
      if (options.signal?.aborted) throw options.signal.reason;
      const output = outputArg.slice('-sOutputFile='.length);
      fs.writeFileSync(output, STAND_IN_PDF);
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0, durationMs: 0, sandboxed: true, sandboxType: 'host' };
    }),
  };
});

vi.mock('../src/lib/conversions/pdf-postprocess/gs-path', () => ({ getGhostscriptBinaryPath: () => '/usr/bin/gs' }));
const DEADLINE_MS = 8_000;

describe('the qpdf steps of the PDF compression', () => {
  beforeEach(() => {
    launched.length = 0;
    executed.length = 0;
    ghostscript.length = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function compressWith(run: { signal?: AbortSignal; remainingMs?: number }, profile: 'archive' | 'web' = 'web') {
    const { compressPdf } = await import('../src/lib/conversions/pdf-postprocess/compress');
    return compressPdf(Buffer.from(STAND_IN_PDF), { profile }, {}, run);
  }

  it('runs every qpdf under the signal of the job and inside the time left to its deadline', async () => {
    const controller = new AbortController();
    await compressWith({ signal: controller.signal, remainingMs: DEADLINE_MS });
    const runs = [...launched, ...executed, ...ghostscript];
    // Ghostscript's rewrite, the page listing, the lossless rewrite it is compared with, and the check.
    expect(runs.length).toBe(4);
    expect(launched.map((run) => run.args.includes('--compress-streams=y'))).toContain(true);
    expect(launched.filter((run) => run.args.includes('--check')).map((run) => run.args)).toEqual([
      expect.arrayContaining(['--check']),
    ]);
    for (const { args, options } of runs) {
      // The limit handed to the step, not a measured time: it may not reach past the deadline of the job.
      expect(Math.min(options.timeoutMs ?? Infinity, DEADLINE_MS), `timeout of qpdf ${args.join(' ')}`).toBe(options.timeoutMs);
      expect(options.signal, `signal of qpdf ${args.join(' ')}`).toBeDefined();
      expect(options.signal!.aborted).toBe(false);
    }
    controller.abort(new Error('job cancelled'));
    for (const { args, options } of runs) expect(options.signal!.aborted, `abort reaches qpdf ${args.join(' ')}`).toBe(true);
  });

  it('starts no qpdf after the signal fired, and none after the deadline passed', async () => {
    const aborted = new AbortController();
    aborted.abort(new Error('job cancelled'));
    await expect(compressWith({ signal: aborted.signal, remainingMs: DEADLINE_MS })).rejects.toThrow('job cancelled');
    expect([...launched, ...executed, ...ghostscript].every((run) => run.options.signal?.aborted)).toBe(true);

    launched.length = 0;
    executed.length = 0;
    ghostscript.length = 0;
    await expect(compressWith({ remainingMs: 0 })).rejects.toBeInstanceOf(PdfPostprocessError);
    expect([...launched, ...executed, ...ghostscript]).toEqual([]);
  });

  it('runs the check under the memory limit of the other qpdf runs, not the default of the sandbox', async () => {
    await compressWith({ remainingMs: DEADLINE_MS });
    expect(launched.filter((run) => run.args.includes('--check')).map((run) => run.options.memoryLimitMb)).toEqual([
      QPDF_MEMORY_LIMIT_MB,
    ]);
    expect(launched.map((run) => run.options.memoryLimitMb)).toEqual(launched.map(() => QPDF_MEMORY_LIMIT_MB));
  });

  it('does not take a sandbox that cannot be made for a damaged input: the check fails closed', async () => {
    const runner = await import('../src/lib/conversions/pdf-postprocess/qpdf-runner');
    const launch = vi.mocked(runner.launchQpdf);
    const original = launch.getMockImplementation()!;
    launch.mockImplementation(async (binary, args, options) => {
      if (!args.includes('--check')) return original(binary, args, options);
      launched.push({ args, options: options ?? {} });
      throw new SandboxUnavailableError('no namespace for the check');
    });
    try {
      await expect(compressWith({ remainingMs: DEADLINE_MS })).rejects.toBeInstanceOf(SandboxUnavailableError);
      // The lossless rewrite is the one Ghostscript's result was compared with, made before the check; the refusal starts no other.
      expect(launched.filter((run) => run.args.includes('--compress-streams=y'))).toHaveLength(1);
    } finally {
      launch.mockImplementation(original);
    }
  });

  it('does not take a lossless rewrite that cannot be sandboxed for a candidate that failed: the host cannot confine its programs', async () => {
    const runner = await import('../src/lib/conversions/pdf-postprocess/qpdf-runner');
    const launch = vi.mocked(runner.launchQpdf);
    const original = launch.getMockImplementation()!;
    launch.mockImplementation(async (binary, args, options) => {
      if (!args.includes('--compress-streams=y')) return original(binary, args, options);
      throw new SandboxUnavailableError('no namespace for the rewrite');
    });
    try {
      await expect(compressWith({ remainingMs: DEADLINE_MS })).rejects.toThrow('no namespace for the rewrite');
      // The check of the input is never reached once the rewrite has refused.
      expect(launched.filter((run) => run.args.includes('--check'))).toHaveLength(0);
    } finally {
      launch.mockImplementation(original);
    }
  });

  it('keeps the Ghostscript result when the lossless rewrite it is compared with fails', async () => {
    const runner = await import('../src/lib/conversions/pdf-postprocess/qpdf-runner');
    const launch = vi.mocked(runner.launchQpdf);
    const original = launch.getMockImplementation()!;
    launch.mockImplementation(async (binary, args, options) => {
      if (!args.includes('--compress-streams=y')) return original(binary, args, options);
      throw new PdfPostprocessError('qpdf could not rewrite the document');
    });
    try {
      // The stand-in Ghostscript writes the input again, so the document comes back unchanged; the failed candidate is not an error.
      const result = await compressWith({ remainingMs: DEADLINE_MS });
      expect(result.optimized).toBe(false);
    } finally {
      launch.mockImplementation(original);
    }
  });

  it('does not take a check that ended because the job was cancelled for a damaged input', async () => {
    const controller = new AbortController();
    const runner = await import('../src/lib/conversions/pdf-postprocess/qpdf-runner');
    const launch = vi.mocked(runner.launchQpdf);
    const original = launch.getMockImplementation()!;
    launch.mockImplementation(async (binary, args, options) => {
      if (!args.includes('--check')) return original(binary, args, options);
      launched.push({ args, options: options ?? {} });
      controller.abort(new Error('job cancelled'));
      throw controller.signal.reason;
    });
    try {
      await expect(compressWith({ signal: controller.signal, remainingMs: DEADLINE_MS })).rejects.toThrow('job cancelled');
      // Nothing is started after the cancel: not the lossless rewrite the damaged-input path would run.
      expect(launched.filter((run) => run.args.includes('--compress-streams=y'))).toHaveLength(1);
    } finally {
      launch.mockImplementation(original);
    }
  });
});
