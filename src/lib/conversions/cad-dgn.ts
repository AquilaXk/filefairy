import fs from 'node:fs';
import path from 'node:path';
import { endOfRun, recordEngineOutput } from '../engine-output';
import {
  CadGeometryError,
  CpuTaskTimeoutError,
  EngineUnavailableError,
  UnprocessableCadInputError,
  type ConversionOptions,
} from '../types';
import {
  SandboxedBufferLimitError,
  SandboxedMemoryLimitError,
  SandboxedProcessError,
  SandboxedTimeoutError,
  cleanupWorkerSandboxDir,
  createWorkerSandboxDir,
  rethrowSandboxUnavailable,
} from '../../worker/sandbox';
import { launchSandboxedBinary } from '../security/sandbox-launcher';
import { readSandboxOutputIfPresent } from '../security/sandbox-output';
import { isDgnV7, isDgnV8 } from '../format-signatures';
import { resolveNativeBinary } from '../../worker/engines-binary';
import { assertDxfDocument } from './cad-dwg';
import { stageTimeoutMs, type JobDeadlined } from './job-time';

/**
 * DGN input. The engine has no DGN decoder of its own: the pinned `cadkit` program, built from one commit as an unmodified
 * separate program, reads the V7 design file or the V8 compound file and writes an ASCII DXF, which the DXF path draws. The
 * input is refused before the program starts when its bytes are neither a V7 design file nor a V8 compound file holding the
 * `Dgn~H` stream, and the DXF the program writes is checked to be well formed before the DXF path reads it. Damaged files are
 * what the program is exposed to, so it runs in the process sandbox with a time, memory, output and file-size limit and
 * without a network, with its own limits on input size, decompressed data and object count, and the DXF is read without
 * following a link.
 */

const READER_NAME = 'cadkit';
/** One drawing may take this long in the reader; the job's own deadline can shorten it. */
const READER_DEFAULT_TIMEOUT_MS = 120_000;
/** The reader holds the whole drawing in memory; this is above what the drawings of the corpus need by a wide margin. */
export const READER_MEMORY_LIMIT_MB = 2048;
/** The largest DXF accepted: the DXF reader holds it as one string, which V8 caps near 512 MB. */
export const READER_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
/** Its messages go to the error stream, one line per fault in a damaged file. */
export const READER_MAX_DIAGNOSTIC_BYTES = 4 * 1024 * 1024;
/** The reader's own limit on the design file, and on what its compressed pages may expand to. */
export const READER_MAX_INPUT_BYTES = 256 * 1024 * 1024;
export const READER_MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
/** The most elements and records a drawing may decode to. The public GDAL files decode to well under it. */
export const READER_MAX_OBJECTS = 1_000_000;
const INPUT_NAME = 'input.dgn';
const OUTPUT_NAME = 'output.dxf';
export const SHELL_NOT_EXECUTABLE = 126;
export const SHELL_NOT_FOUND = 127;
const LIMIT_ERROR_LINE = /^error:(?:.*:)? limit exceeded:/m;

export type DgnReaderOptions = Pick<ConversionOptions, 'signal' | 'timeoutMs'> & JobDeadlined;

/** The generation of a DGN design file, from the bytes at its start. */
export type DgnVersion = 'V7' | 'V8';

/**
 * The generation of a DGN from its header, or null when the bytes are no DGN: V7 opens with `08 09 FE 02`, V8 is a compound
 * file whose root storage holds the `Dgn~H` header stream. Extension and container alone are never trusted.
 */
export function identifyDgnVersion(header: Buffer): DgnVersion | null {
  if (isDgnV7(header)) return 'V7';
  if (isDgnV8(header)) return 'V8';
  return null;
}

/** The generation of a DGN the reader decodes; a 400 for bytes that are no DGN at all. */
export function assertReadableDgn(input: Buffer): DgnVersion {
  const version = identifyDgnVersion(input);
  if (version === null) {
    throw new CadGeometryError('The file is not a DGN drawing: it has neither the V7 design file header nor the V8 compound-file DGN streams.');
  }
  return version;
}

function readerBinary(): string {
  const binary = resolveNativeBinary('cadkit');
  if (binary === null) {
    throw new EngineUnavailableError(READER_NAME, 'cadkit (DGN reader) is not installed or not in PATH');
  }
  return binary;
}

function toReaderError(error: unknown, timeoutMs: number): unknown {
  rethrowSandboxUnavailable(error);
  if (error instanceof SandboxedTimeoutError) return new CpuTaskTimeoutError('DGN reader', timeoutMs);
  // The sandbox reports a signal SIGSEGV or SIGKILL of a memory-limited process as a memory error: running out of the limit and
  // crashing on a damaged file look the same to it, and the message says both.
  if (error instanceof SandboxedMemoryLimitError) return new UnprocessableCadInputError('The DGN reader ran out of memory or crashed on this drawing.');
  if (error instanceof SandboxedBufferLimitError) {
    if (error.kind === 'file-size') return new UnprocessableCadInputError('The drawing is larger than the DGN reader may write.');
    return new UnprocessableCadInputError('The DGN reader printed more diagnostics than the limit allows: the drawing is damaged.');
  }
  if (error instanceof SandboxedProcessError) {
    if (error.exitCode === SHELL_NOT_FOUND || error.exitCode === SHELL_NOT_EXECUTABLE) {
      return new EngineUnavailableError(READER_NAME, 'cadkit (DGN reader) could not be started');
    }
    recordEngineOutput(READER_NAME, 'read', error.stderr);
    if (LIMIT_ERROR_LINE.test(error.stderr)) {
      return new UnprocessableCadInputError('The DGN drawing exceeds the reader limits (input size, decompressed data or object count).');
    }
    return new UnprocessableCadInputError(`The DGN reader could not read this drawing: ${endOfRun(error)}.`);
  }
  return error;
}

/** The reader arguments: its bounds on the input, decompressed pages and object count, then the conversion. */
export function dgnReaderArguments(inputPath: string, outputPath: string): string[] {
  return [
    '--max-input-bytes',
    String(READER_MAX_INPUT_BYTES),
    '--max-decompressed-bytes',
    String(READER_MAX_DECOMPRESSED_BYTES),
    '--max-objects',
    String(READER_MAX_OBJECTS),
    'convert',
    inputPath,
    outputPath,
  ];
}

/**
 * Converts a DGN to an ASCII DXF with the pinned reader and returns the DXF, checked to be well formed. Fails with a 400 for
 * bytes that are no DGN, a typed 422 for a drawing the reader refuses or its limits exceed, a typed timeout when it overruns
 * its time, and an engine-unavailable error (503, retried on another worker) when the program is missing. Never returns an
 * estimate: a failed read is an error.
 */
export async function convertDgnToDxf(input: Buffer, options: DgnReaderOptions = {}): Promise<Buffer> {
  assertReadableDgn(input);
  const binary = readerBinary();
  const timeoutMs = stageTimeoutMs(options, READER_DEFAULT_TIMEOUT_MS);
  const sandboxDir = createWorkerSandboxDir();
  try {
    const inputPath = path.join(sandboxDir, INPUT_NAME);
    const outputPath = path.join(sandboxDir, OUTPUT_NAME);
    fs.writeFileSync(inputPath, input, { mode: 0o600 });
    try {
      await launchSandboxedBinary(binary, dgnReaderArguments(inputPath, outputPath), {
        cwd: sandboxDir,
        workDir: sandboxDir,
        timeoutMs,
        maxBuffer: READER_MAX_DIAGNOSTIC_BYTES,
        maxFileSize: READER_MAX_OUTPUT_BYTES,
        memoryLimitMb: READER_MEMORY_LIMIT_MB,
        networkIsolated: true,
        signal: options.signal,
        expectedOutputBytes: 0,
        autoStart: false,
      });
    } catch (error) {
      throw toReaderError(error, timeoutMs);
    }
    const dxf = readSandboxOutputIfPresent(outputPath, (size) => {
      if (size >= READER_MAX_OUTPUT_BYTES) throw new UnprocessableCadInputError('The drawing is larger than the DGN reader may write.');
    });
    if (dxf === null) throw new UnprocessableCadInputError('The DGN reader wrote no drawing from this file.');
    assertDxfDocument(dxf, 'DGN reader');
    return dxf;
  } finally {
    cleanupWorkerSandboxDir(sandboxDir);
  }
}
