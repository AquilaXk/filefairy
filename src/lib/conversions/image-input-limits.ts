import sharp, { type Metadata, type Sharp, type SharpOptions } from 'sharp';
import { ConversionFailedError, PayloadLimitError } from '../types';
import {
  DEFAULT_MAX_INPUT_PIXELS,
  INPUT_PIXEL_LIMIT_HTTP_STATUS,
  InputPixelLimitError,
  MAX_INPUT_PIXELS_CEILING,
  MAX_INPUT_PIXELS_ENV,
  maxInputPixels,
} from './image-input-limit-config';
import { sharpInput } from './picture-file';
import { boundSharp } from './image-operation-deadline';

/**
 * Pixel budget for still-image inputs. The declared canvas is read from the container header before any pixel
 * is decoded, so a tiny file that declares a huge picture is refused instead of exhausting worker memory.
 * The limit itself and its rationale are in `image-input-limit-config.ts`.
 */

export {
  DEFAULT_MAX_INPUT_PIXELS,
  INPUT_PIXEL_LIMIT_HTTP_STATUS,
  InputPixelLimitError,
  MAX_INPUT_PIXELS_CEILING,
  MAX_INPUT_PIXELS_ENV,
  maxInputPixels,
};

/** Message sharp (libvips) raises when its own `limitInputPixels` check fails. */
const NATIVE_PIXEL_LIMIT_MESSAGE = 'Input image exceeds pixel limit';

/** A pixel budget for a conversion path that holds the whole picture in process memory, several times over. */
export interface PixelBudget {
  readonly maxPixels: number;
  /** What the budget protects, for the error message. */
  readonly scope: string;
}

/**
 * Per-pixel JavaScript palette quantizers (Oklab, Riemersma) hold the raster plus Oklab and error-diffusion
 * working arrays. Peak RSS added, measured per path in its own process: 1.27 GB at 4000 x 4000 (83 B/pixel),
 * 2.85 GB at 5000 x 5000, 3.9 GB at 6000 x 6000, 5.2 GB at 8000 x 8000. 16 megapixels keeps one job at about
 * 1.3 GB of the 3.3 GB share that docker-compose.yml gives each of 3 concurrent jobs.
 */
export const QUANTIZER_PIXEL_BUDGET: PixelBudget = { maxPixels: 16_000_000, scope: 'Oklab and Riemersma palette quantization' };

/**
 * The in-process GIF palette of a photograph that asks for no dithering (`quantizeImage` with `dither: 'none'`) holds the
 * RGBA raster (4 B/pixel) and the index plane (1 B/pixel) and allocates nothing else per pixel, so it needs less than the
 * image library's quantizer at every size (peak RSS of a photograph to GIF, Linux, `MALLOC_ARENA_MAX=2`: 1.28 GB against
 * 1.85 GB at 100 MP, 0.60 GB against 0.86 GB at 39 MP, in 6 s against 21 s at 100 MP) and far less than the Oklab and
 * Riemersma paths above. 100 megapixels is the default input limit, so every photograph the product takes by default is
 * written in process; a picture over it (an operator raised the input limit) goes to the image library as before.
 */
export const GIF_PHOTO_PIXEL_BUDGET: PixelBudget = { maxPixels: 100_000_000, scope: 'in-process GIF palette of a photograph' };

/**
 * Camera RAW sensors are demosaiced and colour-processed as float arrays in process. Peak RSS added by a
 * 16-bit DNG converted to JPEG: 629 MB at 16 MP, 2.4 GB at 62.4 MP (about 40 B/pixel, 40 s). 64 megapixels
 * admits the 61 MP full-frame sensors at about 2.6 GB per job, and nothing larger.
 */
export const RAW_SENSOR_PIXEL_BUDGET: PixelBudget = { maxPixels: 64_000_000, scope: 'camera RAW sensor decoding' };

/**
 * Ultra HDR reconstruction decodes the SDR base and the gain map and expands them to a float radiance array.
 * Peak RSS added: 235 MB at 16 MP for PNG output (15 B/pixel), 446 MB for EXR output (29 B/pixel). 64
 * megapixels keeps the worst target near 1.9 GB per job.
 */
export const HDR_FLOAT_PIXEL_BUDGET: PixelBudget = { maxPixels: 64_000_000, scope: 'Ultra HDR float reconstruction' };

/**
 * HDR tone mapping holds the decoded samples (2 B each), the luminance array (4 B each) and the rendition, about
 * 30 B per pixel. 36 megapixels (the OpenEXR decoder's limit) keeps a job near 1.1 GB.
 */
export const HDR_TONE_MAP_PIXEL_BUDGET: PixelBudget = { maxPixels: 36_000_000, scope: 'HDR tone mapping' };

/** True when `pixels` is over `limit`; a count that is not a finite number is over every limit. */
function exceeds(pixels: number, limit: number): boolean {
  return !Number.isFinite(pixels) || pixels > limit;
}

/** Throws `InputPixelLimitError` when `width` x `height` pixels exceed the input limit. */
export function assertInputPixels(width: number, height: number): void {
  const limit = maxInputPixels();
  if (exceeds(width * height, limit)) {
    throw new InputPixelLimitError(limit, width, height);
  }
}

/** The resize request of a conversion: the requested sides and how the picture is fitted to them. */
export interface ResizeRequest {
  width?: number | string;
  height?: number | string;
  fit?: string;
}

/**
 * The size a `width` x `height` picture has after the resize `request` (sharp's rules for `fit`: `fill`, `cover`
 * and `contain` give the requested box, `inside` and `outside` keep the aspect ratio inside or outside it, and
 * a single side scales the other). Lets a budget be checked from the header before the picture is decoded.
 */
export function resizedDimensions(width: number, height: number, request: ResizeRequest): { width: number; height: number } {
  const wanted = { width: Number(request.width) || undefined, height: Number(request.height) || undefined };
  if (wanted.width === undefined && wanted.height === undefined) return { width, height };
  if (wanted.width !== undefined && wanted.height !== undefined) {
    if (request.fit !== 'inside' && request.fit !== 'outside') return { width: wanted.width, height: wanted.height };
    const choose = request.fit === 'inside' ? Math.min : Math.max;
    const scale = choose(wanted.width / width, wanted.height / height);
    return { width: Math.round(width * scale), height: Math.round(height * scale) };
  }
  const scale = wanted.width !== undefined ? wanted.width / width : (wanted.height as number) / height;
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/** Throws `InputPixelLimitError` when `width` x `height` pixels exceed `budget` (or a lower input limit). */
export function assertPixelBudget(width: number, height: number, budget: PixelBudget): void {
  const limit = Math.min(budget.maxPixels, maxInputPixels());
  if (exceeds(width * height, limit)) {
    throw new InputPixelLimitError(limit, width, height, budget.scope);
  }
}

/**
 * Opens an image for decoding with sharp's own pixel check set from the same limit, so the native decoder
 * enforces it even where the header could not be read in advance.
 */
export function openLimitedSharp(input: Buffer, options: SharpOptions = {}): Sharp {
  return boundSharp(sharp(sharpInput(input), { ...options, limitInputPixels: maxInputPixels() }));
}

/**
 * Reads the declared dimensions from the container header (no pixel is decoded) and throws
 * `InputPixelLimitError` when they exceed the input limit. A header sharp cannot read is refused with a
 * `ConversionFailedError`: a lenient decoder (pdfkit, pdf-lib) may accept bytes that libvips rejects, so an
 * unreadable header proves nothing about the size. Returns the header it read, for a caller that needs it next.
 */
export async function assertEncodedImageWithinLimit(input: Buffer, budget?: PixelBudget, options: SharpOptions = {}): Promise<Metadata> {
  let meta: Metadata;
  try {
    meta = await boundSharp(sharp(sharpInput(input), { ...options, limitInputPixels: false })).metadata();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new ConversionFailedError(`Invalid image: the header could not be decoded (${reason}).`);
  }
  const { width, height } = meta;
  if (width === undefined || height === undefined) {
    throw new ConversionFailedError('Invalid image: the header declares no dimensions.');
  }
  assertInputPixels(width, height);
  if (budget) assertPixelBudget(width, height, budget);
  return meta;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8]);

/** True for the two formats pdfkit and pdf-lib decode themselves, recognised by their magic bytes. */
export function isPngOrJpeg(input: Buffer): boolean {
  return input.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) || input.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE);
}

/**
 * For an image that is about to be embedded in a document: PNG and JPEG are decoded by the document writer
 * itself, so their header must be readable and within the limit. Any other bytes are refused by the writer, so
 * they need no check here.
 */
export async function assertEmbeddableImageWithinLimit(input: Buffer): Promise<void> {
  if (isPngOrJpeg(input)) await assertEncodedImageWithinLimit(input);
}

/** Checks the declared dimensions of an encoded image, then opens it for decoding under the same limit. */
export async function openInputImage(input: Buffer, options: SharpOptions = {}): Promise<Sharp> {
  await assertEncodedImageWithinLimit(input, undefined, options);
  return openLimitedSharp(input, options);
}

/** Turns sharp's untyped pixel-limit failure into `InputPixelLimitError`; any other error is returned as is. */
export function asInputPixelLimitError(error: unknown): unknown {
  if (error instanceof Error && error.message.includes(NATIVE_PIXEL_LIMIT_MESSAGE)) {
    return new InputPixelLimitError(maxInputPixels());
  }
  return error;
}

/** For `catch` blocks that tolerate a broken image: rethrows a pixel-limit rejection (typed or native) and ignores the rest. */
export function rethrowInputPixelLimit(error: unknown): void {
  const mapped = asInputPixelLimitError(error);
  if (mapped instanceof InputPixelLimitError) throw mapped;
}

/** The longest side of a vector canvas the image library draws (libvips refuses an SVG with a side past this). */
const RASTER_CANVAS_MAX_SIDE = 32_767;

/**
 * The canvas a document is drawn on as a picture, once it is known to be one the image library can draw and within the pixel budget of an
 * input picture; else the 413 of the other size limits, before the SVG of the document is built.
 */
export function checkedRasterCanvas(width: number, height: number, what: string): { width: number; height: number } {
  const pixelBudget = maxInputPixels();
  if (width > RASTER_CANVAS_MAX_SIDE || height > RASTER_CANVAS_MAX_SIDE || width * height > pixelBudget) {
    throw new PayloadLimitError(
      `The ${what} would be drawn as a picture of ${width} x ${height} pixels; at most ${RASTER_CANVAS_MAX_SIDE} pixels a side and ${pixelBudget} pixels in all are drawn. Convert it to a document format instead.`
    );
  }
  return { width, height };
}
