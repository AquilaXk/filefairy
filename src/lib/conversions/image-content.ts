import type { Metadata, PngOptions, Sharp } from 'sharp';
import type { ConversionOptions } from '../types';
import { resizedDimensions } from './image-input-limits';
import { isMarkedForOptimiser, optimiserFollows, wantsPngOptimiser } from './png-optimise';
import { findQuantizr } from './png-palette-quantizer';

/**
 * Cheap content analysis for the lossy encoders. Screenshots, line art and rendered text have large flat areas
 * and hard coloured edges: chroma subsampling smears those edges and the AV1/WebP palette and intra-block tools
 * pay off at a higher effort. Photographs are noisy and smooth, so subsampled chroma costs little there.
 */

export type ContentClass = 'graphic' | 'photo';

/** Longest side of the thumbnail the classifier reads; 128 x 128 pixels bound the work whatever the input size. */
export const CLASSIFIER_SIDE = 128;
/**
 * Share of horizontally adjacent thumbnail pixels with the same colour above which an image is graphic. The
 * thumbnail is taken by nearest-neighbour sampling, so noise and gradients make neighbours differ: measured on
 * the benchmark corpus the photographs score 0.00 to 0.04 and the screenshot and the line drawing 0.55 to 0.93.
 */
export const GRAPHIC_FLAT_PAIR_SHARE = 0.4;
const RGB_CHANNELS = 3;
const SIXTEEN_BIT_RANGE = 65536;

/**
 * Number of distinct tones in the thumbnail of a picture with more than 8 bits per sample above which it is continuous tone
 * whatever its flat areas say. A graphic has a palette: even anti-aliased and converted to 16-bit grey it shows a few hundred
 * tones (the benchmark's 16-bit line art 643, its screenshot 116), and an 8-bit picture stored in a 16-bit container at most
 * 256. A radiograph, a night-sky frame or a developed camera file shows thousands (2438, 1490 and 6388 for the three 16-bit
 * pictures of the benchmark). Such a picture can have a flat black background that reaches the flat share of a graphic (a
 * radiograph scores 0.44 against 0.4), and the graphic JPEG tables zero the fine detail it is made of.
 */
export const DEEP_CONTINUOUS_TONE_COUNT = 1024;

/** One number for the `bands` samples of the pixel at `at` (exact: three 16-bit samples are 48 bits). */
function toneKey(samples: ArrayLike<number>, at: number, bands: number): number {
  let key = samples[at];
  for (let band = 1; band < bands; band += 1) key = key * SIXTEEN_BIT_RANGE + samples[at + band];
  return key;
}

/** Share of adjacent same-colour pixel pairs in a packed RGB thumbnail; 0 for a thumbnail of one column. */
export function flatPairShare(rgb: Uint8Array, width: number, height: number): number {
  if (width < 2 || height < 1) return 0;
  let flat = 0;
  for (let y = 0; y < height; y += 1) {
    const row = y * width * RGB_CHANNELS;
    for (let x = 1; x < width; x += 1) {
      const a = row + x * RGB_CHANNELS;
      if (rgb[a] === rgb[a - 3] && rgb[a + 1] === rgb[a - 2] && rgb[a + 2] === rgb[a - 1]) flat += 1;
    }
  }
  return flat / ((width - 1) * height);
}

/** Decoded samples of a picture: interleaved, 8 or 16 bits per sample, with an alpha band last when `channels` is 2 or 4. */
export interface Raster {
  samples: Uint8Array | Uint16Array;
  width: number;
  height: number;
  channels: number;
}

const BYTE_MAX = 255;
const SIXTEEN_BIT_MAX = 65535;

/**
 * Classifies decoded samples the way `classifyContent` classifies a pipeline, without a native call: the thumbnail is the
 * nearest sample of a grid no larger than `CLASSIFIER_SIDE` on a side, 16-bit samples are scaled to 8 bits, grey is the
 * three equal channels it would be in sRGB and alpha is left out. A native thumbnail of a 16-bit grey picture costs 2 ms,
 * about a quarter of converting a 640 x 640 line drawing to JPEG.
 */
export function classifyRaster(raster: Raster): ContentClass {
  const { samples, width, height, channels } = raster;
  const scale = Math.min(1, CLASSIFIER_SIDE / width, CLASSIFIER_SIDE / height);
  const thumbWidth = Math.max(1, Math.round(width * scale));
  const thumbHeight = Math.max(1, Math.round(height * scale));
  if (thumbWidth < 2) return 'photo';
  const colour = channels >= RGB_CHANNELS;
  const bands = colour ? RGB_CHANNELS : 1;
  const wide = samples instanceof Uint16Array;
  const level = (at: number): number => (wide ? Math.round((samples[at] * BYTE_MAX) / SIXTEEN_BIT_MAX) : samples[at]);
  const columns = Array.from({ length: thumbWidth }, (_, x) => Math.min(width - 1, Math.floor(((x + 0.5) * width) / thumbWidth)));
  let flat = 0;
  const tones = new Set<number>();
  for (let y = 0; y < thumbHeight; y += 1) {
    const row = Math.min(height - 1, Math.floor(((y + 0.5) * height) / thumbHeight)) * width;
    for (let x = 0; x < thumbWidth; x += 1) {
      const a = (row + columns[x]) * channels;
      if (wide) tones.add(toneKey(samples, a, bands));
      if (x === 0) continue;
      const b = (row + columns[x - 1]) * channels;
      let same = true;
      for (let band = 0; band < bands && same; band += 1) same = level(a + band) === level(b + band);
      if (same) flat += 1;
    }
  }
  if (wide && tones.size >= DEEP_CONTINUOUS_TONE_COUNT) return 'photo';
  return flat / ((thumbWidth - 1) * thumbHeight) >= GRAPHIC_FLAT_PAIR_SHARE ? 'graphic' : 'photo';
}

/** Side of the blocks the noise reading takes, in pixels (a JPEG block). */
const NOISE_BLOCK = 8;
/**
 * Most blocks the noise reading visits; a larger picture is read on a regular grid of them. 256 blocks keep the reading within 0.03 of
 * the one over every block on the photographs (the margin to the limit below is 0.06) and take 20 microseconds, where 1024 blocks took
 * 0.5 ms in a conversion (the sampled rows are cache misses).
 */
export const NOISE_SAMPLE_BLOCKS = 256;
/** Fewest blocks a picture must hold for its noise to be read: a thumbnail-sized picture says nothing about its grain. */
const NOISE_MIN_BLOCKS = 16;
/**
 * Share of a picture's variation that is pixel-to-pixel above which the picture is noise-dominated. The reading is the mean squared
 * difference of horizontal and vertical neighbours inside 8 x 8 blocks over twice the mean variance of the blocks, summed over the
 * visited blocks: 1 for white noise, 2 * (1 - rho) for a correlation rho between neighbours. Measured on 76 pictures: the 39 photographs read
 * 0.07 to 0.51 (`clic-juskteez-vu-1041`, a sharp gravel texture, the highest), `jxl-noise` 0.68, the Kodak pictures with added Gaussian noise
 * 0.72 to 0.99 (and 0.48 at the lightest level, `-attenuate 1` on a busy picture, which stays on table 3).
 */
export const NOISE_DOMINATED_RATIO = 0.62;
/**
 * Root-mean-square difference between neighbours, in 8-bit levels, below which noise is too faint to count whatever its share: a smooth
 * picture with a grain of a few levels reads a share of 1 too, and its table makes no difference. White noise with a standard deviation of
 * 18 levels reads 25. Measured: `jxl-noise` 41, the Kodak pictures with added noise 29 to 95, the sharpest gravel photograph
 * (`clic-juskteez-vu-1041`) 17.
 */
export const NOISE_MIN_DIFFERENCE = 25;

/** What `readNoise` finds: the share of the variation that is pixel-to-pixel, and the root-mean-square difference between neighbours in levels. */
export interface NoiseReading {
  ratio: number;
  difference: number;
}

/**
 * The share of the picture's variation that is pixel-to-pixel (see `NOISE_DOMINATED_RATIO`) and the size of the differences, both 0 for a picture too small to read. It is
 * jpegli's measure of high-frequency activity in a block (`HfModulation`, `lib/jpegli/adaptive_quantization.cc`: the sum of absolute
 * differences with the right and the lower neighbour) read as a share of the block's own variance, at squared differences, and over a grid
 * of at most `NOISE_SAMPLE_BLOCKS` blocks instead of every block. The green band stands for luma (grey is its one band), 16-bit samples are
 * cut to their high byte, alpha is left out.
 */
export function readNoise(raster: Raster): NoiseReading {
  const { samples, width, height, channels } = raster;
  const blocksX = Math.floor(width / NOISE_BLOCK);
  const blocksY = Math.floor(height / NOISE_BLOCK);
  if (blocksX * blocksY < NOISE_MIN_BLOCKS) return { ratio: 0, difference: 0 };
  const step = Math.ceil(Math.sqrt((blocksX * blocksY) / NOISE_SAMPLE_BLOCKS));
  const shift = samples instanceof Uint16Array ? 8 : 0;
  const band = channels >= RGB_CHANNELS ? 1 : 0;
  const above = new Int32Array(NOISE_BLOCK);
  let differences = 0;
  let variance = 0;
  let visited = 0;
  for (let by = 0; by < blocksY; by += step) {
    for (let bx = 0; bx < blocksX; bx += step) {
      visited += 1;
      let sum = 0;
      let squares = 0;
      for (let y = 0; y < NOISE_BLOCK; y += 1) {
        let at = ((by * NOISE_BLOCK + y) * width + bx * NOISE_BLOCK) * channels + band;
        let left = 0;
        for (let x = 0; x < NOISE_BLOCK; x += 1) {
          const value = samples[at] >> shift;
          sum += value;
          squares += value * value;
          if (x > 0) differences += (value - left) ** 2;
          if (y > 0) differences += (value - above[x]) ** 2;
          above[x] = value;
          left = value;
          at += channels;
        }
      }
      variance += squares - (sum * sum) / (NOISE_BLOCK * NOISE_BLOCK);
    }
  }
  const pairsPerBlock = 2 * NOISE_BLOCK * (NOISE_BLOCK - 1);
  const pixelsLessOne = NOISE_BLOCK * NOISE_BLOCK - 1;
  return {
    ratio: variance > 0 ? differences / pairsPerBlock / ((2 * variance) / pixelsLessOne) : 0,
    difference: Math.sqrt(differences / (pairsPerBlock * visited)),
  };
}

/** Whether most of the picture's variation is pixel-to-pixel (`NOISE_DOMINATED_RATIO`) and its differences are visible (`NOISE_MIN_DIFFERENCE`). */
export function isNoiseDominated(raster: Raster): boolean {
  const { ratio, difference } = readNoise(raster);
  return ratio >= NOISE_DOMINATED_RATIO && difference >= NOISE_MIN_DIFFERENCE;
}

/**
 * The green band (grey stands for it) of the picture a pipeline holds, in 8 bits, as a one-band raster that `isNoiseDominated` reads: the
 * samples of a picture the route has not decoded to memory. It costs a decode of the picture, which the decoded route does not pay.
 */
export async function greenRasterOf(pipeline: Sharp): Promise<Raster> {
  const { data, info } = await pipeline.clone().removeAlpha().toColourspace('srgb').extractChannel('green').raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true });
  return { samples: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height, channels: 1 };
}

/**
 * Classifies the picture the pipeline will encode from a nearest-neighbour thumbnail of it. A picture with more than 8 bits per
 * sample that the thumbnail calls graphic is read again at its own depth, where its tones are counted (`classifyRaster` does
 * the same for decoded samples); a picture the thumbnail already calls a photograph costs no second read. A caller that has put
 * `pipeline` in 8-bit sRGB passes the 16-bit pipeline it was before as `deepPipeline`.
 */
export async function classifyContent(pipeline: Sharp, deepPipeline?: Sharp): Promise<ContentClass> {
  const { data, info } = await pipeline
    .clone()
    .resize({ width: CLASSIFIER_SIDE, height: CLASSIFIER_SIDE, fit: 'inside', kernel: 'nearest', withoutEnlargement: true })
    .removeAlpha()
    .toColourspace('srgb')
    .raw({ depth: 'uchar' })
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== RGB_CHANNELS) return 'photo';
  if (flatPairShare(data, info.width, info.height) < GRAPHIC_FLAT_PAIR_SHARE) return 'photo';
  const wide = deepPipeline ?? pipeline;
  return (await wide.metadata()).depth === SIXTEEN_BIT_DEPTH && (await showsContinuousTone(wide)) ? 'photo' : 'graphic';
}

/** Whether a nearest-neighbour thumbnail of a 16-bit picture (colour bands only) shows `DEEP_CONTINUOUS_TONE_COUNT` tones or more. */
async function showsContinuousTone(pipeline: Sharp): Promise<boolean> {
  const meta = await pipeline.metadata();
  const grey = meta.space === 'b-w' || meta.space === 'grey16';
  const { data, info } = await pipeline
    .clone()
    .resize({ width: CLASSIFIER_SIDE, height: CLASSIFIER_SIDE, fit: 'inside', kernel: 'nearest', withoutEnlargement: true })
    .removeAlpha()
    .toColourspace(grey ? 'grey16' : 'rgb16')
    .raw({ depth: SIXTEEN_BIT_DEPTH })
    .toBuffer({ resolveWithObject: true });
  const aligned = data.byteOffset % 2 === 0 ? data : Buffer.from(data);
  const samples = new Uint16Array(aligned.buffer, aligned.byteOffset, aligned.length / 2);
  const tones = new Set<number>();
  for (let at = 0; at + info.channels <= samples.length; at += info.channels) tones.add(toneKey(samples, at, info.channels));
  return tones.size >= DEEP_CONTINUOUS_TONE_COUNT;
}

/**
 * Drops an alpha channel on which every pixel is fully opaque: it carries no information, and the encoders that
 * keep alpha as a separate plane (AVIF, lossy WebP) spend a few hundred bytes on it. A picture with any
 * transparent or translucent pixel keeps its channel untouched.
 */
export async function withoutOpaqueAlpha(pipeline: Sharp, alphaIsOpaque?: boolean): Promise<Sharp> {
  const meta = await pipeline.metadata();
  if (!meta.hasAlpha) return pipeline;
  // A caller that has seen every alpha sample says so; otherwise the plane is read and scanned.
  const opaque = alphaIsOpaque ?? (await alphaIsOpaquePlane(pipeline, meta.depth === SIXTEEN_BIT_DEPTH));
  return opaque ? pipeline.removeAlpha() : pipeline;
}

const OPAQUE_BYTE = 0xff;
/** Bytes compared per native call; the all-ones block is allocated once. */
const OPAQUE_BLOCK_BYTES = 64 * 1024;
const OPAQUE_BLOCK = Buffer.alloc(OPAQUE_BLOCK_BYTES, OPAQUE_BYTE);

/**
 * True when every byte is 0xff. The maximum alpha of an 8-bit plane is 255 and of a 16-bit plane 65535, so in both
 * depths the opaque plane is one run of 0xff bytes whatever the byte order; comparing it block by block against a
 * constant block runs in native code, where a loop over 16-bit samples in script was the larger half of the check.
 */
function isAllOpaqueBytes(data: Buffer): boolean {
  for (let at = 0; at < data.length; at += OPAQUE_BLOCK_BYTES) {
    const end = Math.min(at + OPAQUE_BLOCK_BYTES, data.length);
    if (data.compare(OPAQUE_BLOCK, 0, end - at, at, end) !== 0) return false;
  }
  return true;
}

/**
 * True when every alpha sample is the maximum. The alpha plane is read on its own at the picture's own depth
 * (reducing 16 bits to 8 could turn 65534 into 255) and scanned for any other value; this costs one decode of the
 * picture, where the library's full statistics pass costs ten times that.
 */
async function alphaIsOpaquePlane(pipeline: Sharp, deep: boolean): Promise<boolean> {
  // A single extracted 16-bit band is reinterpreted as 8-bit unless it is declared grey16 first.
  const plane = pipeline.clone().extractChannel('alpha');
  const { data } = await (deep ? plane.toColourspace('grey16') : plane)
    .raw({ depth: deep ? SIXTEEN_BIT_DEPTH : 'uchar' })
    .toBuffer({ resolveWithObject: true });
  return isAllOpaqueBytes(data);
}

/**
 * Row filtering of the 8-bit PNG the image library writes (PNG Third Edition, W3C, section 12.8; libpng's heuristic of the filter with
 * the smallest sum of absolute values per row, switched on by `adaptiveFiltering`).
 *
 * Camera pixels barely deflate unfiltered: `jxl-bicycles` is 1,344,958 bytes written at level 8 without filters and 888,884 with them at
 * level 7 (the reference tool writes 895,640). A graphic (flat runs, few colours) is the other way round: its unfiltered rows deflate
 * better than any filtered ones, `wm-screen-history` is 24 percent larger with the heuristic, so only a picture the content analysis
 * calls a photograph is filtered.
 *
 * Level 7 is where zlib starts to match lazily: against level 6 it writes `jxl-delta-palette` 3.8 percent, `kodim23` 3.2 percent and a
 * 640 x 432 photograph 9 percent smaller, for 1.7 times the encode time (level 8 costs 3 times for 0.3 percent more).
 */
export const PHOTO_PNG_COMPRESSION_LEVEL = 7;
const GRAPHIC_PNG_COMPRESSION_LEVEL = 8;

/** Whether the request asks for an indexed (palette) PNG rather than full-colour samples. */
export function writesPalettePng(options: ConversionOptions): boolean {
  return options.colorDepth === 8 || Boolean(options.palette) || options.quantizer === 'oklab';
}

/** Whether the palette of the request is chosen by the quantisers in script (an explicit `oklab` quantizer, or the Riemersma or blue-noise dithering) instead of by `quantizr-pixels` or the image library. */
export function quantizesInScript(options: ConversionOptions): boolean {
  return options.quantizer === 'oklab' || options.ditherMethod === 'riemersma' || options.ditherMethod === 'blue-noise';
}

/**
 * Whether the indexed PNG of the request is written by `quantizr-pixels` and the worker's own deflater (`deflateIndexedRows`), which is as small
 * as the reference's file and 1.4 to 1.9 times as fast as it (entry 258), where the optimiser's step costs the whole of the reference's run again.
 * The optimiser then does not follow it. A worker without the program writes the palette by the image library and the optimiser follows, as before.
 */
export function writesProgramPalette(options: ConversionOptions): boolean {
  return writesPalettePng(options) && !quantizesInScript(options) && findQuantizr() !== null;
}

/**
 * The deflate level of a PNG that the optimiser rewrites at once (a PNG converted to PNG): level 1, a quarter to a half of the encode time of
 * level 8 on a graphic and 2 to 8 times faster than the filtered level 7 of a photograph, for a file the optimiser reads as fast. Entry 232
 * has the measurements.
 */
export const OPTIMISED_PNG_COMPRESSION_LEVEL = 1;
const PALETTE_INDEX_BYTES = 1;
const SIXTEEN_BIT_DEPTH = 'ushort';

/** Whether the PNG written for `meta` (the input, before the resize of `options`) is rewritten by the optimiser, as a palette picture or as full colour. */
function followedByOptimiser(source: string, fmt: string, meta: Metadata | undefined, options: ConversionOptions, palette: boolean): boolean {
  if (meta === undefined || meta.width === undefined || meta.height === undefined) return false;
  const wants = isMarkedForOptimiser(options) || wantsPngOptimiser(options);
  if (!wants) return false;
  const size = resizedDimensions(meta.width, meta.height, options);
  const bytesPerPixel = palette ? PALETTE_INDEX_BYTES : (meta.channels ?? RGB_CHANNELS + 1) * (meta.depth === SIXTEEN_BIT_DEPTH ? 2 : 1);
  return optimiserFollows({
    source,
    target: fmt,
    width: size.width,
    height: size.height,
    bytesPerPixel,
    palette,
    allowAnySource: wantsPngOptimiser(options),
  });
}

/** The deflate level of an indexed PNG: `normal`, or the level for a file the optimiser rewrites. */
export function palettePngLevel(normal: number, source: string, fmt: string, meta: Metadata | undefined, options: ConversionOptions): number {
  return followedByOptimiser(source, fmt, meta, options, true) && !writesProgramPalette(options) ? OPTIMISED_PNG_COMPRESSION_LEVEL : normal;
}

/** Whether the writer needs the content class of the picture: a full-colour 8-bit PNG is the one that chooses its filters by it. */
export function choosesPngFilter(fmt: string, options: ConversionOptions, hasDeepSamples: boolean, source = '', meta?: Metadata): boolean {
  return fmt === 'png' && !hasDeepSamples && !writesPalettePng(options) && !followedByOptimiser(source, fmt, meta, options, false);
}

/** The encoder settings of a full-colour 8-bit PNG of the given content. */
export function eightBitPngOptions(content: ContentClass, source = '', meta?: Metadata, options: ConversionOptions = {}): PngOptions {
  if (followedByOptimiser(source, 'png', meta, options, false)) return { compressionLevel: OPTIMISED_PNG_COMPRESSION_LEVEL };
  return content === 'photo' ? { compressionLevel: PHOTO_PNG_COMPRESSION_LEVEL, adaptiveFiltering: true } : { compressionLevel: GRAPHIC_PNG_COMPRESSION_LEVEL };
}
