import zlib from 'node:zlib';
import { withUprightOrientation } from './image-orientation';
import { ConversionFailedError, type ConversionOptions, type ConversionResult } from '../types';
import { convertImage } from './image';
import { withLegacyDdsPixelFormat } from './image-dds-header';
import { decodeWithMagick, type MagickSource } from './image-magick-cli';
import { decodeWithDjxl } from './image-jxl-cli';
import { decodeWithOpenJpeg } from './image-openjpeg-cli';
import { decodeWbmpToPng } from './image-wbmp';
import { usesOldStyleJpeg, withSortedTiffTags } from './image-tiff-directories';
import { writesProgramPalette } from './image-content';
import { pngQualityAsPalette } from './image-encoder-defaults';
import { markedForOptimiser, wantsPngOptimiser, withOptimisedPng } from './png-optimise';

/**
 * Which still-image sources the image library cannot read itself, and which command-line decoder reads each. The
 * answer is a lossless PNG (a TIFF when the file holds several pages), which the image pipeline then converts as it
 * converts any other picture. A source the library reads is not listed: it never leaves the library.
 */

export interface ExternalDecoded {
  buffer: Buffer;
  /** The format of `buffer`, as the registry names it. */
  format: 'png' | 'tiff';
}

const MAGICK_BY_FORMAT: ReadonlyMap<string, MagickSource> = new Map<string, MagickSource>([
  ['psd', { coder: 'psd', label: 'PSD', result: { kind: 'first' } }],
  // Photoshop Large Document: the PSD coder reads version 2 of the header too, and the policy of the decoders names only PSD.
  ['psb', { coder: 'psd', label: 'PSB', result: { kind: 'first' } }],
  ['tga', { coder: 'tga', label: 'TGA', result: { kind: 'first' } }],
  // ICB, VDA and VST are the TGA format under the names of the Truevision graphics boards.
  ['icb', { coder: 'tga', label: 'ICB', result: { kind: 'first' } }],
  ['vda', { coder: 'tga', label: 'VDA', result: { kind: 'first' } }],
  ['vst', { coder: 'tga', label: 'VST', result: { kind: 'first' } }],
  ['pcx', { coder: 'pcx', label: 'PCX', result: { kind: 'first' } }],
  ['dds', { coder: 'dds', label: 'DDS', result: { kind: 'first' } }],
  ['pcd', { coder: 'pcd', label: 'PCD', result: { kind: 'default' } }],
  ['pbm', { coder: 'pnm', label: 'PBM', result: { kind: 'first' } }],
  ['pgm', { coder: 'pnm', label: 'PGM', result: { kind: 'first' } }],
  ['ppm', { coder: 'pnm', label: 'PPM', result: { kind: 'first' } }],
  ['pnm', { coder: 'pnm', label: 'PNM', result: { kind: 'first' } }],
  ['heic', { coder: 'heic', label: 'HEIC', result: { kind: 'first' } }],
  ['heif', { coder: 'heic', label: 'HEIF', result: { kind: 'first' } }],
  ['hif', { coder: 'heic', label: 'HIF', result: { kind: 'first' } }],
]);
const OPENJPEG_FORMATS: ReadonlySet<string> = new Set(['jp2', 'j2k', 'jpf']);
const HEIF_FORMATS: ReadonlySet<string> = new Set(['heic', 'heif', 'hif']);
const TIFF_FORMATS: ReadonlySet<string> = new Set(['tif', 'tiff']);
const OLD_STYLE_JPEG_TIFF: MagickSource = { coder: 'tiff', label: 'TIFF', result: { kind: 'pages' }, tolerateWarnings: true };

/** GIMP XCF file header: `gimp xcf `, a four-character version, a NUL, then the canvas width and height as big-endian 32-bit values. */
const XCF_MAGIC = 'gimp xcf ';
const XCF_VERSION_END = 13;
const XCF_CANVAS_OFFSET = 14;
const XCF_HEADER_BYTES = 22;

/** The canvas the header of a GIMP project states. */
function xcfCanvas(xcf: Buffer): { width: number; height: number } {
  const valid = xcf.length >= XCF_HEADER_BYTES && xcf.toString('latin1', 0, XCF_MAGIC.length) === XCF_MAGIC && xcf[XCF_VERSION_END] === 0;
  const width = valid ? xcf.readUInt32BE(XCF_CANVAS_OFFSET) : 0;
  const height = valid ? xcf.readUInt32BE(XCF_CANVAS_OFFSET + 4) : 0;
  if (width === 0 || height === 0) throw new ConversionFailedError('Invalid image: the XCF header could not be decoded');
  return { width, height };
}

const PNG_SIGNATURE_BYTES = 8;
const PNG_CHUNK_OVERHEAD_BYTES = 12;
const PNG_CRC_OFFSET_FROM_END = 4;
const EXIF_CHUNK_TYPE = 'eXIf';

/**
 * Sets the Orientation of a PNG's `eXIf` chunk to 1. libheif has already applied the image's rotation and mirroring
 * (`irot`, `imir`) to the pixels, and HEIF says the EXIF orientation is not to be applied on top of them (ISO/IEC
 * 23008-12 section 6.5.10), so a decoder that keeps the tag would turn the picture twice.
 */
export function withUprightExifOrientation(png: Buffer): Buffer {
  let offset = PNG_SIGNATURE_BYTES;
  while (offset + PNG_CHUNK_OVERHEAD_BYTES <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('latin1', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + PNG_CRC_OFFSET_FROM_END > png.length) return png;
    if (type === EXIF_CHUNK_TYPE) {
      const out = Buffer.from(png);
      withUprightOrientation(png.subarray(dataStart, dataEnd)).copy(out, dataStart);
      out.writeUInt32BE(zlib.crc32(out.subarray(offset + 4, dataEnd)), dataEnd);
      return out;
    }
    offset = dataEnd + PNG_CRC_OFFSET_FROM_END;
  }
  return png;
}

/**
 * Decodes `input` when its format is one the image library cannot read, or null when the library reads it. `format` is
 * the registry id of the source.
 */
export async function decodeExternalImage(input: Buffer, format: string, signal?: AbortSignal): Promise<ExternalDecoded | null> {
  if (OPENJPEG_FORMATS.has(format)) return { buffer: await decodeWithOpenJpeg(input, signal), format: 'png' };
  if (format === 'jxl') return { buffer: await decodeWithDjxl(input, signal), format: 'png' };
  if (format === 'xcf') return decodeWithMagick(input, { coder: 'xcf', label: 'XCF', result: { kind: 'canvas', ...xcfCanvas(input) } }, signal);
  const magick = MAGICK_BY_FORMAT.get(format);
  if (magick !== undefined) {
    const decoded = await decodeWithMagick(format === 'dds' ? withLegacyDdsPixelFormat(input) : input, magick, signal);
    return HEIF_FORMATS.has(format) ? { ...decoded, buffer: withUprightExifOrientation(decoded.buffer) } : decoded;
  }
  if (TIFF_FORMATS.has(format) && usesOldStyleJpeg(input)) return decodeWithMagick(input, OLD_STYLE_JPEG_TIFF, signal);
  if (format === 'wbmp') return { buffer: await decodeWbmpToPng(input), format: 'png' };
  return null;
}

/**
 * Converts a still-image source: one the image library cannot read is decoded by its command-line decoder first and
 * converted as the PNG (or TIFF) that comes back; every other source is converted as it is, a TIFF after its directories
 * are put in order (see `withSortedTiffTags`).
 */
export async function convertImageSource(
  input: Buffer,
  targetFormat: string,
  options: ConversionOptions,
  originalFilename: string,
  sourceFormat: string
): Promise<ConversionResult> {
  const readable = TIFF_FORMATS.has(sourceFormat) ? withSortedTiffTags(input) : input;
  const external = await decodeExternalImage(readable, sourceFormat, options.signal);
  if (external === null) {
    // A PNG written from a PNG is a compression of it (entries 198 and 213), so the encoder writes the cheapest file and the lossless
    // optimiser has the last word (entries 232 and 247), except for an indexed file that quantizr-pixels writes with its own deflater (entry 258).
    const isPngTarget = targetFormat.toLowerCase() === 'png';
    const compresses = sourceFormat === 'png' && isPngTarget;
    const converted = await convertImage(readable, targetFormat, compresses ? markedForOptimiser(options) : options, originalFilename, sourceFormat);
    // The palette a quality stands for (pngQualityAsPalette, applied inside convertImage) decides as an explicit palette does.
    const shouldOptimise = (compresses || (isPngTarget && wantsPngOptimiser(options))) &&
      !writesProgramPalette(pngQualityAsPalette(sourceFormat, targetFormat, options));
    return shouldOptimise ? withOptimisedPng(converted, { signal: options.signal }) : converted;
  }
  const isPngTarget = targetFormat.toLowerCase() === 'png';
  const converted = await convertImage(external.buffer, targetFormat, options, originalFilename, external.format);
  const shouldOptimise = isPngTarget && wantsPngOptimiser(options) &&
    !writesProgramPalette(pngQualityAsPalette(external.format, targetFormat, options));
  return shouldOptimise ? withOptimisedPng(converted, { signal: options.signal }) : converted;
}
