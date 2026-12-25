/**
 * Fail-closed magic-byte MIME sniffing and format compatibility verification.
 */
import { FileExtensionSpoofError } from 'filefairy-internal';
import {
  CFBF_MAGIC,
  COMPOUND_FILE_ONLY_EXTENSIONS,
  GZIP_EXTENSIONS,
  ID3_MAGIC,
  id3v2Payload,
  isGzipFamilyCompatible,
  isMpegAudioSync,
  isPostScriptCompatible,
  lacksOwnSignature,
  ownSignatureVerdict,
  refusedWithoutSignature,
  signatureFormatOf,
  sniffAacContainer,
  sniffFixedSignature,
  sniffFlacContainer,
  sniffZipPackage,
  startsWithBytes,
} from './format-signatures';

/** ISO base media `ftyp` box layout (ISO/IEC 14496-12 section 4.3): size, type, major brand, minor version, compatible brands. */
const FTYP_MAJOR_BRAND_OFFSET = 8;
const FTYP_COMPATIBLE_BRANDS_OFFSET = 16;
/** A size field of 1 puts a 64-bit largesize at offset 8, which shifts every following field by 8 bytes. */
const FTYP_LARGESIZE_FIELD_VALUE = 1;
const FTYP_LARGESIZE_OFFSET = 8;
const FTYP_LARGESIZE_HEADER_BYTES = 16;
/** The box type `ftyp` follows the 32-bit size field of the first box. */
const FTYP_BOX_TYPE = [0x66, 0x74, 0x79, 0x70];
const FTYP_TYPE_OFFSET = 4;
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46];
/** EBML header (Matroska, WebM). */
const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3];
const FTYP_LARGESIZE_MAJOR_BRAND_OFFSET = 16;
const FTYP_LARGESIZE_COMPATIBLE_BRANDS_OFFSET = 24;
const FTYP_BRAND_BYTES = 4;
/** An ftyp box lists a handful of brands; anything longer is not scanned further (same bound as the AVIF colour reader). */
const FTYP_MAX_SCANNED_BYTES = 256;
/** A box size of 0 extends the box to the end of the file. */
const BOX_SIZE_TO_END = 0;
/** AV1 image file format brands: still image and image sequence. */
const AVIF_BRANDS = new Set(['avif', 'avis']);
/** HEVC-coded HEIF brands (ISO/IEC 23008-12 Annex B): images, image sequences and their extended-range variants. */
const HEVC_IMAGE_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs']);
/** Codec-neutral HEIF structural brands (ISO/IEC 23008-12 section 10): image item (mif1, mif2), minimized image item (mif3), image sequence (msf1). */
const HEIF_STRUCTURAL_BRANDS = new Set(['mif1', 'mif2', 'mif3', 'msf1']);
/** AVC-coded HEIF brands (ISO/IEC 23008-12 Annex): image and image sequence. */
const AVC_IMAGE_BRANDS = new Set(['avci', 'avcs']);
/** File extensions that an AV1 image or a HEIF image may carry. */
const AVIF_EXTENSIONS = new Set(['avif']);
const HEIF_EXTENSIONS = new Set(['heic', 'heif', 'hif']);

/** Reads the major and compatible brands of the `ftyp` box at the start of the buffer, bounded by the box, the buffer and the scan limit. */
function readFtypBrands(buf: Buffer): { major: string; compatible: string[] } {
  const declaredSize = buf.readUInt32BE(0);
  const hasLargesize = declaredSize === FTYP_LARGESIZE_FIELD_VALUE;
  let boxSize = declaredSize;
  if (hasLargesize && buf.length >= FTYP_LARGESIZE_HEADER_BYTES) {
    const largesize = buf.readBigUInt64BE(FTYP_LARGESIZE_OFFSET);
    boxSize = largesize > BigInt(buf.length) ? buf.length : Number(largesize);
  } else if (hasLargesize) {
    boxSize = buf.length;
  }
  const majorOffset = hasLargesize ? FTYP_LARGESIZE_MAJOR_BRAND_OFFSET : FTYP_MAJOR_BRAND_OFFSET;
  const firstCompatibleOffset = hasLargesize ? FTYP_LARGESIZE_COMPATIBLE_BRANDS_OFFSET : FTYP_COMPATIBLE_BRANDS_OFFSET;
  if (buf.length < majorOffset + FTYP_BRAND_BYTES) return { major: '', compatible: [] };

  const major = buf.toString('ascii', majorOffset, majorOffset + FTYP_BRAND_BYTES);
  const boxEnd = boxSize === BOX_SIZE_TO_END ? buf.length : Math.min(boxSize, buf.length);
  const scanEnd = Math.min(boxEnd, FTYP_MAX_SCANNED_BYTES);
  const compatible: string[] = [];
  for (let offset = firstCompatibleOffset; offset + FTYP_BRAND_BYTES <= scanEnd; offset += FTYP_BRAND_BYTES) {
    compatible.push(buf.toString('ascii', offset, offset + FTYP_BRAND_BYTES));
  }
  return { major, compatible };
}

/**
 * Classifies an ISO base media file by its brands. An audio major brand is audio, an AV1 or HEVC image major brand
 * is that image. Only a codec-neutral HEIF major brand (mif1, msf1) defers to the compatible brands: an AV1 image
 * brand, then an HEVC image brand, else a plain HEIF image. Every other major brand is video, whatever it is
 * compatible with.
 */
function sniffIsoBaseMediaBrands(buf: Buffer): string {
  const { major, compatible } = readFtypBrands(buf);
  if (major.startsWith('M4A') || major.startsWith('M4B')) return 'audio/mp4';
  if (AVIF_BRANDS.has(major)) return 'image/avif';
  if (HEVC_IMAGE_BRANDS.has(major)) return 'image/heic';
  if (AVC_IMAGE_BRANDS.has(major)) return 'image/heif';
  if (HEIF_STRUCTURAL_BRANDS.has(major)) {
    if (compatible.some((brand) => AVIF_BRANDS.has(brand))) return 'image/avif';
    if (compatible.some((brand) => HEVC_IMAGE_BRANDS.has(brand))) return 'image/heic';
    return 'image/heif';
  }
  return 'video/mp4';
}

const FONT_TAG_MIME: Readonly<Record<string, string>> = {
  wOFF: 'font/woff',
  wOF2: 'font/woff2',
  OTTO: 'font/otf',
  true: 'font/ttf',
};

function sniffFontMime(buf: Buffer): string | undefined {
  if (buf.length < 4) return undefined;
  const tag = buf.toString('ascii', 0, 4);
  if (Object.hasOwn(FONT_TAG_MIME, tag)) return FONT_TAG_MIME[tag];
  if (buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) return 'font/ttf';
  return undefined;
}

function sniffRiffMime(buf: Buffer): string | undefined {
  if (buf.length < 12 || !startsWithBytes(buf, RIFF_MAGIC)) return undefined;
  const riffType = buf.toString('ascii', 8, 12);
  if (riffType === 'WEBP') return 'image/webp';
  if (riffType === 'WAVE') return 'audio/wav';
  if (riffType === 'AVI ') return 'video/x-msvideo';
  return undefined;
}

function isZipSignature(buf: Buffer): boolean {
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) return false;
  return (buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06) || (buf[2] === 0x07 && buf[3] === 0x08);
}

function sniffCfbfMime(buf: Buffer): string {
  const headerSnippet = buf.toString('latin1', 0, Math.min(buf.length, 4096));
  if (headerSnippet.includes('HWP Document File')) return 'application/x-hwp';
  if (headerSnippet.includes('Workbook') || headerSnippet.includes('Book')) return 'application/vnd.ms-excel';
  if (headerSnippet.includes('WordDocument')) return 'application/msword';
  if (headerSnippet.includes('PowerPoint Document')) return 'application/vnd.ms-powerpoint';
  return 'application/x-cfbf';
}

function sniffEbmlMime(buf: Buffer): string {
  const headerSnippet = buf.toString('latin1', 0, Math.min(buf.length, 4096));
  if (headerSnippet.includes('webm')) return 'video/webm';
  if (headerSnippet.includes('mka')) return 'audio/x-matroska';
  return 'video/x-matroska';
}

function sniffAudioContainerMime(buf: Buffer): string | undefined {
  if ((buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) || sniffAacContainer(buf)) return 'audio/aac';
  if (sniffFlacContainer(buf)) return 'audio/flac';
  if (startsWithBytes(buf, ID3_MAGIC) || isMpegAudioSync(buf)) return 'audio/mpeg';
  return undefined;
}

/**
 * Authentic initial-byte MIME magic sniffing for common binary formats.
 * Analyzes magic byte signatures to detect format families accurately,
 * preventing extension spoofing and ensuring fail-closed input verification.
 */
export function sniffMimeTypeFromMagicBytes(buffer: Buffer | Uint8Array): string | undefined {
  if (!buffer || buffer.length < 2) return undefined;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  const fixed = sniffFixedSignature(buf);
  if (fixed) return fixed;
  if (buf.length >= 14 && buf[0] === 0x42 && buf[1] === 0x4d && buf.readUInt32LE(6) === 0) return 'image/bmp';

  const riff = sniffRiffMime(buf);
  if (riff) return riff;
  if (isZipSignature(buf)) return sniffZipPackage(buf);
  if (startsWithBytes(buf, CFBF_MAGIC)) return sniffCfbfMime(buf);

  const audio = sniffAudioContainerMime(buf);
  if (audio) return audio;
  if (buf.length >= 12 && startsWithBytes(buf, FTYP_BOX_TYPE, FTYP_TYPE_OFFSET)) return sniffIsoBaseMediaBrands(buf);

  const fontMime = sniffFontMime(buf);
  if (fontMime) return fontMime;
  if (buf.length >= 12 && buf.toString('ascii', 0, 12) === 'ISO-10303-21') return 'model/step';
  if (startsWithBytes(buf, EBML_MAGIC)) return sniffEbmlMime(buf);
  return undefined;
}

// ZIP packages: Office Open XML (macro-enabled and template variants included), OpenDocument and its
// OpenOffice 1.x predecessors, iWork, Open XPS, comic and Java archives, and the Kingsoft OOXML workbook.
const ZIP_EXTENSIONS: ReadonlySet<string> = new Set([
  'zip', 'docx', 'xlsx', 'pptx', 'epub', 'odt', 'ods', 'odp', 'hwpx',
  'dotx', 'xltx', 'potx', 'cbz', 'cbc', 'htmlz', 'txtz', 'jar', 'odg', 'odd', 'key',
  'docm', 'dotm', 'xlsm', 'xltm', 'pptm', 'potm', 'ppsx', 'ppsm', 'ott', 'ots', 'otp',
  'sxw', 'sxi', 'sxd', 'xps', 'oxps', 'dwfx', 'pages', 'numbers', 'ibooks', 'war', 'ear', 'et', 'wps', 'dps',
]);
// OLE2 compound files: Office 97-2003 documents and templates, Hangul 5.0, Outlook messages, Visio 2003,
// Publisher, DGN V8, and the Kingsoft binary formats.
const CFBF_EXTENSIONS: ReadonlySet<string> = new Set([
  'doc', 'dot', 'xls', 'xlt', 'ppt', 'pot', 'pps', 'hwp', 'cfbf', 'msg', 'vsd', 'pub', 'et', 'wps', 'dps', 'dgn',
  ...COMPOUND_FILE_ONLY_EXTENSIONS,
]);
const PDF_EXTENSIONS: ReadonlySet<string> = new Set(['pdf', 'ai']);
const PNG_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'apng']);
const JPEG_EXTENSIONS: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'jpe', 'jif', 'jfif', 'raw', 'ultrahdr']);
const GIF_EXTENSIONS: ReadonlySet<string> = new Set(['gif']);
const TIFF_EXTENSIONS: ReadonlySet<string> = new Set(['tif', 'tiff', 'dng', 'cr2', 'nef', 'arw', '3fr', 'dcr', 'erf', 'mos', 'pef', 'kdc', 'iiq']);
const WEBP_EXTENSIONS: ReadonlySet<string> = new Set(['webp']);
const BMP_EXTENSIONS: ReadonlySet<string> = new Set(['bmp', 'dib']);
const MP3_EXTENSIONS: ReadonlySet<string> = new Set(['mp3']);
const AAC_EXTENSIONS: ReadonlySet<string> = new Set(['aac', 'adts', 'm4a']);
// Names of a raw AAC file: it may also be an M4A file, or open with an ID3v2 tag so large (cover art) that its frames lie past the header window.
const ADTS_FILE_EXTENSIONS: ReadonlySet<string> = new Set(['aac', 'adts']);
const WAV_EXTENSIONS: ReadonlySet<string> = new Set(['wav', 'wave']);
const FLAC_EXTENSIONS: ReadonlySet<string> = new Set(['flac']);
const OGG_EXTENSIONS: ReadonlySet<string> = new Set(['ogg', 'oga', 'ogv', 'opus', 'spx']);
const MP4_EXTENSIONS: ReadonlySet<string> = new Set(['mp4', 'm4a', 'm4b', 'm4v', 'mov', 'qt', '3gp', '3gpp', '3g2', 'f4v', 'cr3']);
const MKV_EXTENSIONS: ReadonlySet<string> = new Set(['mkv', 'mk3d', 'mka', 'mks']);
const WEBM_EXTENSIONS: ReadonlySet<string> = new Set(['webm', 'weba']);
// DivX and Xvid files are AVI (RIFF "AVI ") files whose video stream uses that MPEG-4 codec.
const AVI_EXTENSIONS: ReadonlySet<string> = new Set(['avi', 'divx', 'xvid']);
const SEVEN_ZIP_EXTENSIONS: ReadonlySet<string> = new Set(['7z', 'cb7']);
const BZIP_EXTENSIONS: ReadonlySet<string> = new Set(['bz2', 'bz', 'tbz', 'tbz2', 'tar.bz2', 'tar.bz']);
const ZSTD_EXTENSIONS: ReadonlySet<string> = new Set(['zst', 'zstd', 'tar.zst', 'tzst']);
const RAR_EXTENSIONS: ReadonlySet<string> = new Set(['rar', 'cbr']);

const STRICT_SNIFFED_ONLY_EXTENSIONS: ReadonlySet<string> = /* @__PURE__ */ (() =>
  new Set([
    ...PNG_EXTENSIONS, ...GIF_EXTENSIONS, ...WEBP_EXTENSIONS, ...BMP_EXTENSIONS, ...AVIF_EXTENSIONS, ...HEIF_EXTENSIONS,
    ...TIFF_EXTENSIONS, 'jpg', 'jpeg', 'jpe', 'jif', 'jfif', 'ultrahdr', 'ai', 'parquet', 'woff', 'woff2', 'otf', 'ttf',
    ...ZIP_EXTENSIONS, ...CFBF_EXTENSIONS, ...SEVEN_ZIP_EXTENSIONS, ...GZIP_EXTENSIONS, ...BZIP_EXTENSIONS, ...ZSTD_EXTENSIONS,
    ...RAR_EXTENSIONS, ...WAV_EXTENSIONS, ...FLAC_EXTENSIONS, ...OGG_EXTENSIONS,
    ...MP3_EXTENSIONS, ...MKV_EXTENSIONS, ...WEBM_EXTENSIONS,
  ]))();

/** The MIME type a ZIP package sniffs as for the extensions of its own kind (a package that sniffs as plain ZIP is accepted under each of them). */
const ZIP_PACKAGE_MIME_OF_EXTENSION: Readonly<Record<string, string>> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  dotx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xltx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  potx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  epub: 'application/epub+zip',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  hwpx: 'application/hwp+zip',
};

const ZIP_SNIFFED_MIMES: ReadonlySet<string> = /* @__PURE__ */ (() =>
  new Set([
    'application/zip',
    ...Object.values(ZIP_PACKAGE_MIME_OF_EXTENSION),
  ]))();
const CFBF_SNIFFED_MIMES: ReadonlySet<string> = new Set([
  'application/x-cfbf', 'application/x-hwp', 'application/msword', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint',
]);
const DIRECT_MIME_EXTENSIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  'application/pdf': PDF_EXTENSIONS, 'image/png': PNG_EXTENSIONS, 'image/jpeg': JPEG_EXTENSIONS,
  'image/gif': GIF_EXTENSIONS, 'image/tiff': TIFF_EXTENSIONS,
  'image/webp': WEBP_EXTENSIONS,
  'image/bmp': BMP_EXTENSIONS, 'audio/aac': AAC_EXTENSIONS, 'audio/wav': WAV_EXTENSIONS,
  'audio/flac': FLAC_EXTENSIONS, 'audio/ogg': OGG_EXTENSIONS, 'video/mp4': MP4_EXTENSIONS,
  'image/avif': AVIF_EXTENSIONS, 'image/heic': HEIF_EXTENSIONS, 'image/heif': HEIF_EXTENSIONS,
  'video/x-msvideo': AVI_EXTENSIONS, 'application/x-7z-compressed': SEVEN_ZIP_EXTENSIONS,
  'application/x-bzip2': BZIP_EXTENSIONS, 'application/zstd': ZSTD_EXTENSIONS,
  'application/vnd.rar': RAR_EXTENSIONS, 'model/step': new Set(['step', 'stp']),
  'application/vnd.apache.parquet': new Set(['parquet']),
};

function isSpecialSniffedMimeCompatible(
  sniffed: string,
  cleanExt: string,
  buffer: Buffer | Uint8Array
): boolean {
  if (sniffed === 'audio/mpeg') {
    const payload = id3v2Payload(buffer);
    return (
      MP3_EXTENSIONS.has(cleanExt) ||
      (ADTS_FILE_EXTENSIONS.has(cleanExt) && payload === 'beyond-window') ||
      (FLAC_EXTENSIONS.has(cleanExt) && (payload === 'beyond-window' || payload === 'flac-partial'))
    );
  }
  if (sniffed === 'audio/mp4') return MP4_EXTENSIONS.has(cleanExt) || ADTS_FILE_EXTENSIONS.has(cleanExt);
  if (sniffed === 'video/webm') return WEBM_EXTENSIONS.has(cleanExt) || cleanExt === 'mkv';
  if (sniffed === 'video/x-matroska') return MKV_EXTENSIONS.has(cleanExt) || cleanExt === 'webm';
  if (sniffed === 'audio/x-matroska') return cleanExt === 'mka' || MKV_EXTENSIONS.has(cleanExt);
  if (sniffed === 'application/gzip') return isGzipFamilyCompatible(cleanExt, buffer);
  if (sniffed === 'application/postscript') return isPostScriptCompatible(cleanExt, buffer);
  return false;
}

/**
 * Verifies whether the buffer's initial magic bytes are compatible with the declared format.
 * Rejects spoofed files (e.g. PDF masquerading as PNG, or PNG masquerading as DOCX) fail-closed.
 */
export function isFormatCompatibleWithMagicBytes(
  buffer: Buffer | Uint8Array,
  declaredExtensionOrFormatId: string
): boolean {
  if (!buffer || buffer.length === 0) return true;
  const cleanExt = signatureFormatOf(declaredExtensionOrFormatId);
  const sniffed = sniffMimeTypeFromMagicBytes(buffer);
  if (sniffed === 'application/x-elf' || sniffed === 'application/x-dosexec') return false;

  const ownSignature = ownSignatureVerdict(cleanExt, buffer, sniffed);
  if (ownSignature !== undefined) return ownSignature;
  if (lacksOwnSignature(cleanExt, sniffed)) return false;
  if (!sniffed) return !(refusedWithoutSignature(cleanExt, buffer) || STRICT_SNIFFED_ONLY_EXTENSIONS.has(cleanExt));

  if (Object.hasOwn(DIRECT_MIME_EXTENSIONS, sniffed)) return DIRECT_MIME_EXTENSIONS[sniffed].has(cleanExt);
  if (ZIP_SNIFFED_MIMES.has(sniffed)) {
    if (Object.hasOwn(ZIP_PACKAGE_MIME_OF_EXTENSION, cleanExt)) {
      return sniffed === ZIP_PACKAGE_MIME_OF_EXTENSION[cleanExt] || sniffed === 'application/zip';
    }
    return ZIP_EXTENSIONS.has(cleanExt) || (cleanExt === 'oeb' && sniffed === 'application/zip');
  }
  if (CFBF_SNIFFED_MIMES.has(sniffed)) return CFBF_EXTENSIONS.has(cleanExt);
  return isSpecialSniffedMimeCompatible(sniffed, cleanExt, buffer);
}

/**
 * Custom error thrown when input file extension or declared format mismatches initial magic bytes.
 */
export { FileExtensionSpoofError };

/**
 * Asserts fail-closed that the buffer's initial magic bytes match the declared format.
 * Throws FileExtensionSpoofError if the file extension is spoofed.
 */
export function assertNotSpoofedFile(
  buffer: Buffer | Uint8Array,
  declaredExtensionOrFormatId: string,
  filename?: string
): void {
  const nameStr = filename ? ` for file "${filename}"` : '';
  const cleanExt = (declaredExtensionOrFormatId || '').toLowerCase().replace(/^\./, '').trim();
  if (!buffer || buffer.length === 0) {
    throw new FileExtensionSpoofError(
      `File spoofing rejected${nameStr}: payload is empty (0 bytes), incompatible with declared format ".${cleanExt}". Operation failed closed.`
    );
  }
  if (!isFormatCompatibleWithMagicBytes(buffer, declaredExtensionOrFormatId)) {
    const sniffed = sniffMimeTypeFromMagicBytes(buffer) ?? 'unknown/corrupted';
    throw new FileExtensionSpoofError(
      `File spoofing rejected${nameStr}: initial magic bytes indicate MIME type "${sniffed}", which is incompatible with declared format ".${cleanExt}". Operation failed closed.`
    );
  }
}
