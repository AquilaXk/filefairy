import type { ResizeOptions, Sharp } from 'sharp';
import type { ConversionOptions } from '../types';
import { staysGrey } from './image-background';
import { greenRasterOf, isNoiseDominated, type ContentClass, type Raster } from './image-content';
import { jpegliWrites, jpegOptionsFor, jpegTableDependsOnNoise } from './image-encoder-defaults';
import { encodeJpegliFromPipeline } from './image-jpegli-pipeline';
import { withPipelineThreads } from './image-threads';

const RGB_CHANNELS = 3;

/** What `jpegPipelineOf` needs to know about the conversion besides the pipeline. */
export interface JpegRequest {
  options: ConversionOptions;
  content: ContentClass;
  /** Colourspace of the input and the background colour: they decide whether the picture stays one-component. */
  inputSpace: string | undefined;
  background: Parameters<typeof staysGrey>[1];
  /** The decode-once route's samples of the source, when it decoded one. */
  decoded: { raster: Raster; format?: string } | null;
  /** The format of the source: a PNG without held samples falls back to one green-band decode; other formats read held samples only. */
  source: string;
  /** The resize the request asks for, or a falsy value: a resize averages the noise away, so a resized picture is not read. */
  resize: ResizeOptions | null | undefined;
}

/**
 * Whether the noise of the picture is read for the JPEG table (entries 266 and 540): a photograph below the full-chroma quality that the
 * encoder writes at its own size. The samples are those the decode-once route or an already-decoded raster holds, or else one more decode of a PNG's green band.
 */
async function isNoisySource(pipeline: Sharp, request: JpegRequest): Promise<boolean> {
  const { options, content, decoded, source, resize } = request;
  if (resize || (!decoded && source !== 'png') || !jpegTableDependsOnNoise(options.quality, content)) return false;
  return isNoiseDominated(decoded?.raster ?? (await greenRasterOf(pipeline)));
}

/** The pipeline with the JPEG encoder set up for the picture: one component for a grey source, the options of its content and noise. */
export async function jpegPipelineOf(pipeline: Sharp, request: JpegRequest): Promise<Sharp> {
  const grey = staysGrey(request.inputSpace, request.background);
  const noisy = await isNoisySource(pipeline, request);
  return (grey ? pipeline.toColourspace('b-w') : pipeline).jpeg(jpegOptionsFor(request.options.quality, request.content, grey, noisy));
}

/**
 * The decode-once route's samples when the pipeline writes them out as they are: no resize and no background to flatten onto (the pixel
 * changes `changesSourcePixels` of image.ts names), 8-bit colour samples.
 */
function heldRasterOf(request: JpegRequest): Raster | null {
  const raster = request.decoded?.raster;
  const unchanged = !request.resize && request.background === undefined;
  return unchanged && raster !== undefined && raster.channels === RGB_CHANNELS && raster.samples instanceof Uint8Array ? raster : null;
}

/**
 * The JPEG of a prepared pipeline: a colour photograph decoded from a PNG at quality 88 and above goes to the jpegli program when it is installed
 * and takes the picture (entry 515), and everything else, and every picture the program does not take, to the image library with the options of
 * `jpegPipelineOf`.
 */
export async function encodeJpegFromPipeline(pipeline: Sharp, request: JpegRequest): Promise<Buffer> {
  const { options, content, decoded } = request;
  const grey = staysGrey(request.inputSpace, request.background);
  const decodedFromPng = decoded !== null && (decoded.format ?? request.source) === 'png';
  const fromProgram = jpegliWrites(options.quality, content, grey, decodedFromPng) ? await encodeJpegliFromPipeline(pipeline, options.quality, heldRasterOf(request)) : null;
  if (fromProgram !== null) return fromProgram;
  const jpeg = await jpegPipelineOf(pipeline, request);
  return withPipelineThreads(() => jpeg.toBuffer());
}
