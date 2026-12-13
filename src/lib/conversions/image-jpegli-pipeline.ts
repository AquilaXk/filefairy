import type { Sharp } from 'sharp';
import type { Raster } from './image-content';
import { jpegliPolicyFor } from './image-encoder-defaults';
import { encodeJpegli, findCjpegli, jpegliFits, withMetadataSegments } from './jpegli-cli';
import { withPipelineThreads } from './image-threads';

const RGB_CHANNELS = 3;

/** The samples of a raster the pipeline over it writes out unchanged, in the shape of the library's raw output. */
function unchangedSamples(raster: Raster): { data: Buffer; info: { width: number; height: number; channels: number } } {
  const { samples, width, height, channels } = raster;
  return { data: Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength), info: { width, height, channels } };
}

/**
 * The JPEG of a photograph written by `cjpegli` from the samples of an image-library pipeline, with the metadata segments the library's
 * own encoder writes for that pipeline. The pipeline is the one `jpegOptionsFor` would encode: orientation, resize, flattening, grey
 * conversion and the metadata kept or dropped are all attached already. The picture is a colour one: `jpegliWrites` keeps the grey photographs
 * with the library.
 *
 * - The samples come from the pipeline's raw output, 8 bits, three channels, and go to the program through the launcher helper. A picture
 *   that the decode-once route holds as such samples and that the pipeline writes out unchanged (`held`) goes without the library's copy.
 * - The metadata comes from a JPEG of one pixel of the same pipeline (the library writes the EXIF block, the XMP packet and the profile
 *   exactly as for the picture); its application segments are spliced in front of the tables of the encoder's file. The library reads only
 *   the top left pixel of the pipeline for that file, so it costs no second pass over the picture, and it runs while the program encodes.
 *
 * Returns null where the picture cannot be written this way (no program installed, a sample layout the program does not take, a picture
 * over its pixel bound); the caller then encodes with the library. A program that is installed and fails throws.
 */
export async function encodeJpegliFromPipeline(pipeline: Sharp, requestedQuality: number | undefined, held: Raster | null = null, signal?: AbortSignal): Promise<Buffer | null> {
  const cjpegli = await findCjpegli();
  if (cjpegli === null) return null;
  const policy = jpegliPolicyFor(requestedQuality);
  // A quality that is not a whole number is the image library's to refuse, with its own message.
  if (!Number.isInteger(policy.quality)) return null;
  // The one-pixel file is asked for first: it is made on the library's threads while the samples are, and the program encodes meanwhile.
  const template = pipeline.clone().extract({ left: 0, top: 0, width: 1, height: 1 }).jpeg({ quality: 1 }).toBuffer();
  // Awaited below; a failure of the samples must not leave this promise rejected without a handler.
  template.catch(() => undefined);
  const { data, info } = held === null ? await withPipelineThreads(() => pipeline.clone().raw().toBuffer({ resolveWithObject: true })) : unchangedSamples(held);
  if (info.channels !== RGB_CHANNELS || data.length !== info.width * info.height * info.channels || !jpegliFits(info.width, info.height)) return null;
  // The program is stopped when the one-pixel file fails first.
  const stop = new AbortController();
  const settings = { ...policy, grey: false, signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal };
  try {
    const [encoded, segments] = await Promise.all([encodeJpegli(cjpegli, settings, { pixels: data, width: info.width, height: info.height, channels: info.channels }), template]);
    return withMetadataSegments(encoded, segments);
  } catch (err) {
    stop.abort();
    throw err;
  }
}
