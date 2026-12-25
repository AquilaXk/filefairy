import { Readable } from 'node:stream';
import type { Sharp } from 'sharp';
import { executeSandboxedBinary, rethrowSandboxUnavailable, SandboxedProcessError } from '../security/process-sandbox';
import type { ConversionOptions } from '../types';
import { findDecoderTool, loggableDiagnostic } from './image-decoder-tools';
import { maxInputPixels } from './image-input-limits';
import { metadataOf } from './image-metadata';
import { rgbaRaster, writtenSizeOf } from './image-rgba-raster';
import { bitDepthOf, deflateIndexedPicture, type IndexedPicture } from './png-indexed-picture';
import { chunkOf, readChunks } from './png-photo-bands';
import { createLogger } from '../logger';

const log = createLogger('conversions/png-palette-quantizer');

/**
 * The palette of a picture written to an indexed PNG (the compress page, and every other conversion that asks for a palette), chosen by
 * quantizr (MIT) in a separate helper program, `quantizr-pixels` (`scripts/quantizr-pixels`).
 * The worker decodes the picture itself and hands the program the 8-bit RGBA pixels on its standard input, so the program never sees
 * uploaded bytes; it answers the palette and one index a pixel on its standard output. The indexed PNG is written here, with the chunks
 * that the image library would have written for the same pipeline (profile, EXIF, resolution) taken from a one-pixel picture of it.
 *
 * It is an extra over the image library's own quantiser, which stays the answer of a worker without the program, of a picture past
 * `QUANTIZR_MAX_PIXELS` and of a run that fails: none of them fails the conversion. Only a host that cannot confine its children refuses
 * (the sandbox's rule for every program), and a cancelled conversion stops. Entry 253 of docs/policy-decisions.md has the measurements.
 */

const QUANTIZR_PATH_ENV = 'QUANTIZR_PIXELS_PATH';
const QUANTIZR_EXECUTABLE_NAMES = ['quantizr-pixels'];

/**
 * The dithering level handed to the program when the request dithers (the default). The library's own scale runs from 0 to 1 and its
 * default of 1 writes 4 to 6 percent more bytes than the image library's quantiser on photographs and screenshots, at 0.6 dB less PSNR,
 * where 0.25 writes 6 percent fewer at 0.08 dB less (entry 253).
 */
export const QUANTIZR_DITHER_LEVEL = 0.25;

/**
 * The PSNR (dB, over the three colour channels, before dithering) below which the program may not make a palette smaller than the colours asked
 * for. A picture of more colours than that, made of few enough to be written with fewer at this quality, gets the fewer (screenshot.png, 797 colours,
 * is written with 135 entries; a photograph never: its error at 256 colours is 30 to 45 dB). The reference service keeps 68.49 dB on the one picture of the
 * 55 where it trims its palette (screenshot.png, 176 colours); 69 keeps the file above that (entry 276 of docs/policy-decisions.md).
 */
export const QUANTIZR_TARGET_PSNR = 69;

/** The most pixels the program is given: its own bound (scripts/quantizr-pixels/src/main.rs), which a larger picture would exceed. */
export const QUANTIZR_MAX_PIXELS = 36_000_000;
const QUANTIZR_TIMEOUT_MS = 60_000;
/**
 * The program holds the pixels (4 bytes a pixel), the indices and a histogram of the colours, which is largest for noise, where every pixel has
 * its own: 36 megapixels of random pixels took 0.98 GB and 8.2 s on the Linux VM and 1.87 GB (52 bytes a pixel) and 9 s on the Mac (entry 253). The limit leaves room above both.
 */
const MEMORY_BASE_MB = 256;
const MEMORY_PER_PIXEL_BYTES = 64;
const BYTES_PER_MB = 1024 * 1024;
const RGBA_CHANNELS = 4;
const HEADER_BYTES = 8;
const COUNT_BYTES = 4;
const MAX_COLOURS = 256;
const OPAQUE = 255;

const PNG_COLOUR_TYPE_PALETTE = 3;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IHDR_BYTES = 13;
/** The chunks of the template that the writer replaces; every other one tells how the picture looks and is kept. */
const REPLACED_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);
/** The image library writes an `eXIf` chunk of 180 bytes for a picture whose density is not the default, though the source has no EXIF block; `pHYs` already says it. */
const EXIF_CHUNK = 'eXIf';

export type { IndexedPicture };

export function findQuantizr(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  return findDecoderTool(QUANTIZR_PATH_ENV, QUANTIZR_EXECUTABLE_NAMES, env);
}

export interface QuantizeRequest {
  colours: number;
  /** The dithering level of the program's own scale, 0 to 1. */
  dither: number;
  /** Relative distance tolerance for extending runs when undithered (`--run-tolerance`). */
  runTolerance?: number;
  signal?: AbortSignal;
}

/**
 * Whether the program is installed and the picture the pipeline writes (after the resize, judged from its header before any decode) holds no more
 * pixels than it is given: its own bound, or the input limit when that is lower.
 */
export async function quantizrFits(pipeline: Sharp, options: ConversionOptions, maxPixels = QUANTIZR_MAX_PIXELS): Promise<boolean> {
  if (findQuantizr() === null) return false;
  const size = await writtenSizeOf(pipeline, options);
  return size !== null && size.width * size.height <= Math.min(maxPixels, maxInputPixels());
}

/** The program's answer for the pixels, or null when it is not installed, fails, or answers something that does not fit the picture. */
export async function quantizePixels(rgba: Buffer, width: number, height: number, request: QuantizeRequest): Promise<IndexedPicture | null> {
  const program = findQuantizr();
  if (program === null) return null;
  const pixels = width * height;
  if (rgba.length !== pixels * RGBA_CHANNELS) return null;
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32LE(width, 0);
  header.writeUInt32LE(height, COUNT_BYTES);
  const args = ['--colors', String(request.colours), '--dither', String(request.dither), '--target-psnr', String(QUANTIZR_TARGET_PSNR)];
  if (request.runTolerance !== undefined && request.runTolerance > 0) {
    args.push('--run-tolerance', String(request.runTolerance));
  }
  try {
    const run = await executeSandboxedBinary(program, args, {
      stdin: Readable.from([header, rgba], { objectMode: false }),
      // A filter on standard input and output: it touches no file.
      workDir: null,
      timeoutMs: QUANTIZR_TIMEOUT_MS,
      maxBuffer: COUNT_BYTES + MAX_COLOURS * RGBA_CHANNELS + pixels,
      spoolStdout: true,
      memoryLimitMb: MEMORY_BASE_MB + Math.ceil((pixels * MEMORY_PER_PIXEL_BYTES) / BYTES_PER_MB),
      networkIsolated: true,
      signal: request.signal,
    });
    const picture = pictureOf(run.stdout, width, height);
    if (picture === null) log.warn('[png-palette-quantizer] quantizr-pixels answered something that does not fit the picture');
    return picture;
  } catch (error) {
    request.signal?.throwIfAborted();
    rethrowSandboxUnavailable(error);
    log.warn(`[png-palette-quantizer] quantizr-pixels did not quantize a picture: ${describeFailure(error)}`);
    return null;
  }
}

/** The palette and the indices of an answer, or null when its parts do not add up to the picture. */
function pictureOf(answer: Buffer, width: number, height: number): IndexedPicture | null {
  if (answer.length < COUNT_BYTES) return null;
  const count = answer.readUInt32LE(0);
  const indicesAt = COUNT_BYTES + count * RGBA_CHANNELS;
  if (count < 1 || count > MAX_COLOURS || answer.length !== indicesAt + width * height) return null;
  return { width, height, palette: answer.subarray(COUNT_BYTES, indicesAt), indices: answer.subarray(indicesAt) };
}

function describeFailure(error: unknown): string {
  if (error instanceof SandboxedProcessError) return loggableDiagnostic(error.stderr);
  return error instanceof Error ? error.message : String(error);
}

/**
 * The indexed PNG of a quantised picture. `template` is a PNG made from the same pipeline whatever its size: its chunks other than the
 * header, the palette, the transparency and the pixel data go into the file, ahead of the palette, so that the profile, the EXIF block
 * and the resolution are the ones the image library writes. The rows and the order of the palette are `deflateIndexedPicture`'s.
 */
export async function writeIndexedPng(picture: IndexedPicture, template: Buffer, signal?: AbortSignal, keepExif = true): Promise<Buffer> {
  const { width, height, indices } = picture;
  const colours = picture.palette.length / RGBA_CHANNELS;
  if (!Number.isInteger(colours) || colours < 1 || colours > MAX_COLOURS) throw new Error(`The palette of ${picture.palette.length} bytes does not hold 1 to ${MAX_COLOURS} entries.`);
  if (indices.length !== width * height) throw new Error(`The ${indices.length} indices do not make a ${width} x ${height} picture.`);
  if (colours < MAX_COLOURS) {
    for (let i = 0; i < indices.length; i += 1) {
      if (indices[i] >= colours) {
        throw new Error(`An index points past the ${colours} palette entries.`);
      }
    }
  }
  const depth = bitDepthOf(colours);
  const { picture: arranged, stream } = await deflateIndexedPicture(picture, depth, signal);

  const header = Buffer.alloc(IHDR_BYTES);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = PNG_COLOUR_TYPE_PALETTE;

  const entries = Buffer.alloc(colours * 3);
  const alphas = Buffer.alloc(colours);
  for (let i = 0; i < colours; i += 1) {
    arranged.palette.copy(entries, i * 3, i * RGBA_CHANNELS, i * RGBA_CHANNELS + 3);
    alphas[i] = arranged.palette[i * RGBA_CHANNELS + 3];
  }
  let transparent = colours;
  while (transparent > 0 && alphas[transparent - 1] === OPAQUE) transparent -= 1;

  const pieces: Uint8Array[] = [PNG_SIGNATURE, chunkOf('IHDR', [header])];
  for (const chunk of readChunks(template).filter((kept) => !REPLACED_CHUNKS.has(kept.type) && (keepExif || kept.type !== EXIF_CHUNK))) pieces.push(chunk.bytes);
  pieces.push(chunkOf('PLTE', [entries]));
  if (transparent > 0) pieces.push(chunkOf('tRNS', [alphas.subarray(0, transparent)]));
  pieces.push(chunkOf('IDAT', [stream]), chunkOf('IEND', []));
  return Buffer.concat(pieces);
}

export interface PalettePngRequest {
  colours: number;
  /** Whether the request dithers; the level is `QUANTIZR_DITHER_LEVEL`. */
  dither: boolean;
  /** The deflate level of the image library's own file, which a worker without the program or a failed run writes (`palettePngLevel`); the program's file has its own deflater. */
  level: number;
  options: ConversionOptions;
  /** The most pixels the program is given; a larger picture is left to the image library. */
  maxPixels?: number;
}

/**
 * The indexed PNG of the pipeline, its palette chosen by the program, or null when the image library should write it: no program, a picture
 * past the pixel limit, or a run that did not give a palette. The pipeline is not consumed.
 */
export async function quantizedPalettePng(pipeline: Sharp, request: PalettePngRequest): Promise<Buffer | null> {
  if (!(await quantizrFits(pipeline, request.options, request.maxPixels))) return null;
  // The template is read while the raster is decoded and the program runs (1.5 to 2 ms on the Linux VM); a failed read is raised where it is awaited.
  const template = pipeline.clone().extract({ left: 0, top: 0, width: 1, height: 1 }).png({ palette: true, compressionLevel: 0 }).toBuffer();
  template.catch(() => undefined);
  const { data, info } = await rgbaRaster(pipeline.clone());
  const picture = await quantizePixels(data, info.width, info.height, {
    colours: request.colours,
    dither: request.dither ? QUANTIZR_DITHER_LEVEL : 0,
    signal: request.options.signal,
  });
  if (picture === null) return null;
  // The EXIF block of the template is kept when the source has one; the one the library makes up from a density is not (the reference drops both).
  const { exif } = await metadataOf(pipeline);
  return writeIndexedPng(picture, await template, request.options.signal, exif !== undefined);
}

/**
 * The indexed PNG of the pipeline: the program's palette when it gives one, otherwise the image library's own quantiser at the same
 * dithering (its scale runs from 0 to 1, with 1 the default) and deflate level.
 */
export async function writePalettePng(pipeline: Sharp, request: PalettePngRequest): Promise<Buffer> {
  const quantized = await quantizedPalettePng(pipeline, request);
  if (quantized !== null) return quantized;
  return pipeline.png({ palette: true, colours: request.colours, dither: request.dither ? 1.0 : 0.0, compressionLevel: request.level }).toBuffer();
}
