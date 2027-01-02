import type { AvifOptions, JpegOptions, WebpOptions } from 'sharp';
import type { ContentClass } from './image-content';
import { isImageCompression, paletteColorsForQuality } from '../image-compression';
import type { ConversionOptions } from '../types';

/**
 * Per-codec encoder defaults. One `quality` number means a different thing to each codec, so each has its own
 * default and its own rules for chroma, effort and tuning. An explicit `quality` in the request overrides the
 * default quality only; the other choices still follow the picture. Measured against the reference encoders with
 * `npm run bench:quality` (see bench/README.md).
 */

/** Quality a request that names none gets, per codec. */
export const DEFAULT_QUALITY_BY_CODEC = {
  jpeg: 85,
  webp: 80,
  avif: 60,
} as const;

/** Quality used by the targets that have no entry above (Ultra HDR, animated frames). */
export const FALLBACK_QUALITY = 85;

export const QUALITY_MIN = 1;
export const QUALITY_MAX = 100;

/** JPEG at or above this quality keeps full-resolution chroma; below it 4:2:0 saves bytes, as in the reference encoders. */
export const JPEG_FULL_CHROMA_QUALITY = 90;
/**
 * AVIF at this quality (lossless) keeps full-resolution chroma; every lossy quality is 4:2:0, for photographs and graphics alike.
 * QA decision 2026-10-11: match the reference service, whose engine (ImageMagick 7.1.2 over libheif) writes 4:2:0 for every lossy
 * AVIF and 4:4:4 for quality 100 or an identity matrix.
 */
export const AVIF_LOSSLESS_QUALITY = 100;

export type ChromaSubsampling = '4:4:4' | '4:2:0';
/** Plane layout of an AVIF: monochrome (4:0:0, the AV1 Main profile has it) or one of the chroma subsamplings. */
export type AvifPlaneLayout = ChromaSubsampling | '4:0:0';

/** The encoders that can write an AVIF: the library encoder's command-line tool, or the image library. */
export type AvifEncoder = 'library-cli' | 'image-library';

/** libwebp effort (cwebp -m): 4 is the reference encoder's setting and the project's. */
export const WEBP_EFFORT = 4;

/**
 * Quality metric the AVIF encoder optimises for. SSIM-tuned encodes reach the same PSNR as PSNR-tuned ones in
 * fewer bytes on the benchmark corpus (screenshot: 9.8% against 21.5% behind the reference encoder at effort
 * 3; photographs: equal) and track perceived quality better; sharp 0.35's default perceptual tuning spends
 * roughly 5 dB of PSNR at a given `quality`.
 */
export const AVIF_TUNE = 'ssim';

/** Effort ladder for AVIF, by picture size, in megapixels. Each step down is roughly 3 times faster. */
interface EffortTier {
  /** Largest size, in pixels, this tier covers. */
  maxPixels: number;
  photo: number;
  graphic: number;
}
const MEGAPIXEL = 1_000_000;
/**
 * libaom 3.15 searches several times longer from effort 4 upward (a 39-megapixel RAW took about 3 minutes at the
 * old default effort 4, 20 s at effort 3), so large pictures get fewer search steps. A photograph gains little
 * from effort 4 over 3 (BD-rate against the reference encoder -17% against -22%) for 3 times the time. Graphic
 * content has few distinct blocks and gains the most from a longer search (screenshot behind the reference
 * encoder by 9.8% at effort 3, 5.3% at 4, -1% at 5) and is cheap to encode.
 */
export const AVIF_EFFORT_TIERS: readonly EffortTier[] = [
  { maxPixels: 1 * MEGAPIXEL, photo: 3, graphic: 5 },
  { maxPixels: 4 * MEGAPIXEL, photo: 3, graphic: 4 },
  { maxPixels: 16 * MEGAPIXEL, photo: 3, graphic: 3 },
];
/**
 * Effort for pictures larger than the last tier (>16 MP). Effort 1 (libaom speed 8) encodes a 21.4 MP
 * 12-bit RAW frame 16.5x faster than effort 2 (speed 7) on 4-core arm64 (0.78 s against 12.96 s) while
 * keeping higher SSIM (0.9768 against 0.9756) and PSNR (40.93 against 40.55 dB).
 */
export const AVIF_EFFORT_HUGE = 1;

/**
 * Effort ladder of the library encoder's tool. Its speed 6 (effort 3) is the AV1 encoder's own default preset and
 * the reference the benchmark compares with: graphic content reaches the reference's BD-rate there (the image
 * library needed effort 5 for the same), while effort 5 takes 4.5 times as long (a 1024 x 640 interface: 420 ms
 * against 94 ms; lineart 406 ms against 86 ms) for 4 to 10% fewer bytes. Large pictures take the same step down
 * as in the image library.
 */
export const AVIF_CLI_EFFORT_TIERS: readonly EffortTier[] = [{ maxPixels: 16 * MEGAPIXEL, photo: 3, graphic: 3 }];

/**
 * Metric the library encoder's tool optimises photographs for. For graphic content it keeps the encoder's own
 * tuning for still images (`iq`, which tracks SSIMULACRA 2): `ssim` loses 2.9% PSNR BD-rate on grey line art against
 * it at speed 6 and gains nothing on interfaces (0.1% SSIM), while on photographs it saves 4 to 10% of the bytes.
 */
export const AVIF_CLI_PHOTO_TUNE = 'ssim';
/** Effort the other encoders that embed AVIF (vector, office) use: no content analysis is run there. */
export const AVIF_EFFORT = 3;

/**
 * Bit depth of AVIF output, by the bits per sample of the source (QA decision 2026-10-11: match the reference service): an
 * 8-bit source stays 8-bit, a 9 or 10-bit source is written at 10 bits and a source of 11 bits or more (16-bit included) at
 * 12 bits (AV1 Professional profile). The 8-bit path would cap a deep picture near 51 dB PSNR whatever the quality. HDR output
 * (PQ or HLG, BT.2020) keeps the 10 bits of its rendition.
 */
export const AVIF_STANDARD_BITDEPTH = 8;
export const AVIF_HDR_BITDEPTH = 10;
export const AVIF_DEEP_BITDEPTH = 12;
const AVIF_TEN_BIT_MAX_SOURCE = 10;

/**
 * Largest picture, in pixels, the library's command-line encoder is given; larger pictures go to the image library.
 * Resident memory of one run, measured: 37 bytes per pixel for 8-bit RGB at speeds 2, 3 and 6 (591 MB at 16
 * megapixels, 1.32 GB at 36) and 45 bytes per pixel for 16-bit RGB written as 10-bit 4:4:4 (2.87 GB at 64
 * megapixels; the planes of a 12-bit picture are 16-bit words as well). 48 megapixels (an 8000 x 6000 frame) keeps one run near 2.2 GB of the 3.3 GB that docker-compose.yml
 * gives each of 3 concurrent jobs, with the raster and the PNG this process holds on top.
 */
export const AVIF_CLI_MAX_PIXELS = 48_000_000;

/**
 * Which encoder writes an AVIF. The library's command-line encoder takes grey and graphic content (screenshots,
 * line art) and wins on both quality and speed there. Colour photographs stay on the in-process image library:
 * measured against it, the CLI's encoder gain on a photograph was about 2x in encode time but the fixed cost of
 * the process, the PNG hand-off and the temp files outweighed it (speed ratio 1.97 and 1.69, at parity), with
 * no change in photo BD-rate. Pictures above `AVIF_CLI_MAX_PIXELS` also stay on the image library, which encoded
 * them before the tool existed, so no picture size is refused that was accepted earlier.
 *
 * An untagged photograph with more than 8 bits per sample (a developed camera file, a 16-bit scan or render) also goes
 * to the command-line encoder, at the layout the policy gives (4:2:0) and 12 bits: on the 2.7 and 0.5 megapixel
 * camera samples of the benchmark the image library's encoder at the same layout and speed was 5.7 to 11.8% behind the
 * command-line encoder in BD-rate (and 3.6 to 20.6% without the tuning), while the command-line encoder matched the
 * reference's own output at the same constraints.
 */
export function avifEncoderFor(content: ContentClass, grey: boolean, pixels: number, toolAvailable: boolean, deepPhoto = false): AvifEncoder {
  if (!toolAvailable || pixels > AVIF_CLI_MAX_PIXELS) return 'image-library';
  return grey || content === 'graphic' || deepPhoto ? 'library-cli' : 'image-library';
}

export function avifEffortFor(pixels: number, content: ContentClass, encoder: AvifEncoder = 'image-library'): number {
  const tiers = encoder === 'library-cli' ? AVIF_CLI_EFFORT_TIERS : AVIF_EFFORT_TIERS;
  for (const tier of tiers) {
    if (pixels <= tier.maxPixels) return content === 'graphic' ? tier.graphic : tier.photo;
  }
  return AVIF_EFFORT_HUGE;
}

/** The tuning metric to ask the encoder for, or undefined to keep the tool's own. */
export function avifTuneFor(encoder: AvifEncoder, content: ContentClass): string | undefined {
  if (encoder === 'image-library') return AVIF_TUNE;
  return content === 'photo' ? AVIF_CLI_PHOTO_TUNE : undefined;
}

export function clampQuality(quality: number | undefined, fallback: number): number {
  if (!quality) return fallback;
  return Math.max(QUALITY_MIN, Math.min(QUALITY_MAX, quality));
}

export function jpegChromaFor(quality: number): ChromaSubsampling {
  return quality >= JPEG_FULL_CHROMA_QUALITY ? '4:4:4' : '4:2:0';
}

export function avifChromaFor(quality: number): ChromaSubsampling {
  return quality >= AVIF_LOSSLESS_QUALITY ? '4:4:4' : '4:2:0';
}

/**
 * Layout of the AVIF planes: a grey source is monochrome (a colour layout spends bytes on two chroma planes that
 * carry nothing), anything else follows `avifChromaFor`.
 */
export function avifLayoutFor(grey: boolean, quality: number): AvifPlaneLayout {
  return grey ? '4:0:0' : avifChromaFor(quality);
}

/**
 * Effort is the image library's scale, 0 the fastest encode and 9 the slowest; the AV1 encoder's speed preset runs
 * the other way (0 slowest), and the library maps one to the other as `speed = 9 - effort`. Effort 3 is speed 6.
 */
export const AVIF_EFFORT_SPEED_SUM = 9;

/** The encoder speed preset (0 slowest) for an effort of the policy's ladder. */
export function avifSpeedFor(effort: number): number {
  return AVIF_EFFORT_SPEED_SUM - effort;
}

/**
 * mozjpeg quantisation table for graphic content: 2, the table tuned for MS-SSIM. The default (3) and the trellis
 * are tuned for PSNR-HVS-M on photographs, which weighs error on hard edges lightly; on line art and interfaces
 * they zero the high-frequency coefficients that make up the edges.
 */
export const GRAPHIC_JPEG_QUANTISATION_TABLE = 2;
/** mozjpeg quantisation table for photographs below the full-chroma quality: 3, ImageMagick's table, which mozjpeg uses by default. */
export const PHOTO_JPEG_QUANTISATION_TABLE = 3;
/**
 * mozjpeg quantisation table for photographs at the full-chroma quality (90 and above): 0, the standard table of the JPEG
 * specification that the reference encoder writes. Table 3 wins at the qualities of 40 to 85 and needs 15% more bytes than
 * the reference at equal PSNR once the picture is 4:4:4 (see `jpegOptionsFor`).
 */
export const PHOTO_FULL_CHROMA_JPEG_QUANTISATION_TABLE = 0;
/**
 * mozjpeg quantisation table for noise-dominated photographs below the full-chroma quality: 2, the table tuned for MS-SSIM. Table 3
 * zeroes the high frequencies that such a picture is made of: `jxl-noise` was +5.2% PSNR BD-rate behind the reference with it, and
 * -4.2% ahead with table 2 (SSIM -7.6%, SSIMULACRA 2 -8.2%), where the standard table 0 reaches the reference's curve and no more.
 */
export const NOISY_PHOTO_JPEG_QUANTISATION_TABLE = 2;

function photoQuantisationTableFor(chromaSubsampling: ChromaSubsampling, noisy: boolean): number {
  if (chromaSubsampling === '4:4:4') return PHOTO_FULL_CHROMA_JPEG_QUANTISATION_TABLE;
  return noisy ? NOISY_PHOTO_JPEG_QUANTISATION_TABLE : PHOTO_JPEG_QUANTISATION_TABLE;
}

/** Whether the table of a JPEG depends on the noise of the picture: a photograph below the full-chroma quality (the only one that has two tables to pick from). */
export function jpegTableDependsOnNoise(requestedQuality: number | undefined, content: ContentClass): boolean {
  return content === 'photo' && jpegChromaFor(clampQuality(requestedQuality, DEFAULT_QUALITY_BY_CODEC.jpeg)) === '4:2:0';
}

/**
 * What the JPEG encoder is asked for, by the picture's content. All of them keep the encoder's optimal Huffman tables;
 * overshoot deringing stays on everywhere except photographs at quality 90 and above. They differ in the searches that cost the most time (benchmark corpus, 4 quality points,
 * BD-rate against ImageMagick's encoder; encode times are those of the 768 x 512 photograph, the 640 x 640 line art and
 * the 1024 x 640 interface, measured on Linux with the prebuilt image library):
 *
 * - Photographs: baseline scan, no trellis quantisation, table 3 below the full-chroma quality and table 0 from it. The
 *   trellis saves another 8% of the bytes (BD-rate -19.9% PSNR against -12.4% without it) and costs 5.6 ms of the 7.6 ms
 *   encode, which made the row slower than the reference encoder, whose whole run takes 10 ms. Without it the BD-rate
 *   stays 12% ahead in PSNR and 11% in SSIM. From quality 90 (4:4:4) table 3 needs 15% more bytes than the reference for
 *   the same PSNR and 9% for the same SSIM on 34 photographs (BD-rate over the qualities 88, 90, 93 and 96); table 0 is at
 *   the reference (+0.2% PSNR, -1.5% SSIM) at no cost in time. A progressive scan saves another 3.6% (4.2% with the scan
 *   search) and takes 1.1 to 1.7 times the reference's time from 0.3 to 12 MP (2.3 times with the search), which misses
 *   the speed bar.
 *   A noise-dominated photograph (`noisy`: most of its variation is pixel to pixel, `noiseRatio` in image-content.ts) takes table 2
 *   below the full-chroma quality, where table 3 is up to 15% behind the reference in PSNR.
 * - Grey photographs (one component, a radiograph or a scan): the same, in a progressive scan without the scan search. One plane
 *   costs little to scan twice, and on the benchmark's radiograph it takes the SSIM BD-rate against the reference from +3.9% to
 *   +1.3% (2% fewer bytes).
 * - Grey graphics (one component): baseline scan, table 2, no trellis. The scan search costs 7 ms of 11 on a picture that
 *   has a single plane and still saves under 5% of the bytes (BD-rate -18.8% PSNR / -45.3% SSIM with the search; the
 *   difference stays far below the reference).
 * - Colour graphics below the full-chroma quality: baseline scan, 4:2:0 like the reference encoder, table 2, no trellis. The
 *   scan search with 4:4:4 that kept the row ahead of the reference took 21 ms of a 28 ms conversion the reference does in
 *   11; 4:2:0 in a baseline scan encodes in 2.9 ms and is ahead by -5.7% PSNR and -9.2% SSIM BD-rate (4:4:4 in a baseline
 *   scan is 16.5% behind in PSNR).
 * - Colour graphics at the full-chroma quality (90 and above): 4:4:4, progressive with the scan search, table 2, no trellis.
 *   A request for that quality asks for full chroma and the smallest file for it; the search is worth 12% of the bytes on an
 *   interface (29.9 kB against 33.9 kB).
 */
export function jpegOptionsFor(requestedQuality: number | undefined, content: ContentClass, grey: boolean = false, noisy: boolean = false): JpegOptions {
  const quality = clampQuality(requestedQuality, DEFAULT_QUALITY_BY_CODEC.jpeg);
  const chromaSubsampling = jpegChromaFor(quality);
  // Photographs at 90 and above match the reference quality without overshoot deringing and gain 10% to 17% speed;
  // graphics keep it on because disabling it loses 3.3% to 14.9% PSNR on crisp edges and text.
  const overshootDeringing = content !== 'photo' || chromaSubsampling === '4:2:0';
  const common = { quality, chromaSubsampling, optimiseCoding: true, overshootDeringing } satisfies JpegOptions;
  if (content === 'photo') {
    const quantisationTable = photoQuantisationTableFor(chromaSubsampling, noisy);
    return { ...common, progressive: grey, trellisQuantisation: false, quantisationTable };
  }
  // Measured on line art: trellis quantisation costs 5 to 6 dB of PSNR at the same quality number; without it,
  // with table 2, the file is 10% smaller than the reference encoder's at equal PSNR, where it was 9% larger.
  const graphic = { ...common, trellisQuantisation: false, quantisationTable: GRAPHIC_JPEG_QUANTISATION_TABLE } satisfies JpegOptions;
  if (grey || chromaSubsampling === '4:2:0') return { ...graphic, progressive: false };
  return { ...graphic, progressive: true, optimiseScans: true };
}

/**
 * What the jpegli encoder (`cjpegli`, entry 515) is asked for. It writes the continuous-tone pictures that reach the encoder decoded from a PNG
 * at the benchmark's high quality range (88 and above), when the program is installed; the quality number and the chroma rule (`jpegChromaFor`:
 * 4:2:0 at 88 and 89, 4:4:4 from 90) are the ones of `jpegOptionsFor`, and the scan is sequential with optimised Huffman tables (level 0). Level 2, its progressive script, saves another
 * 4% of the bytes (PSNR BD-rate against the reference -25.5% instead of -22.6%) and takes the speed ratio of the PNG pictures from 0.92 to 1.02
 * down to 0.73 to 0.93. Everything else keeps `jpegOptionsFor`.
 */
export interface JpegliPolicy {
  quality: number;
  chroma: ChromaSubsampling;
  progressive: 0 | 1 | 2;
}

export const JPEGLI_PROGRESSIVE_LEVEL = 0;
/**
 * The first quality the program writes: the first point of the benchmark's high range (88 to 96, bench/families/image-jpeg-high.ts). From 90
 * alone the curve over the range would run from the library's file at 88 to the program's at 90, and the program's file at 90 is the smaller
 * and the better one for the noisy photographs (their table 2, entry 266, is the library's best at 88), so the curve would fall where its rate
 * falls; one encoder over the whole range keeps it a curve.
 */
export const JPEGLI_MIN_QUALITY = 88;

export function jpegliPolicyFor(requestedQuality: number | undefined): JpegliPolicy {
  const quality = clampQuality(requestedQuality, DEFAULT_QUALITY_BY_CODEC.jpeg);
  return { quality, chroma: jpegChromaFor(quality), progressive: JPEGLI_PROGRESSIVE_LEVEL };
}

/**
 * Whether the jpegli program writes the JPEG of a picture: a colour photograph at `JPEGLI_MIN_QUALITY` or above that the decode-once route holds
 * as samples from a PNG source (entries 515 and 540). A JPEG source is left out because re-encoding `photo-a.jpg` loses up to 15 dB at quality 92
 * against the reference grid; qualities below 88 keep mozjpeg table 3 because jpegli regresses 40 of 54 benchmark cases in SSIM/PSNR.
 */
export function jpegliWrites(requestedQuality: number | undefined, content: ContentClass, grey: boolean, decodedFromPng: boolean): boolean {
  const quality = clampQuality(requestedQuality, DEFAULT_QUALITY_BY_CODEC.jpeg);
  return decodedFromPng && !grey && content === 'photo' && quality >= JPEGLI_MIN_QUALITY;
}

export function webpOptionsFor(requestedQuality: number | undefined): WebpOptions {
  const quality = clampQuality(requestedQuality, DEFAULT_QUALITY_BY_CODEC.webp);
  // The encoder's own chroma conversion. Sharp YUV (smartSubsample) kept coloured edges crisper on interfaces (about
  // +1.6 SSIMULACRA 2 points at 1.8% more bytes, +0.4% PSNR BD-rate on the screenshot) and made the encode 1.8 times as
  // long (41 ms against 22 ms for a 1024 x 640 interface); it changes nothing on a grey picture and costs bytes on
  // photographs (+1 to +2.6% BD-rate). Without it the file is the reference encoder's at the same quality and effort.
  return { quality, effort: WEBP_EFFORT, smartSubsample: false };
}

export type AvifBitdepth = typeof AVIF_STANDARD_BITDEPTH | typeof AVIF_HDR_BITDEPTH | typeof AVIF_DEEP_BITDEPTH;

/** The sample depth the library reports for every picture of more than 8 bits per sample, and the depth it has when a PNG's own is not known. */
const DEEP_SOURCE_BITS = 16;

/** Bits per sample the AVIF bit depth follows: 8 for a picture of 8 bits, the bits the library reports (16 when it names none) for a deeper one. */
export function avifSourceBitsOf(deep: boolean, bitsPerSample: number | undefined): number {
  return deep ? Math.max(bitsPerSample ?? DEEP_SOURCE_BITS, AVIF_STANDARD_BITDEPTH + 1) : AVIF_STANDARD_BITDEPTH;
}

/** 8 bits for a source of 8 bits or fewer, 10 for 9 and 10 bits, 12 from 11 bits (see `AVIF_DEEP_BITDEPTH`). */
export function avifBitdepthFor(sourceBits: number): AvifBitdepth {
  if (sourceBits <= AVIF_STANDARD_BITDEPTH) return AVIF_STANDARD_BITDEPTH;
  return sourceBits <= AVIF_TEN_BIT_MAX_SOURCE ? AVIF_HDR_BITDEPTH : AVIF_DEEP_BITDEPTH;
}

/** Every choice the AVIF encoders share, whichever of them runs: the library encoder and the image library read the same policy. */
export interface AvifPolicy {
  encoder: AvifEncoder;
  quality: number;
  effort: number;
  bitdepth: AvifBitdepth;
  /** Chroma subsampling of a colour picture. */
  chroma: ChromaSubsampling;
  /** Plane layout actually written: monochrome for a grey picture, otherwise `chroma`. */
  layout: AvifPlaneLayout;
  /** Tuning metric, or undefined for the encoder's own. */
  tune: string | undefined;
}

export function avifPolicyFor(
  requestedQuality: number | undefined,
  content: ContentClass,
  pixels: number,
  sourceBits: number,
  grey: boolean,
  encoder: AvifEncoder
): AvifPolicy {
  const quality = clampQuality(requestedQuality, DEFAULT_QUALITY_BY_CODEC.avif);
  return {
    encoder,
    quality,
    effort: avifEffortFor(pixels, content, encoder),
    bitdepth: avifBitdepthFor(sourceBits),
    chroma: avifChromaFor(quality),
    layout: avifLayoutFor(grey, quality),
    tune: avifTuneFor(encoder, content),
  };
}

/** The image library's options for the policy; it cannot write monochrome, so a grey picture is encoded as colour there. */
export function avifLibraryOptionsOf(policy: AvifPolicy): AvifOptions {
  return {
    quality: policy.quality,
    effort: policy.effort,
    tune: AVIF_TUNE,
    chromaSubsampling: policy.chroma,
    bitdepth: policy.bitdepth,
  };
}

/**
 * A PNG has no quality of its own. For a PNG to PNG conversion the quality is the size of the palette the picture is written with
 * (see `paletteColorsForQuality`), which is how the compress page asks for it. The mapping is made here, on the server, so that a call
 * of the API with `quality` gets the same file as the page. A request that names the palette itself (`palette`, `colors`,
 * `colorDepth`, `quantizer`) is left as it is: the quality is only the default for what was not asked.
 */
export function pngQualityAsPalette(sourceFormat: string, targetFormat: string, options: ConversionOptions): ConversionOptions {
  const { quality, ...rest } = options;
  if (typeof quality !== 'number' || !Number.isFinite(quality)) return options;
  if (!isImageCompression(sourceFormat, targetFormat) || targetFormat.toLowerCase() !== 'png') return options;
  if (options.palette !== undefined || options.colors !== undefined || options.colorDepth !== undefined || options.quantizer !== undefined) return options;
  return { ...rest, palette: true, colors: paletteColorsForQuality(quality) };
}
