import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { currentEnv } from '../config/env-parse';
import { createLogger } from '../logger';
import { rethrowSandboxUnavailable } from '../security/process-sandbox';
import { launchSandboxedBinary } from '../security/sandbox-launcher';
import type { BitonalRaster } from './ccitt-g4';
import { maxInputPixels } from './image-input-limits';
import type { PdfImagePlan } from './pdf-image-xobject';
import { segmentHeaderAt } from './pdf-jbig2-guard';
import { resolveBinaryPath } from './pdf-postprocess/utils';

/**
 * Lossless JBIG2 generic-region PDF fragment encoder backed by Debian `jbig2` (jbig2enc, Apache-2.0).
 *
 * Always invokes `jbig2 -p <input.pbm>` (NEVER `-s` symbol-dictionary mode, which performs lossy
 * cross-glyph substitution). Produces a self-contained PDF `/JBIG2Decode` stream with no `/JBIG2Globals`
 * dictionary and keeps JBIG2 strictly when smaller than CCITT G4 / PNG Flate and permitted by PDF/A rules
 * (forbidden in PDF/A-1b, allowed in PDF/A-2b/3b and plain PDF).
 */

const log = createLogger('conversions/jbig2-encode');

export const JBIG2_MIN_SOURCE_BYTES = 4096;
export const JBIG2_TIMEOUT_MS = 15_000;
export const JBIG2_MEMORY_LIMIT_MB = 512;

const BITS_PER_BYTE = 8;
const PAGE_INFORMATION_SEGMENT = 48;
const PAGE_INFORMATION_MIN_BYTES = 19;
const PAGE_HEIGHT_OFFSET = 4;
const UNKNOWN_HEIGHT = 0xffffffff;
const MAX_SEGMENTS_WALKED = 64;
const JBIG2_CANDIDATE_PATHS = ['/usr/bin/jbig2', '/usr/local/bin/jbig2', '/opt/homebrew/bin/jbig2'];

export interface EncodeJbig2Options {
  /** Strict byte ceiling for the encoded JBIG2 stream; streams larger than this are rejected. */
  maxBytes: number;
  signal?: AbortSignal;
}

export interface RefineJbig2Options {
  /** Must be false when emitting PDF/A-1b (ISO 19005-1 forbids `/JBIG2Decode`). Defaults to true. */
  allowJbig2?: boolean;
  signal?: AbortSignal;
  /** Optional explicit bitonal raster if not carried on `plan.bitonalRaster`. */
  raster?: BitonalRaster;
}

/** True unless `EASYCONVERT_PDF_JBIG2=off` disables lossless JBIG2 encoding. */
export function isJbig2Enabled(): boolean {
  return currentEnv().EASYCONVERT_PDF_JBIG2 !== 'off';
}

/** Locates the `jbig2` binary via `JBIG2_PATH`, standard system directories, or `PATH`. */
export function getJbig2BinaryPath(): string | null {
  return resolveBinaryPath('JBIG2_PATH', JBIG2_CANDIDATE_PATHS, 'jbig2');
}

/**
 * Converts a `BitonalRaster` (`1 = white, 0 = black`, MSB-first) into Netpbm `P4` (`1 = black, 0 = white`)
 * for `jbig2 -p`, clearing unused trailing bit positions in the final byte of each row to white (0).
 */
export function encodeBitonalRasterToPbm(raster: BitonalRaster): Buffer {
  const { width, height, data } = raster;
  const rowBytes = Math.ceil(width / BITS_PER_BYTE);
  const header = Buffer.from(`P4\n${width} ${height}\n`, 'ascii');
  const pbm = Buffer.allocUnsafe(header.length + rowBytes * height);
  header.copy(pbm, 0);

  const tailBits = width & 7;
  const tailMask = tailBits === 0 ? 0xff : (0xff << (BITS_PER_BYTE - tailBits)) & 0xff;
  let dst = header.length;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      let inverted = ~data[rowStart + x] & 0xff;
      if (x === rowBytes - 1) {
        inverted &= tailMask;
      }
      pbm[dst++] = inverted;
    }
  }
  return pbm;
}

/**
 * Verifies that `data` is a well-formed self-contained JBIG2 PDF fragment whose Page Information
 * Segment (ITU-T T.88 type 48) declares exact `expectedWidth` x `expectedHeight` dimensions and
 * whose walked segments do not run past the buffer (matching `pdf-jbig2-guard.ts`).
 */
export function validateJbig2Fragment(data: Buffer, expectedWidth: number, expectedHeight: number): boolean {
  if (data.length === 0) return false;
  let at = 0;
  let matchedPageInfo = false;
  for (let walked = 0; walked < MAX_SEGMENTS_WALKED && at < data.length; walked += 1) {
    const header = segmentHeaderAt(data, at);
    if (header === null || header.dataStart + header.dataLength > data.length) {
      return false;
    }
    if (header.type === PAGE_INFORMATION_SEGMENT) {
      if (header.dataLength < PAGE_INFORMATION_MIN_BYTES) return false;
      const width = data.readUInt32BE(header.dataStart);
      const height = data.readUInt32BE(header.dataStart + PAGE_HEIGHT_OFFSET);
      if (height === UNKNOWN_HEIGHT || width !== expectedWidth || height !== expectedHeight) {
        return false;
      }
      matchedPageInfo = true;
    }
    at = header.dataStart + header.dataLength;
  }
  return matchedPageInfo;
}

function isValidBitonalRaster(raster: BitonalRaster): boolean {
  const { width, height, data } = raster;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return false;
  if (width * height > maxInputPixels()) return false;
  return data.length === Math.ceil(width / BITS_PER_BYTE) * height;
}

/**
 * Encodes `raster` losslessly as a self-contained PDF JBIG2 fragment using sandboxed `jbig2 -p`.
 * Returns `null` when JBIG2 is disabled, unavailable, fails, times out, produces invalid segments,
 * or exceeds `options.maxBytes`. Rethrows `SandboxUnavailableError` (fail-closed confinement).
 */
export async function encodeJbig2Lossless(
  raster: BitonalRaster,
  options: EncodeJbig2Options
): Promise<Uint8Array | null> {
  if (!isJbig2Enabled()) return null;
  if (!Number.isFinite(options.maxBytes) || options.maxBytes < 1) return null;
  if (!isValidBitonalRaster(raster)) return null;

  const jbig2Bin = getJbig2BinaryPath();
  if (!jbig2Bin) return null;

  const maxBytes = Math.floor(options.maxBytes);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert_jbig2_'));
  const inPbmPath = path.join(workDir, 'in.pbm');
  try {
    fs.writeFileSync(inPbmPath, encodeBitonalRasterToPbm(raster), { mode: 0o600 });
    const result = await launchSandboxedBinary(jbig2Bin, ['-p', inPbmPath], {
      cwd: workDir,
      workDir,
      readDirs: [],
      timeoutMs: JBIG2_TIMEOUT_MS,
      memoryLimitMb: JBIG2_MEMORY_LIMIT_MB,
      maxBuffer: maxBytes,
      expectedOutputBytes: maxBytes,
      networkIsolated: true,
      signal: options.signal,
    });
    const output = result.stdout;
    if (output.length === 0 || output.length > maxBytes) {
      return null;
    }
    if (!validateJbig2Fragment(output, raster.width, raster.height)) {
      log.debug('[jbig2] Discarding JBIG2 output that failed segment header validation.');
      return null;
    }
    return new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
  } catch (err: unknown) {
    rethrowSandboxUnavailable(err);
    if (options.signal?.aborted) throw options.signal.reason ?? err;
    log.debug('[jbig2] Falling back to CCITT G4 / Flate after JBIG2 encoder failure.', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Best-effort temporary workspace cleanup.
    }
  }
}

/**
 * Refines a bitonal `PdfImagePlan` (CCITT G4 or Flate) with lossless JBIG2 when enabled, allowed
 * by conformance (`allowJbig2 !== false`), large enough to amortize subprocess startup (`>= 4096 B`),
 * and strictly smaller than `plan.data.length`.
 */
export async function refineBitonalPlanWithJbig2(
  plan: PdfImagePlan | null,
  options: RefineJbig2Options = {}
): Promise<PdfImagePlan | null> {
  if (plan === null) return null;
  if (options.allowJbig2 === false || !isJbig2Enabled()) return plan;
  if (plan.encoding === 'jbig2' || plan.data.length < JBIG2_MIN_SOURCE_BYTES) return plan;

  const raster: BitonalRaster | null =
    options.raster ?? (plan.bitonalRaster ? { width: plan.width, height: plan.height, data: plan.bitonalRaster } : null);
  if (raster === null || raster.width * raster.height > maxInputPixels()) return plan;

  const jbig2Bytes = await encodeJbig2Lossless(raster, {
    maxBytes: plan.data.length - 1,
    signal: options.signal,
  });
  if (jbig2Bytes === null || jbig2Bytes.length >= plan.data.length) {
    return plan;
  }
  return {
    ...plan,
    encoding: 'jbig2',
    bitsPerComponent: 1,
    colors: 1,
    data: jbig2Bytes,
  };
}
