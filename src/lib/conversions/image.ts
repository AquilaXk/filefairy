import sharp, { type Metadata, type OutputInfo, type ResizeOptions, type Sharp } from 'sharp';
import { ConversionOptions, ConversionResult, ConversionFailedError, UnsupportedOptionError, UnsupportedTargetError, UnsupportedRawCompressionError, RawEngineRequiredError } from '../types';
import { selectFrames, type FrameSelection, type PageResize } from './image-frames';
import { tryDirectOcrSearchablePdf, renderOcrSearchablePdf } from './ocr-direct-pdf';
import { encodeDecodedAnimation, packagePageOutputs, safeOutputStem } from './image-frame-output';
import { encodePostscript } from './image-postscript';
import { assertAnimationBudget, assertOutputPixels, outputSideOf } from './image-limits';
import { flattenColour, isNeutralColour, letterboxColour, OPAQUE_IMAGE_TARGETS, parseBackground, staysGrey, type RgbColour } from './image-background';
import { buildTiffOptions } from './image-tiff-options';
import { assertPsdTargetDimensions, encodePsd, encodePsdStreamed, type PsdChannels } from './psd-writer';
import { probeUncompressedSingleStripTiff, sharpInput, withUncompressedTiffRowReader, type UncompressedTiffLayout } from './picture-file';
import { decodeBmp, encodeBmp8 } from './bmp';
import { encodeJpegFromPipeline } from './image-jpeg-pipeline';
import { buildJpegPdf, planJpegPassthrough } from './pdf-jpeg-passthrough';
import { choosesPngFilter, classifyContent, classifyRaster, eightBitPngOptions, palettePngLevel, quantizesInScript, writesPalettePng, type ContentClass, type Raster } from './image-content';
import {
  AVIF_EFFORT,
  AVIF_TUNE,
  FALLBACK_QUALITY,
  type AvifEncoder,
  clampQuality,
  pngQualityAsPalette,
  webpOptionsFor,
} from './image-encoder-defaults';
import {
  LINEAR_PIPELINE_SPACE,
  colourspaceAfterLinearResize,
  needsLinearLight,
  resolveKernel,
} from './image-resample';
import { decodeIco, decodeIcns } from './ico';
import { icnsPictureBytes } from './icns-picture';
import { setAvifColour } from './avif-colour';
import { AVIF_ENCODER_IMAGE_LIBRARY } from './avif-cli';
import { CICP_MATRIX_IDENTITY, CICP_PRIMARIES_BT2020, CICP_TRANSFER_PQ, type Cicp, isSrgbOrUntaggedCicp, writePngCicp } from './cicp';
import { BT709_PRIMARIES, samePrimaries, primariesToPrimaries } from './colour-primaries';
import { type HdrStillTarget, type ToneMapReport, NO_TONE_MAP_MESSAGE, PQ_OUTPUT_TARGETS, encodePq2020, exrNits, exrPrimaries, hdrTransferOf, holdsHdr, renderHdrStill, renderNitsAsSdr, resolveToneMap } from './hdr-image';
import { encodeSrgb } from './hdr-tonemap';
import { decodeLinearBt709 } from './sdr-linear';
import { readStillCicp } from './still-cicp';
import { pipelineForBitmapTarget, pipelineForIconTarget, pipelineFromBitmap, pipelineFromIcon } from './bitmap-pipeline';
import { XPS_MIMETYPE, buildOpenXpsPackage, withPngDensity96 } from './openxps';
import { HDR_FLOAT_PIXEL_BUDGET, InputPixelLimitError, QUANTIZER_PIXEL_BUDGET, assertEncodedImageWithinLimit, assertInputPixels, assertPixelBudget, asInputPixelLimitError, openInputImage, openLimitedSharp, resizedDimensions, rethrowInputPixelLimit } from './image-input-limits';
import {
  applyIec61966SrgbGamma,
  decodeRawBayerSensor,
  type BayerPattern,
  type BayerSensorData,
} from './image-raw-bayer';
export {
  STANDARD_ILLUMINANT_A_CCT,
  STANDARD_ILLUMINANT_D65_CCT,
  STANDARD_ILLUMINANT_A_COLOR_MATRIX,
  DEFAULT_D65_COLOR_MATRIX,
  XYZ_D50_TO_SRGB_MATRIX,
  multiply3x3,
  invert3x3,
  validateBayerSensorCalibration,
  interpolateDualIlluminantColorMatrix,
  estimateCctFromWhiteBalance,
  applyIec61966SrgbGamma,
  inverseIec61966SrgbGamma,
  resolveBayerColorMatrix,
  mirrorBayerCoord,
  applyFalseColorSuppression,
  demosaicBayerCfa,
  decodeLosslessJpegStrip,
  decodeRawBayerSensor,
  type BayerPattern,
  type BayerSensorData,
} from './image-raw-bayer';
import {
  applyOklabQuantizationAndDither,
  quantizePaletteOklab,
  riemersmaDither,
  deltaEOk,
  rgbToOklab,
  oklabToRgb,
} from './color-quantizer';
import {
  performOcr,
  generateSearchablePdf,
  exportHocr,
  exportAlto,
  recognizeEncodedImagePages,
  STRUCTURED_OCR_TARGETS,
  type OcrResult,
} from './ocr';
import { exportOcrToJson } from './ocr-export';
import { createLosslessSandwichPdfFromImages, type SandwichImagePageInput } from './ocr-pdf-sandwich';
import { directPdfAConformanceForOcr, markPdfADirectExported } from './pdfa-direct-envelope';
import { assertPageImageCount } from './page-range';
import { remainingJobMs } from './job-time';
import { isSvg, sanitizeSvgBuffer } from '../security/svg-sanitizer';
import { normalizeSvgBufferForRendering } from './svg-render-normalize';
import { DirectAvifSlot, startDirectAvifOn } from './image-avif-direct';
import { metadataOf, withHeader } from './image-metadata';
import { findJpegEnd, JPEG_SOI_MARKER } from './image-jpeg-stream';
import { assemblePicturePdf, type PdfPageImage } from './image-pdf-pages';
import { DEFAULT_PRINT_DENSITY, pictureDensity, selectionDensity, type PrintDensity } from './image-print-density';
import { decodePlainImageForTarget, decodedRawPipeline, type DecodedForTarget } from './image-decoded-source';
import { hasSrgbPrimaries, isSrgbProfile, srgb16LutsFromProfile } from './icc-srgb';
import { EIGHT_BIT_ONLY_TARGETS, reducesAtEncode, roundedToEightBits, SHARP_SIXTEEN_BIT_DEPTH } from './image-depth';
import { applyDevelopmentCurve } from './image-development-curve';
import { pinBaseImageThreads } from './image-threads';
import { assertAnimatableOptions, assertPixelBudgetBeforeDecode, encodeBmp8Output, encodeGifOutput, encodeIconPng, oklabPaletteRaster } from './image-palette-output';
import { writePalettePng } from './png-palette-quantizer';
import { encodeAvif, PQ_AVIF_CICP } from './image-avif-pipeline';
import { FIRST_QUARTER_TURN_ORIENTATION } from './image-orientation';
import { buildOdgPackage, ODD_MIMETYPE } from './odg';
import { RAW_CAMERA_FORMATS } from './raw-formats';
import { withImageOperationDeadline, boundSharp } from './image-operation-deadline';
import { demosaicAhdBayerCfa, demosaicAmazeBayerCfa } from './raw-demosaic';
import { encode16BitPngAsync } from './png16';
import { writePhotoPng16, writePhotoPng16Streamed } from './png-photo-bands';
import { compressesPng, DEFAULT_DENSITY_PPI, keepSourceBlocks, keepsSourceBlocks, openWithoutSrgbProfile, SOURCE_BLOCK_TARGETS } from './image-source-blocks';
import { CPU_POOL_MIN_BYTES } from '../workers/cpu-pool';
import {
  demosaicRcdBayerCfa,
  processFloat32LinearPipeline,
  applyHighlightReconstruction,
  calculatePlanckianWhiteBalance,
  kelvinAndTintToXy,
  applyRec2020Oetf,
  BRADFORD_D50_TO_D65_MATRIX,
  XYZ_D65_TO_SRGB_MATRIX,
  XYZ_D65_TO_DISPLAY_P3_MATRIX,
  XYZ_D65_TO_REC2020_MATRIX,
  encodeOpenExr,
  encodeOpenExrAsync,
  decodeOpenExr,
  decodeOpenExrAsync,
  encodeUltraHdrJpeg,
  decodeUltraHdrJpeg,
  reconstructUltraHdr,
  encode16BitTiff,
  encode16BitPng,
  createMinimalRgbIcc,
  DISPLAY_P3_ICC,
  REC2020_ICC,
  unpackRawSensorBits,
  float32ToFloat16,
  float16ToFloat32,
} from './raw-hdr';

/** The PostScript writer lives in its own module; the office and vector routes take it from here with the other raster encoders. */
export { encodePostscript };

pinBaseImageThreads();

export {
  decodeBmp,
  decodeIco,
  decodeIcns,
  applyOklabQuantizationAndDither,
  quantizePaletteOklab,
  riemersmaDither,
  encodeBmp8,
  performOcr,
  generateSearchablePdf,
  UnsupportedRawCompressionError,
  demosaicRcdBayerCfa,
  processFloat32LinearPipeline,
  applyHighlightReconstruction,
  calculatePlanckianWhiteBalance,
  kelvinAndTintToXy,
  applyRec2020Oetf,
  BRADFORD_D50_TO_D65_MATRIX,
  XYZ_D65_TO_SRGB_MATRIX,
  XYZ_D65_TO_DISPLAY_P3_MATRIX,
  XYZ_D65_TO_REC2020_MATRIX,
  encodeOpenExr,
  decodeOpenExr,
  decodeOpenExrAsync,
  encodeUltraHdrJpeg,
  decodeUltraHdrJpeg,
  encode16BitTiff,
  encode16BitPng,
  createMinimalRgbIcc,
  DISPLAY_P3_ICC,
  REC2020_ICC,
  unpackRawSensorBits,
  float32ToFloat16,
  float16ToFloat32,
};

/** The flat-plane tile engines of raw-demosaic.ts, under the names this module has always exported. */
export { demosaicAhdBayerCfa, demosaicAmazeBayerCfa };

export function encodeBmp(raw: Buffer, width: number, height: number, channels: number): Buffer {
  const rowSize = width * 3;
  const padding = (4 - (rowSize % 4)) % 4;
  const stride = rowSize + padding;
  const pixelDataSize = stride * height;
  const fileSize = 54 + pixelDataSize;

  const buf = Buffer.alloc(fileSize);

  // BMP File Header (14 bytes)
  buf.write('BM', 0); // Signature
  buf.writeUInt32LE(fileSize, 2); // File size
  buf.writeUInt32LE(0, 6); // Reserved
  buf.writeUInt32LE(54, 10); // Offset to pixel data

  // DIB Header (BITMAPINFOHEADER - 40 bytes)
  buf.writeUInt32LE(40, 14); // Header size
  buf.writeInt32LE(width, 18); // Image width
  buf.writeInt32LE(height, 22); // Image height (positive = bottom-up)
  buf.writeUInt16LE(1, 26); // Planes
  buf.writeUInt16LE(24, 28); // Bits per pixel (24-bit RGB)
  buf.writeUInt32LE(0, 30); // Compression (BI_RGB uncompressed)
  buf.writeUInt32LE(pixelDataSize, 34); // Image data size
  buf.writeInt32LE(2835, 38); // Horizontal resolution (72 dpi)
  buf.writeInt32LE(2835, 42); // Vertical resolution (72 dpi)
  buf.writeUInt32LE(0, 46); // Colors in color table
  buf.writeUInt32LE(0, 50); // Important color count

  let offset = 54;
  const rowWidth = width * channels;
  for (let y = height - 1; y >= 0; y--) {
    let idx = y * rowWidth;
    for (let x = 0; x < width; x++) {
      buf[offset++] = raw[idx + 2]; // BGR format
      buf[offset++] = raw[idx + 1];
      buf[offset++] = raw[idx];
      idx += channels;
    }
    offset += padding;
  }

  return buf;
}

export function encodeIco(pngBuffer: Buffer, width: number, height: number): Buffer {
  const icoHeader = Buffer.alloc(22);
  icoHeader.writeUInt16LE(0, 0); // Reserved, must be 0
  icoHeader.writeUInt16LE(1, 2); // 1 = ICO icon format
  icoHeader.writeUInt16LE(1, 4); // Number of images in icon

  const w = width >= 256 ? 0 : width;
  const h = height >= 256 ? 0 : height;

  icoHeader.writeUInt8(w, 6); // Width
  icoHeader.writeUInt8(h, 7); // Height
  icoHeader.writeUInt8(0, 8); // Color count
  icoHeader.writeUInt8(0, 9); // Reserved
  icoHeader.writeUInt16LE(1, 10); // Color planes
  icoHeader.writeUInt16LE(32, 12); // Bits per pixel
  icoHeader.writeUInt32LE(pngBuffer.length, 14); // Image size in bytes
  icoHeader.writeUInt32LE(22, 18); // Offset to image data (after 22-byte header)

  return Buffer.concat([icoHeader, pngBuffer]);
}

export function encodeIcns(pngBuffer: Buffer): Buffer {
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write('ic08', 0, 4, 'ascii'); // 256x256 icon
  chunkHeader.writeUInt32BE(8 + pngBuffer.length, 4);

  const totalLength = 8 + 8 + pngBuffer.length;
  const icnsHeader = Buffer.alloc(8);
  icnsHeader.write('icns', 0, 4, 'ascii');
  icnsHeader.writeUInt32BE(totalLength, 4);

  return Buffer.concat([icnsHeader, chunkHeader, pngBuffer]);
}


/** Sample depth that sharp reports for 8-bit images. */
const SHARP_EIGHT_BIT_DEPTH = 'uchar';

export { AVIF_EFFORT, AVIF_TUNE };

/**
 * Targets whose output carries an explicit sRGB profile tag. Every other raster target is read as sRGB when it
 * has no profile (the nclx primaries of an AVIF, the default of PNG, JPEG and WebP), so a 480-byte tag there only
 * costs size: 7% of a small AVIF or WebP. An archival TIFF is read by tools that do not assume sRGB.
 */
const SRGB_TAGGED_TARGETS: ReadonlySet<string> = new Set(['tiff', 'tif']);

const SIXTEEN_BIT_CURVE_TARGETS: ReadonlySet<string> = new Set(['png', 'tiff', 'tif', 'avif', 'psd']);

/**
 * Keeps the metadata of the input. The targets of `SOURCE_BLOCK_TARGETS` carry the source's EXIF, XMP and ICC profile unchanged
 * (see `keepSourceBlocks`; the two profiles named there are the exception: they are applied to the pixels and not written). For the others, EXIF, XMP and IPTC are kept and the pixels are converted to sRGB through the input's
 * ICC profile; the sRGB profile is attached only for the targets in `SRGB_TAGGED_TARGETS`. An input with no metadata block and
 * the default density keeps nothing: asking the encoder to keep metadata makes it write an EXIF block synthesised from the
 * density (186 bytes, 3.5% of a small AVIF). Samples deeper than 8 bit that carry no profile are another exception: with the
 * profile kept, sharp renders such 16-bit RGB through a wide-gamut working profile and tags the result sRGB, which shifts every
 * colour (red drops, saturation rises). Those images keep only their blocks and reach the encoder as plain device RGB. The
 * pipeline has already been auto-oriented, which removes the Orientation tag from the kept EXIF block.
 */
async function preserveMetadata(pipeline: Sharp, target: string, srgbProfileIgnored: boolean, options: ConversionOptions): Promise<Sharp> {
  // Float targets apply the input's own colour description to the samples (see sdr-linear.ts) and write no metadata.
  if (FLOAT_TARGETS.has(target)) return pipeline;
  const meta = await metadataOf(pipeline);
  // A PNG written from a PNG is its compression: the profile it carries is attached as it is and no sample goes through it.
  if (meta.hasProfile && compressesPng(target, options)) return keepSourceBlocks(pipeline, meta, target, srgbProfileIgnored, true);
  if (
    meta.depth === SHARP_SIXTEEN_BIT_DEPTH &&
    (SIXTEEN_BIT_CURVE_TARGETS.has(target) || EIGHT_BIT_ONLY_TARGETS.has(target)) &&
    meta.icc !== undefined &&
    hasSrgbPrimaries(meta.icc) &&
    !isSrgbProfile(meta.icc)
  ) {
    const developed = await applyDevelopmentCurve(pipeline, meta, target, { defaultDensity: DEFAULT_DENSITY_PPI, tagsSrgb: SRGB_TAGGED_TARGETS.has(target) });
    if (developed !== null) return developed;
    if (SIXTEEN_BIT_CURVE_TARGETS.has(target)) return pipeline;
  }
  if (SOURCE_BLOCK_TARGETS.has(target)) return keepSourceBlocks(pipeline, meta, target, srgbProfileIgnored);
  const hasMetadataBlock = meta.exif !== undefined || meta.xmp !== undefined || meta.iptc !== undefined;
  const hasCustomDensity = meta.density !== undefined && meta.density !== DEFAULT_DENSITY_PPI;
  const isDeepWithoutProfile = meta.depth !== SHARP_EIGHT_BIT_DEPTH && !meta.hasProfile;
  const tagsSrgb = SRGB_TAGGED_TARGETS.has(target);
  if (isDeepWithoutProfile) return hasMetadataBlock || hasCustomDensity ? pipeline.keepExif() : pipeline;
  if (!hasMetadataBlock && !hasCustomDensity && !meta.hasProfile && !tagsSrgb) return pipeline;
  return pipeline.keepMetadata().withIccProfile('srgb', { attach: tagsSrgb });
}

/** Keeps typed conversion errors; wraps any other decoder failure in a ConversionFailedError (HTTP 400). */
function toImageDecodeError(err: unknown): ConversionFailedError {
  const pixelLimit = asInputPixelLimitError(err);
  if (pixelLimit instanceof ConversionFailedError) return pixelLimit;
  if (err instanceof ConversionFailedError) return err;
  const detail = err instanceof Error ? err.message : String(err);
  const failure = new ConversionFailedError(`Invalid image: it could not be decoded (${detail})`);
  failure.cause = err;
  return failure;
}

/** libvips and sharp report a source they cannot read this way (loaders, `*2vips`, corrupt or short input). */
const DECODE_FAILURE_PATTERN =
  /Input (buffer|file)|\b\w*load\w*:|\w+2vips:|corrupt|premature end|end of stream|truncated|unsupported image format|\bread error\b/i;

/**
 * Names a sharp/libvips failure after what failed: a source that cannot be read is a decode error, anything
 * else met while writing the output is an encode error. Typed conversion errors and non-library failures
 * (type errors, exhausted memory) pass through unchanged.
 */
function toImageFailure(err: unknown, target: string): unknown {
  const pixelLimit = asInputPixelLimitError(err);
  if (pixelLimit instanceof ConversionFailedError) return pixelLimit;
  if (err instanceof ConversionFailedError) return err;
  const isLibraryError = err instanceof Error && err.constructor === Error;
  if (!isLibraryError) return err;
  if (DECODE_FAILURE_PATTERN.test(err.message)) return toImageDecodeError(err);
  const failure = new ConversionFailedError(`Cannot encode the image as .${target} (${err.message})`);
  failure.cause = err;
  return failure;
}

const RGB_CHANNEL_COUNT = 3;
const MIN_PALETTE_COLOURS = 2;
const MAX_PALETTE_COLOURS = 256;
const FULL_DITHER = 1.0;
const NO_DITHER = 0.0;

/** The validated width, height and fit the request asks for, or null when it does not resize. */
function requestedResizeOf(options: ConversionOptions): PageResize | null {
  const width = outputSideOf(options.width, 'width');
  const height = outputSideOf(options.height, 'height');
  if (width === undefined && height === undefined) return null;
  return { width, height, fit: options.fit || 'contain' };
}

const VALID_CROP_POSITIONS: ReadonlySet<string> = new Set([
  'center',
  'north',
  'northeast',
  'east',
  'southeast',
  'south',
  'southwest',
  'west',
  'northwest',
  'entropy',
  'attention',
]);

/** Whether the request resizes, crops, or flattens the picture onto a background, so that the encoder would not read the source's own pixels. */
function changesSourcePixels(options: ConversionOptions, background: unknown): boolean {
  return requestedResizeOf(options) !== null || options.crop !== undefined || background !== undefined;
}

/**
 * Resize parameters for the requested width/height, or null when the request does not resize. The sides are
 * validated here, before sharp sees them, and a box over the output pixel limit is refused.
 */
function resizeOptionsOf(
  options: ConversionOptions,
  background: ReturnType<typeof parseBackground>,
  isOpaqueTarget: boolean
): ResizeOptions | null {
  const requested = requestedResizeOf(options);
  if (!requested) return null;
  if (requested.width !== undefined && requested.height !== undefined) assertOutputPixels(requested.width, requested.height);
  let position: ResizeOptions['position'];
  if (options.position !== undefined) {
    if (typeof options.position !== 'string' || !VALID_CROP_POSITIONS.has(options.position)) {
      throw new UnsupportedOptionError(`Unsupported crop position "${String(options.position)}".`);
    }
    position = options.position;
  }
  return {
    width: requested.width,
    height: requested.height,
    fit: requested.fit,
    ...(position !== undefined ? { position } : {}),
    kernel: resolveKernel(options),
    background: letterboxColour(background, isOpaqueTarget),
  };
}

async function applyCropToPipeline(
  pipeline: Sharp,
  crop: NonNullable<ConversionOptions['crop']>,
  frameSelection: FrameSelection | undefined
): Promise<Sharp> {
  const { left, top, width, height } = crop;
  if (
    !Number.isInteger(left) || !Number.isInteger(top) || !Number.isInteger(width) || !Number.isInteger(height) ||
    left < 0 || top < 0 || width < 1 || height < 1
  ) {
    throw new UnsupportedOptionError('Crop coordinates must be non-negative integers with positive width and height.');
  }
  assertOutputPixels(width, height);
  if (frameSelection?.keepsAnimation) {
    throw new UnsupportedOptionError('Explicit coordinate crop (left/top) is not supported for animated multi-frame images.');
  }
  const source = await metadataOf(pipeline);
  const swapsSides = (source.orientation ?? 1) >= FIRST_QUARTER_TURN_ORIENTATION;
  const sourceWidth = (swapsSides ? source.height : source.width) ?? 0;
  const sourceHeight = (swapsSides ? source.width : source.height) ?? 0;
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    throw new ConversionFailedError('Cannot crop image: source dimensions could not be determined.');
  }
  if (left + width > sourceWidth || top + height > sourceHeight) {
    throw new UnsupportedOptionError(
      `Crop region (${left},${top} ${width}x${height}) exceeds image dimensions (${sourceWidth}x${sourceHeight}).`
    );
  }
  return pipeline.extract({ left, top, width, height });
}

/** File extension of a target format's output (Ultra HDR is a JPEG). */
function outputExtensionOf(fmt: string): string {
  return fmt === 'ultrahdr' ? 'jpg' : fmt;
}

/** The EPS, EXR and Ultra HDR encoders read three bytes per pixel; any other layout would shear the picture. */
function assertRgbSamples(info: OutputInfo, target: string): void {
  if (info.channels !== RGB_CHANNEL_COUNT) {
    throw new ConversionFailedError(
      `Cannot encode .${target}: expected 3 colour channels per pixel but the decoded image has ${info.channels}`
    );
  }
}

/** True for an ICO or CUR file: named by its extension or recognised by the icon directory header (type 1 or 2). */
function isIconContainer(buffer: Buffer, sourceFormat: string): boolean {
  if (sourceFormat === 'ico' || sourceFormat === 'cur') return true;
  const hasDirectoryHeader = buffer.length >= ICON_DIRECTORY_SIGNATURE_BYTES && buffer[0] === 0 && buffer[1] === 0 && buffer[3] === 0;
  return hasDirectoryHeader && (buffer[2] === 1 || buffer[2] === 2);
}

/** Bytes of the icon directory header that identify the container: reserved 0, type 1 or 2, high byte 0. */
const ICON_DIRECTORY_SIGNATURE_BYTES = 4;

const BYTE_MAX_VALUE = 255;
/** Code bits of PQ output: a PNG keeps all 16, an AVIF is written at 10. */
const pqBitsFor = (target: string): number => (target === 'png' ? 16 : 10);

/** Targets written from linear float light, whose colour description is read from the input. */
const FLOAT_TARGETS: ReadonlySet<string> = new Set(['exr', 'ultrahdr']);

/** Targets that can store more than 8 bits per sample, and whose output depth follows the input's. */
const DEPTH_AWARE_TARGETS: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'png', 'tiff']);

/**
 * The 16-bit colourspace a PNG or TIFF is written in when the input has 16 bits per sample (grey stays grey), or
 * undefined for 8-bit inputs and when the request asks for 8 bits. Without it the library reduces the picture to
 * 8 bits on its way out.
 */
function deepColourspaceOf(meta: Metadata | undefined, options: ConversionOptions): 'rgb16' | 'grey16' | undefined {
  if (meta?.depth !== SHARP_SIXTEEN_BIT_DEPTH || options.colorDepth === 8) return undefined;
  return meta.space === 'b-w' || meta.space === 'grey16' ? 'grey16' : 'rgb16';
}

/**
 * Targets whose encoder choices (chroma, effort, scan search) follow the content of the picture, and whose analyses and
 * encoder read the pixels from one decode of a plain PNG. WebP's choices follow the quality alone and its encoder drops an
 * opaque alpha plane itself, so a WebP is the PNG handed straight to the encoder.
 */
const CONTENT_CLASSIFIED_TARGETS: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'avif']);

/** Deflate level of a 16-bit PNG: adaptive filtering makes level 6 as small as level 8 and faster. */
const DEEP_PNG_COMPRESSION_LEVEL = 6;

/** Deflate level 0 writes the pixels as stored blocks, which costs a copy and no compression. */
const STORED_DEFLATE_LEVEL = 0;

/**
 * Largest 16-bit picture (in sample bytes) encoded via in-memory `writePhotoPng16`; larger pictures stream horizontal
 * bands in bounded waves (`writePhotoPng16Streamed`) up to `PHOTO_BANDS_STREAM_MAX_BYTES` so peak RSS stays bounded.
 */
const PHOTO_BANDS_MAX_BYTES = 150_000_000;
const PHOTO_BANDS_STREAM_MAX_BYTES = 600_000_000;

function directUncompressedTiffLayout(
  activeBuffer: Buffer,
  meta: Metadata | undefined,
  options: ConversionOptions,
  resizeOptions: ResizeOptions | null | undefined,
  expectedBits: 8 | 16
): UncompressedTiffLayout | null {
  const filePath = sharpInput(activeBuffer);
  if (
    typeof filePath !== 'string' ||
    meta?.format !== 'tiff' ||
    resizeOptions != null ||
    options.crop !== undefined ||
    options.background !== undefined ||
    (meta.orientation ?? 1) >= FIRST_QUARTER_TURN_ORIENTATION
  ) {
    return null;
  }
  const layout = probeUncompressedSingleStripTiff(filePath);
  if (!layout || layout.bitsPerSample !== expectedBits) return null;
  if (layout.width !== meta.width || layout.height !== meta.height || layout.channels !== meta.channels) return null;
  return layout;
}

/** Bytes of the 16-bit pixels of a decoded picture, from its metadata (0 when its size is not known). */
function deepPixelBytes(meta: Metadata | undefined): number {
  return meta?.width !== undefined && meta.height !== undefined ? meta.width * meta.height * (meta.channels ?? 1) * 2 : 0;
}

/** Colourspaces whose pixels an embedded RGB ICC profile describes unchanged. */
const PROFILE_PRESERVING_SPACES: ReadonlySet<string> = new Set(['srgb', 'rgb16']);

/**
 * Renders the pipeline as a flat PSD: 16-bit sources stay 16-bit, alpha stays alpha, an RGB source's ICC profile
 * and density are written as image resources unless metadata is stripped. Large pictures stream horizontal strips
 * across CPU pool workers to keep both latency and peak memory bounded.
 */
async function encodePsdFromPipeline(
  pipeline: Sharp,
  options: ConversionOptions,
  activeBuffer: Buffer,
  resizeOptions: ResizeOptions | null | undefined
): Promise<Buffer> {
  const source = await metadataOf(pipeline);
  const sixteenBit = source.depth === SHARP_SIXTEEN_BIT_DEPTH;
  const depth = sixteenBit ? 16 : 8;
  if (source.width !== undefined && source.height !== undefined) {
    const swapsSides = (source.orientation ?? 1) >= FIRST_QUARTER_TURN_ORIENTATION;
    const upright = swapsSides ? { width: source.height, height: source.width } : { width: source.width, height: source.height };
    const target = resizedDimensions(upright.width, upright.height, options);
    assertPsdTargetDimensions(target.width, target.height, source.hasAlpha ? 4 : 3, depth);
  }
  const keepsProfile = options.stripMetadata !== true && source.icc !== undefined && PROFILE_PRESERVING_SPACES.has(source.space ?? '');
  const icc = keepsProfile ? source.icc : undefined;
  const densityPpi = options.stripMetadata === true ? undefined : source.density;

  const tiffLayout = directUncompressedTiffLayout(activeBuffer, source, options, resizeOptions, depth);
  if (
    tiffLayout !== null &&
    (tiffLayout.channels === RGB_CHANNEL_COUNT || tiffLayout.channels === RGB_CHANNEL_COUNT + 1)
  ) {
    const channels = tiffLayout.channels as PsdChannels;
    const rawBytes = tiffLayout.height * tiffLayout.rowBytes;
    if (rawBytes >= CPU_POOL_MIN_BYTES) {
      return withUncompressedTiffRowReader(tiffLayout, (readStrip) =>
        encodePsdStreamed(
          {
            width: tiffLayout.width,
            height: tiffLayout.height,
            channels,
            depth,
            icc,
            densityPpi,
            readStrip,
          },
          { signal: options.signal }
        )
      );
    }
  }

  const { data, info } = await pipeline
    .toColourspace(sixteenBit ? 'rgb16' : 'srgb')
    .raw({ depth: sixteenBit ? 'ushort' : 'uchar' })
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== RGB_CHANNEL_COUNT && info.channels !== RGB_CHANNEL_COUNT + 1) {
    throw new ConversionFailedError(`PSD encoding needs RGB or RGBA pixels; the picture decoded to ${info.channels} channels.`);
  }
  const channels = info.channels as PsdChannels;
  if (data.byteLength >= CPU_POOL_MIN_BYTES) {
    const rowBytes = info.width * channels * (depth / 8);
    return encodePsdStreamed(
      {
        width: info.width,
        height: info.height,
        channels,
        depth,
        icc,
        densityPpi,
        readStrip: async (top, rows) => data.subarray(top * rowBytes, (top + rows) * rowBytes),
      },
      { signal: options.signal }
    );
  }
  return encodePsd({
    width: info.width,
    height: info.height,
    channels,
    depth,
    samples: data,
    icc,
    densityPpi,
  });
}

/**
 * The public conversion: an AVIF encoder that `convertImage` started on the source file is stopped on every way out of the conversion
 * that did not use it.
 */
async function convertImageReleasingEncoder(
  inputBuffer: Buffer,
  targetFormat: string,
  options: ConversionOptions = {},
  originalFilename: string = 'image.png',
  sourceFormat?: string
): Promise<ConversionResult> {
  const directAvif = new DirectAvifSlot();
  try {
    return await convertImage(inputBuffer, targetFormat, pngQualityAsPalette(sourceFormat ?? '', targetFormat, options), originalFilename, sourceFormat, directAvif);
  } finally {
    await directAvif.abandon();
  }
}

export { convertImageReleasingEncoder as convertImage };

type DecodedRawBuffer = { rgb: Buffer; rgbFloat?: Float32Array; rgb16?: Uint16Array; width: number; height: number };

interface LoadedImageState {
  pipeline: Sharp;
  frameSelection?: FrameSelection;
  toneMapReport?: ToneMapReport;
  tagsPq: boolean;
  inputCicp: Cicp | null;
  hdrRadiance?: { rgb: Float32Array; width: number; height: number };
  decoded: DecodedForTarget | null;
  srgbProfileIgnored: boolean;
  rawDemosaiced: DecodedRawBuffer | null;
  packagedResult?: ConversionResult;
}

interface ImageEncodeContext {
  pipeline: Sharp;
  activeBuffer: Buffer;
  fmt: string;
  targetFormat: string;
  src: string;
  baseName: string;
  options: ConversionOptions;
  quality: number;
  content: ContentClass;
  pendingContent?: Promise<ContentClass>;
  inputMeta?: Metadata;
  inputSpace?: string;
  deepColourspace?: 'rgb16' | 'grey16';
  background: ReturnType<typeof parseBackground>;
  decoded: DecodedForTarget | null;
  resizeOptions?: ResizeOptions | null;
  rawDemosaiced: DecodedRawBuffer | null;
  tagsPq: boolean;
  inputCicp: Cicp | null;
  hdrRadiance?: { rgb: Float32Array; width: number; height: number };
  alphaIsOpaqueAfterResize?: boolean;
  directAvif: DirectAvifSlot;
  frameSelection?: FrameSelection;
  isRawInput: boolean;
}

function targetColorSpaceIcc(targetColorSpace: ConversionOptions['targetColorSpace']): Buffer | undefined {
  if (targetColorSpace === 'display-p3') return DISPLAY_P3_ICC;
  if (targetColorSpace === 'rec2020') return REC2020_ICC;
  return undefined;
}

async function recognizeImagePagesForOcr(
  inputBuffer: Buffer,
  src: string,
  options: ConversionOptions,
  parallelBands: boolean
): Promise<OcrResult[]> {
  options.signal?.throwIfAborted();
  const isBmp = src === 'bmp' || inputBuffer.subarray(0, 2).toString('ascii') === 'BM';
  if (isBmp) {
    const png = await (await pipelineFromBitmap(decodeBmp(inputBuffer))).png().toBuffer();
    return [await performOcr(png, options.ocrLanguage, undefined, options.ocrDetectOrientation, parallelBands, options.signal)];
  }
  const header = await assertEncodedImageWithinLimit(inputBuffer);
  if ((header.pages ?? 1) <= 1 && options.page === undefined && options.pages === undefined) {
    return [await performOcr(inputBuffer, options.ocrLanguage, undefined, options.ocrDetectOrientation, parallelBands, options.signal)];
  }
  const { pages } = await decodePdfPages(inputBuffer, options, src, true);
  assertPageImageCount(pages.length);
  if (pages.length === 1) {
    return [await performOcr(pages[0].png, options.ocrLanguage, undefined, options.ocrDetectOrientation, parallelBands, options.signal)];
  }
  const recognized = await recognizeEncodedImagePages(
    pages.map((p, idx) => ({ pageNumber: idx + 1, read: async () => p.png })),
    {
      language: options.ocrLanguage,
      detectOrientation: options.ocrDetectOrientation,
      parallelBands: parallelBands ? undefined : false,
      jobDeadlineMs: remainingJobMs(options),
      signal: options.signal,
    }
  );
  return pages.map((_, idx) => recognized.get(idx + 1) ?? { text: '', confidence: null, wordCount: 0, lines: [] });
}

function summarizeOcrPageResults(results: readonly OcrResult[]): { text: string; confidence: number | null } {
  const texts = results.map((r) => r.text.trim()).filter(Boolean);
  let confSum = 0;
  let confCount = 0;
  for (const r of results) {
    if (r.confidence !== null) {
      confSum += r.confidence;
      confCount++;
    }
  }
  return { text: texts.join('\n\n'), confidence: confCount > 0 ? confSum / confCount : null };
}

async function convertImageToOcrXml(
  inputBuffer: Buffer,
  src: string,
  fmt: 'hocr' | 'alto',
  options: ConversionOptions,
  baseName: string,
  originalFilename: string
): Promise<ConversionResult> {
  const results = await recognizeImagePagesForOcr(inputBuffer, src, options, !STRUCTURED_OCR_TARGETS.has(fmt));
  const payload = results.length === 1 ? results[0] : results;
  const summary = summarizeOcrPageResults(results);
  const isHocr = fmt === 'hocr';
  const xml = isHocr
    ? exportHocr(payload, { documentTitle: baseName, filename: originalFilename })
    : exportAlto(payload, { filename: originalFilename });
  const buffer = Buffer.from(xml, 'utf-8');
  return {
    buffer,
    mimeType: isHocr ? 'application/xhtml+xml' : 'application/xml',
    filename: `${baseName}.${isHocr ? 'hocr' : 'xml'}`,
    size: buffer.length,
    ocrExtractedText: summary.text,
    ocrConfidence: summary.confidence,
  };
}

async function convertImageToOcrStructured(
  inputBuffer: Buffer,
  src: string,
  fmt: 'json' | 'txt',
  options: ConversionOptions,
  baseName: string,
  originalFilename: string
): Promise<ConversionResult> {
  const results = await recognizeImagePagesForOcr(inputBuffer, src, options, fmt === 'txt');
  const summary = summarizeOcrPageResults(results);
  if (fmt === 'json') {
    const json = exportOcrToJson(results.length === 1 ? results[0] : results, {
      language: options.ocrLanguage,
      filename: originalFilename,
    });
    const buffer = Buffer.from(json, 'utf-8');
    return {
      buffer,
      mimeType: 'application/json',
      filename: `${baseName}.json`,
      size: buffer.length,
      ocrExtractedText: summary.text,
      ocrConfidence: summary.confidence,
    };
  }
  const buffer = Buffer.from(summary.text, 'utf-8');
  return {
    buffer,
    mimeType: 'text/plain',
    filename: `${baseName}.txt`,
    size: buffer.length,
    ocrExtractedText: summary.text,
    ocrConfidence: summary.confidence,
  };
}

function extractRawEmbeddedPreview(activeBuffer: Buffer, src: string, options: ConversionOptions): Buffer {
  if (!options.allowEmbeddedPreview) {
    throw new RawEngineRequiredError(
      `Unable to decode RAW camera sensor data for .${src} without external raw engine. To extract the embedded preview JPEG instead, enable allowEmbeddedPreview.`
    );
  }
  let largestJpg: Buffer | null = null;
  let searchPos = 0;
  while (searchPos < activeBuffer.length - 4) {
    const startIdx = activeBuffer.indexOf(JPEG_SOI_MARKER, searchPos);
    if (startIdx === -1) break;
    const endIdx = findJpegEnd(activeBuffer, startIdx);
    const candidate = activeBuffer.subarray(startIdx, endIdx === -1 ? undefined : endIdx);
    if (!largestJpg || candidate.length > largestJpg.length) largestJpg = candidate;
    if (endIdx === -1) break;
    searchPos = endIdx;
  }
  if (largestJpg && largestJpg.length >= 64) return largestJpg;
  throw new ConversionFailedError(`No valid embedded preview found in RAW image .${src}.`);
}

async function decodeExrSource(
  activeBuffer: Buffer,
  fmt: string,
  options: ConversionOptions,
  toneMap: ReturnType<typeof resolveToneMap>,
  classifiesContent: boolean
): Promise<LoadedImageState> {
  const exrDecoded = await decodeOpenExrAsync(activeBuffer, { signal: options.signal });
  if (toneMap === 'none' && !holdsHdr(fmt, options)) {
    throw new UnsupportedOptionError(NO_TONE_MAP_MESSAGE);
  }
  const renderMode = toneMap === 'none' ? 'bt2390' : toneMap;
  const exrColour = exrPrimaries(exrDecoded.attrs);
  const nits = exrNits(exrDecoded, renderMode);
  const rendition = renderNitsAsSdr(nits, exrColour, renderMode);
  const toneMapReport = toneMap === 'none' ? undefined : rendition.report;

  let radiance = exrDecoded.rgb;
  if (!samePrimaries(exrColour, BT709_PRIMARIES)) {
    const toBt709 = primariesToPrimaries(exrColour, BT709_PRIMARIES);
    radiance = new Float32Array(exrDecoded.rgb.length);
    for (let i = 0; i < radiance.length; i += RGB_CHANNEL_COUNT) {
      const [r, g, b] = [exrDecoded.rgb[i], exrDecoded.rgb[i + 1], exrDecoded.rgb[i + 2]];
      radiance[i] = toBt709[0] * r + toBt709[1] * g + toBt709[2] * b;
      radiance[i + 1] = toBt709[3] * r + toBt709[4] * g + toBt709[5] * b;
      radiance[i + 2] = toBt709[6] * r + toBt709[7] * g + toBt709[8] * b;
    }
  }
  const rawDemosaiced: DecodedRawBuffer = {
    rgb: rendition.rgb,
    rgbFloat: radiance,
    rgb16: rendition.rgb16,
    width: exrDecoded.width,
    height: exrDecoded.height,
  };
  if (toneMap === 'none' && PQ_OUTPUT_TARGETS.has(fmt)) {
    const pipeline = boundSharp(sharp(encodePq2020(nits, exrColour, pqBitsFor(fmt)), {
      raw: { width: exrDecoded.width, height: exrDecoded.height, channels: RGB_CHANNEL_COUNT },
    }));
    return { pipeline, toneMapReport, tagsPq: true, inputCicp: null, decoded: null, srgbProfileIgnored: false, rawDemosaiced };
  }
  const { pipeline, decoded } = decodedRawPipeline(
    { samples: rendition.rgb, width: exrDecoded.width, height: exrDecoded.height, channels: RGB_CHANNEL_COUNT },
    'exr',
    classifiesContent
  );
  return { pipeline, toneMapReport, tagsPq: false, inputCicp: null, decoded, srgbProfileIgnored: false, rawDemosaiced };
}

async function decodeUltraHdrSource(activeBuffer: Buffer, classifiesContent: boolean): Promise<LoadedImageState> {
  const uHdr = await reconstructUltraHdr(activeBuffer);
  const rgb16 = new Uint16Array(uHdr.width * uHdr.height * RGB_CHANNEL_COUNT);
  for (let i = 0; i < uHdr.width * uHdr.height * RGB_CHANNEL_COUNT; i++) {
    rgb16[i] = Math.max(0, Math.min(65535, Math.round(applyIec61966SrgbGamma(uHdr.rgbFloat[i]) * 65535.0)));
  }
  const rawDemosaiced: DecodedRawBuffer = {
    rgb: uHdr.sdrRgb,
    rgbFloat: uHdr.rgbFloat,
    rgb16,
    width: uHdr.width,
    height: uHdr.height,
  };
  const { pipeline, decoded } = decodedRawPipeline(
    { samples: uHdr.sdrRgb, width: uHdr.width, height: uHdr.height, channels: RGB_CHANNEL_COUNT },
    'ultrahdr',
    classifiesContent
  );
  return { pipeline, tagsPq: false, inputCicp: null, decoded, srgbProfileIgnored: false, rawDemosaiced };
}

interface StandardSourceParams {
  inputBuffer: Buffer;
  activeBuffer: Buffer;
  fmt: string;
  targetFormat: string;
  sourceFormat: string | undefined;
  originalFilename: string;
  baseName: string;
  options: ConversionOptions;
  background: ReturnType<typeof parseBackground>;
  toneMap: ReturnType<typeof resolveToneMap>;
  classifiesContent: boolean;
  directAvif: DirectAvifSlot;
}

async function packageMultiFrameSource(selection: FrameSelection, params: StandardSourceParams): Promise<ConversionResult | null> {
  const { fmt, options, background, baseName, inputBuffer, targetFormat, originalFilename, sourceFormat } = params;
  const frameFields = { sourceFrameCount: selection.sourceFrameCount, frameUsed: selection.frameUsed };
  if (selection.animation) {
    assertAnimatableOptions(options);
    const animated = await encodeDecodedAnimation(
      selection.animation,
      fmt as 'gif' | 'webp',
      resizeOptionsOf(options, background, false),
      {
        quality: clampQuality(options.quality, FALLBACK_QUALITY),
        colours: Math.min(MAX_PALETTE_COLOURS, Math.max(MIN_PALETTE_COLOURS, options.colors || MAX_PALETTE_COLOURS)),
        dither: options.dither !== false ? FULL_DITHER : NO_DITHER,
      }
    );
    return {
      buffer: animated,
      mimeType: fmt === 'gif' ? 'image/gif' : 'image/webp',
      filename: `${baseName}.${fmt}`,
      size: animated.length,
      ...frameFields,
    };
  }
  const convertPage = (page: number) =>
    convertImageReleasingEncoder(
      inputBuffer,
      targetFormat,
      { ...options, page, pages: undefined, multiPageOutput: undefined },
      originalFilename,
      sourceFormat
    );
  return packagePageOutputs(selection, { target: fmt, baseName, extension: outputExtensionOf(fmt), frameFields }, convertPage);
}

async function decodeStandardImageSource(params: StandardSourceParams): Promise<LoadedImageState> {
  const { activeBuffer, fmt, options, background, toneMap, classifiesContent, directAvif } = params;
  const header = await assertEncodedImageWithinLimit(activeBuffer);
  const frameSelection = await selectFrames(activeBuffer, fmt, options, requestedResizeOf(options), header);
  const packaged = await packageMultiFrameSource(frameSelection, params);
  if (packaged) {
    return {
      pipeline: boundSharp(sharp()),
      frameSelection,
      tagsPq: false,
      inputCicp: null,
      decoded: null,
      srgbProfileIgnored: false,
      rawDemosaiced: null,
      packagedResult: packaged,
    };
  }

  let pipeline = withHeader(openLimitedSharp(frameSelection.source, frameSelection.input), frameSelection.metadata);
  let inputCicp = readStillCicp(activeBuffer);
  let toneMapReport: ToneMapReport | undefined;
  let tagsPq = false;
  let hdrRadiance: { rgb: Float32Array; width: number; height: number } | undefined;
  let decoded: DecodedForTarget | null = null;
  let srgbProfileIgnored = false;

  if (inputCicp !== null && hdrTransferOf(inputCicp) !== null) {
    if (toneMap === 'none' && !holdsHdr(fmt, options)) throw new UnsupportedOptionError(NO_TONE_MAP_MESSAGE);
    let hdrTarget: HdrStillTarget = 'sdr';
    if (fmt === 'exr') hdrTarget = 'radiance';
    else if (toneMap === 'none' && PQ_OUTPUT_TARGETS.has(fmt)) hdrTarget = 'hdr-pq';
    if (hdrTarget === 'radiance' && requestedResizeOf(options) !== null) {
      throw new UnsupportedOptionError('width and height are not applied to HDR radiance output; convert at full size or choose another target');
    }
    const hdr = await renderHdrStill(pipeline, inputCicp, toneMap, hdrTarget, pqBitsFor(fmt));
    pipeline = hdr.pipeline;
    toneMapReport = hdr.report;
    tagsPq = hdr.tagsPq;
    if (hdr.radiance) hdrRadiance = { rgb: hdr.radiance, width: hdr.width, height: hdr.height };
    inputCicp = null;
  } else if (isSrgbOrUntaggedCicp(inputCicp) && classifiesContent && !frameSelection.keepsAnimation) {
    const changesPixels = changesSourcePixels(options, background);
    decoded = await decodePlainImageForTarget(
      pipeline,
      frameSelection.source,
      { fmt, changesPixels, stripsMetadata: options.stripMetadata === true },
      startDirectAvifOn(directAvif, fmt, changesPixels, frameSelection.source, options)
    );
    pipeline = decoded?.pipeline ?? pipeline;
  }

  if (inputCicp === null && decoded === null && !frameSelection.keepsAnimation && options.stripMetadata !== true && keepsSourceBlocks(fmt, options)) {
    const withoutProfile = await openWithoutSrgbProfile(pipeline, frameSelection);
    if (withoutProfile !== null) {
      pipeline = withoutProfile;
      srgbProfileIgnored = true;
    }
  }
  return { pipeline, frameSelection, toneMapReport, tagsPq, inputCicp, hdrRadiance, decoded, srgbProfileIgnored, rawDemosaiced: null };
}

async function loadImageSource(
  params: StandardSourceParams & { src: string; isRawInput: boolean; rawDemosaiced: DecodedRawBuffer | null }
): Promise<LoadedImageState> {
  const { activeBuffer, src, fmt, options, toneMap, classifiesContent, isRawInput } = params;
  try {
    let loaded: LoadedImageState;
    if (params.rawDemosaiced) {
      const { pipeline, decoded } = decodedRawPipeline(
        { samples: params.rawDemosaiced.rgb, width: params.rawDemosaiced.width, height: params.rawDemosaiced.height, channels: RGB_CHANNEL_COUNT },
        src,
        classifiesContent
      );
      loaded = { pipeline, tagsPq: false, inputCicp: null, decoded, srgbProfileIgnored: false, rawDemosaiced: params.rawDemosaiced };
    } else if (src === 'bmp' || activeBuffer.subarray(0, 2).toString('ascii') === 'BM') {
      const { pipeline, decoded } = await pipelineForBitmapTarget(decodeBmp(activeBuffer), src, classifiesContent);
      loaded = { pipeline, tagsPq: false, inputCicp: null, decoded, srgbProfileIgnored: false, rawDemosaiced: null };
    } else if (isIconContainer(activeBuffer, src)) {
      const { pipeline, decoded } = await pipelineForIconTarget(decodeIco(activeBuffer, requestedResizeOf(options) ?? undefined), src, classifiesContent);
      loaded = { pipeline, tagsPq: false, inputCicp: null, decoded, srgbProfileIgnored: false, rawDemosaiced: null };
    } else if (src === 'icns' || activeBuffer.subarray(0, 4).toString('ascii') === 'icns') {
      const pipeline = await openInputImage(await icnsPictureBytes(activeBuffer, options.signal));
      loaded = { pipeline, tagsPq: false, inputCicp: null, decoded: null, srgbProfileIgnored: false, rawDemosaiced: null };
    } else if (isOpenExrInput(activeBuffer, src)) {
      loaded = await decodeExrSource(activeBuffer, fmt, options, toneMap, classifiesContent);
    } else if (src === 'ultrahdr') {
      loaded = await decodeUltraHdrSource(activeBuffer, classifiesContent);
    } else {
      loaded = await decodeStandardImageSource(params);
      if (loaded.packagedResult) return loaded;
    }

    if (isRawInput) await metadataOf(loaded.pipeline);
    loaded.pipeline = loaded.pipeline.rotate();
    if (options.stripMetadata !== true) {
      loaded.pipeline = await preserveMetadata(loaded.pipeline, fmt, loaded.srgbProfileIgnored, options);
    }
    return loaded;
  } catch (err: unknown) {
    if (err instanceof InputPixelLimitError) throw err;
    if (!isRawInput) throw toImageDecodeError(err);
    const demosaiced = decodeRawBayerSensor(params.inputBuffer, src, options);
    if (!demosaiced) {
      throw new RawEngineRequiredError(`Unsupported camera RAW format '${src}': unable to decode RAW sensor data without native RAW decoder`);
    }
    const { pipeline, decoded } = decodedRawPipeline(
      { samples: demosaiced.rgb, width: demosaiced.width, height: demosaiced.height, channels: RGB_CHANNEL_COUNT },
      src,
      classifiesContent
    );
    return { pipeline, tagsPq: false, inputCicp: null, decoded, srgbProfileIgnored: false, rawDemosaiced: demosaiced };
  }
}

async function applyResizeToPipeline(
  pipeline: Sharp,
  resizeOptions: ResizeOptions,
  frameSelection: FrameSelection | undefined
): Promise<{ pipeline: Sharp; reducesInLinearLight: boolean }> {
  const canvas = frameSelection?.keepsAnimation ? frameSelection.canvas : undefined;
  let linearLight: string | undefined;
  if (canvas) {
    const resized = resizedDimensions(canvas.width, canvas.height, resizeOptions);
    assertAnimationBudget(resized.width, resized.height, canvas.frames, 'The resized animation');
  } else {
    const source = await metadataOf(pipeline);
    const swapsSides = (source.orientation ?? 1) >= FIRST_QUARTER_TURN_ORIENTATION;
    const sourceWidth = (swapsSides ? source.height : source.width) ?? 0;
    const sourceHeight = (swapsSides ? source.width : source.height) ?? 0;
    if (sourceWidth > 0 && sourceHeight > 0) {
      const resized = resizedDimensions(sourceWidth, sourceHeight, resizeOptions);
      assertOutputPixels(resized.width, resized.height);
      if (needsLinearLight(sourceWidth, sourceHeight, resized.width, resized.height)) linearLight = source.space;
    }
  }
  let out = pipeline.resize(resizeOptions);
  if (linearLight !== undefined) {
    out = out.pipelineColourspace(LINEAR_PIPELINE_SPACE).toColourspace(colourspaceAfterLinearResize(linearLight));
  }
  return { pipeline: out, reducesInLinearLight: linearLight !== undefined };
}

async function resolveImageContentClass(
  pipeline: Sharp,
  deepPipeline: Sharp | undefined,
  decoded: DecodedForTarget | null,
  fmt: string,
  shouldClassify: boolean
): Promise<{ content: ContentClass; pendingContent?: Promise<ContentClass> }> {
  if (!shouldClassify) return { content: 'photo' };
  if (decoded) return { content: decoded.content ?? classifyRaster(decoded.raster) };
  if (fmt === 'avif' && (await metadataOf(pipeline)).depth === SHARP_SIXTEEN_BIT_DEPTH) {
    const pendingContent = classifyContent(pipeline, deepPipeline);
    pendingContent.catch(() => undefined);
    return { content: 'photo', pendingContent };
  }
  const content = await classifyContent(pipeline, deepPipeline).catch((err: unknown) => {
    throw toImageFailure(err, fmt);
  });
  return { content };
}

async function encodePngTarget(ctx: ImageEncodeContext): Promise<Buffer> {
  const { pipeline, options, rawDemosaiced, tagsPq, src, fmt, inputMeta, deepColourspace, content, inputSpace, background } = ctx;
  if ((options.outputDepth === 16 || options.colorDepth === 16) && rawDemosaiced?.rgb16 && !tagsPq) {
    return encode16BitPngAsync(rawDemosaiced.width, rawDemosaiced.height, rawDemosaiced.rgb16, targetColorSpaceIcc(options.targetColorSpace));
  }

  let outputBuffer: Buffer;
  if (writesPalettePng(options)) {
    const colours = Math.min(256, Math.max(2, options.colors || 256));
    const level = palettePngLevel(8, src, fmt, inputMeta, options);
    if (quantizesInScript(options)) {
      await assertPixelBudgetBeforeDecode(pipeline, options, QUANTIZER_PIXEL_BUDGET);
      const { data, info } = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const rgbaBuffer = (await oklabPaletteRaster(data, info.width, info.height, colours, options)).rgba;
      outputBuffer = await boundSharp(sharp(rgbaBuffer, { raw: { width: info.width, height: info.height, channels: 4 } }))
        .png({ palette: true, colours, dither: 0, compressionLevel: level })
        .toBuffer();
    } else {
      outputBuffer = await writePalettePng(pipeline, { colours, dither: options.dither !== false, level, options });
    }
  } else {
    let photoPng: Buffer | null = null;
    const pixelBytes = deepPixelBytes(inputMeta);
    if (deepColourspace && content === 'photo' && pixelBytes >= CPU_POOL_MIN_BYTES && pixelBytes <= PHOTO_BANDS_STREAM_MAX_BYTES) {
      const raster = pipeline.toColourspace(deepColourspace);
      const tiffLayout = directUncompressedTiffLayout(ctx.activeBuffer, inputMeta, options, ctx.resizeOptions, 16);
      if (tiffLayout !== null) {
        const template = await raster.clone().extract({ left: 0, top: 0, width: 1, height: 1 }).png({ compressionLevel: STORED_DEFLATE_LEVEL }).toBuffer();
        photoPng = await withUncompressedTiffRowReader(tiffLayout, (readRows) =>
          writePhotoPng16Streamed(
            {
              width: tiffLayout.width,
              height: tiffLayout.height,
              channels: tiffLayout.channels,
              template,
              readRows,
            },
            { signal: options.signal }
          )
        );
      } else if (pixelBytes <= PHOTO_BANDS_MAX_BYTES) {
        const [{ data, info }, template] = await Promise.all([
          raster.clone().raw({ depth: 'ushort' }).toBuffer({ resolveWithObject: true }),
          raster.clone().extract({ left: 0, top: 0, width: 1, height: 1 }).png({ compressionLevel: STORED_DEFLATE_LEVEL }).toBuffer(),
        ]);
        photoPng = await writePhotoPng16({ samples: data, width: info.width, height: info.height, channels: info.channels, template }, { signal: options.signal });
      } else {
        const [{ data, info }, template] = await Promise.all([
          raster.clone().raw({ depth: 'ushort' }).toBuffer({ resolveWithObject: true }),
          raster.clone().extract({ left: 0, top: 0, width: 1, height: 1 }).png({ compressionLevel: STORED_DEFLATE_LEVEL }).toBuffer(),
        ]);
        const rowBytes = info.width * info.channels * 2;
        photoPng = await writePhotoPng16Streamed(
          {
            width: info.width,
            height: info.height,
            channels: info.channels,
            template,
            readRows: async (top, rows) => Buffer.from(data.subarray(top * rowBytes, (top + rows) * rowBytes)),
          },
          { signal: options.signal }
        );
      }
    }
    if (photoPng) {
      outputBuffer = photoPng;
    } else if (deepColourspace) {
      outputBuffer = await pipeline.toColourspace(deepColourspace).png({ compressionLevel: DEEP_PNG_COMPRESSION_LEVEL, adaptiveFiltering: true }).toBuffer();
    } else {
      const targetPipe = staysGrey(inputSpace, background) ? pipeline.toColourspace('b-w') : pipeline;
      outputBuffer = await targetPipe.png(eightBitPngOptions(content, src, inputMeta, options)).toBuffer();
    }
  }

  if (tagsPq) {
    outputBuffer = writePngCicp(outputBuffer, { primaries: CICP_PRIMARIES_BT2020, transfer: CICP_TRANSFER_PQ, matrix: CICP_MATRIX_IDENTITY, fullRange: true });
  }
  return outputBuffer;
}

async function encodeExrTarget(ctx: ImageEncodeContext): Promise<Buffer> {
  const { rawDemosaiced, options, src, activeBuffer, hdrRadiance, pipeline, inputMeta, inputCicp } = ctx;
  const halfFloat = options.outputDepth !== 32;
  if (rawDemosaiced?.rgbFloat) {
    return encodeOpenExrAsync(rawDemosaiced.rgbFloat, rawDemosaiced.width, rawDemosaiced.height, halfFloat);
  }

  let hdrFloat: Float32Array | null = null;
  let imgW = 0;
  let imgH = 0;
  if (src === 'ultrahdr') {
    const uHdr = await reconstructUltraHdr(activeBuffer);
    hdrFloat = uHdr.rgbFloat;
    imgW = uHdr.width;
    imgH = uHdr.height;
  } else {
    try {
      const uHdr = await reconstructUltraHdr(activeBuffer);
      hdrFloat = uHdr.rgbFloat;
      imgW = uHdr.width;
      imgH = uHdr.height;
    } catch (err) {
      rethrowInputPixelLimit(err);
    }
  }

  if (hdrRadiance) return encodeOpenExrAsync(hdrRadiance.rgb, hdrRadiance.width, hdrRadiance.height, halfFloat);
  if (hdrFloat && imgW > 0 && imgH > 0) return encodeOpenExrAsync(hdrFloat, imgW, imgH, halfFloat);

  await assertPixelBudgetBeforeDecode(pipeline, options);
  const linear = await decodeLinearBt709(pipeline, inputMeta ?? (await metadataOf(pipeline)), inputCicp);
  assertPixelBudget(linear.width, linear.height, HDR_FLOAT_PIXEL_BUDGET);
  return encodeOpenExrAsync(linear.rgb, linear.width, linear.height, halfFloat);
}

async function encodeUltraHdrTarget(ctx: ImageEncodeContext): Promise<Buffer> {
  const { rawDemosaiced, quality, pipeline, options, inputMeta, inputCicp } = ctx;
  if (rawDemosaiced?.rgbFloat) {
    return encodeUltraHdrJpeg(rawDemosaiced.rgb, rawDemosaiced.rgbFloat, rawDemosaiced.width, rawDemosaiced.height, { quality });
  }
  await assertPixelBudgetBeforeDecode(pipeline, options);
  const linear = await decodeLinearBt709(pipeline, inputMeta ?? (await metadataOf(pipeline)), inputCicp);
  assertPixelBudget(linear.width, linear.height, HDR_FLOAT_PIXEL_BUDGET);
  const base = Buffer.allocUnsafe(linear.rgb.length);
  const floatPix = new Float32Array(linear.rgb.length);
  for (let i = 0; i < base.length; i++) {
    base[i] = Math.round(encodeSrgb(linear.rgb[i]) * BYTE_MAX_VALUE);
    floatPix[i] = Math.max(0, linear.rgb[i]);
  }
  return encodeUltraHdrJpeg(base, floatPix, linear.width, linear.height, { quality });
}

async function encodeIcoTarget(pipeline: Sharp, options: ConversionOptions): Promise<Buffer> {
  const icoPipeline = pipeline.clone().resize({
    width: Math.min(256, options.width || 256),
    height: Math.min(256, options.height || 256),
    fit: 'contain',
    background: { r: 0, g: 0, b: 0, alpha: 0 },
  });
  if (options.colorDepth === 8 || options.palette || quantizesInScript(options)) {
    const { png, width, height } = await encodeIconPng(icoPipeline, options);
    return encodeIco(png, width, height);
  }
  const { data: pngBuf, info } = await icoPipeline.png().toBuffer({ resolveWithObject: true });
  return encodeIco(pngBuf, info.width, info.height);
}

async function encodeAvifTarget(ctx: ImageEncodeContext): Promise<{ outputBuffer: Buffer; mimeType: string; avifEncoder: AvifEncoder }> {
  const { pipeline, options, pendingContent, content, background, tagsPq, alphaIsOpaqueAfterResize, directAvif } = ctx;
  const avif = await encodeAvif({
    pipeline,
    options,
    contentOf: pendingContent ?? content,
    keepsGrey: isNeutralColour(background),
    cicp: tagsPq ? PQ_AVIF_CICP : undefined,
    alphaIsOpaque: alphaIsOpaqueAfterResize,
    directAvif,
  });
  const outputBuffer =
    tagsPq && avif.encoder === AVIF_ENCODER_IMAGE_LIBRARY
      ? setAvifColour(avif.buffer, CICP_PRIMARIES_BT2020, CICP_TRANSFER_PQ)
      : avif.buffer;
  return { outputBuffer, mimeType: 'image/avif', avifEncoder: avif.encoder };
}

async function encodeTiffTarget(ctx: ImageEncodeContext): Promise<Buffer> {
  const { options, rawDemosaiced, deepColourspace, pipeline } = ctx;
  if ((options.outputDepth === 16 || options.colorDepth === 16) && rawDemosaiced?.rgb16) {
    return encode16BitTiff(rawDemosaiced.width, rawDemosaiced.height, rawDemosaiced.rgb16, targetColorSpaceIcc(options.targetColorSpace));
  }
  return (deepColourspace ? pipeline.toColourspace(deepColourspace) : pipeline).tiff(buildTiffOptions(options)).toBuffer();
}

async function encodeBmpTarget(pipeline: Sharp, options: ConversionOptions): Promise<Buffer> {
  if (options.colorDepth === 8 || options.palette) {
    return encodeBmp8Output(pipeline, options);
  }
  const { data, info } = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return encodeBmp(data, info.width, info.height, info.channels);
}

async function encodeJpegTarget(ctx: ImageEncodeContext): Promise<Buffer> {
  const { options, rawDemosaiced, quality, pipeline, content, inputSpace, background, decoded, src, resizeOptions } = ctx;
  if (options.gainMap && rawDemosaiced?.rgbFloat) {
    return encodeUltraHdrJpeg(rawDemosaiced.rgb, rawDemosaiced.rgbFloat, rawDemosaiced.width, rawDemosaiced.height, { quality });
  }
  return encodeJpegFromPipeline(pipeline, { options, content, inputSpace, background, decoded, source: src, resize: resizeOptions ?? undefined });
}

async function encodePostscriptTarget(ctx: ImageEncodeContext): Promise<Buffer> {
  const { pipeline, fmt, frameSelection, isRawInput } = ctx;
  const { data: rawRgb, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  assertRgbSamples(info, fmt);
  return encodePostscript(rawRgb, info.width, info.height, fmt === 'eps', await selectionDensity(frameSelection, !isRawInput));
}

async function encodeXpsTarget(pipeline: Sharp, baseName: string): Promise<Buffer> {
  const picture = await pipeline.png().toBuffer({ resolveWithObject: true });
  return buildOpenXpsPackage(
    [{ title: baseName, image: { buffer: withPngDensity96(picture.data), format: 'png', width: picture.info.width, height: picture.info.height } }],
    baseName
  );
}

async function encodeImageTarget(ctx: ImageEncodeContext): Promise<{ outputBuffer: Buffer; mimeType: string; avifEncoder?: AvifEncoder }> {
  const { fmt, targetFormat, pipeline, options, content, frameSelection, baseName } = ctx;
  switch (fmt) {
    case 'jpg':
    case 'jpeg':
      return { outputBuffer: await encodeJpegTarget(ctx), mimeType: 'image/jpeg' };
    case 'png':
      return { outputBuffer: await encodePngTarget(ctx), mimeType: 'image/png' };
    case 'webp':
      return { outputBuffer: await pipeline.webp(webpOptionsFor(options.quality)).toBuffer(), mimeType: 'image/webp' };
    case 'avif':
      return encodeAvifTarget(ctx);
    case 'tiff':
      return { outputBuffer: await encodeTiffTarget(ctx), mimeType: 'image/tiff' };
    case 'exr':
      return { outputBuffer: await encodeExrTarget(ctx), mimeType: 'image/x-exr' };
    case 'ultrahdr':
      return { outputBuffer: await encodeUltraHdrTarget(ctx), mimeType: 'image/jpeg' };
    case 'gif':
      return { outputBuffer: await encodeGifOutput(pipeline, options, content, frameSelection?.keepsAnimation === true), mimeType: 'image/gif' };
    case 'bmp':
      return { outputBuffer: await encodeBmpTarget(pipeline, options), mimeType: 'image/bmp' };
    case 'ico':
      return { outputBuffer: await encodeIcoTarget(pipeline, options), mimeType: 'image/x-icon' };
    case 'icns': {
      const pngBuf = await pipeline.clone().resize({ width: 256, height: 256, fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
      return { outputBuffer: encodeIcns(pngBuf), mimeType: 'image/x-icns' };
    }
    case 'psd':
      return { outputBuffer: await encodePsdFromPipeline(pipeline, options, ctx.activeBuffer, ctx.resizeOptions), mimeType: 'image/vnd.adobe.photoshop' };
    case 'eps':
    case 'ps':
      return { outputBuffer: await encodePostscriptTarget(ctx), mimeType: 'application/postscript' };
    case 'odd': {
      const { data: pngPicture, info } = await pipeline.png().toBuffer({ resolveWithObject: true });
      return { outputBuffer: await buildOdgPackage(pngPicture, info.width, info.height, 'odd'), mimeType: ODD_MIMETYPE };
    }
    case 'xps':
      return { outputBuffer: await encodeXpsTarget(pipeline, baseName), mimeType: XPS_MIMETYPE };
    default:
      throw new UnsupportedTargetError(`Unsupported image target format: ${targetFormat}`);
  }
}

async function prepareImagePipelineForEncode(params: {
  loaded: Awaited<ReturnType<typeof loadImageSource>>;
  fmt: string;
  src: string;
  options: ConversionOptions;
  background: RgbColour | undefined;
}) {
  const { loaded, fmt, src, options, background } = params;
  let pipeline = loaded.pipeline;
  const isOpaqueTarget = OPAQUE_IMAGE_TARGETS.has(fmt);
  const dropsOpaqueAlpha =
    isOpaqueTarget &&
    loaded.decoded?.alphaIsOpaque === true &&
    background === undefined &&
    options.width === undefined &&
    options.height === undefined;

  let deepPipeline: Sharp | undefined;
  const reductionMeta = EIGHT_BIT_ONLY_TARGETS.has(fmt) ? await metadataOf(pipeline) : undefined;
  const roundsToEightBits = reducesAtEncode(fmt, reductionMeta, background !== undefined, dropsOpaqueAlpha);
  if ((background !== undefined || isOpaqueTarget) && !dropsOpaqueAlpha) {
    if (CONTENT_CLASSIFIED_TARGETS.has(fmt) && loaded.decoded === null && (await metadataOf(pipeline)).depth === SHARP_SIXTEEN_BIT_DEPTH) {
      deepPipeline = pipeline.clone();
    }
    if (!roundsToEightBits) pipeline = pipeline.pipelineColourspace('srgb');
  }

  resolveKernel(options);
  const inputMeta = DEPTH_AWARE_TARGETS.has(fmt) || FLOAT_TARGETS.has(fmt) ? await metadataOf(pipeline) : undefined;
  const deepColourspace = deepColourspaceOf(inputMeta, options);
  const shouldClassify =
    (CONTENT_CLASSIFIED_TARGETS.has(fmt) ||
      fmt === 'gif' ||
      choosesPngFilter(fmt, options, deepColourspace !== undefined || !!loaded.rawDemosaiced?.rgb16, src, inputMeta)) &&
    !loaded.frameSelection?.keepsAnimation;
  const { content, pendingContent } = await resolveImageContentClass(pipeline, deepPipeline, loaded.decoded, fmt, shouldClassify);

  let reducesInLinearLight = false;
  if (options.crop !== undefined) {
    pipeline = await applyCropToPipeline(pipeline, options.crop, loaded.frameSelection);
  }
  const resizeOptions = resizeOptionsOf(options, background, isOpaqueTarget);
  if (resizeOptions) {
    const resized = await applyResizeToPipeline(pipeline, resizeOptions, loaded.frameSelection);
    pipeline = resized.pipeline;
    reducesInLinearLight = resized.reducesInLinearLight;
  }
  if (roundsToEightBits && !reducesInLinearLight) pipeline = roundedToEightBits(pipeline, reductionMeta?.channels ?? 3);
  if (isOpaqueTarget) {
    pipeline = dropsOpaqueAlpha ? pipeline.removeAlpha() : pipeline.flatten({ background: flattenColour(background) });
  }

  return { pipeline, content, pendingContent, inputMeta, deepColourspace, resizeOptions };
}

async function convertImage(
  inputBuffer: Buffer,
  targetFormat: string,
  options: ConversionOptions,
  originalFilename: string,
  sourceFormat: string | undefined,
  directAvif: DirectAvifSlot
): Promise<ConversionResult> {
  return withImageOperationDeadline(options, () =>
    convertImageWithDeadline(inputBuffer, targetFormat, options, originalFilename, sourceFormat, directAvif)
  );
}

async function convertImageWithDeadline(
  inputBuffer: Buffer,
  targetFormat: string,
  options: ConversionOptions,
  originalFilename: string,
  sourceFormat: string | undefined,
  directAvif: DirectAvifSlot
): Promise<ConversionResult> {
  const baseName = safeOutputStem(originalFilename || 'image.png', 'image');
  const fmt = targetFormat.toLowerCase();
  const src = (sourceFormat || '').toLowerCase();
  const background = parseBackground(options.background);
  const toneMap = resolveToneMap(options);

  if (fmt === 'pdf') {
    if (RAW_CAMERA_FORMATS.has(src) || isOpenExrInput(inputBuffer, src)) {
      const decoded = await convertImageReleasingEncoder(inputBuffer, 'png', { ...options, ocrEnabled: false }, originalFilename, src);
      return convertImageToPdf(decoded.buffer, options, baseName, 'png', false);
    }
    return convertImageToPdf(inputBuffer, options, baseName, src);
  }
  if (fmt === 'hocr' || fmt === 'alto') {
    return convertImageToOcrXml(inputBuffer, src, fmt, options, baseName, originalFilename);
  }
  if ((fmt === 'json' || fmt === 'txt') && options.ocrEnabled) {
    return convertImageToOcrStructured(inputBuffer, src, fmt, options, baseName, originalFilename);
  }

  let activeBuffer = inputBuffer;
  if (src === 'svg' || isSvg(activeBuffer)) {
    activeBuffer = normalizeSvgBufferForRendering(sanitizeSvgBuffer(activeBuffer));
  }

  const isRawInput = RAW_CAMERA_FORMATS.has(src);
  let isEmbeddedPreview = false;
  const initialRaw = isRawInput ? decodeRawBayerSensor(activeBuffer, src, options) : null;
  if (isRawInput && !initialRaw) {
    activeBuffer = extractRawEmbeddedPreview(activeBuffer, src, options);
    isEmbeddedPreview = true;
  }

  const loaded = await loadImageSource({
    inputBuffer,
    activeBuffer,
    fmt,
    targetFormat,
    sourceFormat,
    src,
    originalFilename,
    baseName,
    options,
    background,
    toneMap,
    classifiesContent: CONTENT_CLASSIFIED_TARGETS.has(fmt),
    directAvif,
    isRawInput,
    rawDemosaiced: initialRaw,
  });
  if (loaded.packagedResult) return loaded.packagedResult;

  const prepared = await prepareImagePipelineForEncode({ loaded, fmt, src, options, background });

  let encoded: { outputBuffer: Buffer; mimeType: string; avifEncoder?: AvifEncoder };
  try {
    encoded = await encodeImageTarget({
      pipeline: prepared.pipeline,
      activeBuffer,
      fmt,
      targetFormat,
      src,
      baseName,
      options,
      quality: clampQuality(options.quality, FALLBACK_QUALITY),
      content: prepared.content,
      pendingContent: prepared.pendingContent,
      inputMeta: prepared.inputMeta,
      inputSpace: prepared.inputMeta?.space,
      deepColourspace: prepared.deepColourspace,
      background,
      decoded: loaded.decoded,
      resizeOptions: prepared.resizeOptions,
      rawDemosaiced: loaded.rawDemosaiced,
      tagsPq: loaded.tagsPq,
      inputCicp: loaded.inputCicp,
      hdrRadiance: loaded.hdrRadiance,
      alphaIsOpaqueAfterResize: prepared.resizeOptions ? undefined : loaded.decoded?.alphaIsOpaque,
      directAvif,
      frameSelection: loaded.frameSelection,
      isRawInput,
    });
  } catch (err: unknown) {
    throw toImageFailure(err, fmt);
  }

  const metadata =
    loaded.toneMapReport === undefined && encoded.avifEncoder === undefined
      ? undefined
      : {
          ...(loaded.toneMapReport === undefined ? {} : { toneMap: loaded.toneMapReport }),
          ...(encoded.avifEncoder === undefined ? {} : { avifEncoder: encoded.avifEncoder }),
        };
  return {
    buffer: encoded.outputBuffer,
    mimeType: encoded.mimeType,
    filename: `${baseName}.${outputExtensionOf(fmt)}`,
    size: encoded.outputBuffer.length,
    isEmbeddedPreview: isEmbeddedPreview || undefined,
    ...(metadata === undefined ? {} : { metadata }),
    ...(loaded.frameSelection?.sourceFrameCount === undefined
      ? {}
      : { sourceFrameCount: loaded.frameSelection.sourceFrameCount, frameUsed: loaded.frameSelection.frameUsed }),
  };
}

/** Decodes the pages a PDF is built from: BMP/ICO payloads directly, anything else through the frame rules. */
async function decodePdfPages(
  activeBuffer: Buffer,
  options: ConversionOptions,
  sourceFormat: string | undefined, statesDensity: boolean
): Promise<{ pages: PdfPageImage[]; sourceFrameCount?: number; frameUsed?: number }> {
  const toPage = async (
    pipeline: Sharp,
    density: PrintDensity = DEFAULT_PRINT_DENSITY,
    preserveGray = false
  ): Promise<PdfPageImage> => {
    const rotated = pipeline.rotate();
    const encoded = preserveGray ? rotated.toColourspace('b-w').png() : rotated.png();
    const { data, info } = await encoded.toBuffer({ resolveWithObject: true });
    return { png: data, width: info.width, height: info.height, density };
  };

  if (sourceFormat === 'bmp' || activeBuffer.subarray(0, 2).toString('ascii') === 'BM') {
    return { pages: [await toPage(await pipelineFromBitmap(decodeBmp(activeBuffer)))] };
  }
  if (isIconContainer(activeBuffer, sourceFormat ?? '')) {
    return { pages: [await toPage(await pipelineFromIcon(decodeIco(activeBuffer, requestedResizeOf(options) ?? undefined)))] };
  }

  // A PDF holds several pages, so a multi-page source keeps all of them here (pdf is not a tiff target).
  // Every page is checked from its own header before it is decoded: page 1's header says nothing of the rest.
  await assertEncodedImageWithinLimit(activeBuffer);
  const selection = await selectFrames(activeBuffer, 'pdf', options);
  const frameFields = { sourceFrameCount: selection.sourceFrameCount, frameUsed: selection.frameUsed };
  if (selection.zipPages) {
    const pages: PdfPageImage[] = [];
    for (const page of selection.zipPages) {
      const pageInput = { page: page - 1 };
      const pageMeta = await assertEncodedImageWithinLimit(activeBuffer, undefined, pageInput);
      const preserveGray = (pageMeta.space === 'b-w' || pageMeta.space === 'grey16') && !pageMeta.hasAlpha;
      pages.push(
        await toPage(
          openLimitedSharp(activeBuffer, pageInput),
          await pictureDensity(activeBuffer, pageInput, statesDensity),
          preserveGray
        )
      );
    }
    return { pages, ...frameFields };
  }
  const pageMeta = await assertEncodedImageWithinLimit(selection.source, undefined, selection.input);
  const preserveGray = (pageMeta.space === 'b-w' || pageMeta.space === 'grey16') && !pageMeta.hasAlpha;
  return {
    pages: [
      await toPage(
        openLimitedSharp(selection.source, selection.input),
        await pictureDensity(selection.source, selection.input, statesDensity),
        preserveGray
      ),
    ],
    ...frameFields,
  };
}

/** True when the declared source or leading magic bytes identify an OpenEXR file. */
function isOpenExrInput(buffer: Buffer, src: string): boolean {
  return src === 'exr' || (buffer.length >= 4 && buffer[0] === 0x76 && buffer[1] === 0x2f && buffer[2] === 0x31 && buffer[3] === 0x01);
}

/** True when the file starts with the JPEG start-of-image marker and a following marker. */
function looksLikeJpeg(buffer: Buffer): boolean {
  return buffer.length >= JPEG_SOI_MARKER.length && buffer.subarray(0, JPEG_SOI_MARKER.length).equals(JPEG_SOI_MARKER);
}

/**
 * The PDF of a JPEG that goes in unchanged, or null when it must be decoded instead: not a JPEG, a coding the PDF
 * filter does not read (arithmetic, lossless, 12-bit), a header that cannot be read, or a file the image library cannot
 * decode strictly (a scan cut short: the decoding path then reads it as far as it goes or answers the typed error, see
 * `truncatedJpegDecodeOptions`). The declared size is checked against the input pixel limit first (HTTP 413).
 */
async function jpegPassthroughPdf(
  buffer: Buffer,
  options: ConversionOptions,
  baseName: string,
  sourceFormat?: string
): Promise<ConversionResult | null> {
  if (sourceFormat !== undefined && sourceFormat !== '' && !JPEG_SOURCE_FORMATS.has(sourceFormat.toLowerCase())) return null;
  if (!looksLikeJpeg(buffer)) return null;
  const plan = planJpegPassthrough(buffer);
  if (plan === null) return null;
  assertInputPixels(plan.width, plan.height);
  try {
    await openLimitedSharp(buffer).stats();
  } catch (err) {
    rethrowInputPixelLimit(err);
    return null;
  }
  const pdf = await buildJpegPdf(buffer, plan, { orientation: options.orientation });
  return { buffer: pdf, mimeType: 'application/pdf', filename: `${baseName}.pdf`, size: pdf.length };
}

const JPEG_SOURCE_FORMATS: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'jpe', 'jif', 'jfif']);

async function convertImageToPdf(
  inputBuffer: Buffer,
  options: ConversionOptions,
  baseName: string,
  sourceFormat?: string, statesDensity = true
): Promise<ConversionResult> {
  let activeBuffer = inputBuffer;
  if (sourceFormat === 'svg' || isSvg(activeBuffer)) {
    activeBuffer = normalizeSvgBufferForRendering(sanitizeSvgBuffer(activeBuffer));
  }

  // A JPEG that a PDF can carry as it is goes in byte for byte (OCR needs pixels, so it takes the decoding path).
  if (!options.ocrEnabled) {
    const passthrough = await jpegPassthroughPdf(activeBuffer, options, baseName, sourceFormat);
    if (passthrough) return passthrough;
  }

  if (options.ocrEnabled) {
    const directOcrPdf = await tryDirectOcrSearchablePdf(activeBuffer, options, baseName, {
      skipDirect: sourceFormat === 'svg' || isSvg(activeBuffer) || sourceFormat === 'bmp' || activeBuffer.subarray(0, 2).toString('ascii') === 'BM' || isIconContainer(activeBuffer, sourceFormat ?? ''),
      statesDensity,
      mapFailure: (err) => toImageFailure(err, 'pdf'),
    });
    if (directOcrPdf) return directOcrPdf;
  }

  let decodedPages: Awaited<ReturnType<typeof decodePdfPages>>;
  try {
    decodedPages = await decodePdfPages(activeBuffer, options, sourceFormat, statesDensity);
  } catch (err: unknown) {
    throw toImageFailure(err, 'pdf');
  }
  const { pages, sourceFrameCount, frameUsed } = decodedPages;
  const frameFields = sourceFrameCount === undefined ? {} : { sourceFrameCount, frameUsed };

  // If OCR is requested, generate an authentic Searchable PDF with invisible text layer
  if (options.ocrEnabled) {
    if (pages.length === 1) {
      return renderOcrSearchablePdf(pages[0].png, options, baseName, statesDensity, undefined, frameFields);
    }
    assertPageImageCount(pages.length);
    const recognized = await recognizeEncodedImagePages(
      pages.map((p, idx) => ({ pageNumber: idx + 1, read: async () => p.png })),
      {
        language: options.ocrLanguage,
        detectOrientation: options.ocrDetectOrientation,
        jobDeadlineMs: remainingJobMs(options),
        signal: options.signal,
      }
    );
    const sandwichPages: SandwichImagePageInput[] = pages.map((p, idx) => ({
      image: p.png,
      ocrResult: recognized.get(idx + 1),
      dpi: statesDensity ? p.density.x : DEFAULT_PRINT_DENSITY.x,
    }));
    const orderedResults = pages
      .map((_, idx) => recognized.get(idx + 1))
      .filter((r): r is OcrResult => r !== undefined);
    const summary = summarizeOcrPageResults(orderedResults);
    const buffer = await createLosslessSandwichPdfFromImages(sandwichPages, options, baseName);
    const result: ConversionResult = {
      buffer,
      mimeType: 'application/pdf',
      filename: `${baseName}.pdf`,
      size: buffer.length,
      ocrExtractedText: summary.text,
      ocrConfidence: summary.confidence,
      ...frameFields,
    };
    const directConformance = directPdfAConformanceForOcr(options);
    if (directConformance !== null) {
      markPdfADirectExported(result, directConformance);
    }
    return result;
  }

  const buffer = await assemblePicturePdf(pages, options.orientation);
  return { buffer, mimeType: 'application/pdf', filename: `${baseName}.pdf`, size: buffer.length, ...frameFields };
}
