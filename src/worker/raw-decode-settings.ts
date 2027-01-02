import { availableCpus } from '../lib/workers/available-cpus';
import { isHighEfficiencyNef } from './raw-nef-compression';
import { SandboxedProcessError } from './sandbox';

/** Settings of the native RAW decode (`dcraw_emu`, run in the process sandbox by `convertWithNativeRaw`). */
export const RAW_DECODE_DEFAULT_TIMEOUT_MS = 120_000;
export const RAW_DECODE_MAX_TIMEOUT_MS = 600_000;
/** Address-space ceiling for the decoder: room for the largest sensor plus LibRaw's working buffers. */
export const RAW_DECODE_MEMORY_LIMIT_MB = 4096;
export const RAW_DECODE_UNRECOGNIZED_PATTERN = /unsupported file format|not raw file/i;
/** dcraw_emu: write a TIFF (-T) with 16-bit samples (-6), camera white balance (-w) in sRGB (-o 1). */
export const RAW_DECODE_FLAGS: readonly string[] = ['-T', '-6', '-w', '-o', '1'];
/** dcraw_emu: write an 8-bit sRGB TIFF (-T without -6) for strictly 8-bit output targets. */
export const RAW_DECODE_FLAGS_8BIT: readonly string[] = ['-T', '-w', '-o', '1'];
/**
 * Strictly 8-bit image targets that do not benefit from 16-bit intermediate TIFF samples.
 * JPEG (`jpg`/`jpeg`) keeps `-6` (16-bit) so high-bit-depth sensors (such as 14-bit Canon CR3)
 * avoid 8-bit pre-quantization noise before `cjpegli`/libvips encoding.
 */
export const RAW_EIGHT_BIT_TARGETS: ReadonlySet<string> = new Set([
  'webp', 'gif', 'bmp', 'ico', 'tga', 'ppm', 'pnm',
]);
/** Maximum OpenMP threads passed to `dcraw_emu` for non-X-Trans camera sensors. */
export const RAW_DECODE_MAX_OMP_THREADS = 4;

/**
 * Selects `dcraw_emu` decode flags for `target`. Deep, lossless, and HDR targets keep `-6` (16-bit);
 * strictly 8-bit targets omit `-6` when no deep or gain-map option is requested, halving intermediate TIFF I/O.
 */
export function rawDecodeFlagsFor(
  target: string,
  options?: { outputDepth?: number; colorDepth?: number; gainMap?: boolean }
): readonly string[] {
  if (
    RAW_EIGHT_BIT_TARGETS.has(target.toLowerCase()) &&
    options?.outputDepth !== 16 &&
    options?.outputDepth !== 32 &&
    options?.colorDepth !== 16 &&
    options?.gainMap !== true
  ) {
    return RAW_DECODE_FLAGS_8BIT;
  }
  return RAW_DECODE_FLAGS;
}

/**
 * OpenMP environment for `dcraw_emu`: Fujifilm RAF (X-Trans) stays pinned to 1 thread for safety, while
 * other sensors use a bounded thread count (`min(4, availableCpus())`) to accelerate LibRaw demosaicing without oversubscription.
 */
export function rawDecodeEnvFor(src: string, cores: number = availableCpus()): Readonly<Record<string, string>> {
  if (src.toLowerCase() === 'raf') return { OMP_NUM_THREADS: '1' };
  const threads = Math.max(1, Math.min(RAW_DECODE_MAX_OMP_THREADS, Math.floor(cores)));
  return { OMP_NUM_THREADS: String(threads) };
}

/**
 * The `dcraw_emu` that decodes `inputPath`: the distribution's, except for a Nikon NEF whose maker note says High Efficiency or High
 * Efficiency*, which only the pinned LibRaw snapshot of `scripts/install-libraw-he.sh` reads. Where `highEfficiencyDecoder` finds no
 * such program the distribution's runs as before and refuses the file with its own words.
 */
export function rawDecoderFor(src: string, inputPath: string, distributionDecoder: string, highEfficiencyDecoder: () => string | null): string {
  if (src !== 'nef' || !isHighEfficiencyNef(inputPath)) return distributionDecoder;
  return highEfficiencyDecoder() ?? distributionDecoder;
}

/**
 * Runs `decode` with the distribution's `dcraw_emu` and, when LibRaw answers "Unsupported file format or not RAW file" (a camera its
 * release does not list: the Sony ILCE-7M5 is in the pinned snapshot, since 2026-05-21, and not in 0.22.3), once more with the pinned
 * snapshot, which lists more of them. The refusal of the snapshot stands when it refuses too; any other failure, and a snapshot that is not
 * installed, leave the first answer alone. A file the distribution's LibRaw reads never reaches the snapshot.
 */
export async function decodeWithSnapshotFallback<T>(decode: (program: string) => Promise<T>, program: string, snapshotDecoder: () => string | null): Promise<T> {
  try {
    return await decode(program);
  } catch (err) {
    const snapshot = err instanceof SandboxedProcessError && RAW_DECODE_UNRECOGNIZED_PATTERN.test(err.stderr) ? snapshotDecoder() : null;
    if (snapshot === null || snapshot === program) throw err;
    return decode(snapshot);
  }
}
